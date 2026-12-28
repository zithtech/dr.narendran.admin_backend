import {beforeEach, describe, expect, it, vi} from 'vitest';

const {state, query, uploadDocument} = vi.hoisted(() => {
  const state = {owner: {} as Record<string, unknown>};
  const query = vi.fn((sql: string) => {
    if (sql.includes('AS is_own')) return Promise.resolve({rows: [state.owner]});
    if (sql.includes('INSERT INTO lab_test_reports')) {
      return Promise.resolve({rows: [{id: 'report-1', uploaded_by: 'LAB'}]});
    }
    return Promise.resolve({
      rows: sql.includes('FROM patients') ? [{id: 'patient-1'}] : [],
    });
  });
  const uploadDocument = vi.fn((key: string) =>
    Promise.resolve({key, fileUrl: `https://files.example/${key}`}),
  );
  return {state, query, uploadDocument};
});

vi.mock('@/db/pool.js', () => ({
  pool: {query, connect: () => Promise.resolve({query, release: vi.fn()})},
}));
vi.mock('@/modules/medical_records/medicalRecords.service.js', () => ({
  uploadDocumentToS3: uploadDocument,
}));
vi.mock('@/modules/notifications/labReportNotifications.js', () => ({
  notifyLabReportUploaded: vi.fn(),
}));

import {labPortalService} from '@/modules/lab_portal/lab_portal.service.js';

const upload = () =>
  labPortalService.uploadLabReport({
    labUserId: 'lab-user',
    patientId: 'patient-1',
    prescriptionLabTestId: 'test-1',
    testName: 'Blood count',
    file: {
      mimetype: 'application/pdf',
      size: 10,
      originalname: 'r.pdf',
      buffer: Buffer.from('x'),
    } as Express.Multer.File,
  });
const saved = () =>
  query.mock.calls.some(([sql]) => sql.includes('INSERT INTO lab_test_reports'));

describe('A lab report is filed only under the patient of its test', () => {
  beforeEach(() => vi.clearAllMocks());

  const mine = {is_own: true, has_patient: true, booked_mobile: null, patient_mobile: null};

  it.each([
    ['the test names this patient', mine],
    [
      'a phone booking with no patient has this patient’s number',
      {is_own: false, has_patient: false, booked_mobile: '9876543210', patient_mobile: '9876543210'},
    ],
    [
      'nothing says whose test it is',
      {is_own: false, has_patient: false, booked_mobile: null, patient_mobile: '9876543210'},
    ],
  ])('saves it when %s', async (_name, owner) => {
    state.owner = {test_name: 'Blood count', ...owner};
    await upload();
    expect(saved()).toBe(true);
  });

  it.each([
    [
      'the test names another patient, even one with the same phone',
      {is_own: false, has_patient: true, booked_mobile: '9876543210', patient_mobile: '9876543210'},
    ],
    [
      'the phone booking has another number',
      {is_own: false, has_patient: false, booked_mobile: '9000000000', patient_mobile: '9876543210'},
    ],
  ])('refuses it, before storing the file, when %s', async (_name, owner) => {
    state.owner = {test_name: 'Blood count', ...owner};
    await expect(upload()).rejects.toThrow('prescribed for another patient');
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(saved()).toBe(false);
  });
});
