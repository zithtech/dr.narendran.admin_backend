/**
 * A doctor is active when their status is ACTIVE (a missing status counts as
 * active). This is the field the Doctors page shows and the only one that
 * decides it: the legacy doctors.is_active column can disagree with it, which
 * hid active doctors from booking, so nothing may read that column. It is still
 * written, always derived from status, for other apps on the same database.
 */
export function isActiveDoctorStatus(status: string | null | undefined): boolean {
  return (status?.trim() || 'ACTIVE').toUpperCase() === 'ACTIVE';
}
