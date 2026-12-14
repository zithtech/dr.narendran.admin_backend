import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/db/query.js', () => ({ query: vi.fn(), queryOne: vi.fn() }));

import { query, queryOne } from '@/db/query.js';
import { notificationPreferences } from '@/modules/notifications/notification.preferences.js';

const USER = '44444444-4444-4444-4444-444444444444';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('notificationPreferences.update', () => {
  it('merges in one upsert against the stored row, without reading it first', async () => {
    vi.mocked(queryOne).mockResolvedValue({ disabled_categories: ['chat', 'reminders'] });

    const result = await notificationPreferences.update(USER, { chat: false, records: true });

    // A read-then-write is what lost concurrent toggles: there must be no
    // separate SELECT, only the atomic upsert.
    expect(queryOne).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
    const [sql, params] = vi.mocked(queryOne).mock.calls[0]!;
    expect(sql).toMatch(/ON CONFLICT \(user_id\) DO UPDATE/);
    expect(sql).toMatch(/notification_preferences\.disabled_categories/);
    expect(sql).toMatch(/RETURNING disabled_categories/);
    expect(params).toEqual([USER, ['chat'], ['records']]);

    // The response reflects the merged row the database returned.
    expect(result.chat).toBe(false);
    expect(result.reminders).toBe(false);
    expect(result.records).toBe(true);
  });

  it('ignores non-boolean values and the mandatory system category', async () => {
    vi.mocked(queryOne).mockResolvedValue({ disabled_categories: [] });

    const result = await notificationPreferences.update(USER, { system: false, chat: 'no', reminders: undefined });

    expect(vi.mocked(queryOne).mock.calls[0]![1]).toEqual([USER, [], []]);
    expect(result.system).toBe(true);
  });
});
