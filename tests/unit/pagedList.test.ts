import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../src/db/pool.js', () => ({ pool: { query } }));

import {
  buildPagedList,
  databaseTimeZone,
  type PagedArraySpec,
  pagedListQuerySchema,
  type PagedListSpec,
  pageOfArray,
  runPagedList,
  textSort,
} from '../../src/shared/index.js';

const spec: PagedListSpec = {
  base: 'SELECT * FROM things WHERE owner = $1',
  params: ['me'],
  search: ['r.name', 'r.code'],
  facets: { status: 'r.status' },
  sorts: { name: textSort('r.name') },
  orderBy: 'r.created_at DESC',
  stats: { open: "COUNT(*) FILTER (WHERE r.status = 'OPEN')" },
  tabs: { mine: 'r.mine' },
};
const ask = (params: Record<string, unknown> = {}) => pagedListQuerySchema.parse(params);

beforeEach(() => {
  query.mockReset();
});

describe('the query parameters', () => {
  it('have defaults', () => {
    expect(ask()).toMatchObject({ page: 1, limit: 25, filters: {}, sortOrder: 'asc', tz: 'UTC' });
  });

  it.each([
    [{ page: '0' }],
    [{ limit: '101' }],
    [{ filters: 'not json' }],
    [{ filters: '{"status":"OPEN"}' }],
    [{ from: 'yesterday' }],
    [{ sortOrder: 'up' }],
    [{ tz: "UTC'; DROP TABLE things" }],
  ])('refuse %j', (params) => {
    expect(pagedListQuerySchema.safeParse(params).success).toBe(false);
  });
});

describe('buildPagedList', () => {
  it('sends request values as parameters only', () => {
    const evil = "x'); DROP TABLE things; --";
    const { rows, summary } = buildPagedList(
      spec,
      ask({ search: evil, filters: JSON.stringify({ status: [evil] }), id: evil }),
    );
    for (const sql of [rows, summary]) {
      expect(sql.text).not.toContain('DROP TABLE');
      expect(sql.values[0]).toBe('me');
      expect(sql.values).toContainEqual([evil]);
    }
  });

  it('numbers every parameter it passes', () => {
    const { rows, summary } = buildPagedList(
      spec,
      ask({
        search: 'a',
        filters: '{"status":["OPEN"],"added":["2026-12"]}',
        from: '2026-12-01T00:00:00Z',
        tab: 'mine',
        sortBy: 'name',
        tz: 'Asia/Kolkata',
      }),
    );
    for (const { text, values } of [rows, summary]) {
      const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect([...used].sort((a, b) => a - b)).toEqual(values.map((_, i) => i + 1));
      expect(text).not.toContain('{{tz}}');
    }
  });

  it('treats % and _ in a search as plain characters', () => {
    expect(buildPagedList(spec, ask({ search: '50%_a' })).rows.values).toContain('%50\\%\\_a%');
  });

  it('pages and sorts', () => {
    const { rows } = buildPagedList(
      spec,
      ask({ page: '3', limit: '10', sortBy: 'name', sortOrder: 'desc' }),
    );
    expect(rows.values.slice(-2)).toEqual([10, 20]);
    expect(rows.text).toContain(`${textSort('r.name')} DESC NULLS LAST, r.created_at DESC, r.id`);
  });

  it.each([
    [{ filters: '{"password":["x"]}' }, 'Unknown filter: password'],
    [{ filters: '{"constructor":["x"]}' }, 'Unknown filter: constructor'],
    [{ sortBy: 'r.id; --' }, 'Unknown sort'],
    [{ tab: 'toString' }, 'Unknown tab: toString'],
  ])('refuses %j', (params, message) => {
    expect(() => buildPagedList(spec, ask(params))).toThrow(message);
  });
});

describe('runPagedList', () => {
  it('returns the rows without internal columns, and the figures', async () => {
    query.mockImplementation((text: string) =>
      Promise.resolve({
        rows: text.includes('AS overall')
          ? [{ overall: 40, total: 26, facets: { status: { OPEN: 26 } }, stats: { open: 26 } }]
          : [{ id: 1, _rank: 4 }],
      }),
    );
    const { rows, meta } = await runPagedList(spec, ask());
    expect(rows).toEqual([{ id: 1 }]);
    expect(meta).toMatchObject({ total: 26, totalPages: 2, overall: 40, stats: { open: 26 } });
  });
});

describe('databaseTimeZone', () => {
  it('uses the current name of a zone the database does not know', async () => {
    query.mockResolvedValue({ rows: [{ name: 'Asia/Kolkata' }] });
    expect(await databaseTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(await databaseTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(await databaseTimeZone('Asia/Tokyo')).toBe('UTC');
  });
});

describe('pageOfArray', () => {
  interface Person {
    name: string;
    role: string | null;
    at: string;
  }
  const people: Person[] = [
    { name: 'Room 10', role: 'Nurse', at: '2026-11-30T20:00:00Z' },
    { name: 'Room 2', role: 'Nurse', at: '2026-12-05T10:00:00Z' },
    { name: 'Lobby', role: null, at: '2026-12-06T10:00:00Z' },
  ];
  const list: PagedArraySpec<Person> = {
    search: (p) => [p.name, p.role],
    facets: { role: (p) => p.role },
    date: (p) => p.at,
    sorts: { name: (p) => p.name },
    tabs: { nurses: (p) => p.role === 'Nurse' },
  };
  const names = (params: Record<string, unknown>) =>
    pageOfArray(people, list, ask(params)).rows.map((p) => p.name);

  it('filters, searches, sorts and pages', () => {
    expect(names({ tab: 'nurses', sortBy: 'name' })).toEqual(['Room 2', 'Room 10']);
    expect(names({ search: 'LOB' })).toEqual(['Lobby']);
    expect(names({ filters: '{"role":["Nurse"]}', from: '2026-12-01T00:00:00Z' })).toEqual([
      'Room 2',
    ]);
    expect(names({ limit: '2', page: '2' })).toEqual(['Lobby']);
  });

  it('counts options over all rows, months where the viewer is', () => {
    const { meta } = pageOfArray(people, list, ask({ search: 'lobby', tz: 'Asia/Kolkata' }));
    expect(meta).toMatchObject({ total: 1, overall: 3 });
    expect(meta.facets).toEqual({
      role: { Nurse: 2 },
      added: { '2026-12': 3 },
      tab: { nurses: 2 },
    });
  });

  it('refuses unknown names', () => {
    expect(() => names({ sortBy: 'x' })).toThrow('Unknown sort');
    expect(() => names({ filters: '{"x":["1"]}' })).toThrow('Unknown filter');
  });
});
