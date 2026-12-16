import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQuery, mockRelease, mockConnect } = vi.hoisted(() => {
  const mockQuery = vi.fn();
  const mockRelease = vi.fn();
  const mockConnect = vi.fn(async () => ({
    query: mockQuery,
    release: mockRelease,
  }));
  return { mockQuery, mockRelease, mockConnect };
});

vi.mock('@/db/pool.js', () => ({
  pool: {
    connect: mockConnect,
    query: mockQuery,
  },
}));

vi.mock('@/modules/s3/s3.service.js', () => ({
  s3Service: {
    getBucketName: () => 'test-bucket',
    getReadUrl: vi.fn(async (key: string) => `https://signed.example/${key}`),
  },
}));

import { patientsService } from '@/modules/patients/patients.service.js';

describe('PatientsService.getPatientById', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves a patient whether queried by patients.id, user_account_id, or user_id', async () => {
    const patientRow = {
      id: 'pat-row-1',
      patient_code: 'PAT000023',
      patient_id: 'PAT000023',
      user_account_id: '5dbecaab-6b4f-4500-0000-000000000001',
      name: 'Priyadharshini Mohan',
      profile_image_url: null,
    };

    // Patient columns come from migrations now: the lookup is the only query.
    mockQuery.mockResolvedValueOnce({ rows: [patientRow] });

    const result = await patientsService.getPatientById('5dbecaab-6b4f-4500-0000-000000000001');

    expect(result).toEqual(patientRow);
    const selectCall = mockQuery.mock.calls.find(
      ([sql]) => typeof sql === 'string' && sql.includes('FROM patients p') && sql.includes('p.user_account_id'),
    );
    expect(selectCall).toBeDefined();
    expect(selectCall?.[0]).toContain('p.id::text = $1 OR p.user_account_id::text = $1 OR p.user_id::text = $1');
    expect(selectCall?.[0]).toContain('ORDER BY (p.id::text = $1) DESC');
    expect(selectCall?.[1]).toEqual(['5dbecaab-6b4f-4500-0000-000000000001']);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('returns null when no matching patient row exists', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await patientsService.getPatientById('missing-id');
    expect(result).toBeNull();
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });
});

