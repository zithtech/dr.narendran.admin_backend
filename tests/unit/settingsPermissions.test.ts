import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ allowed: new Set<string>() }));

vi.mock('@/db/pool.js', () => ({ pool: { query: vi.fn(), connect: vi.fn() } }));
vi.mock('@/http/middleware/authenticate.js', () => ({
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'user-1', email: 'user@example.test', role: 'doctor', rbacRole: 'Receptionist' };
    next();
  },
}));
vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: {
    hasPermission: vi.fn((_role: string, module: string, action: string) => Promise.resolve(state.allowed.has(`${module}:${action}`))),
  },
}));
vi.mock('@/modules/settings/settings.service.js', () => ({
  settingsService: {
    getSettings: vi.fn(() => Promise.resolve({ firstName: 'Hospital' })),
    updateProfile: vi.fn(() => Promise.resolve({ ok: true })),
    uploadLogo: vi.fn(() => Promise.resolve({ logoUrl: 'https://example.test/logo.png' })),
    deleteLogo: vi.fn(() => Promise.resolve({ logoUrl: '' })),
  },
}));

import { settingsRouter } from '@/modules/settings/settings.routes.js';
import { settingsService } from '@/modules/settings/settings.service.js';

const app = express();
app.use(express.json());
app.use('/settings', settingsRouter);
app.use((err: { statusCode?: number; status?: number; message: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? err.status ?? 500).json({ error: err.message });
});

const upload = () => request(app).post('/settings/logo').attach('logo', Buffer.from('png'), { filename: 'logo.png', contentType: 'image/png' });
const save = () => request(app).put('/settings/profile').send({ firstName: 'A', lastName: 'B', logoUrl: 'https://example.test/x.png' });
const remove = () => request(app).delete('/settings/logo');

describe('Settings write permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.allowed = new Set();
  });

  it('a read-only user can read settings but not change the logo or the name', async () => {
    state.allowed = new Set(['SETTINGS:read']);
    expect((await request(app).get('/settings')).status).toBe(200);
    for (const call of [upload, save, remove]) expect((await call()).status).toBe(403);
    expect(settingsService.uploadLogo).not.toHaveBeenCalled();
    expect(settingsService.updateProfile).not.toHaveBeenCalled();
    expect(settingsService.deleteLogo).not.toHaveBeenCalled();
  });

  it('update allows saving and uploading, delete allows removing the logo', async () => {
    state.allowed = new Set(['SETTINGS:update']);
    expect((await upload()).status).toBe(200);
    expect((await save()).status).toBe(200);
    expect((await remove()).status).toBe(403);
    state.allowed = new Set(['SETTINGS:delete']);
    expect((await remove()).status).toBe(200);
    expect((await upload()).status).toBe(403);
  });
});
