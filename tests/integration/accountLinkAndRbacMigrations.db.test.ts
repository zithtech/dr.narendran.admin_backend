/**
 * Runs against a real, disposable PostgreSQL: the unit suite never touches a
 * database, and a race or an index definition cannot be proven with mocks.
 * Skipped unless PG_DISPOSABLE_URL is set. Every test DROPS AND RECREATES the
 * public schema, so never point it at a database you care about. For example:
 *
 *   docker run -d --rm --name pg-disposable -e POSTGRES_PASSWORD=disposable \
 *     -p 127.0.0.1:55432:5432 --tmpfs /var/lib/postgresql postgres:18-alpine
 *   PG_DISPOSABLE_URL=postgresql://postgres:disposable@127.0.0.1:55432/postgres \
 *     npx vitest run tests/integration/accountLinkAndRbacMigrations.db.test.ts
 */
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';

import type {MigrationBuilder} from 'node-pg-migrate';
import {Pool, type PoolClient} from 'pg';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

import {ConflictError} from '@/http/errors.js';
import {
  accountLinkConflict,
  validateEntityUserAccountLink,
} from '@/modules/user_accounts/userAccountLink.js';

import * as uniqueLinks from '../../migrations/1805000000000_unique_user_account_links.js';
import * as legacyDenials from '../../migrations/1805100000000_drop_legacy_mandatory_denials.js';
import * as repairLinks from '../../migrations/1805200000000_repair_unique_user_account_links.js';

const URL = process.env['PG_DISPOSABLE_URL'];

interface Migration {
  up: (pgm: MigrationBuilder) => Promise<void>;
  down: (pgm: MigrationBuilder) => Promise<void>;
}

/** Fixed statements per table, so no table name is ever built into SQL. */
const LINK_SQL = {
  doctors: {
    link: 'INSERT INTO doctors (user_account_id) VALUES ($1)',
    linkWithStatus:
      'INSERT INTO doctors (user_account_id, status) VALUES ($1, $2)',
    twoUnlinked: 'INSERT INTO doctors (user_account_id) VALUES (NULL), (NULL)',
    count: 'SELECT count(*)::int AS n FROM doctors WHERE user_account_id = $1',
  },
  patients: {
    link: 'INSERT INTO patients (user_account_id) VALUES ($1)',
    linkWithStatus:
      'INSERT INTO patients (user_account_id, status) VALUES ($1, $2)',
    twoUnlinked: 'INSERT INTO patients (user_account_id) VALUES (NULL), (NULL)',
    count: 'SELECT count(*)::int AS n FROM patients WHERE user_account_id = $1',
  },
} as const;

const BASE_TABLES = `
  CREATE TABLE user_accounts (id uuid PRIMARY KEY, role text NOT NULL, status text NOT NULL);
  CREATE TABLE doctors  (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_account_id uuid, account_ref text, status text NOT NULL DEFAULT 'ACTIVE');
  CREATE TABLE patients (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_account_id uuid, account_ref text, status text NOT NULL DEFAULT 'ACTIVE');
`;

describe.skipIf(!URL)('on a disposable PostgreSQL', () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({connectionString: URL, max: 30});
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  });

  /** Runs a migration's SQL as node-pg-migrate would. */
  async function migrate(m: Migration, direction: 'up' | 'down') {
    const sqls: string[] = [];
    await m[direction]({
      sql: (s: string) => sqls.push(s),
    } as unknown as MigrationBuilder);
    for (const sql of sqls) await pool.query(sql);
  }

  const linkIndexes = async (table: string) =>
    (
      await pool.query<{name: string; valid: boolean; def: string}>(
        `SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = $1::regclass AND pg_get_indexdef(i.indexrelid) LIKE '%user_account_id%'
          ORDER BY 1`,
        [table],
      )
    ).rows;

  describe('migrations 1805000000000 + 1805200000000 (repair): one record per user account', () => {
    /** Both migrations in order, as on any database that is brought up to date. */
    async function upgrade() {
      await migrate(uniqueLinks, 'up');
      await migrate(repairLinks, 'up');
    }

    async function baseTables(linkIndex = '') {
      await pool.query(BASE_TABLES);
      if (linkIndex) await pool.query(linkIndex);
    }

    /** Inserting the same account twice must fail on every table. */
    async function expectEnforced(
      table: 'doctors' | 'patients',
      status = 'ACTIVE',
    ) {
      const account = randomUUID();
      await pool.query(LINK_SQL[table].link, [account]);
      await expect(
        pool.query(LINK_SQL[table].linkWithStatus, [account, status]),
      ).rejects.toMatchObject({code: '23505'});
      // Unlinked records stay allowed, any number of them.
      await pool.query(LINK_SQL[table].twoUnlinked);
    }

    it('keeps the existing full unique constraint and adds nothing next to it', async () => {
      await baseTables(`
        ALTER TABLE doctors  ADD CONSTRAINT doctors_user_account_id_key  UNIQUE (user_account_id);
        ALTER TABLE patients ADD CONSTRAINT patients_user_account_id_key UNIQUE (user_account_id);
      `);
      await upgrade();
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual([
        'doctors_user_account_id_key',
      ]);
      expect((await linkIndexes('patients')).map(i => i.name)).toEqual([
        'patients_user_account_id_key',
      ]);
      await expectEnforced('doctors');
      await expectEnforced('patients');
    });

    it('accepts an existing partial index limited to exactly the linked rows', async () => {
      await baseTables(`
        CREATE UNIQUE INDEX doctors_link ON doctors (user_account_id) WHERE user_account_id IS NOT NULL;
        CREATE UNIQUE INDEX patients_link ON patients (user_account_id) WHERE user_account_id IS NOT NULL;
      `);
      await upgrade();
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual([
        'doctors_link',
      ]);
      await expectEnforced('doctors');
    });

    it.each([
      [
        'a partial index covering active rows only',
        `CREATE UNIQUE INDEX x ON doctors (user_account_id) WHERE status = 'ACTIVE'`,
      ],
      [
        'an expression index',
        `CREATE UNIQUE INDEX x ON doctors ((user_account_id::text))`,
      ],
      [
        'a composite index',
        `CREATE UNIQUE INDEX x ON doctors (user_account_id, account_ref)`,
      ],
      [
        'a deferred constraint',
        `ALTER TABLE doctors ADD CONSTRAINT x UNIQUE (user_account_id) DEFERRABLE INITIALLY DEFERRED`,
      ],
      ['a non-unique index', `CREATE INDEX x ON doctors (user_account_id)`],
      [
        'a unique index left invalid by a failed build',
        `CREATE UNIQUE INDEX x ON doctors (user_account_id);
         UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'x'::regclass`,
      ],
    ])('does not count %s: adds the full index', async (_label, existing) => {
      await baseTables(existing);
      await upgrade();
      const indexes = await linkIndexes('doctors');
      // The first release adds it for some of these, the repair for the rest.
      expect(
        indexes.find(i => /^uq_doctors_user_account_(id|link)$/.test(i.name)),
      ).toMatchObject({valid: true});
      // Covered even for rows the old index left out (here: an inactive record).
      await expectEnforced('doctors', 'INACTIVE');
    });

    it.each([
      [
        'a partial index covering active rows only',
        `CREATE UNIQUE INDEX x ON doctors (user_account_id) WHERE status = 'ACTIVE'`,
      ],
      [
        'a deferred constraint',
        `ALTER TABLE doctors ADD CONSTRAINT x UNIQUE (user_account_id) DEFERRABLE INITIALLY DEFERRED`,
      ],
      [
        'its own index left invalid',
        `CREATE UNIQUE INDEX uq_doctors_user_account_id ON doctors (user_account_id) WHERE user_account_id IS NOT NULL;
         UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'uq_doctors_user_account_id'::regclass`,
      ],
    ])(
      'repairs a database where the first release already ran and accepted %s',
      async (_label, existing) => {
        await baseTables(existing);
        await migrate(uniqueLinks, 'up');
        // The first release was satisfied and added nothing usable...
        expect(
          (await linkIndexes('doctors')).some(
            i => i.name === 'uq_doctors_user_account_link',
          ),
        ).toBe(false);
        // ...so the forward repair adds the full index.
        await migrate(repairLinks, 'up');
        expect(
          (await linkIndexes('doctors')).find(
            i => i.name === 'uq_doctors_user_account_link',
          ),
        ).toMatchObject({valid: true});
        await expectEnforced('doctors', 'INACTIVE');
      },
    );

    it('repair rebuilds its own index when an earlier run left it invalid', async () => {
      await baseTables(`
        ALTER TABLE doctors ADD CONSTRAINT x UNIQUE (user_account_id) DEFERRABLE INITIALLY DEFERRED;
        CREATE UNIQUE INDEX uq_doctors_user_account_link ON doctors (user_account_id) WHERE user_account_id IS NOT NULL;
        UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'uq_doctors_user_account_link'::regclass;
      `);
      await migrate(repairLinks, 'up');
      expect(
        (await linkIndexes('doctors')).find(
          i => i.name === 'uq_doctors_user_account_link',
        ),
      ).toMatchObject({valid: true});
      await expectEnforced('doctors');
    });

    it('a new tenant database (unique constraints from the tenant schema): repair changes nothing', async () => {
      await baseTables(`
        ALTER TABLE doctors  ADD CONSTRAINT doctors_user_account_id_key  UNIQUE (user_account_id);
        ALTER TABLE patients ADD CONSTRAINT patients_user_account_id_key UNIQUE (user_account_id);
      `);
      await migrate(repairLinks, 'up');
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual([
        'doctors_user_account_id_key',
      ]);
      expect((await linkIndexes('patients')).map(i => i.name)).toEqual([
        'patients_user_account_id_key',
      ]);
    });

    it('repair stops when an account is already linked twice, and changes nothing', async () => {
      await baseTables(
        `CREATE UNIQUE INDEX x ON doctors (user_account_id) WHERE status = 'ACTIVE'`,
      );
      const account = randomUUID();
      await pool.query(
        `INSERT INTO doctors (user_account_id, status) VALUES ($1, 'ACTIVE'), ($1, 'INACTIVE')`,
        [account],
      );
      await expect(migrate(repairLinks, 'up')).rejects.toMatchObject({
        code: '23505',
      });
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual(['x']);
    });

    it('repair runs twice without change, and down drops only its own indexes', async () => {
      await baseTables(
        `CREATE UNIQUE INDEX x ON doctors (user_account_id) WHERE status = 'ACTIVE'`,
      );
      await upgrade();
      await migrate(repairLinks, 'up');
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual([
        'uq_doctors_user_account_link',
        'x',
      ]);
      await migrate(repairLinks, 'down');
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual(['x']);
    });

    it('stops when an account is already linked twice, and changes nothing', async () => {
      await baseTables();
      const account = randomUUID();
      await pool.query(
        `INSERT INTO doctors (user_account_id) VALUES ($1), ($1)`,
        [account],
      );
      await expect(migrate(uniqueLinks, 'up')).rejects.toMatchObject({
        code: '23505',
      });
      expect(await linkIndexes('doctors')).toEqual([]);
      expect(await linkIndexes('patients')).toEqual([]);
    });

    it('runs twice without change, and down drops only its own indexes', async () => {
      await baseTables(
        `ALTER TABLE patients ADD CONSTRAINT patients_user_account_id_key UNIQUE (user_account_id);`,
      );
      await migrate(uniqueLinks, 'up');
      await migrate(uniqueLinks, 'up');
      expect((await linkIndexes('doctors')).map(i => i.name)).toEqual([
        'uq_doctors_user_account_id',
      ]);
      await migrate(uniqueLinks, 'down');
      expect(await linkIndexes('doctors')).toEqual([]);
      expect((await linkIndexes('patients')).map(i => i.name)).toEqual([
        'patients_user_account_id_key',
      ]);
    });

    describe('concurrent linking of one account', () => {
      const RACERS = 8;

      /**
       * RACERS transactions link the same account at once, as concurrent create
       * requests do: each runs the service's real duplicate check, all checks
       * finish before any insert, then each inserts and commits.
       */
      async function race(
        table: 'doctors' | 'patients',
        role: 'DOCTOR' | 'PATIENT',
      ) {
        const account = randomUUID();
        await pool.query(
          `INSERT INTO user_accounts (id, role, status) VALUES ($1, $2, 'ACTIVE')`,
          [account, role],
        );
        let checked = 0;
        let releaseInserts!: () => void;
        const allChecked = new Promise<void>(
          resolve => (releaseInserts = resolve),
        );

        const attempt = async (): Promise<unknown> => {
          const client: PoolClient = await pool.connect();
          try {
            await client.query('BEGIN');
            await validateEntityUserAccountLink(client, {
              userAccountId: account,
              required: true,
              expectedRole: role,
              entityTable: table,
              entityLabel: role.toLowerCase(),
            });
            if (++checked === RACERS) releaseInserts();
            await allChecked;
            try {
              await client.query(LINK_SQL[table].link, [account]);
              await client.query('COMMIT');
              return 'linked';
            } catch (err) {
              await client.query('ROLLBACK');
              return accountLinkConflict(err, role.toLowerCase());
            }
          } finally {
            client.release();
          }
        };

        const results = await Promise.all(
          Array.from({length: RACERS}, attempt),
        );
        const {rows} = await pool.query(LINK_SQL[table].count, [account]);
        return {results, stored: rows[0].n as number};
      }

      it('without a unique index every racer passes the check and the account is linked many times', async () => {
        await baseTables();
        const {results, stored} = await race('doctors', 'DOCTOR');
        expect(results.every(r => r === 'linked')).toBe(true);
        expect(stored).toBe(RACERS);
      });

      it.each([
        ['doctors', 'DOCTOR'],
        ['patients', 'PATIENT'],
      ] as const)(
        'with the migration, one %s link wins and the others get the conflict message',
        async (table, role) => {
          await baseTables();
          await upgrade();
          const {results, stored} = await race(table, role);
          expect(stored).toBe(1);
          expect(results.filter(r => r === 'linked')).toHaveLength(1);
          const losers = results.filter(r => r !== 'linked');
          expect(losers).toHaveLength(RACERS - 1);
          for (const err of losers) {
            expect(err).toBeInstanceOf(ConflictError);
            expect((err as Error).message).toBe(
              `This user account is already linked to another ${role.toLowerCase()} record.`,
            );
          }
        },
      );

      it('with the original unique constraint (as deployed), the race is stopped the same way', async () => {
        await baseTables(
          `ALTER TABLE doctors ADD CONSTRAINT doctors_user_account_id_key UNIQUE (user_account_id);`,
        );
        await migrate(uniqueLinks, 'up');
        const {results, stored} = await race('doctors', 'DOCTOR');
        expect(stored).toBe(1);
        expect(results.filter(r => r instanceof ConflictError)).toHaveLength(
          RACERS - 1,
        );
      });
    });
  });

  describe('migration 1805100000000: legacy all-off rows on mandatory modules', () => {
    const TENANT = randomUUID();
    const BACKUP =
      'rbac_role_permissions_mandatory_denials_backup_1805100000000';
    const off = {r: false, c: false, u: false, w: false, d: false, m: false};

    async function seed() {
      await pool.query(`
        CREATE TABLE rbac_roles (name varchar PRIMARY KEY, description text, is_system_role boolean DEFAULT false);
        CREATE TABLE rbac_modules (slug varchar PRIMARY KEY);
        CREATE TABLE rbac_role_permissions (
          role_name varchar NOT NULL REFERENCES rbac_roles(name) ON DELETE CASCADE,
          module_slug varchar NOT NULL REFERENCES rbac_modules(slug) ON DELETE CASCADE,
          can_read boolean, can_write boolean, can_delete boolean, can_create boolean, can_update boolean, can_manage boolean,
          tenant_id uuid NOT NULL,
          CONSTRAINT pk_rbac_role_permissions PRIMARY KEY (role_name, module_slug)
        );
        CREATE TABLE portal_module_configs (
          portal_type text NOT NULL, module_slug text NOT NULL, is_mandatory boolean NOT NULL, is_enabled boolean NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now(), tenant_id uuid NOT NULL, PRIMARY KEY (portal_type, module_slug)
        );
      `);
      for (const role of [
        'ADMIN',
        'Senior Doctor',
        'Patient',
        'staff',
        'Super Admin',
      ]) {
        await pool.query(`INSERT INTO rbac_roles (name) VALUES ($1)`, [role]);
      }
      for (const slug of [
        'SETTINGS',
        'USERS',
        'BEDS',
        'DASHBOARD',
        'PRESCRIPTIONS',
      ]) {
        await pool.query(`INSERT INTO rbac_modules (slug) VALUES ($1)`, [slug]);
      }
      const config = [
        ['ADMIN', 'SETTINGS', true],
        ['ADMIN', 'USERS', true],
        ['ADMIN', 'DASHBOARD', true],
        ['ADMIN', 'BEDS', false],
        ['DOCTOR', 'DASHBOARD', true],
        ['PATIENT', 'PRESCRIPTIONS', true],
      ] as const;
      for (const [portal, slug, mandatory] of config) {
        await pool.query(
          `INSERT INTO portal_module_configs (portal_type, module_slug, is_mandatory, is_enabled, tenant_id) VALUES ($1, $2, $3, true, $4)`,
          [portal, slug, mandatory, TENANT],
        );
      }
      const rows: [string, string, Partial<typeof off>][] = [
        ['ADMIN', 'SETTINGS', {}], // mandatory, all off: legacy, removed
        ['ADMIN', 'USERS', {r: true}], // mandatory, granted: kept
        ['ADMIN', 'DASHBOARD', {w: true}], // legacy write only: grants something, kept
        ['ADMIN', 'BEDS', {}], // not mandatory: already hidden on main, kept
        ['Senior Doctor', 'DASHBOARD', {}], // Doctor package mandatory: removed
        ['Patient', 'PRESCRIPTIONS', {}], // Patient package mandatory: removed
        ['staff', 'DASHBOARD', {}], // no portal package: kept
        ['Super Admin', 'DASHBOARD', {}], // no portal package: kept
      ];
      for (const [role, slug, grant] of rows) {
        const p = {...off, ...grant};
        await pool.query(
          `INSERT INTO rbac_role_permissions (role_name, module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [role, slug, p.r, p.w, p.d, p.c, p.u, p.m, TENANT],
        );
      }
    }

    const snapshot = async () =>
      (
        await pool.query(
          `SELECT * FROM rbac_role_permissions ORDER BY role_name, module_slug`,
        )
      ).rows;
    const keys = async () =>
      (await snapshot())
        .map(
          (r: {role_name: string; module_slug: string}) =>
            `${r.role_name}/${r.module_slug}`,
        )
        .sort();

    it('removes only all-off rows on modules the role portal makes mandatory', async () => {
      await seed();
      await migrate(legacyDenials, 'up');
      expect(await keys()).toEqual([
        'ADMIN/BEDS',
        'ADMIN/DASHBOARD',
        'ADMIN/USERS',
        'Super Admin/DASHBOARD',
        'staff/DASHBOARD',
      ]);
      const backup = (
        await pool.query(`SELECT role_name, module_slug FROM ${BACKUP}`)
      ).rows.sort((x, y) =>
        x.role_name + x.module_slug < y.role_name + y.module_slug ? -1 : 1,
      );
      expect(backup).toEqual([
        {role_name: 'ADMIN', module_slug: 'SETTINGS'},
        {role_name: 'Patient', module_slug: 'PRESCRIPTIONS'},
        {role_name: 'Senior Doctor', module_slug: 'DASHBOARD'},
      ]);
    });

    it('down restores the exact rows, and keeps a row an admin saved since', async () => {
      await seed();
      const before = await snapshot();
      await migrate(legacyDenials, 'up');
      await migrate(legacyDenials, 'down');
      expect(await snapshot()).toEqual(before);
      expect(
        (await pool.query(`SELECT to_regclass($1) AS t`, [BACKUP])).rows[0].t,
      ).toBeNull();

      await migrate(legacyDenials, 'up');
      await pool.query(
        `INSERT INTO rbac_role_permissions (role_name, module_slug, can_read, tenant_id) VALUES ('ADMIN', 'SETTINGS', true, $1)`,
        [TENANT],
      );
      await migrate(legacyDenials, 'down');
      const settings = (await snapshot()).find(
        (r: {role_name: string; module_slug: string}) =>
          r.role_name === 'ADMIN' && r.module_slug === 'SETTINGS',
      );
      expect(settings).toMatchObject({can_read: true});
    });

    it('the pre-deployment audit query lists exactly the rows the migration removes, and changes nothing', async () => {
      await seed();
      const audit = readFileSync(
        new globalThis.URL(
          '../../sql/audit_mandatory_denials_1805100000000.sql',
          import.meta.url,
        ),
        'utf8',
      );
      const before = await snapshot();
      const listed = (await pool.query(audit)).rows;
      expect(await snapshot()).toEqual(before);
      expect(listed).toEqual([
        {
          role_name: 'ADMIN',
          module_slug: 'SETTINGS',
          mandatory_in_package: 'ADMIN',
        },
        {
          role_name: 'Patient',
          module_slug: 'PRESCRIPTIONS',
          mandatory_in_package: 'PATIENT',
        },
        {
          role_name: 'Senior Doctor',
          module_slug: 'DASHBOARD',
          mandatory_in_package: 'DOCTOR',
        },
      ]);
      await migrate(legacyDenials, 'up');
      const removed = (
        await pool.query(
          `SELECT role_name, module_slug FROM ${BACKUP} ORDER BY 1, 2`,
        )
      ).rows;
      expect(removed).toEqual(
        listed.map(({role_name, module_slug}) => ({role_name, module_slug})),
      );
    });

    it('down refuses to run without its backup', async () => {
      await seed();
      await expect(migrate(legacyDenials, 'down')).rejects.toThrow(
        /backup table .* is missing/,
      );
    });
  });
});
