/**
 * Patient self-service once migration 1803900000000 has removed the PATIENT role
 * from Roles & Permissions: a patient then has only the Patient Default Package
 * (DASHBOARD, DOCTORS, AVAILABILITY, APPOINTMENTS, PRESCRIPTIONS, MEDICAL_RECORDS)
 * and the chat baseline. The real routers, guards and rbacService run here; only
 * the database and the services behind the controllers are replaced.
 *
 * Covers: every supported patient route is still reachable; staff routes on the
 * same modules refuse patients; each patient route takes the patient from the
 * session, so one patient never reaches another's records.
 */
import {Readable} from 'node:stream';

import express, {type NextFunction, type Request, type Response} from 'express';
import request from 'supertest';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import type * as PrescriptionsServiceModule from '@/modules/prescriptions/prescriptions.service.js';

const db = vi.hoisted(() => ({
  query: vi.fn(),
  /** Client of pool.connect(), used by canAccessPrescription. */
  client: {query: vi.fn(), release: vi.fn()},
}));

/** Who is signed in, by the X-As header of each request. */
const USERS = vi.hoisted(
  () =>
    ({
      alice: {
        id: 'alice-account',
        email: 'alice@example.test',
        role: 'patient',
        rbacRole: 'PATIENT',
      },
      bob: {
        id: 'bob-account',
        email: 'bob@example.test',
        role: 'patient',
        rbacRole: 'Patient',
      },
      /** A patient account an admin gave a staff role in Roles & Permissions. */
      carol: {
        id: 'carol-account',
        email: 'carol@example.test',
        role: 'patient',
        rbacRole: 'ADMIN',
      },
      admin: {
        id: 'admin-account',
        email: 'admin@example.test',
        role: 'admin',
        rbacRole: 'ADMIN',
      },
    }) as const,
);
/** The patient records each login owns, as resolveAllPatientIdentityIds finds them. */
const OWN_IDS: Record<string, string[]> = vi.hoisted(() => ({
  'alice-account': ['alice-account', 'alice-patient'],
  'bob-account': ['bob-account', 'bob-patient'],
  'carol-account': ['carol-account', 'carol-patient'],
}));

vi.mock('@/db/pool.js', () => ({
  pool: {query: db.query, connect: () => Promise.resolve(db.client)},
}));
vi.mock('@/http/middleware/authenticate.js', () => ({
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    req.user = {
      ...USERS[(req.header('x-as') ?? 'alice') as keyof typeof USERS],
    };
    next();
  },
  // proxy-image route only; not exercised here.
  requireMediaAuth: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

const ok = vi.hoisted(
  () =>
    (data: unknown = {}) =>
      vi.fn(() => Promise.resolve(data)),
);
vi.mock('@/modules/patient_portal/patient_portal.service.js', () => ({
  patientPortalService: {
    getPatientProfile: ok({patientIds: []}),
    getActiveDoctors: ok([]),
    getActiveDoctorById: ok({}),
    getDoctorSlots: ok([]),
    bookAppointment: ok({}),
    getMyAppointments: ok([]),
    cancelAppointment: ok({}),
    rescheduleAppointment: ok({}),
    getMyPrescriptions: ok([]),
    getMyPrescriptionById: ok({}),
    getMyMedicalRecords: ok([]),
    getMyMedicalRecordFile: ok({
      buffer: Buffer.from('x'),
      mimeType: 'text/plain',
      fileName: 'x.txt',
    }),
    resolveAllPatientIdentityIds: vi.fn((userId: string) =>
      Promise.resolve(OWN_IDS[userId] ?? []),
    ),
  },
}));
vi.mock('@/modules/patient_portal/patientOwnProfile.service.js', () => ({
  patientOwnProfileService: {
    getOwnProfile: ok(),
    updateOwnProfile: ok(),
    updatePhoto: ok(),
    removePhoto: ok(),
  },
}));
/** The real service, so the real ownership rule (canAccessPrescription) decides. */
vi.mock(
  '@/modules/prescriptions/prescriptions.service.js',
  async importOriginal => {
    const {prescriptionsService} =
      await importOriginal<typeof PrescriptionsServiceModule>();
    return {
      prescriptionsService: Object.assign(prescriptionsService, {
        getPrescriptions: ok([]),
        getPrescriptionById: vi.fn((id: string) =>
          Promise.resolve({id, patient_id: id.replace('-rx', '-patient')}),
        ),
        getMedicinesByPrescriptionId: ok([]),
        generatePrescriptionPdf: ok({
          pdfBuffer: Buffer.from('%PDF'),
          filename: 'rx.pdf',
        }),
        generatePrescriptionHtml: ok('<html></html>'),
      }),
    };
  },
);
/** Every chat handler just answers: these tests are about who gets through the guard. */
vi.mock('@/modules/chat/chat.controller.js', () => ({
  chatController: new Proxy(
    {},
    {get: () => (_req: Request, res: Response) => res.json({ok: true})},
  ),
}));

import {
  requireAnyPermission,
  requirePermission,
  requirePermissionOrPatient,
} from '@/http/middleware/rbac.middleware.js';
import * as appointmentsRepo from '@/modules/appointments/appointments.repository.js';
import {chatRouter} from '@/modules/chat/chat.routes.js';
import {medicalRecordsRouter} from '@/modules/medical_records/medicalRecords.routes.js';
import {patientPortalRouter} from '@/modules/patient_portal/patient_portal.routes.js';
import {patientPortalService} from '@/modules/patient_portal/patient_portal.service.js';
import {patientsRouter} from '@/modules/patients/patients.routes.js';
import {prescriptionsRouter} from '@/modules/prescriptions/prescriptions.routes.js';
import {prescriptionsService} from '@/modules/prescriptions/prescriptions.service.js';

/** The database after the migration: no patient role, the Patient Default Package. */
function postMigrationDatabase() {
  db.query.mockImplementation((sql: string, params?: unknown[]) => {
    if (sql.includes('FROM rbac_roles WHERE LOWER(name)')) {
      const name = (
        typeof params?.[0] === 'string' ? params[0] : ''
      ).toLowerCase();
      return Promise.resolve({
        rows: name === 'admin' ? [{name: 'ADMIN', is_system_role: true}] : [],
      });
    }
    if (sql.includes('FROM rbac_roles ORDER BY')) {
      return Promise.resolve({rows: [{name: 'ADMIN', is_system_role: true}]});
    }
    if (
      sql.includes('FROM portal_module_configs') &&
      sql.includes('WHERE portal_type = $1')
    ) {
      const portal = String(params?.[0]);
      const mandatory =
        portal === 'PATIENT'
          ? [
              'DASHBOARD',
              'DOCTORS',
              'AVAILABILITY',
              'APPOINTMENTS',
              'PRESCRIPTIONS',
              'MEDICAL_RECORDS',
            ]
          : [];
      return Promise.resolve({
        rows: mandatory.map(module_slug => ({
          portal_type: portal,
          module_slug,
          is_mandatory: true,
          is_enabled: true,
        })),
      });
    }
    return Promise.resolve({rows: []});
  });
}

const app = express();
app.use(express.json());
// Signed in on every router, as a valid token would be: some staff routes (the patient
// list) have no requireAuth and leave sign-in to their permission guard.
app.use((req: Request, _res: Response, next: NextFunction) => {
  req.user = {...USERS[(req.header('x-as') ?? 'alice') as keyof typeof USERS]};
  next();
});
app.use('/patient-portal', patientPortalRouter);
app.use('/chat', chatRouter);
app.use('/prescriptions', prescriptionsRouter);
app.use('/medical-records', medicalRecordsRouter);
app.use('/patients', patientsRouter);
app.use(
  (
    err: {statusCode?: number; status?: number; message: string},
    _req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    res.status(err.statusCode ?? err.status ?? 500).json({error: err.message});
  },
);

const as = (who: keyof typeof USERS) => ({'x-as': who});
const DOCTOR = '6f9619ff-8b86-4d01-b42d-00cf4fc964ff';

beforeEach(() => {
  vi.clearAllMocks();
  postMigrationDatabase();
  // patients rows: a record belongs to an account when it is one of OWN_IDS.
  db.client.query.mockImplementation((sql: string, params?: unknown[]) => {
    const [patientId, accountId] = (params ?? []) as string[];
    const owns =
      /FROM patients\s+WHERE \(id::text = \$1/.test(sql) &&
      Boolean(OWN_IDS[String(accountId)]?.includes(String(patientId)));
    return Promise.resolve({rows: owns ? [{'?column?': 1}] : []});
  });
  vi.mocked(patientPortalService.getMyMedicalRecordFile).mockImplementation(
    () =>
      Promise.resolve({
        stream: Readable.from(['x']),
        mimeType: 'text/plain',
        fileName: 'x.txt',
      } as never),
  );
});

describe('supported patient routes stay open to patients after the PATIENT role is removed', () => {
  const patientPortal: [string, string, object?][] = [
    ['get', '/patient-portal/me'],
    ['get', '/patient-portal/profile'],
    ['get', '/patient-portal/doctors'],
    ['get', `/patient-portal/doctors/${DOCTOR}`],
    ['get', `/patient-portal/doctors/${DOCTOR}/slots`],
    ['get', '/patient-portal/appointments'],
    [
      'post',
      '/patient-portal/appointments',
      {doctorId: DOCTOR, slotId: 'slot-1', purpose: 'Check-up'},
    ],
    ['post', '/patient-portal/appointments/appt-1/cancel', {}],
    [
      'post',
      '/patient-portal/appointments/appt-1/reschedule',
      {newSlotId: 'slot-2'},
    ],
    [
      'patch',
      '/patient-portal/appointments/appt-1/reschedule',
      {newSlotId: 'slot-2'},
    ],
    ['get', '/patient-portal/prescriptions'],
    ['get', '/patient-portal/prescriptions/rx-1'],
    ['get', '/patient-portal/medical-records'],
    ['get', '/patient-portal/medical-records/rec-1/file'],
    ['get', '/prescriptions'],
    ['get', '/prescriptions/history'],
  ];
  it.each(patientPortal)('%s %s', async (method, path, body) => {
    const call = (
      request(app) as unknown as Record<string, (p: string) => request.Test>
    )[method]!(path).set(as('alice'));
    const res = body ? await call.send(body) : await call;
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
  });

  const chat: [string, string][] = [
    ['get', '/chat/doctors'],
    ['get', '/chat/my-doctors'],
    ['get', '/chat/recipients'],
    ['get', '/chat/conversations'],
    ['post', '/chat/conversations'],
    ['get', '/chat/conversations/c-1/messages'],
    ['get', '/chat/conversations/c-1/search'],
    ['get', '/chat/conversations/c-1/messages/m-1/attachment'],
    ['post', '/chat/conversations/c-1/read'],
    ['delete', '/chat/conversations/c-1/messages/m-1'],
  ];
  it.each(chat)('%s %s', async (method, path) => {
    const res = await (
      request(app) as unknown as Record<string, (p: string) => request.Test>
    )[method]!(path).set(as('alice'));
    expect(res.status).toBe(200);
  });
});

describe('staff routes refuse patients, though the Patient package holds the same module', () => {
  // The Patient package grants MEDICAL_RECORDS read and APPOINTMENTS read: on their own
  // they would open the records register and the patient list (APPOINTMENTS is an
  // alternate there) to every patient.
  it.each([
    '/medical-records',
    '/medical-records/rec-1',
    '/medical-records/patients/bob-patient/dossier',
    '/patients',
    '/patients/bob-patient',
    '/patients/bob-patient/medical-histories',
    '/patients/bob-patient/previous-visits',
  ])('GET %s', async path => {
    const res = await request(app).get(path).set(as('alice'));
    expect(res.status).toBe(403);
  });

  it('a patient login fails every staff guard, and passes the patient one with the same grant', async () => {
    const run = (
      mw: ReturnType<typeof requirePermission>,
      user: (typeof USERS)[keyof typeof USERS],
    ) =>
      new Promise<unknown>(resolve => {
        mw(
          {user: {...user}, headers: {}} as unknown as Request,
          {} as Response,
          (err?: unknown) => resolve(err),
        );
      });
    expect(
      await run(requirePermission('MEDICAL_RECORDS', 'read'), USERS.alice),
    ).toMatchObject({
      message: 'This feature is for staff accounts only.',
    });
    expect(
      await run(requireAnyPermission([['APPOINTMENTS', 'read']]), USERS.alice),
    ).toMatchObject({statusCode: 403});
    expect(
      await run(
        requirePermissionOrPatient('MEDICAL_RECORDS', 'read'),
        USERS.alice,
      ),
    ).toBeUndefined();
    // Staff keep their access through the same guards.
    expect(
      await run(requirePermission('MEDICAL_RECORDS', 'read'), USERS.admin),
    ).toBeUndefined();
    // And the package still decides for patients: no grant, no entry.
    expect(
      await run(requirePermissionOrPatient('ORDERS', 'read'), USERS.alice),
    ).toMatchObject({statusCode: 403});
  });
});

describe('each patient route takes the patient from the session, never from the request', () => {
  it('patient portal: services get the signed-in account, whatever ids were sent', async () => {
    await request(app)
      .get('/patient-portal/appointments?patientId=bob-patient')
      .set(as('alice'));
    expect(patientPortalService.getMyAppointments).toHaveBeenCalledWith(
      'alice-account',
      'upcoming',
    );

    await request(app)
      .post('/patient-portal/appointments')
      .set(as('alice'))
      .send({
        doctorId: DOCTOR,
        slotId: 'slot-1',
        purpose: 'Check-up',
        patientId: 'bob-patient',
      });
    expect(patientPortalService.bookAppointment).toHaveBeenCalledWith(
      'alice-account',
      expect.not.objectContaining({patientId: expect.anything()}),
    );

    await request(app)
      .post('/patient-portal/appointments/bob-appt/cancel')
      .set(as('alice'))
      .send({});
    expect(
      vi.mocked(patientPortalService.cancelAppointment).mock.calls[0]?.[1],
    ).toBe('alice-account');

    await request(app)
      .get('/patient-portal/prescriptions/bob-rx')
      .set(as('alice'));
    expect(patientPortalService.getMyPrescriptionById).toHaveBeenCalledWith(
      'alice-account',
      'bob-rx',
    );

    await request(app)
      .get('/patient-portal/medical-records/bob-rec/file')
      .set(as('alice'));
    expect(patientPortalService.getMyMedicalRecordFile).toHaveBeenCalledWith(
      'alice-account',
      'bob-rec',
    );
  });

  it('prescription lists: a patient_id or user_id sent by a patient is ignored', async () => {
    for (const path of [
      '/prescriptions?patient_id=bob-patient&user_id=bob-account',
      '/prescriptions/history?patient_id=bob-patient&user_id=bob-account',
    ]) {
      vi.mocked(prescriptionsService.getPrescriptions).mockClear();
      expect((await request(app).get(path).set(as('alice'))).status).toBe(200);
      const filters = vi.mocked(prescriptionsService.getPrescriptions).mock
        .calls[0]![0]!;
      expect(filters.patient_ids).toEqual(OWN_IDS['alice-account']);
      expect(filters.patient_id).toBeUndefined();
      expect(filters.user_id).toBeUndefined();
    }
  });

  it("prescriptions by patient: another patient's id is refused, an own id is allowed", async () => {
    const other = await request(app)
      .get('/prescriptions/patient/bob-patient')
      .set(as('alice'));
    expect(other.status).toBe(403);
    expect(prescriptionsService.getPrescriptions).not.toHaveBeenCalled();

    const own = await request(app)
      .get('/prescriptions/patient/alice-patient')
      .set(as('alice'));
    expect(own.status).toBe(200);
    expect(prescriptionsService.getPrescriptions).toHaveBeenCalledWith({
      patient_ids: ['alice-patient'],
    });
  });

  it("prescriptions by appointment: limited to the patient's own records", async () => {
    expect(
      (
        await request(app)
          .get('/prescriptions/appointment/bob-appt')
          .set(as('alice'))
      ).status,
    ).toBe(200);
    expect(prescriptionsService.getPrescriptions).toHaveBeenCalledWith({
      appointment_id: 'bob-appt',
      patient_ids: OWN_IDS['alice-account'],
    });
  });

  it('staff still filter prescriptions by any patient', async () => {
    expect(
      (
        await request(app)
          .get('/prescriptions/patient/bob-patient')
          .set(as('admin'))
      ).status,
    ).toBe(200);
    expect(prescriptionsService.getPrescriptions).toHaveBeenCalledWith({
      patient_id: 'bob-patient',
    });
  });

  it('an appointment with no patient is nobody’s: not listed, viewed or changed by a patient', async () => {
    await appointmentsRepo.getAppointmentsByPatient(
      'alice-account',
      'upcoming',
    );
    await appointmentsRepo.getAppointmentById('appt-1', 'alice-account', false);
    const sql = db.query.mock.calls.map(c => String(c[0]));
    expect(sql.length).toBeGreaterThanOrEqual(2);
    for (const q of sql) expect(q).not.toMatch(/patient_id IS NULL/i);
  });
});

describe('one prescription (detail, medicines, PDF, HTML, render): only its own patient or staff', () => {
  const paths = (rx: string) =>
    [
      ['GET', `/prescriptions/${rx}`],
      ['GET', `/prescriptions/${rx}/medicines`],
      ['GET', `/prescriptions/${rx}/pdf`],
      ['GET', `/prescriptions/${rx}/html`],
      ['POST', '/prescriptions/render-pdf'],
    ] as const;
  const call = (
    method: 'GET' | 'POST',
    path: string,
    rx: string,
    who: keyof typeof USERS,
  ) =>
    method === 'GET'
      ? request(app).get(path).set(as(who))
      : request(app).post(path).set(as(who)).send({prescriptionId: rx});

  it.each(['alice', 'carol'] as const)(
    "%s (a patient account) is refused another patient's prescription on every path",
    async who => {
      for (const [method, path] of paths('bob-rx')) {
        const res = await call(method, path, 'bob-rx', who);
        expect({path, status: res.status}).toEqual({path, status: 403});
      }
      expect(
        prescriptionsService.generatePrescriptionPdf,
      ).not.toHaveBeenCalled();
      expect(
        prescriptionsService.generatePrescriptionHtml,
      ).not.toHaveBeenCalled();
      expect(
        prescriptionsService.getMedicinesByPrescriptionId,
      ).not.toHaveBeenCalled();
    },
  );

  it('a patient account with a staff role still opens its own prescription on every path', async () => {
    for (const [method, path] of paths('carol-rx')) {
      const res = await call(method, path, 'carol-rx', 'carol');
      expect({path, status: res.status}).toEqual({path, status: 200});
    }
  });

  it('staff open any patient’s prescription on every path', async () => {
    for (const [method, path] of paths('bob-rx')) {
      const res = await call(method, path, 'bob-rx', 'admin');
      expect({path, status: res.status}).toEqual({path, status: 200});
    }
  });

  it("a patient account with a staff role cannot export another patient's dossier", async () => {
    const res = await request(app)
      .post('/prescriptions/render-pdf')
      .set(as('carol'))
      .send({patientId: 'bob-patient'});
    expect(res.status).toBe(403);
  });

  it('a patient account with a staff role is still scoped on prescription lists', async () => {
    const other = await request(app)
      .get('/prescriptions/patient/bob-patient')
      .set(as('carol'));
    expect(other.status).toBe(403);
    expect(
      (
        await request(app)
          .get('/prescriptions?patient_id=bob-patient')
          .set(as('carol'))
      ).status,
    ).toBe(200);
    expect(
      vi.mocked(prescriptionsService.getPrescriptions).mock.calls.at(-1)![0],
    ).toMatchObject({
      patient_ids: OWN_IDS['carol-account'],
      patient_id: undefined,
    });
  });
});
