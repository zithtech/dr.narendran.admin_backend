import type { Request, Response } from 'express';

import { NotFoundError, UnauthorizedError, ValidationError } from '@/http/errors.js';
import { setFileResponseHeaders } from '@/http/fileResponse.js';
import { rbacService } from '@/modules/rbac/rbac.service.js';
import { shiftTodayLabel } from '@/modules/shifts/shifts.list.js';
import { listPeople } from '@/modules/shifts/shifts.service.js';
import {
  pagedListAfterDelete,
  pagedRowAfterEdit,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';

import { staffListSpec, type StaffShiftToday } from './staff.list.js';
import * as service from './staff.service.js';
import type { StaffFilterParams, StaffStatus } from './staff.types.js';

/** Everyone's shift of today, or null for roles that may not see shift assignments. */
async function shiftsToday(role: string): Promise<StaffShiftToday[] | null> {
  if (!(await rbacService.hasPermission(role, 'SHIFT_ASSIGNMENTS', 'read'))) return null;
  const { users } = await listPeople(undefined, {});
  return users.flatMap((person) =>
    person.staff_id
      ? [
          {
            staff_id: person.staff_id,
            status: person.today.status,
            label: shiftTodayLabel(person),
          },
        ]
      : [],
  );
}

/** The table's list for this caller: with today's shifts when they may see them. */
async function listSpecFor(req: Request) {
  return staffListSpec(req.user ? await shiftsToday(req.user.role) : null);
}

/**
 * After an edit from the table (it sends its view, `paged=true`): the changed row as the
 * table shows it and the view's figures, so it need not load the page again. Null when no
 * view was sent or on failure (the edit itself is saved): the table then reloads.
 */
async function listAfterEdit(req: Request, id: string) {
  if (!wantsPagedList(req)) return null;
  try {
    const change = await pagedRowAfterEdit(req, await listSpecFor(req), id);
    if (!change) return null;
    const [row = null] = change.row ? await service.completeStaff([change.row]) : [];
    return { row, meta: change.meta };
  } catch {
    return null;
  }
}

/** After a delete from the table: the page it shows now. Null as for listAfterEdit. */
async function listAfterDelete(req: Request) {
  if (!wantsPagedList(req)) return null;
  try {
    const page = await pagedListAfterDelete(req, await listSpecFor(req));
    return page ? { data: await service.completeStaff(page.data), meta: page.meta } : null;
  } catch {
    return null;
  }
}

export async function getAllStaff(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  if (wantsPagedList(req)) {
    const spec = staffListSpec(await shiftsToday(req.user.role));
    await sendPagedList(req, res, spec, service.completeStaff);
    return;
  }

  const { search, role, hospitalId, branchId, status } = req.query as Record<string, string>;
  const filters: StaffFilterParams = {};

  if (search) filters.search = search;
  if (role) filters.role = role;
  if (hospitalId) filters.hospitalId = hospitalId;
  if (branchId) filters.branchId = branchId;
  if (status) filters.status = status as StaffStatus | 'ALL';

  const staff = await service.getAllStaff(filters);
  res.status(200).json({ status: 'success', data: staff });
}

export async function getStaffById(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id } = req.params as { id: string };
  const staff = await service.getStaffById(id);
  res.status(200).json({ status: 'success', data: staff });
}

export async function createStaff(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const {
    name,
    phone,
    email,
    address,
    role,
    hospitalId,
    hospital_id,
    branchId,
    branch_id,
    workDays,
    work_days,
    joiningDate,
    joining_date,
    status,
    notes,
  } = req.body;

  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new ValidationError('Staff name is required.');
  }
  const trimmedName = name.trim();
  if (trimmedName.length < 2) {
    throw new ValidationError('Staff name must be at least 2 characters.');
  }
  if (trimmedName.length > 100) {
    throw new ValidationError('Staff name cannot exceed 100 characters.');
  }
  if (!/^[a-zA-Z\s.'-]+$/.test(trimmedName)) {
    throw new ValidationError('Staff name can only contain alphabetic letters and spaces (no numbers or special characters).');
  }

  if (!phone || typeof phone !== 'string' || !phone.trim()) {
    throw new ValidationError('Phone number is required.');
  }
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    throw new ValidationError('Phone number must contain between 10 and 15 digits.');
  }

  if (email && typeof email === 'string' && email.trim()) {
    const trimmedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(trimmedEmail)) {
      throw new ValidationError('Please enter a valid email address.');
    }
  }

  if (!role || typeof role !== 'string' || !role.trim()) {
    throw new ValidationError('Staff role is required.');
  }

  const staff = await service.createStaff({
    name,
    phone,
    email,
    address,
    address_line_1: req.body.address_line_1 ?? req.body.addressLine1,
    address_line_2: req.body.address_line_2 ?? req.body.addressLine2,
    city: req.body.city,
    state: req.body.state,
    pincode: req.body.pincode,
    role,
    hospitalId: hospitalId ?? hospital_id,
    branchId: branchId ?? branch_id,
    workDays: workDays ?? work_days,
    joiningDate: joiningDate ?? joining_date,
    status,
    notes,
  });

  res.status(201).json({ status: 'success', data: staff });
}

export async function updateStaff(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id } = req.params as { id: string };
  const { name, phone, email, role } = req.body;

  if (name !== undefined) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new ValidationError('Staff name cannot be empty.');
    }
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      throw new ValidationError('Staff name must be at least 2 characters.');
    }
    if (!/^[a-zA-Z\s.'-]+$/.test(trimmedName)) {
      throw new ValidationError('Staff name can only contain alphabetic letters and spaces (no numbers or special characters).');
    }
  }

  if (phone !== undefined) {
    if (typeof phone !== 'string' || !phone.trim()) {
      throw new ValidationError('Phone number cannot be empty.');
    }
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      throw new ValidationError('Phone number must contain between 10 and 15 digits.');
    }
  }

  if (email !== undefined && email !== null && typeof email === 'string' && email.trim()) {
    if (!/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(email.trim())) {
      throw new ValidationError('Please enter a valid email address.');
    }
  }

  if (role !== undefined && (typeof role !== 'string' || !role.trim())) {
    throw new ValidationError('Staff role cannot be empty.');
  }

  const staff = await service.updateStaff(id, req.body);
  const list = await listAfterEdit(req, id);
  res.status(200).json({ status: 'success', data: staff, ...(list ? { list } : {}) });
}

export async function updateStaffStatus(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id } = req.params as { id: string };
  const { status } = req.body as { status: StaffStatus };

  if (!status || (status !== 'ACTIVE' && status !== 'INACTIVE')) {
    throw new ValidationError('Status must be either ACTIVE or INACTIVE.');
  }

  const staff = await service.updateStaffStatus(id, status);
  const list = await listAfterEdit(req, id);
  res.status(200).json({ status: 'success', data: staff, ...(list ? { list } : {}) });
}

export async function deleteStaff(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id } = req.params as { id: string };
  await service.deleteStaff(id);
  const list = await listAfterDelete(req);
  res.status(200).json({
    status: 'success',
    message: 'Staff member deleted successfully.',
    ...(list ? { list } : {}),
  });
}

export async function uploadStaffDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id } = req.params as { id: string };
  const file = req.file;

  if (!file) {
    throw new ValidationError('No file uploaded.');
  }

  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  const ALLOWED_EXTS = ['pdf', 'png', 'jpg', 'jpeg', 'doc', 'docx'];
  if (!ALLOWED_EXTS.includes(ext)) {
    throw new ValidationError(`Unsupported document format (.${ext}). Allowed formats: PDF, PNG, JPG, DOC, DOCX.`);
  }

  if (file.size > 20 * 1024 * 1024) {
    throw new ValidationError('File size exceeds the 20MB limit.');
  }

  const rawName = (req.body?.name as string) || file.originalname || 'Document';
  const trimmedName = rawName.trim();
  if (trimmedName.length < 2 || trimmedName.length > 100) {
    throw new ValidationError('Document title must be between 2 and 100 characters.');
  }
  if (/[^a-zA-Z0-9\s._()&/ -]/i.test(trimmedName)) {
    throw new ValidationError('Document title can only contain letters, numbers, spaces, and standard punctuation (._-()&).');
  }
  if (!/[a-zA-Z]/.test(trimmedName)) {
    throw new ValidationError('Document title must contain at least one letter.');
  }

  const documentType = (req.body?.documentType as string) || 'OTHER';

  const result = await service.uploadStaffDocument({
    staffId: id,
    name: trimmedName,
    documentType,
    file,
  });

  res.status(201).json({ status: 'success', data: result });
}

export async function deleteStaffDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id, docId } = req.params as { id: string; docId: string };
  const updatedStaff = await service.deleteStaffDocument(id, docId);
  res.status(200).json({ status: 'success', data: updatedStaff });
}

export async function viewStaffDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id, docId } = req.params as { id: string; docId: string };
  const docData = await service.getStaffDocumentStream(id, docId);

  setFileResponseHeaders(res, docData.mimeType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(docData.fileName)}"`
  );

  if (docData.stream) {
    docData.stream.pipe(res);
  } else if (docData.redirectUrl) {
    res.redirect(docData.redirectUrl);
  } else {
    throw new NotFoundError('Document content is currently unavailable.');
  }
}

export async function downloadStaffDocument(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const { id, docId } = req.params as { id: string; docId: string };
  const docData = await service.getStaffDocumentStream(id, docId);

  setFileResponseHeaders(res, docData.mimeType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(docData.fileName)}"`
  );

  if (docData.stream) {
    docData.stream.pipe(res);
  } else if (docData.redirectUrl) {
    res.redirect(docData.redirectUrl);
  } else {
    throw new NotFoundError('Document content is currently unavailable.');
  }
}
