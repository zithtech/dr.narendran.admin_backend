import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockVerifyAccessToken,
  mockFindAuthContextById,
  mockHasPermission,
  mockPoolQuery,
  mockPoolConnect,
  mockUpdateOrderStatus,
  mockSendOrderNotification,
} = vi.hoisted(() => ({
  mockVerifyAccessToken: vi.fn(),
  mockFindAuthContextById: vi.fn(),
  mockHasPermission: vi.fn(),
  mockPoolQuery: vi.fn(),
  mockPoolConnect: vi.fn(),
  mockUpdateOrderStatus: vi.fn(),
  mockSendOrderNotification: vi.fn(),
}));

vi.mock('@/modules/auth/tokens.js', () => ({
  verifyAccessToken: mockVerifyAccessToken,
}));

vi.mock('@/modules/users/users.repository.js', () => ({
  findAuthContextById: mockFindAuthContextById,
}));

vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: {
    hasPermission: mockHasPermission,
  },
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: mockPoolQuery,
    connect: mockPoolConnect,
  },
}));

vi.mock('@/modules/orders/orders.service.js', () => ({
  ordersService: {
    updateOrderStatus: mockUpdateOrderStatus,
  },
}));

vi.mock('@/modules/orders/orderNotification.service.js', () => ({
  orderNotificationService: {
    sendOrderNotification: mockSendOrderNotification,
  },
}));

import { errorHandler } from '@/http/middleware/errorHandler.js';
import { pharmacyRouter } from '@/modules/pharmacy/pharmacy.routes.js';
import { pharmacyService } from '@/modules/pharmacy/pharmacy.service.js';

async function dispatchPharmacyRouter(
  method: string,
  url: string,
  options: { headers?: Record<string, string>; body?: Record<string, unknown> } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url, 'http://localhost');
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((v, k) => {
      query[k] = v;
    });

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers || {})) {
      headers[k.toLowerCase()] = v;
    }

    const req = {
      method,
      url,
      originalUrl: url,
      path: parsed.pathname,
      headers,
      query,
      params: {},
      body: options.body || {},
    } as unknown as Request;

    let settled = false;
    const finish = (statusCode: number, body: unknown) => {
      if (!settled) {
        settled = true;
        resolve({ status: statusCode, body });
      }
    };

    const resObj = {
      statusCode: 200,
      headersSent: false,
      setHeader() {
        return resObj;
      },
      status(code: number) {
        resObj.statusCode = code;
        return resObj;
      },
      json(payload: unknown) {
        resObj.headersSent = true;
        finish(resObj.statusCode, payload);
        return resObj;
      },
      send(payload: unknown) {
        resObj.headersSent = true;
        finish(resObj.statusCode, payload);
        return resObj;
      },
    };
    const res = resObj as unknown as Response;

    const next: NextFunction = (err?: unknown) => {
      if (err) {
        errorHandler(err, req, res, () => {
          reject(err);
        });
        return;
      }
      if (!res.headersSent) {
        finish(404, { error: 'Not Found' });
      }
    };

    pharmacyRouter(req, res, next);
  });
}

describe('Pharmacy routes authentication and authorization', () => {
  const PATIENT_A_ID = '11111111-1111-4111-8111-111111111111';
  const PATIENT_B_ID = '22222222-2222-4222-8222-222222222222';
  const DOCTOR_ID = '33333333-3333-4333-8333-333333333333';
  const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
  const ORDER_ID = '55555555-5555-4555-8555-555555555555';
  const RX_ID = '66666666-6666-4666-8666-666666666666';

  let mockClientQuery: ReturnType<typeof vi.fn>;
  let mockClientRelease: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClientQuery = vi.fn().mockResolvedValue({ rows: [] });
    mockClientRelease = vi.fn();
    mockPoolConnect.mockResolvedValue({
      query: mockClientQuery,
      release: mockClientRelease,
    });
    mockPoolQuery.mockResolvedValue({ rows: [] });

    mockVerifyAccessToken.mockImplementation((token: string) => {
      if (token === 'patient-a-token') return { sub: PATIENT_A_ID, tokenVersion: 1 };
      if (token === 'doctor-token') return { sub: DOCTOR_ID, tokenVersion: 1 };
      if (token === 'admin-token') return { sub: ADMIN_ID, tokenVersion: 1 };
      throw new Error('Invalid token');
    });

    mockFindAuthContextById.mockImplementation(async (id: string) => {
      if (id === PATIENT_A_ID) {
        return { id: PATIENT_A_ID, email: 'a@example.com', role: 'patient', rbacRole: 'PATIENT', tokenVersion: 1 };
      }
      if (id === DOCTOR_ID) {
        return { id: DOCTOR_ID, email: 'doc@example.com', role: 'doctor', rbacRole: 'DOCTOR', tokenVersion: 1 };
      }
      if (id === ADMIN_ID) {
        return { id: ADMIN_ID, email: 'admin@example.com', role: 'admin', rbacRole: 'ADMIN', tokenVersion: 1 };
      }
      return null;
    });
  });

  it('returns 401 when calling any pharmacy endpoint without authentication', async () => {
    const r1 = await dispatchPharmacyRouter('GET', '/orders/my-orders?patient_id=' + PATIENT_B_ID);
    const r2 = await dispatchPharmacyRouter('GET', '/orders?patient_id=' + PATIENT_B_ID);
    const r3 = await dispatchPharmacyRouter('POST', '/orders', {
      body: { prescription_id: RX_ID, items: [{ medicine_name: 'Med', quantity: 1 }] },
    });
    const r4 = await dispatchPharmacyRouter('GET', `/orders/${ORDER_ID}`);
    const r5 = await dispatchPharmacyRouter('PATCH', `/orders/${ORDER_ID}/status`, {
      body: { status: 'delivered' },
    });

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r3.status).toBe(401);
    expect(r4.status).toBe(401);
    expect(r5.status).toBe(401);
  });

  it('ignores ?patient_id and ?user_id query params and scopes order listing strictly to req.user.id', async () => {
    mockClientQuery
      .mockResolvedValueOnce({ rows: [{ id: 'pat-a-row', user_account_id: PATIENT_A_ID, user_id: null }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await dispatchPharmacyRouter(
      'GET',
      `/orders/my-orders?patient_id=${PATIENT_B_ID}&user_id=${PATIENT_B_ID}`,
      { headers: { authorization: 'Bearer patient-a-token' } },
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, orders: [] });
    expect(mockClientQuery.mock.calls[0]?.[1]).toEqual([PATIENT_A_ID]);
    expect(mockClientQuery.mock.calls[1]?.[1]).toEqual(['pat-a-row', PATIENT_A_ID]);
  });

  it('ignores spoofed patient_id/user_id in createOrder body and binds order strictly to req.user.id', async () => {
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM patients')) {
        return { rows: [{ id: 'pat-a-uuid', address: 'Patient A Address' }] };
      }
      if (sql.includes('SELECT id FROM patients WHERE id = $1')) {
        return { rows: [{ id: 'pat-a-uuid' }] };
      }
      if (sql.includes('SELECT id FROM prescriptions WHERE id = $1')) {
        return { rows: [{ id: RX_ID }] };
      }
      if (sql.includes('INSERT INTO pharmacy_orders')) {
        return { rows: [{ id: ORDER_ID, user_id: PATIENT_A_ID, status: 'placed' }] };
      }
      return { rows: [] };
    });

    const res = await dispatchPharmacyRouter('POST', '/orders', {
      headers: { authorization: 'Bearer patient-a-token' },
      body: {
        user_id: PATIENT_B_ID,
        patient_id: PATIENT_B_ID,
        prescription_id: RX_ID,
        items: [{ medicine_name: 'Amoxicillin', quantity: 2 }],
      },
    });

    expect(res.status).toBe(201);
    const patientLookupCall = mockClientQuery.mock.calls.find(([sql]) => String(sql).includes('FROM patients'));
    expect(patientLookupCall?.[1]).toEqual([PATIENT_A_ID]);
    const insertOrderCall = mockClientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO pharmacy_orders'),
    );
    expect(insertOrderCall?.[1]?.[2]).toBe(PATIENT_A_ID);
  });

  it('rejects direct service createOrder calls without a user_id/patient_id instead of falling back to a default user', async () => {
    await expect(
      pharmacyService.createOrder({
        prescription_id: RX_ID,
        items: [{ medicine_name: 'Amoxicillin', quantity: 1 }],
      }),
    ).rejects.toThrow(/Authenticated user is required/i);
  });

  it('returns 403 when Patient A tries to view Patient B order by ID, and 200 for their own order', async () => {
    mockClientQuery
      .mockResolvedValueOnce({ rows: [{ id: ORDER_ID, user_id: PATIENT_B_ID, patient_id: 'pat-b-row' }] })
      .mockResolvedValueOnce({ rows: [] });
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });

    const denied = await dispatchPharmacyRouter('GET', `/orders/${ORDER_ID}`, {
      headers: { authorization: 'Bearer patient-a-token' },
    });
    expect(denied.status).toBe(403);

    mockClientQuery
      .mockResolvedValueOnce({ rows: [{ id: ORDER_ID, user_id: PATIENT_A_ID, patient_id: 'pat-a-row' }] })
      .mockResolvedValueOnce({ rows: [] });

    const allowed = await dispatchPharmacyRouter('GET', `/orders/${ORDER_ID}`, {
      headers: { authorization: 'Bearer patient-a-token' },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.id).toBe(ORDER_ID);
  });

  it('enforces role/permission checks on PATCH /orders/:id/status', async () => {
    mockHasPermission.mockResolvedValueOnce(false);
    const patientAttempt = await dispatchPharmacyRouter('PATCH', `/orders/${ORDER_ID}/status`, {
      headers: { authorization: 'Bearer patient-a-token' },
      body: { status: 'delivered' },
    });
    expect(patientAttempt.status).toBe(403);
    expect(mockUpdateOrderStatus).not.toHaveBeenCalled();

    // Even if RBAC somehow returned true for a patient, explicit role guard still blocks
    mockHasPermission.mockResolvedValueOnce(true);
    const patientDefenseAttempt = await dispatchPharmacyRouter('PATCH', `/orders/${ORDER_ID}/status`, {
      headers: { authorization: 'Bearer patient-a-token' },
      body: { status: 'delivered' },
    });
    expect(patientDefenseAttempt.status).toBe(403);
    expect(mockUpdateOrderStatus).not.toHaveBeenCalled();

    mockHasPermission.mockResolvedValueOnce(false);
    const unauthorizedStaff = await dispatchPharmacyRouter('PATCH', `/orders/${ORDER_ID}/status`, {
      headers: { authorization: 'Bearer doctor-token' },
      body: { status: 'delivered' },
    });
    expect(unauthorizedStaff.status).toBe(403);
    expect(mockUpdateOrderStatus).not.toHaveBeenCalled();

    mockHasPermission.mockResolvedValueOnce(true);
    mockUpdateOrderStatus.mockResolvedValueOnce({ id: ORDER_ID, status: 'delivered' });
    const adminAttempt = await dispatchPharmacyRouter('PATCH', `/orders/${ORDER_ID}/status`, {
      headers: { authorization: 'Bearer admin-token' },
      body: { status: 'delivered', note: 'Dispatched' },
    });
    expect(adminAttempt.status).toBe(200);
    expect(mockUpdateOrderStatus).toHaveBeenCalledWith(
      ORDER_ID,
      'delivered',
      {
        cancellation_reason: undefined,
        reason: undefined,
        note: 'Dispatched',
        notes: undefined,
      },
      expect.objectContaining({ id: ADMIN_ID, role: 'admin' }),
    );
  });
});

