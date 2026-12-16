import { firstFilled, type PagedListSpec, textSort } from '@/shared/index.js';

const MEDICINE = `COALESCE(${firstFilled('r.medicine_name')}, 'Prescribed Medicine')`;
const REASON = `COALESCE(${firstFilled('r.reason')}, 'Dispensed to Patient')`;
const PERFORMER = `COALESCE(${firstFilled('r.performer_name')}, 'Staff User')`;
/** The ledger has no patient field: the name is written into the reason or the notes. */
const RECIPIENT = `COALESCE(
  SUBSTRING(r.reason FROM '\\(([^)]+)\\)'),
  CASE WHEN r.notes LIKE '%Patient:%'
       THEN COALESCE(NULLIF(TRIM(SPLIT_PART(SPLIT_PART(r.notes, 'Patient:', 2), '|', 1)), ''), 'Clinical / OP') END,
  'Clinical / OP Recipient')`;

/** The Reduce Medicine table: every stock reduction. */
export const dispenseListSpec: PagedListSpec = {
  base: `
    SELECT msh.*, ms.medicine_id, m.medicine_name, m.generic_name, ms.strength, ms.strength_unit,
           ms.dosage_form, u.full_name AS performer_name, u.email AS performer_email
      FROM medicine_stock_history msh
      JOIN medicine_strength ms ON msh.medicine_strength_id = ms.id
      JOIN medicines m ON ms.medicine_id = m.id
      LEFT JOIN users u ON msh.performed_by = u.id
     WHERE msh.quantity_change < 0`,
  search: [
    'r.medicine_name',
    'r.generic_name',
    'r.reference_number',
    'r.reason',
    'r.notes',
    'r.performer_name',
    'r.strength',
    'r.dosage_form',
  ],
  facets: {
    type: `CASE r.transaction_type WHEN 'DISPENSE' THEN 'Patient Dispense' WHEN 'STOCK_OUT' THEN 'Clinic Issue'
      WHEN 'DAMAGED' THEN 'Damaged' WHEN 'EXPIRED' THEN 'Expired' ELSE r.transaction_type END`,
    dosageForm: `COALESCE(${firstFilled('r.dosage_form')}, 'Tablet')`,
    performer: PERFORMER,
  },
  sorts: {
    medicine: textSort(MEDICINE),
    recipient: textSort(RECIPIENT),
    quantity: 'r.quantity_change',
    reason: textSort(REASON),
    performer: textSort(PERFORMER),
    date: 'r.created_at',
  },
  orderBy: 'r.created_at DESC',
};
