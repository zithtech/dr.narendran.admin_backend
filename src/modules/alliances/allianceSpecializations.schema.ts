import { z } from 'zod';

import { descriptionText, statusSchema, taxonomyName } from './alliance.validation.js';

const baseSpecializationSchema = z
  .object({
    name: taxonomyName('Specialization Name'),
    description: descriptionText(500),
    status: statusSchema.optional(),
  })
  .passthrough();

export const createAllianceSpecializationSchema = baseSpecializationSchema.extend({
  status: statusSchema.default('ACTIVE'),
});

export const updateAllianceSpecializationSchema = baseSpecializationSchema.partial();
