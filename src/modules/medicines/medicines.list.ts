import {
  CHANGED_AT,
  countDistinct,
  countWhere,
  firstFilled,
  type PagedListSpec,
  STATUS_FACET,
  textSort,
} from '@/shared/index.js';

const VARIANT_COUNT = 'json_array_length(r.variants)';

/** The Pharmacy table. `select` is the medicines query with their strength variants. */
export const medicineListSpec = (select: string): PagedListSpec => ({
  base: select,
  search: [
    'r.medicine_name',
    'r.generic_name',
    'r.medicine_code',
    'r.manufacturer',
    'r.therapeutic_category',
    'r.dosage_form',
    `(SELECT STRING_AGG(CONCAT_WS(E'\\n', v ->> 'dosage_form', v ->> 'strength', v ->> 'strength_unit',
                                  v ->> 'variant_code', v ->> 'barcode'), E'\\n')
        FROM json_array_elements(r.variants) v)`,
  ],
  facets: {
    category: `COALESCE(${firstFilled('r.therapeutic_category')}, 'General / Other')`,
    prescription:
      "CASE WHEN r.prescription_required THEN 'Rx Required' ELSE 'Over The Counter' END",
    status: STATUS_FACET,
    // The form of the first variant, else of the medicine itself.
    dosageForm: `COALESCE(NULLIF(TRIM(CASE WHEN ${VARIANT_COUNT} > 0
      THEN r.variants -> 0 ->> 'dosage_form' ELSE r.dosage_form END), ''), 'Unspecified')`,
  },
  sorts: {
    name: textSort('r.medicine_name'),
    generic: textSort('r.generic_name'),
    forms: VARIANT_COUNT,
    category: textSort('r.therapeutic_category'),
    prescription: 'CASE WHEN r.prescription_required THEN 0 ELSE 1 END',
    status: STATUS_FACET,
    activity: CHANGED_AT,
  },
  orderBy: 'r.medicine_name ASC',
  stats: {
    active: countWhere("UPPER(r.status) = 'ACTIVE'"),
    prescription: countWhere('r.prescription_required'),
    variants: `SUM(${VARIANT_COUNT})`,
    categories: countDistinct('r.therapeutic_category'),
    withoutVariants: countWhere(`${VARIANT_COUNT} = 0`),
  },
});

const PACKAGE_SIZE = 'json_array_length(r.medicines)';
const DOCTOR = `CASE WHEN TRIM(COALESCE(r.doctor_name, '')) = '' THEN NULL
  ELSE 'Dr. ' || TRIM(REGEXP_REPLACE(r.doctor_name, '^\\s*Dr\\.\\s*', '', 'i')) END`;
const NEEDS_RX =
  "EXISTS (SELECT 1 FROM json_array_elements(r.medicines) m WHERE (m ->> 'prescription_required')::boolean)";
/** The final price of each medicine, else its MRP; 0 counts as not set. */
const VALUE = `(SELECT COALESCE(SUM(COALESCE(NULLIF((m ->> 'final_price')::numeric, 0), (m ->> 'mrp')::numeric, 0)), 0)
  FROM json_array_elements(r.medicines) m)`;

/** The Medicine Packages table. `select` is the packages query, with `params` as its own. */
export const packageListSpec = (select: string, params: unknown[]): PagedListSpec => ({
  base: select,
  params,
  search: [
    'r.name',
    'r.description',
    'r.doctor_name',
    'r.id',
    `(SELECT STRING_AGG(CONCAT_WS(E'\\n', m ->> 'medicine_name', m ->> 'generic_name', m ->> 'manufacturer',
                                  m ->> 'therapeutic_category'), E'\\n')
        FROM json_array_elements(r.medicines) m)`,
  ],
  facets: {
    doctor: `COALESCE(${DOCTOR}, 'Clinic-wide')`,
    size: `CASE WHEN ${PACKAGE_SIZE} <= 2 THEN '1–2 medicines'
      WHEN ${PACKAGE_SIZE} <= 5 THEN '3–5 medicines' ELSE '6+ medicines' END`,
    policy: `CASE WHEN ${NEEDS_RX} THEN 'Contains Rx' ELSE 'OTC Only' END`,
  },
  sorts: {
    name: textSort('r.name'),
    medicines: PACKAGE_SIZE,
    doctor: textSort(DOCTOR),
    description: textSort('r.description'),
    policy: `CASE WHEN ${NEEDS_RX} THEN 0 ELSE 1 END`,
    value: VALUE,
    activity: CHANGED_AT,
  },
  orderBy: 'r.created_at DESC',
  stats: {
    doctors: countDistinct('r.doctor_name'),
    clinicWide: countWhere("TRIM(COALESCE(r.doctor_name, '')) = ''"),
    medicineRows: `SUM(${PACKAGE_SIZE})`,
    medicines:
      "(SELECT COUNT(DISTINCT m ->> 'id') FROM base o, json_array_elements(o.medicines) m)",
    prescription: countWhere(NEEDS_RX),
    averageValue: `AVG(${VALUE})`,
    highestValue: `MAX(${VALUE})`,
  },
});
