/**
 * SQL shared by the ward, room, bed and admission queries. They expect the bed
 * as alias d, its room as r and the room's ward as w.
 *
 * A bed is occupied while an admission holds an open bed assignment on it.
 * Occupancy is never stored on the bed itself, so it cannot drift from the
 * admissions.
 */
export const BED_OCCUPIED =
  'EXISTS (SELECT 1 FROM bed_assignments oa WHERE oa.bed_id = d.id AND oa.ended_at IS NULL)';

/**
 * Whether a new patient can be put in the bed now: the bed, its room and its ward
 * (when the room has one) are active, and nobody is in the bed.
 */
export const BED_BOOKABLE = `(d.status = 'Active' AND r.status = 'Active'
  AND (w.id IS NULL OR w.status = 'Active')
  AND NOT ${BED_OCCUPIED})`;
