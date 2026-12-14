import { z } from 'zod';

import { descriptionText, statusSchema, taxonomyName } from './alliance.validation.js';

const baseCategorySchema = z
  .object({
    name: taxonomyName('Category Name'),
    description: descriptionText(500),
    status: statusSchema.optional(),
  })
  .passthrough();

export const createAllianceCategorySchema = baseCategorySchema.extend({
  status: statusSchema.default('ACTIVE'),
});

export const updateAllianceCategorySchema = baseCategorySchema.partial();
