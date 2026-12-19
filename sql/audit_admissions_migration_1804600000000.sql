-- Read-only check before migration 1804600000000_ward_hierarchy_and_admissions.
--
-- The migration stops, changing nothing, if either list below has rows. Run this first
-- on each database to see what needs a decision. It only reads; resolve each row in the
-- application (or with the hospital's agreement), then run the migration.

-- 1. Patients with more than one open (Active) bed booking.
--    A patient may now have only one open admission. For each patient, keep the booking
--    of the current stay; discharge the others with their real discharge date, or cancel
--    those entered by mistake. Do not delete them: they are clinical records.
SELECT k.tenant_id,
       k.patient_id,
       p.name AS patient_name,
       k.id AS booking_id,
       k.branch_id,
       k.room_id,
       k.bed_id,
       k.admission_date,
       k.created_at,
       COUNT(*) OVER (PARTITION BY k.tenant_id, k.patient_id) AS open_bookings
  FROM bed_bookings k
  LEFT JOIN patients p ON p.id = k.patient_id
 WHERE k.booking_status = 'Active'
   AND (k.tenant_id, k.patient_id) IN (
         SELECT tenant_id, patient_id
           FROM bed_bookings
          WHERE booking_status = 'Active'
          GROUP BY tenant_id, patient_id
         HAVING COUNT(*) > 1)
 ORDER BY k.tenant_id, k.patient_id, k.admission_date;

-- 2. Rooms with more than 500 beds, the largest room capacity.
--    Split each into rooms of at most 500 beds. Rooms of 51 to 500 beds need nothing:
--    the migration lays their beds out in rows of at most 50.
SELECT r.tenant_id,
       r.branch_id,
       r.id AS room_id,
       r.room_number,
       COUNT(d.id) AS beds
  FROM rooms r
  JOIN beds d ON d.room_id = r.id
 GROUP BY r.tenant_id, r.branch_id, r.id, r.room_number
HAVING COUNT(d.id) > 500
 ORDER BY r.tenant_id, r.branch_id, r.room_number;
