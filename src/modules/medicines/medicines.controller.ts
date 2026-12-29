import type { Request, Response } from 'express';
import { NotFoundError } from '@/http/errors.js';
import {
  pagedListQuerySchema,
  runPagedRowChange,
  sendPagedList,
  wantsPagedList,
} from '@/shared/index.js';
import { doctorsService } from '../doctors/doctors.service.js';

import * as aiService from './medicines.ai.service.js';
import { medicineListSpec, packageListSpec } from './medicines.list.js';
import { MEDICINE_LIST_SELECT, PACKAGE_LIST_SELECT } from './medicines.repository.js';
import type {
  AiSearchMedicineInput,
  BulkImportInput,
  BulkValidateInput,
  CreateMedicineInput,
  ListMedicinesQuery,
  UpdateMedicineInput,
  CreatePackageInput,
  UpdatePackageInput,
} from './medicines.schema.js';
import * as service from './medicines.service.js';

export async function createMedicine(
  input: { body: CreateMedicineInput },
  _req: Request,
  res: Response
) {
  const medicine = await service.createMedicine(input.body);
  res.status(201).json(medicine);
}

/**
 * Updates a medicine and answers with it. When the Pharmacy table sends its view along
 * (`paged=true` and the same filters, search and sort as its list request), the answer also
 * holds `list`: the row as the table shows it (null when it left the view) and the table's
 * figures, so the table needs no second request. Other callers get the medicine as before.
 */
export async function updateMedicine(
  input: { params: { id: string }; body: UpdateMedicineInput },
  req: Request,
  res: Response
) {
  const medicine = await service.updateMedicine(input.params.id, input.body);
  if (!wantsPagedList(req)) {
    res.status(200).json(medicine);
    return;
  }
  try {
    const view = pagedListQuerySchema.parse(req.query);
    const list = await runPagedRowChange(
      medicineListSpec(MEDICINE_LIST_SELECT),
      view,
      input.params.id
    );
    res.status(200).json({ ...medicine, list });
  } catch {
    // The update is saved; without `list` the table loads its page itself.
    res.status(200).json(medicine);
  }
}

export async function getMedicineById(
  input: { params: { id: string } },
  _req: Request,
  res: Response
) {
  const medicine = await service.getMedicineById(input.params.id);
  res.status(200).json(medicine);
}

export async function listMedicines(
  input: { query: ListMedicinesQuery },
  req: Request,
  res: Response
) {
  if (wantsPagedList(req)) {
    await sendPagedList(req, res, medicineListSpec(MEDICINE_LIST_SELECT));
    return;
  }
  const result = await service.listMedicines(input.query);
  res.status(200).json(result);
}

export async function deleteMedicine(
  input: { params: { id: string } },
  _req: Request,
  res: Response
) {
  const medicine = await service.softDeleteMedicine(input.params.id);
  res.status(200).json(medicine);
}

export async function bulkValidate(
  input: { body: BulkValidateInput },
  _req: Request,
  res: Response
) {
  const result = await service.bulkValidateMedicines(input.body.medicines);
  res.status(200).json(result);
}

export async function bulkImport(
  input: { body: BulkImportInput },
  _req: Request,
  res: Response
) {
  const result = await service.bulkImportMedicines(input.body);
  res.status(200).json(result);
}

export async function aiSearchMedicines(
  input: { body: AiSearchMedicineInput },
  _req: Request,
  res: Response
) {
  const medicines = await aiService.searchMedicinesWithAi(input.body.query);
  res.status(200).json({ medicines });
}

async function resolveDoctorId(user: any): Promise<string | null> {
  if (!user?.id) return null;
  try {
    const doc = await doctorsService.getDoctorById(user.id);
    if (doc?.id) return doc.id;
  } catch {}
  try {
    const { getDoctorIdByUserId } = await import('../appointments/appointments.repository.js');
    const docId = await getDoctorIdByUserId(user.id);
    if (docId) return docId;
  } catch {}
  return null;
}

export async function listPackages(
  _req: Request,
  res: Response
) {
  const user = (_req as any).user;
  const userRole = (user?.role || '').toLowerCase();
  let doctorId: string | null = null;
  if (userRole === 'doctor') {
    doctorId = await resolveDoctorId(user);
  }
  if (_req.query['doctor_id'] && typeof _req.query['doctor_id'] === 'string') {
    doctorId = _req.query['doctor_id'];
  }
  
  if (wantsPagedList(_req)) {
    const select = `${PACKAGE_LIST_SELECT} WHERE ($1::text IS NULL OR p.doctor_id::text = $1 OR p.doctor_id IS NULL)`;
    await sendPagedList(_req, res, packageListSpec(select, [doctorId]));
    return;
  }
  const packages = await service.listPackages(doctorId);
  res.status(200).json(packages);
}

export async function getPackageById(
  input: { params: { id: string } },
  _req: Request,
  res: Response
) {
  const pkg = await service.getPackageById(input.params.id);
  if (!pkg) throw new NotFoundError('Package not found');
  res.status(200).json(pkg);
}

export async function createPackage(
  input: { body: CreatePackageInput },
  _req: Request,
  res: Response
) {
  const user = (_req as any).user;
  const doctorId = input.body.doctorId || (await resolveDoctorId(user));
  
  const pkg = await service.createPackage(doctorId, input.body);
  res.status(201).json(pkg);
}

export async function updatePackage(
  input: { params: { id: string }; body: UpdatePackageInput },
  _req: Request,
  res: Response
) {
  const user = (_req as any).user;
  const userRole = (user?.role || '').toLowerCase();
  const doctorId = userRole === 'doctor' ? await resolveDoctorId(user) : null;
  
  const pkg = await service.updatePackage(input.params.id, doctorId, input.body);
  res.status(200).json(pkg);
}

export async function deletePackage(
  input: { params: { id: string } },
  _req: Request,
  res: Response
) {
  const user = (_req as any).user;
  const userRole = (user?.role || '').toLowerCase();
  const doctorId = userRole === 'doctor' ? await resolveDoctorId(user) : null;
  
  await service.deletePackage(input.params.id, doctorId);
  res.status(204).send();
}
