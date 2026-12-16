import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The My Patients / My Doctors endpoints read chat_conversations and
 * chat_messages directly. Those tables come from migrations
 * (1803700000002_create_chat_tables), so the endpoints must not run any DDL,
 * and a failed query (including a missing table on an unmigrated database)
 * must reach the caller instead of becoming an empty list.
 */

const db = vi.hoisted(() => ({
  tablesExist: true,
  queryError: null as Error | null,
  contactRows: [] as Record<string, unknown>[],
  contactQueries: 0,
  ddlQueries: 0,
}));

vi.mock('@/db/pool.js', () => {
  const isDdl = (sql: string) => /\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX)\b/i.test(sql);
  return {
    pool: {
      connect: vi.fn(() => Promise.reject(new Error('Contact endpoints should not check out a client'))),
      query: vi.fn(async (sql: string) => {
        await Promise.resolve();
        if (isDdl(sql)) {
          db.ddlQueries += 1;
          return { rows: [] };
        }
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

async function serviceAs(as: 'DOCTOR' | 'PATIENT') {
  vi.resetModules();
  const { chatService } = await import('@/modules/chat/chat.service.js');
  vi.spyOn(chatService, 'resolveUserIdentity').mockResolvedValue(
    as === 'DOCTOR'
      ? { senderType: 'DOCTOR', doctorId: DOCTOR_RECORD, userAccountId: DOCTOR_LOGIN, name: 'Priyan' }
      : { senderType: 'PATIENT', patientId: PATIENT_RECORD, userAccountId: PATIENT_LOGIN, name: 'Priya' },
  );
  return chatService;
}

describe('Chat contact endpoints', () => {
  beforeEach(() => {
    db.tablesExist = true;
    db.queryError = null;
    db.contactRows = [CONTACT_ROW];
    db.contactQueries = 0;
    db.ddlQueries = 0;
  });

  it('My Patients lists the doctor’s patients without running DDL', async () => {
    const chatService = await serviceAs('DOCTOR');

    const patients = await chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR');

    expect(patients).toEqual([expect.objectContaining({ id: PATIENT_RECORD, name: 'Priya' })]);
    expect(db.ddlQueries).toBe(0);
  });

  it('My Doctors lists the patient’s doctors without running DDL', async () => {
    db.contactRows = [{ ...CONTACT_ROW, id: DOCTOR_RECORD, name: 'Priyan', patient_code: null }];
    const chatService = await serviceAs('PATIENT');

    const doctors = await chatService.getMyDoctors(PATIENT_LOGIN, 'PATIENT');

    expect(doctors).toEqual([expect.objectContaining({ id: DOCTOR_RECORD, name: 'Dr. Priyan' })]);
    expect(db.ddlQueries).toBe(0);
  });

  it('reports a missing chat table instead of returning an empty list', async () => {
    db.tablesExist = false;
    const chatService = await serviceAs('PATIENT');

    await expect(chatService.getMyDoctors(PATIENT_LOGIN, 'PATIENT')).rejects.toMatchObject({ code: '42P01' });
    expect(db.ddlQueries).toBe(0);
  });

  it('propagates a failed contact query', async () => {
    db.queryError = new Error('canceling statement due to statement timeout');
    const chatService = await serviceAs('DOCTOR');

    await expect(chatService.getMyPatients(DOCTOR_LOGIN, 'DOCTOR')).rejects.toBe(db.queryError);
  });
});
