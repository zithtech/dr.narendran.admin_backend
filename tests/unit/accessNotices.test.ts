import { afterEach, describe, expect, it, vi } from 'vitest';

import { invalidateEffectiveAccessCache } from '@/modules/rbac/rbac.service.js';
import { notifyAccountChange } from '@/modules/users/accountChanges.js';
import { ACCESS_CHANGED_EVENT, startAccessNotices } from '@/socket/accessNotices.js';

function fakeIo() {
  const toAll = vi.fn();
  const toRoom = vi.fn();
  const io = {
    emit: toAll,
    to: vi.fn((room: string) => ({ emit: (...args: unknown[]) => toRoom(room, ...args) })),
  };
  return { io: io as never, toAll, toRoom };
}

describe('access change notices to open browser sessions', () => {
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  it('tells every session once when roles change, here or in another process', async () => {
    vi.useFakeTimers();
    const { io, toAll } = fakeIo();
    stop = startAccessNotices(io);

    // One role save clears the cache more than once.
    invalidateEffectiveAccessCache();
    invalidateEffectiveAccessCache();
    await vi.advanceTimersByTimeAsync(300);
    expect(toAll).toHaveBeenCalledTimes(1);
    expect(toAll).toHaveBeenCalledWith(ACCESS_CHANGED_EVENT, { scope: 'roles' });

    invalidateEffectiveAccessCache('remote');
    await vi.advanceTimersByTimeAsync(300);
    expect(toAll).toHaveBeenCalledTimes(2);
  });

  it("tells only that account's sessions when one account changes", () => {
    const { io, toAll, toRoom } = fakeIo();
    stop = startAccessNotices(io);
    notifyAccountChange('acc-1');
    expect(toRoom).toHaveBeenCalledWith('user_acc-1', ACCESS_CHANGED_EVENT, { scope: 'account' });
    expect(toAll).not.toHaveBeenCalled();
  });

  it('sends nothing once stopped', async () => {
    vi.useFakeTimers();
    const { io, toAll, toRoom } = fakeIo();
    startAccessNotices(io)();
    invalidateEffectiveAccessCache();
    notifyAccountChange('acc-1');
    await vi.advanceTimersByTimeAsync(300);
    expect(toAll).not.toHaveBeenCalled();
    expect(toRoom).not.toHaveBeenCalled();
  });
});
