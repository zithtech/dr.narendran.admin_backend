import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

const state = vi.hoisted(() => ({
  existing: [] as any[],
  inserted: [] as any[],
  cancelled: [] as string[],
  tx: [] as string[],
  deleted: [] as string[],
  ended: [] as any[],
  dependents: { assignments: 0, attendance: 0 },
}));

vi.mock('@/db/pool.js', () => ({
  pool: {
    query: vi.fn(async () => ({ rows: [] })),
    connect: vi.fn(async () => ({
      query: vi.fn(async (sql: string) => {
        state.tx.push(sql);
        return { rows: [] };
      }),
      release: vi.fn(),
    })),
  },
}));

vi.mock('@/modules/shifts/shifts.repository.js', async () => {
  const { DEFAULT_TENANT_ID } = await import('@/modules/attendance/attendance.repository.js');
  const { withTiming } = await import('@/modules/shifts/shifts.resolver.js');
  const shift = (id: string, start: string, end: string, extra: Record<string, unknown> = {}) =>
    withTiming({
      id, tenant_id: DEFAULT_TENANT_ID, hospital_id: null, branch_id: null, branch_name: null, name: id, code: id.toUpperCase(),
      shift_type: 'CUSTOM', description: null, start_time: start, end_time: end, break_minutes: 0, grace_period_minutes: 15,
      applicable_roles: null, department: null, color_code: '#2563eb', is_active: true, ...extra,
    } as any);
  const SHIFTS = [
    shift('morning', '07:00:00', '15:00:00'),
    shift('evening', '15:00:00', '23:00:00'),
    shift('night', '21:30:00', '07:30:00'),
    shift('doctors-only', '09:00:00', '17:00:00', { applicable_roles: ['Doctor'] }),
    shift('branch-two', '09:00:00', '17:00:00', { branch_id: 'b2', branch_name: 'Branch Two' }),
    shift('retired', '09:00:00', '17:00:00', { is_active: false }),
  ];
  const person = (user_id: string, name: string, role: string, user_type: string, extra: Record<string, unknown> = {}) => ({
    user_id, doctor_id: null, staff_id: null, name, role, user_type, department: null, branch_id: 'b1',
    branch_name: 'Branch One', hospital_id: 'h1', status: 'ACTIVE', email: null, ...extra,
  });
  const PEOPLE = [
    person('doc-1', 'Dr. Priyan', 'Doctor', 'DOCTOR'),
    person('doc-2', 'Dr. Kavin', 'Doctor', 'DOCTOR'),
    person('nurse-1', 'Fathima', 'Junior Nurse', 'STAFF'),
    person('nurse-2', 'Subha', 'Senior Nurse', 'STAFF'),
    person('lab-1', 'Feng', 'Lab Technician', 'STAFF'),
    person('left-1', 'Former Staff', 'Receptionist', 'STAFF', { status: 'INACTIVE' }),
  ];
  return {
    // Only this tenant's data is ever returned.
    listShifts: vi.fn(async (tenantId: string) => (tenantId === DEFAULT_TENANT_ID ? SHIFTS : [])),
    getShift: vi.fn(async (tenantId: string, id: string) =>
      tenantId === DEFAULT_TENANT_ID ? SHIFTS.find((s) => s.id === id) ?? null : null),
    listDirectoryUsers: vi.fn(async (tenantId: string) => (tenantId === DEFAULT_TENANT_ID ? PEOPLE : [])),
    listBranches: vi.fn(async () => [{ id: 'b1', name: 'Branch One', hospital_id: 'h1' }]),
    lockActiveAssignments: vi.fn(async (_c: unknown, _t: string, userIds: string[]) =>
      state.existing.filter((e) => userIds.includes(e.user_id))),
    insertAssignments: vi.fn(async (_c: unknown, _t: string, rows: any[]) => {
      state.inserted.push(...rows);
      return rows.length;
    }),
    cancelAssignment: vi.fn(async (_c: unknown, _t: string, id: string) => {
      state.cancelled.push(id);
      return true;
    }),
    getAssignment: vi.fn(async (_t: string, id: string) => state.existing.find((e) => e.id === id) ?? null),
    setAssignmentEnd: vi.fn(async (_c: unknown, _t: string, id: string, effectiveTo: string | null, notes: string | null) => {
      state.ended.push({ id, effectiveTo, notes });
      return true;
    }),
    countShiftDependents: vi.fn(async () => state.dependents),
    deleteShift: vi.fn(async (_t: string, id: string) => {
      state.deleted.push(id);
      return true;
    }),
  };
});

import { ConflictError, ValidationError } from '@/http/errors.js';
import * as service from '@/modules/shifts/shifts.service.js';
import { assignmentInputSchema } from '@/modules/shifts/shifts.schema.js';

/** Requests arrive through the controller's zod parse; mirror that here. */
const assign = (input: z.input<typeof assignmentInputSchema>, actorId: string | null, tenantId?: string) =>
  service.createAssignments(assignmentInputSchema.parse(input), actorId, tenantId);

const existing = (fields: Record<string, unknown>) => ({
  id: `e-${state.existing.length + 1}`, tenant_id: 't', user_id: 'nurse-1', shift_id: 'morning', user_type: 'STAFF',
  user_role: 'Junior Nurse', assignment_type: 'DATE_RANGE', day_of_week: null, specific_date: null,
  effective_from: '2026-12-01', effective_to: '2026-12-31', is_week_off: false, rotation_pattern: null, batch_id: 'old',
  status: 'ACTIVE', approval_status: 'APPROVED', notes: null, assigned_by: null, created_at: '2026-11-01T00:00:00Z',
  ...fields,
});

describe('Changing the end date of an assignment', () => {
  beforeEach(() => {
    state.existing = [];
    state.tx = [];
    state.ended = [];
    // Morning 1-10 December, then Night 15-20 December, for the same nurse.
    state.existing.push(existing({ effective_from: '2026-12-01', effective_to: '2026-12-10' }));
    state.existing.push(existing({ shift_id: 'night', effective_from: '2026-12-15', effective_to: '2026-12-20' }));
  });

  it.each([['2026-12-15'], ['2026-12-31'], [null]])('refuses an extension to %s that reaches the next assignment', async (effectiveTo) => {
    const err = await service.updateAssignment('e-1', { effectiveTo }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toContain('night');
    expect((err as any).details.conflicts).toMatchObject([{ assignment_id: 'e-2' }]);
    expect(state.ended).toEqual([]);
    expect(state.tx).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('allows an extension into free days', async () => {
    await service.updateAssignment('e-1', { effectiveTo: '2026-12-14' });
    expect(state.ended).toEqual([{ id: 'e-1', effectiveTo: '2026-12-14', notes: null }]);
    expect(state.tx).toEqual(['BEGIN', 'COMMIT']);
  });

  it('shortening and note edits never conflict, even when an overlap already exists', async () => {
    state.existing.push(existing({ shift_id: 'evening', effective_from: '2026-12-05', effective_to: '2026-12-08' }));
    await service.updateAssignment('e-1', { effectiveTo: '2026-12-07' });
    await service.updateAssignment('e-1', { notes: 'swap' });
    expect(state.ended).toEqual([
      { id: 'e-1', effectiveTo: '2026-12-07', notes: null },
      { id: 'e-1', effectiveTo: '2026-12-10', notes: 'swap' },
    ]);
  });

  it('weekly: only the same weekday conflicts', async () => {
    state.existing = [];
    state.existing.push(existing({ assignment_type: 'WEEKLY', day_of_week: 1, effective_to: '2026-12-10' }));
    state.existing.push(existing({ assignment_type: 'WEEKLY', day_of_week: 2, effective_from: '2026-12-11', effective_to: null }));
    await service.updateAssignment('e-1', { effectiveTo: null });
    expect(state.ended).toHaveLength(1);
    state.existing.push(existing({ assignment_type: 'WEEKLY', day_of_week: 1, effective_from: '2026-12-21', effective_to: null }));
    await expect(service.updateAssignment('e-1', { effectiveTo: null })).rejects.toBeInstanceOf(ConflictError);
  });

  it('does not edit an assignment that was cancelled while waiting for the lock', async () => {
    const repo = await import('@/modules/shifts/shifts.repository.js');
    vi.mocked(repo.lockActiveAssignments).mockResolvedValueOnce([]);
    await expect(service.updateAssignment('e-1', { effectiveTo: '2026-12-12' })).rejects.toBeInstanceOf(ValidationError);
    expect(state.ended).toEqual([]);
  });
});

describe('Shift assignments', () => {
  beforeEach(() => {
    state.existing = [];
    state.inserted = [];
    state.cancelled = [];
    state.tx = [];
    state.deleted = [];
    state.ended = [];
    state.dependents = { assignments: 0, attendance: 0 };
  });

  it('doctor: daily assignment on a specific date', async () => {
    const r = await assign({ type: 'DAILY', userIds: ['doc-1'], date: '2026-12-07', shiftId: 'morning' }, 'admin-1');
    expect(r).toMatchObject({ users: 1, assignments: 1 });
    expect(state.inserted[0]).toMatchObject({
      user_id: 'doc-1', user_type: 'DOCTOR', user_role: 'Doctor', assignment_type: 'DAILY', specific_date: '2026-12-07', shift_id: 'morning',
    });
    expect(state.tx).toEqual(['BEGIN', 'COMMIT']);
  });

  it('doctors: a separate shift per doctor of the role, in one batch', async () => {
    const r = await assign(
      {
        type: 'DATE_RANGE',
        effectiveFrom: '2026-12-14',
        effectiveTo: '2026-12-20',
        perUser: [
          { userId: 'doc-1', shiftId: 'morning' },
          { userId: 'doc-2', shiftId: 'night' },
        ],
      },
      'admin-1'
    );
    expect(r).toMatchObject({ users: 2, assignments: 2 });
    expect(state.inserted.map((x) => [x.user_id, x.shift_id, x.is_week_off])).toEqual([
      ['doc-1', 'morning', false],
      ['doc-2', 'night', false],
    ]);
    expect(new Set(state.inserted.map((x) => x.batch_id)).size).toBe(1);
    expect(state.tx).toEqual(['BEGIN', 'COMMIT']);
  });

  it('per-person: weekly off for one doctor, shift for another, on a single date', async () => {
    await assign(
      { type: 'DAILY', date: '2026-12-15', perUser: [{ userId: 'doc-1', weekOff: true }, { userId: 'doc-2', shiftId: 'evening' }] },
      null
    );
    expect(state.inserted.map((x) => [x.user_id, x.shift_id, x.is_week_off, x.specific_date])).toEqual([
      ['doc-1', null, true, '2026-12-15'],
      ['doc-2', 'evening', false, '2026-12-15'],
    ]);
  });

  it('per-person: validates each person and the type, and checks role rules per person', async () => {
    await expect(assign({ type: 'DAILY', date: '2026-12-15', perUser: [{ userId: 'doc-1' }] }, null)).rejects.toThrow(
      'Choose a shift or weekly off for each person.'
    );
    await expect(
      assign({ type: 'WEEKLY', effectiveFrom: '2026-12-15', perUser: [{ userId: 'doc-1', shiftId: 'morning' }] }, null)
    ).rejects.toThrow(/separate shift per person/);
    await expect(
      assign({ type: 'DAILY', date: '2026-12-15', userIds: ['doc-2'], perUser: [{ userId: 'doc-1', shiftId: 'morning' }] }, null)
    ).rejects.toThrow(/not both/);
    await expect(
      assign({ type: 'DAILY', date: '2026-12-15', perUser: [{ userId: 'doc-1', shiftId: 'morning' }, { userId: 'doc-1', shiftId: 'night' }] }, null)
    ).rejects.toThrow(/only once/);
    // doctors-only is fine for the doctor but not for the nurse in the same request.
    await expect(
      assign(
        { type: 'DAILY', date: '2026-12-15', perUser: [{ userId: 'doc-1', shiftId: 'doctors-only' }, { userId: 'nurse-1', shiftId: 'doctors-only' }] },
        null
      )
    ).rejects.toThrow(/not available for the Junior Nurse role/);
    await assign(
      { type: 'DAILY', date: '2026-12-15', perUser: [{ userId: 'doc-1', shiftId: 'doctors-only' }, { userId: 'nurse-1', shiftId: 'morning' }] },
      null
    );
    expect(state.inserted).toHaveLength(2);
  });

  it('per-person: conflicts are reported per doctor', async () => {
    state.existing = [existing({ user_id: 'doc-2', user_role: 'Doctor', user_type: 'DOCTOR', shift_id: 'evening' })];
    await expect(
      assign(
        { type: 'DATE_RANGE', effectiveFrom: '2026-12-14', effectiveTo: '2026-12-20', perUser: [{ userId: 'doc-1', shiftId: 'morning' }, { userId: 'doc-2', shiftId: 'night' }] },
        null
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(state.inserted).toHaveLength(0);
  });

  it('nurses: bulk weekly plan by role, with a weekly off, in one transaction', async () => {
    const r = await assign(
      {
        type: 'WEEKLY',
        roles: ['senior nurse', 'Junior Nurse'],
        effectiveFrom: '2026-12-07',
        weekdays: [
          { day: 1, shiftId: 'morning' }, { day: 2, shiftId: 'evening' }, { day: 3, shiftId: 'morning' },
          { day: 4, shiftId: 'night' }, { day: 5, shiftId: 'morning' }, { day: 6, shiftId: 'evening' }, { day: 0, weekOff: true },
        ],
      },
      'admin-1'
    );
    expect(r).toMatchObject({ users: 2, assignments: 14 });
    expect(new Set(state.inserted.map((x) => x.user_id))).toEqual(new Set(['nurse-1', 'nurse-2']));
    expect(new Set(state.inserted.map((x) => x.batch_id)).size).toBe(1);
    expect(state.inserted.find((x) => x.day_of_week === 0)).toMatchObject({ is_week_off: true, shift_id: null });
    expect(state.tx).toEqual(['BEGIN', 'COMMIT']);
  });

  it('lab technician: monthly plan with different shifts on different dates', async () => {
    await assign(
      {
        type: 'MONTHLY',
        userIds: ['lab-1'],
        month: '2026-12',
        entries: [
          { date: '2026-12-01', shiftId: 'morning' },
          { date: '2026-12-02', shiftId: 'night' },
          { date: '2026-12-03', weekOff: true },
        ],
      },
      null
    );
    expect(state.inserted.map((x) => [x.specific_date, x.shift_id, x.is_week_off])).toEqual([
      ['2026-12-01', 'morning', false],
      ['2026-12-02', 'night', false],
      ['2026-12-03', null, true],
    ]);
  });

  it('monthly: a whole month is stored as one range', async () => {
    await assign({ type: 'MONTHLY', userIds: ['lab-1'], month: '2027-02', wholeMonth: true, shiftId: 'evening' }, null);
    expect(state.inserted[0]).toMatchObject({ effective_from: '2027-02-01', effective_to: '2027-02-28' });
  });

  it('rotation is stored with its cycle start (anchor)', async () => {
    await assign(
      {
        type: 'ROTATIONAL', userIds: ['nurse-2'], effectiveFrom: '2026-12-01',
        rotation: [{ days: 2, shiftId: 'morning' }, { days: 2, shiftId: 'evening' }, { days: 2, shiftId: 'night' }, { days: 1, weekOff: true }],
      },
      null
    );
    expect(state.inserted[0].rotation_pattern).toEqual({
      anchor: '2026-12-01',
      steps: [{ days: 2, shift_id: 'morning' }, { days: 2, shift_id: 'evening' }, { days: 2, shift_id: 'night' }, { days: 1, shift_id: null }],
    });
  });

  it('rejects a shift not meant for the user role', async () => {
    await expect(
      assign({ type: 'DAILY', userIds: ['nurse-1'], date: '2026-12-07', shiftId: 'doctors-only' }, null)
    ).rejects.toThrow(/not available for the Junior Nurse role/);
    expect(state.inserted).toHaveLength(0);
  });

  it('rejects a shift of another branch', async () => {
    await expect(
      assign({ type: 'DAILY', userIds: ['nurse-1'], date: '2026-12-07', shiftId: 'branch-two' }, null)
    ).rejects.toThrow(/belongs to Branch Two/);
  });

  it('rejects inactive users and inactive shifts', async () => {
    await expect(assign({ type: 'DAILY', userIds: ['left-1'], date: '2026-12-07', shiftId: 'morning' }, null))
      .rejects.toThrow(/inactive/);
    await expect(assign({ type: 'DAILY', userIds: ['nurse-1'], date: '2026-12-07', shiftId: 'retired' }, null))
      .rejects.toThrow(/inactive/);
  });

  it('conflicting assignment is refused with the overlaps listed, nothing saved', async () => {
    state.existing.push(existing({}));
    const err = await assign({ type: 'DATE_RANGE', userIds: ['nurse-1'], effectiveFrom: '2026-12-10', effectiveTo: '2026-12-15', shiftId: 'evening' }, null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toMatchObject({ conflicts: [{ assignment_id: 'e-1', user_id: 'nurse-1' }] });
    expect(state.inserted).toHaveLength(0);
    expect(state.tx).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('a higher-priority override (single date) does not conflict with a range', async () => {
    state.existing.push(existing({}));
    await assign({ type: 'DAILY', userIds: ['nurse-1'], date: '2026-12-12', weekOff: true }, null);
    expect(state.cancelled).toHaveLength(0);
    expect(state.inserted).toHaveLength(1);
  });

  it('replace keeps the uncovered parts of the old assignment', async () => {
    state.existing.push(existing({}));
    const r = await assign(
      { type: 'DATE_RANGE', userIds: ['nurse-1'], effectiveFrom: '2026-12-10', effectiveTo: '2026-12-15', shiftId: 'evening', replaceExisting: true },
      null
    );
    expect(r).toMatchObject({ replaced: 1, assignments: 1 });
    expect(state.cancelled).toEqual(['e-1']);
    const kept = state.inserted.filter((x) => x.shift_id === 'morning').map((x) => [x.effective_from, x.effective_to]);
    expect(kept).toEqual([['2026-12-01', '2026-12-09'], ['2026-12-16', '2026-12-31']]);
    expect(state.inserted.find((x) => x.shift_id === 'evening')).toMatchObject({ effective_from: '2026-12-10', effective_to: '2026-12-15' });
  });

  it('weekly plans only conflict on the same weekday', async () => {
    state.existing.push(existing({ assignment_type: 'WEEKLY', day_of_week: 1, effective_to: null }));
    await assign(
      { type: 'WEEKLY', userIds: ['nurse-1'], effectiveFrom: '2026-12-01', weekdays: [{ day: 2, shiftId: 'evening' }] },
      null
    );
    expect(state.inserted).toHaveLength(1);
    await expect(
      assign({ type: 'WEEKLY', userIds: ['nurse-1'], effectiveFrom: '2026-12-01', weekdays: [{ day: 1, shiftId: 'evening' }] }, null)
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('dry run reports conflicts and writes nothing', async () => {
    state.existing.push(existing({}));
    const r = await assign(
      { type: 'DATE_RANGE', userIds: ['nurse-1'], effectiveFrom: '2026-12-20', shiftId: 'night', dryRun: true },
      null
    );
    expect(r).toMatchObject({ dryRun: true, users: 1 });
    expect(r.conflicts).toHaveLength(1);
    expect(state.inserted).toHaveLength(0);
    expect(state.tx).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('tenant isolation: users and shifts of another tenant cannot be used', async () => {
    await expect(assign({ type: 'DAILY', userIds: ['foreign-admin'], date: '2026-12-07', shiftId: 'morning' }, null))
      .rejects.toThrow(/not found in this hospital/);
    await expect(
      assign({ type: 'DAILY', userIds: ['nurse-1'], date: '2026-12-07', shiftId: 'morning' }, null, 'other-tenant')
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('a shift with assignments or attendance cannot be deleted', async () => {
    state.dependents = { assignments: 2, attendance: 0 };
    await expect(service.deleteShift('morning')).rejects.toBeInstanceOf(ConflictError);
    state.dependents = { assignments: 0, attendance: 0 };
    await service.deleteShift('morning');
    expect(state.deleted).toEqual(['morning']);
  });

  it('a range with an end before its start is rejected', async () => {
    await expect(
      assign({ type: 'DATE_RANGE', userIds: ['nurse-1'], effectiveFrom: '2026-12-10', effectiveTo: '2026-12-01', shiftId: 'evening' }, null)
    ).rejects.toThrow(/end date/);
  });
});
