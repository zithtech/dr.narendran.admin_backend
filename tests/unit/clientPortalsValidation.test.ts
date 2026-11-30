import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ConflictError, NotFoundError } from '../../src/http/errors.js';
import { clientPortalsService } from '../../src/modules/client_portals/client_portals.service.js';
import { pool } from '../../src/db/pool.js';

vi.mock('../../src/db/pool.js', () => ({
  pool: {
    connect: vi.fn(),
  },
}));

describe('clientPortalsService duplicate email and validation', () => {
  let mockClient: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClient = {
      query: vi.fn(),
      release: vi.fn(),
    };
    (pool.connect as any).mockResolvedValue(mockClient);
  });

  describe('create', () => {
    it('throws ConflictError if an account with the same email already exists (case-insensitive)', async () => {
      // Simulate existing user found in pre-check query
      mockClient.query.mockResolvedValueOnce({
        rows: [{ id: 'existing-id-123' }],
      });

      await expect(
        clientPortalsService.create({
          username: 'TEST@example.com ',
          role: 'LAB_TECHNICIAN',
          status: 'ACTIVE',
        })
      ).rejects.toThrow(ConflictError);

      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT id FROM admin_users WHERE LOWER(TRIM(username)) = $1'),
        ['test@example.com']
      );
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('throws ConflictError if a 23505 duplicate key error occurs on INSERT', async () => {
      // Pre-check passes (race condition simulation)
      mockClient.query.mockResolvedValueOnce({ rows: [] });

      // Insert query throws 23505
      const pgErr: any = new Error('duplicate key value violates unique constraint "admin_users_username_key"');
      pgErr.code = '23505';
      pgErr.constraint = 'admin_users_username_key';
      mockClient.query.mockRejectedValueOnce(pgErr);

      await expect(
        clientPortalsService.create({
          username: 'test@example.com',
          role: 'LAB_TECHNICIAN',
          status: 'ACTIVE',
        })
      ).rejects.toThrow(ConflictError);

      expect(mockClient.release).toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('throws ConflictError if another user already has the updated email', async () => {
      mockClient.query.mockResolvedValueOnce({
        rows: [{ id: 'other-user-999' }],
      });

      await expect(
        clientPortalsService.update('my-user-id', {
          username: 'duplicate@example.com',
          role: 'LAB_TECHNICIAN',
          status: 'ACTIVE',
        })
      ).rejects.toThrow(ConflictError);

      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('SELECT id FROM admin_users WHERE LOWER(TRIM(username)) = $1 AND id != $2'),
        ['duplicate@example.com', 'my-user-id']
      );
      expect(mockClient.release).toHaveBeenCalled();
    });

    it('throws NotFoundError if the user to update does not exist', async () => {
      // Duplicate check passes
      mockClient.query.mockResolvedValueOnce({ rows: [] });
      // Update returns 0 rows
      mockClient.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        clientPortalsService.update('non-existent-id', {
          username: 'unique@example.com',
          role: 'LAB_TECHNICIAN',
          status: 'ACTIVE',
        })
      ).rejects.toThrow(NotFoundError);

      expect(mockClient.release).toHaveBeenCalled();
    });
  });
});

