import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The My Patients / My Doctors endpoints read chat_conversations and
 * chat_messages directly, so they must create the chat tables first, like
 * every other chat query. The pool is replaced by a small in-memory database
 * that rejects queries on chat tables until the initializer has created them.
 */

const db = vi.hoisted(() => ({
  tablesExist: false,
  /** Chat tables that are absent even when tablesExist is true. */
  missingTables: [] as string[],
  ddlRuns: 0,
  ddlError: null as Error | null,
  queryError: null as Error | null,
  contactRows: [] as Record<string, unknown>[],
  contactQueries: 0,
}));

vi.mock('@/db/pool.js', () => {
  const isChatDdl = (sql: string) => sql.includes('CREATE TABLE IF NOT EXISTS chat_conversations');
  const client = {
    query: vi.fn(async (sql: string) => {
      if (isChatDdl(sql)) {
        db.ddlRuns += 1;
        await Promise.resolve();
        if (db.ddlError) throw db.ddlError;
        db.tablesExist = true;
        return { rows: [] };
      }
      if (sql.includes('to_regclass')) {
        const checked = [...sql.matchAll(/to_regclass\('(\w+)'\)/g)].map((m) => m[1]!);
        const ready = db.tablesExist && !checked.some((t) => db.missingTables.includes(t));
        return { rows: [{ ready }] };
      }
      throw new Error(`Unexpected client query: ${sql.slice(0, 60)}`);
    }),
    release: vi.fn(),
  };
  return {
    pool: {
      connect: vi.fn(() => Promise.resolve(client)),
      query: vi.fn(async (sql: string) => {
        await Promise.resolve();
        if (/chat_conversations|chat_messages/.test(sql)) {
          if (!db.tablesExist) {
            throw Object.assign(new Error('relation "chat_conversations" does not exist'), { code: '42P01' });
          }
          db.contactQueries += 1;
          if (db.queryError) throw db.queryError;
          return { rows: db.contactRows };
        }
        throw new Error(`Unexpected pool query: ${sql.slice(0, 60)}`);
      }),
    },
  };
});
vi.mock('@/lib/logger.js', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/modules/s3/s3.service.js');
vi.mock('@/modules/notifications/notification.service.js');
vi.mock('@/socket/index.js');
vi.mock('@/socket/presenceManager.js');

const DOCTOR_RECORD = '22222222-2222-4222-8222-222222222222';
const DOCTOR_LOGIN = '44444444-4444-4444-8444-444444444444';
const PATIENT_RECORD = '33333333-3333-4333-8333-333333333333';
const PATIENT_LOGIN = '55555555-5555-4555-8555-555555555555';

const CONTACT_ROW = {
  id: PATIENT_RECORD,
  user_account_id: PATIENT_LOGIN,
  name: 'Priya',
  patient_code: 'PAT000004',
  specialization: null,
  profile_image_url: null,
  conversation_id: null,
  last_message: null,
  last_message_type: null,
  last_message_at: null,
  unread_count: 0,
};

/**
 * A fresh copy of the service and repository modules, so the "tables
 * initialized" flag starts unset as on a newly started server.
 */
async function freshService(as: 'DOCTOR' | 'PATIENT') {
  vi.resetModules();
  const { chatService } = await import('@/modules/chat/chat.service.js');
  const { logger } = await import('@/lib/logger.js');
  vi.spyOn(chatService, 'resolveUserIdentity').mockResolvedValue(
    as === 'DOCTOR'
      ? { senderType: 'DOCTOR', doctorId: DOCTOR_RECORD, userAccountId: DOCTOR_LOGIN, name: 'Priyan' }
      : { senderType: 'PATIENT', patientId: PATIENT_RECORD, userAccountId: PATIENT_LOGIN, name: 'Priya' },
  );
  return { chatService, logger };
}

describe('Chat contact endpoints initialize the chat tables', () => {
  beforeEach(() => {
    db.tablesExist = false;
    db.missingTables = [];
    db.ddlRuns = 0;
    db.ddlError = null;
    db.queryError = null;
    db.contactRows = [CONTACT_ROW];
    db.contactQueries = 0;
  });

  it('My Patients works as the first chat call on a fresh database', async () => {
    const { chatService } = await freshService('DOCTOR');

    const patients = await chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR');

    expect(db.ddlRuns).toBe(1);
    expect(patients).toEqual([expect.objectContaining({ id: PATIENT_RECORD, name: 'Priya' })]);
  });

  it('My Doctors works as the first chat call on a fresh database', async () => {
    db.contactRows = [{ ...CONTACT_ROW, id: DOCTOR_RECORD, name: 'Priyan', patient_code: null }];
    const { chatService } = await freshService('PATIENT');

    const doctors = await chatService.getMyDoctors(PATIENT_LOGIN, 'PATIENT');

    expect(db.ddlRuns).toBe(1);
    expect(doctors).toEqual([expect.objectContaining({ id: DOCTOR_RECORD, name: 'Dr. Priyan' })]);
  });

  it('still works on an initialized database, creating the tables only once', async () => {
    db.tablesExist = true;
    const { chatService } = await freshService('DOCTOR');

    await Promise.all([
      chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR'),
      chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR'),
    ]);
    await chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR');

    expect(db.ddlRuns).toBe(1);
    expect(db.contactQueries).toBe(3);
  });

  it('carries on when the DDL is refused but the tables exist', async () => {
    db.tablesExist = true;
    db.ddlError = Object.assign(new Error('must be owner of table chat_messages'), { code: '42501' });
    const { chatService, logger } = await freshService('DOCTOR');

    await expect(chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR')).resolves.toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: db.ddlError },
      expect.stringContaining('Table initialization failed'),
    );
  });

  it.each(['chat_conversations', 'chat_messages', 'chat_message_user_deletions'])(
    'fails when the DDL is refused and %s is missing',
    async (table) => {
      db.tablesExist = true;
      db.missingTables = [table];
      db.ddlError = Object.assign(new Error('permission denied for schema public'), { code: '42501' });
      const { chatService } = await freshService('DOCTOR');

      await expect(chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR')).rejects.toBe(db.ddlError);
      expect(db.contactQueries).toBe(0);
    },
  );

  it('propagates a failed initialization instead of returning an empty list, and retries', async () => {
    db.ddlError = Object.assign(new Error('permission denied for schema public'), { code: '42501' });
    const { chatService } = await freshService('PATIENT');

    await expect(chatService.getMyDoctors(PATIENT_LOGIN, 'PATIENT')).rejects.toBe(db.ddlError);
    expect(db.contactQueries).toBe(0);

    // Not remembered as initialized: the next call tries again.
    db.ddlError = null;
    await expect(chatService.getMyDoctors(PATIENT_LOGIN, 'PATIENT')).resolves.toHaveLength(1);
    expect(db.ddlRuns).toBe(2);
  });

  it('propagates a failed contact query', async () => {
    db.queryError = new Error('canceling statement due to statement timeout');
    const { chatService } = await freshService('DOCTOR');

    await expect(chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR')).rejects.toBe(db.queryError);
  });
});
