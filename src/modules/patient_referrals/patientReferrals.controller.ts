import type { Request, Response } from 'express';

import { ServiceUnavailableError, ValidationError } from '@/http/errors.js';

import { isMissingTable, patientReferralsRepository } from './patientReferrals.repository.js';
import { createPatientReferralSchema, updatePatientReferralSchema } from './patientReferrals.schema.js';

const param = (req: Request, name: string): string => {
  const v = req.params[name];
  const s = Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
  if (!s) throw new ValidationError(`${name} is required`);
  return s;
};

/** Runs the handler; a database without the patient_referrals table answers 503 with a clear message. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingTable(err)) {
      throw new ServiceUnavailableError('Referrals are not set up on this database yet.');
    }
    throw err;
  }
}

export const PatientReferralsController = {
  async list(req: Request, res: Response): Promise<void> {
    const patientId = param(req, 'patientId');
    res.json(await guarded(() => patientReferralsRepository.listByPatient(patientId)));
  },

  async targets(_req: Request, res: Response): Promise<void> {
    res.json(await patientReferralsRepository.targets());
  },

  async create(req: Request, res: Response): Promise<void> {
    const patientId = param(req, 'patientId');
    const input = createPatientReferralSchema.parse(req.body);
    const created = await guarded(() => patientReferralsRepository.create(patientId, input, req.user?.id));
    res.status(201).json(created);
  },

  async update(req: Request, res: Response): Promise<void> {
    const patientId = param(req, 'patientId');
    const id = param(req, 'referralId');
    const input = updatePatientReferralSchema.parse(req.body);
    res.json(await guarded(() => patientReferralsRepository.update(patientId, id, input)));
  },

  async remove(req: Request, res: Response): Promise<void> {
    const patientId = param(req, 'patientId');
    const id = param(req, 'referralId');
    await guarded(() => patientReferralsRepository.remove(patientId, id));
    res.json({ id });
  },
};
