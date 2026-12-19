import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Wards, room layouts, configurable bed types and tags, and the admission workflow
 * (to admit -> admitted -> to discharge -> discharged) with bed assignment history.
 *
 * Existing data is carried over, never dropped:
 * - every room gets a capacity and a layout holding its current beds: one row of up to 50,
 *   or rows of at most 50 for bigger rooms;
 * - every bed gets a position in that layout and keeps its type through bed_types;
 * - bed status now only says whether the bed is in use (Active / Inactive);
 *   Maintenance beds become Inactive with the Maintenance tag, and occupancy is
 *   worked out from the open bed assignment;
 * - every booking gets the bed assignment and history it implies.
 *
 * Before anything changes, the data is checked for what the new rules cannot hold, and
 * the migration stops with a list instead of changing or deleting clinical records:
 * - a patient with more than one open (Active) booking: a patient now has one open
 *   admission, and which of them is real is for the hospital to say;
 * - a room with more than 500 beds, the largest capacity.
 * sql/audit_admissions_migration_1804600000000.sql lists them, read-only, with what to do.
 *
 * Rolling back refuses while there are admissions the old schema cannot hold (waiting
 * or cancelled requests without a bed) rather than deleting them.
 *
 * New tables repeat tenant_id (and branch_id where it applies) with composite
 * foreign keys, as rooms / beds / bed_bookings already do. Row level security is
 * added by the existing trg_enforce_tenant_isolation event trigger.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(PREFLIGHT_SQL);
  pgm.sql(`
    -- Wards ---------------------------------------------------------------
    CREATE TABLE IF NOT EXISTS wards (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      ward_name VARCHAR(100) NOT NULL,
      ward_code VARCHAR(30) NOT NULL,
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_wards_status CHECK (status IN ('Active', 'Inactive')),
      CONSTRAINT uq_wards_scope UNIQUE (id, tenant_id, branch_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_wards_branch_code
      ON wards (tenant_id, branch_id, LOWER(ward_code));
    CREATE UNIQUE INDEX IF NOT EXISTS uq_wards_branch_name
      ON wards (tenant_id, branch_id, LOWER(ward_name));

    -- Rooms: ward, capacity and bed layout --------------------------------
    ALTER TABLE rooms
      ADD COLUMN IF NOT EXISTS ward_id UUID,
      ADD COLUMN IF NOT EXISTS capacity INTEGER,
      ADD COLUMN IF NOT EXISTS layout_rows INTEGER,
      ADD COLUMN IF NOT EXISTS layout_columns INTEGER;

    -- Up to 50 beds: one row of them. More: as few rows as hold them at 50 a row, the
    -- beds spread evenly over the rows. Capacity is the layout's positions, so the room
    -- can be edited as it is (rows x columns = capacity), and is never below its beds.
    UPDATE rooms r
       SET layout_rows = n.layout_rows,
           layout_columns = CEIL(n.beds::numeric / n.layout_rows)::int,
           capacity = n.layout_rows * CEIL(n.beds::numeric / n.layout_rows)::int
      FROM (SELECT r2.id, GREATEST(COUNT(d.id), 1)::int AS beds,
                   CEIL(GREATEST(COUNT(d.id), 1)::numeric / 50)::int AS layout_rows
              FROM rooms r2 LEFT JOIN beds d ON d.room_id = r2.id
             GROUP BY r2.id) n
     WHERE n.id = r.id AND r.capacity IS NULL;

    ALTER TABLE rooms
      ALTER COLUMN capacity SET NOT NULL,
      ALTER COLUMN layout_rows SET NOT NULL,
      ALTER COLUMN layout_columns SET NOT NULL,
      ADD CONSTRAINT fk_rooms_ward FOREIGN KEY (ward_id, tenant_id, branch_id)
        REFERENCES wards (id, tenant_id, branch_id),
      ADD CONSTRAINT ck_rooms_capacity CHECK (capacity BETWEEN 1 AND 500),
      ADD CONSTRAINT ck_rooms_layout CHECK (
        layout_rows BETWEEN 1 AND 50 AND layout_columns BETWEEN 1 AND 50
        AND layout_rows * layout_columns >= capacity
      );
    CREATE INDEX IF NOT EXISTS idx_rooms_ward ON rooms (ward_id);

    -- Bed types and tags ---------------------------------------------------
    CREATE TABLE IF NOT EXISTS bed_types (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      name VARCHAR(50) NOT NULL,
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_bed_types_status CHECK (status IN ('Active', 'Inactive')),
      CONSTRAINT uq_bed_types_scope UNIQUE (id, tenant_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_types_name ON bed_types (tenant_id, LOWER(name));

    CREATE TABLE IF NOT EXISTS bed_tags (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      name VARCHAR(50) NOT NULL,
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_bed_tags_status CHECK (status IN ('Active', 'Inactive')),
      CONSTRAINT uq_bed_tags_scope UNIQUE (id, tenant_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_tags_name ON bed_tags (tenant_id, LOWER(name));

    -- Starting types and tags for every hospital; admins can change them.
    INSERT INTO bed_types (tenant_id, name, description)
    SELECT t.id, v.name, v.description
      FROM tenants t
     CROSS JOIN (VALUES
       ('General', 'Standard ward bed'),
       ('ICU', 'Intensive care bed'),
       ('Private', 'Bed in a private room'),
       ('Isolation', 'Bed for patients who must be kept apart')
     ) AS v(name, description)
    ON CONFLICT DO NOTHING;

    INSERT INTO bed_tags (tenant_id, name, description)
    SELECT t.id, v.name, v.description
      FROM tenants t
     CROSS JOIN (VALUES
       ('Oxygen', 'Piped or cylinder oxygen at the bed'),
       ('Isolation', 'Suitable for isolating a patient'),
       ('Special Equipment', 'Monitor, ventilator or other special equipment'),
       ('Maintenance', 'Under maintenance')
     ) AS v(name, description)
    ON CONFLICT DO NOTHING;

    -- Beds: name, type, position, tags; status is now Active / Inactive ---
    ALTER TABLE beds
      ADD COLUMN IF NOT EXISTS bed_name VARCHAR(100),
      ADD COLUMN IF NOT EXISTS bed_type_id UUID,
      ADD COLUMN IF NOT EXISTS row_position INTEGER,
      ADD COLUMN IF NOT EXISTS column_position INTEGER;

    UPDATE beds d SET bed_type_id = t.id
      FROM bed_types t
     WHERE t.tenant_id = d.tenant_id AND LOWER(t.name) = LOWER(d.bed_type) AND d.bed_type_id IS NULL;

    -- Beds fill their room's layout row by row, in the order they were added.
    UPDATE beds d
       SET row_position = (p.n - 1) / r.layout_columns + 1,
           column_position = (p.n - 1) % r.layout_columns + 1
      FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY created_at, id)::int AS n
              FROM beds) p, rooms r
     WHERE p.id = d.id AND r.id = d.room_id AND d.row_position IS NULL;

    CREATE TABLE IF NOT EXISTS bed_tag_links (
      bed_id UUID NOT NULL REFERENCES beds(id) ON DELETE CASCADE,
      tag_id UUID NOT NULL,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bed_id, tag_id),
      CONSTRAINT fk_bed_tag_links_tag FOREIGN KEY (tag_id, tenant_id) REFERENCES bed_tags (id, tenant_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bed_tag_links_tag ON bed_tag_links (tag_id);

    INSERT INTO bed_tag_links (bed_id, tag_id, tenant_id)
    SELECT d.id, t.id, d.tenant_id
      FROM beds d JOIN bed_tags t ON t.tenant_id = d.tenant_id AND t.name = 'Maintenance'
     WHERE d.status = 'Maintenance'
    ON CONFLICT DO NOTHING;

    ALTER TABLE beds DROP CONSTRAINT IF EXISTS ck_beds_status;
    ALTER TABLE beds DROP CONSTRAINT IF EXISTS ck_beds_type;
    UPDATE beds SET status = CASE WHEN status IN ('Available', 'Occupied') THEN 'Active' ELSE 'Inactive' END;
    ALTER TABLE beds
      DROP COLUMN IF EXISTS bed_type,
      ALTER COLUMN status SET DEFAULT 'Active',
      ALTER COLUMN row_position SET NOT NULL,
      ALTER COLUMN column_position SET NOT NULL,
      ADD CONSTRAINT ck_beds_status CHECK (status IN ('Active', 'Inactive')),
      ADD CONSTRAINT ck_beds_position CHECK (row_position >= 1 AND column_position >= 1),
      ADD CONSTRAINT fk_beds_bed_type FOREIGN KEY (bed_type_id, tenant_id) REFERENCES bed_types (id, tenant_id);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_beds_room_position ON beds (room_id, row_position, column_position);
    CREATE INDEX IF NOT EXISTS idx_beds_bed_type ON beds (bed_type_id);

    -- Admissions: bed_bookings becomes the admission record ---------------
    ALTER TABLE bed_bookings
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_status,
      ALTER COLUMN room_id DROP NOT NULL,
      ALTER COLUMN bed_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS admission_type VARCHAR(30),
      ADD COLUMN IF NOT EXISTS admission_reason TEXT,
      ADD COLUMN IF NOT EXISTS attending_doctor_id UUID REFERENCES doctors(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS department VARCHAR(150),
      ADD COLUMN IF NOT EXISTS created_by UUID,
      ADD COLUMN IF NOT EXISTS created_by_name VARCHAR(200),
      ADD COLUMN IF NOT EXISTS admitted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS discharge_requested_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS discharge_planned_date TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS discharge_reason TEXT,
      ADD COLUMN IF NOT EXISTS discharge_requested_by_name VARCHAR(200),
      ADD COLUMN IF NOT EXISTS discharge_notes TEXT,
      ADD COLUMN IF NOT EXISTS cancel_reason TEXT,
      ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS cancelled_by_name VARCHAR(200);

    UPDATE bed_bookings SET admitted_at = admission_date WHERE admitted_at IS NULL;
    UPDATE bed_bookings SET cancelled_at = GREATEST(updated_at, admission_date)
     WHERE booking_status = 'Cancelled' AND cancelled_at IS NULL;

    ALTER TABLE bed_bookings
      ADD CONSTRAINT ck_bed_bookings_status CHECK (
        booking_status IN ('Requested', 'Active', 'DischargeRequested', 'Discharged', 'Cancelled')
      ),
      ADD CONSTRAINT ck_bed_bookings_admission_type CHECK (
        admission_type IS NULL OR admission_type IN ('Emergency', 'Elective', 'Day Care', 'Referral')
      ),
      -- A patient in a bed has a room and a bed; one waiting for admission has neither.
      ADD CONSTRAINT ck_bed_bookings_location CHECK (
        (room_id IS NULL) = (bed_id IS NULL)
        AND (booking_status <> 'Requested' OR bed_id IS NULL)
        AND (booking_status NOT IN ('Active', 'DischargeRequested', 'Discharged') OR bed_id IS NOT NULL)
      ),
      ADD CONSTRAINT ck_bed_bookings_admitted CHECK (
        (booking_status IN ('Requested') OR (booking_status = 'Cancelled' AND bed_id IS NULL))
        OR admitted_at IS NOT NULL
      ),
      ADD CONSTRAINT ck_bed_bookings_discharge_request CHECK (
        booking_status <> 'DischargeRequested' OR discharge_requested_at IS NOT NULL
      ),
      ADD CONSTRAINT ck_bed_bookings_cancelled CHECK (
        booking_status <> 'Cancelled' OR cancelled_at IS NOT NULL
      ),
      ADD CONSTRAINT uq_bed_bookings_scope UNIQUE (id, tenant_id, branch_id);

    -- A bed holds one patient, and a patient has one open admission.
    DROP INDEX IF EXISTS uq_bed_bookings_active_bed;
    CREATE UNIQUE INDEX uq_bed_bookings_active_bed
      ON bed_bookings (bed_id) WHERE booking_status IN ('Active', 'DischargeRequested');
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_bookings_open_patient
      ON bed_bookings (tenant_id, patient_id)
      WHERE booking_status IN ('Requested', 'Active', 'DischargeRequested');
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_doctor ON bed_bookings (attending_doctor_id);

    -- Bed assignments: which bed an admission held, and when -------------
    CREATE TABLE IF NOT EXISTS bed_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      booking_id UUID NOT NULL,
      room_id UUID NOT NULL,
      bed_id UUID NOT NULL,
      started_at TIMESTAMPTZ NOT NULL,
      ended_at TIMESTAMPTZ,
      end_reason VARCHAR(20),
      transfer_reason TEXT,
      created_by UUID,
      created_by_name VARCHAR(200),
      ended_by_name VARCHAR(200),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT fk_bed_assignments_booking FOREIGN KEY (booking_id, tenant_id, branch_id)
        REFERENCES bed_bookings (id, tenant_id, branch_id),
      CONSTRAINT fk_bed_assignments_room FOREIGN KEY (room_id, tenant_id, branch_id)
        REFERENCES rooms (id, tenant_id, branch_id),
      CONSTRAINT fk_bed_assignments_bed FOREIGN KEY (bed_id, tenant_id, branch_id)
        REFERENCES beds (id, tenant_id, branch_id),
      CONSTRAINT ck_bed_assignments_end CHECK (
        (ended_at IS NULL) = (end_reason IS NULL)
        AND (end_reason IS NULL OR end_reason IN ('Transfer', 'Discharge', 'Cancel'))
        AND (ended_at IS NULL OR ended_at >= started_at)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_assignments_open_bed
      ON bed_assignments (bed_id) WHERE ended_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_assignments_open_booking
      ON bed_assignments (booking_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_bed_assignments_booking ON bed_assignments (booking_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_bed_assignments_room ON bed_assignments (room_id) WHERE ended_at IS NULL;

    INSERT INTO bed_assignments
      (tenant_id, branch_id, booking_id, room_id, bed_id, started_at, ended_at, end_reason, created_at)
    SELECT k.tenant_id, k.branch_id, k.id, k.room_id, k.bed_id, k.admission_date,
           CASE k.booking_status
             WHEN 'Discharged' THEN k.discharge_date
             WHEN 'Cancelled' THEN k.cancelled_at
           END,
           CASE k.booking_status
             WHEN 'Discharged' THEN 'Discharge'
             WHEN 'Cancelled' THEN 'Cancel'
           END,
           k.created_at
      FROM bed_bookings k
     WHERE k.bed_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM bed_assignments a WHERE a.booking_id = k.id);

    -- History of each admission --------------------------------------------
    CREATE TABLE IF NOT EXISTS bed_booking_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      booking_id UUID NOT NULL,
      event_type VARCHAR(30) NOT NULL,
      from_bed_id UUID REFERENCES beds(id),
      to_bed_id UUID REFERENCES beds(id),
      reason TEXT,
      performed_by UUID,
      performed_by_name VARCHAR(200),
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT fk_bed_booking_events_booking FOREIGN KEY (booking_id, tenant_id, branch_id)
        REFERENCES bed_bookings (id, tenant_id, branch_id),
      CONSTRAINT ck_bed_booking_events_type CHECK (event_type IN (
        'Requested', 'Admitted', 'Edited', 'Transferred', 'DischargeRequested',
        'DischargeRequestWithdrawn', 'Discharged', 'Cancelled'
      ))
    );
    CREATE INDEX IF NOT EXISTS idx_bed_booking_events_booking
      ON bed_booking_events (booking_id, occurred_at);

    INSERT INTO bed_booking_events (tenant_id, branch_id, booking_id, event_type, to_bed_id, reason, occurred_at)
    SELECT tenant_id, branch_id, id, 'Admitted', bed_id, remarks, admission_date
      FROM bed_bookings k
     WHERE NOT EXISTS (SELECT 1 FROM bed_booking_events e WHERE e.booking_id = k.id);
    INSERT INTO bed_booking_events (tenant_id, branch_id, booking_id, event_type, from_bed_id, occurred_at)
    SELECT tenant_id, branch_id, id, 'Discharged', bed_id, discharge_date
      FROM bed_bookings WHERE booking_status = 'Discharged';
    INSERT INTO bed_booking_events (tenant_id, branch_id, booking_id, event_type, from_bed_id, occurred_at)
    SELECT tenant_id, branch_id, id, 'Cancelled', bed_id, cancelled_at
      FROM bed_bookings WHERE booking_status = 'Cancelled';

    UPDATE rbac_modules
       SET description = 'Manage wards, rooms, room capacity and bed layouts'
     WHERE slug = 'ROOMS';
    UPDATE rbac_modules
       SET description = 'Manage beds, bed types and bed tags'
     WHERE slug = 'BEDS';
    UPDATE rbac_modules
       SET description = 'Admit, transfer and discharge patients, and manage the admission queue'
     WHERE slug = 'BED_BOOKINGS';
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(ROLLBACK_GUARD_SQL);
  pgm.sql(`
    DROP TABLE IF EXISTS bed_booking_events;
    DROP TABLE IF EXISTS bed_assignments;

    UPDATE bed_bookings SET booking_status = 'Active' WHERE booking_status = 'DischargeRequested';
    DROP INDEX IF EXISTS uq_bed_bookings_open_patient;
    DROP INDEX IF EXISTS idx_bed_bookings_doctor;
    DROP INDEX IF EXISTS uq_bed_bookings_active_bed;
    CREATE UNIQUE INDEX uq_bed_bookings_active_bed ON bed_bookings (bed_id) WHERE booking_status = 'Active';
    ALTER TABLE bed_bookings
      DROP CONSTRAINT IF EXISTS uq_bed_bookings_scope,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_cancelled,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_discharge_request,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_admitted,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_location,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_admission_type,
      DROP CONSTRAINT IF EXISTS ck_bed_bookings_status,
      DROP COLUMN IF EXISTS admission_type,
      DROP COLUMN IF EXISTS admission_reason,
      DROP COLUMN IF EXISTS attending_doctor_id,
      DROP COLUMN IF EXISTS department,
      DROP COLUMN IF EXISTS created_by,
      DROP COLUMN IF EXISTS created_by_name,
      DROP COLUMN IF EXISTS admitted_at,
      DROP COLUMN IF EXISTS discharge_requested_at,
      DROP COLUMN IF EXISTS discharge_planned_date,
      DROP COLUMN IF EXISTS discharge_reason,
      DROP COLUMN IF EXISTS discharge_requested_by_name,
      DROP COLUMN IF EXISTS discharge_notes,
      DROP COLUMN IF EXISTS cancel_reason,
      DROP COLUMN IF EXISTS cancelled_at,
      DROP COLUMN IF EXISTS cancelled_by_name,
      ALTER COLUMN room_id SET NOT NULL,
      ALTER COLUMN bed_id SET NOT NULL,
      ADD CONSTRAINT ck_bed_bookings_status CHECK (booking_status IN ('Active', 'Discharged', 'Cancelled'));

    ALTER TABLE beds
      DROP CONSTRAINT IF EXISTS fk_beds_bed_type,
      DROP CONSTRAINT IF EXISTS ck_beds_position,
      DROP CONSTRAINT IF EXISTS ck_beds_status,
      ADD COLUMN IF NOT EXISTS bed_type VARCHAR(50);
    UPDATE beds d SET bed_type = t.name FROM bed_types t
     WHERE t.id = d.bed_type_id AND t.name IN ('General', 'ICU', 'Private');
    UPDATE beds d SET status = CASE
        WHEN EXISTS (SELECT 1 FROM bed_bookings k WHERE k.bed_id = d.id AND k.booking_status = 'Active') THEN 'Occupied'
        WHEN EXISTS (SELECT 1 FROM bed_tag_links l JOIN bed_tags t ON t.id = l.tag_id
                      WHERE l.bed_id = d.id AND t.name = 'Maintenance') THEN 'Maintenance'
        WHEN d.status = 'Active' THEN 'Available'
        ELSE 'Inactive' END;
    DROP INDEX IF EXISTS uq_beds_room_position;
    DROP INDEX IF EXISTS idx_beds_bed_type;
    ALTER TABLE beds
      DROP COLUMN IF EXISTS bed_name,
      DROP COLUMN IF EXISTS bed_type_id,
      DROP COLUMN IF EXISTS row_position,
      DROP COLUMN IF EXISTS column_position,
      ALTER COLUMN status SET DEFAULT 'Available',
      ADD CONSTRAINT ck_beds_type CHECK (bed_type IS NULL OR bed_type IN ('General', 'ICU', 'Private')),
      ADD CONSTRAINT ck_beds_status CHECK (status IN ('Available', 'Occupied', 'Maintenance', 'Inactive'));

    DROP TABLE IF EXISTS bed_tag_links;
    DROP TABLE IF EXISTS bed_tags;
    DROP TABLE IF EXISTS bed_types;

    ALTER TABLE rooms
      DROP CONSTRAINT IF EXISTS ck_rooms_layout,
      DROP CONSTRAINT IF EXISTS ck_rooms_capacity,
      DROP CONSTRAINT IF EXISTS fk_rooms_ward,
      DROP COLUMN IF EXISTS ward_id,
      DROP COLUMN IF EXISTS capacity,
      DROP COLUMN IF EXISTS layout_rows,
      DROP COLUMN IF EXISTS layout_columns;
    DROP TABLE IF EXISTS wards;
  `);
}

/**
 * Stops the migration, before it changes anything, when existing data breaks a rule it
 * adds. The whole migration runs in one transaction, so nothing is left half done.
 */
export const PREFLIGHT_SQL = `
DO $preflight$
DECLARE
  patient_list TEXT;
  room_list TEXT;
BEGIN
  SELECT string_agg(format('patient %s (tenant %s): %s open bookings', patient_id, tenant_id, n), '; ')
    INTO patient_list
    FROM (SELECT tenant_id, patient_id, COUNT(*) AS n
            FROM bed_bookings
           WHERE booking_status = 'Active'
           GROUP BY tenant_id, patient_id
          HAVING COUNT(*) > 1
           ORDER BY tenant_id, patient_id
           LIMIT 20) x;
  IF patient_list IS NOT NULL THEN
    RAISE EXCEPTION 'Admissions migration stopped: some patients have more than one open bed booking, and a patient may now have only one open admission. Nothing was changed.'
      USING DETAIL = patient_list,
            HINT = 'List them with sql/audit_admissions_migration_1804600000000.sql. For each patient, discharge (with the real discharge date) or cancel the bookings that are not the current stay, then run the migration again.';
  END IF;

  SELECT string_agg(format('room %s (tenant %s): %s beds', room_id, tenant_id, n), '; ')
    INTO room_list
    FROM (SELECT d.room_id, d.tenant_id, COUNT(*) AS n
            FROM beds d
           GROUP BY d.room_id, d.tenant_id
          HAVING COUNT(*) > 500
           ORDER BY d.tenant_id, d.room_id
           LIMIT 20) x;
  IF room_list IS NOT NULL THEN
    RAISE EXCEPTION 'Admissions migration stopped: some rooms have more than 500 beds, the largest room capacity. Nothing was changed.'
      USING DETAIL = room_list,
            HINT = 'List them with sql/audit_admissions_migration_1804600000000.sql. Split each into rooms of at most 500 beds, then run the migration again.';
  END IF;
END
$preflight$;
`;

/**
 * Refuses the rollback while admissions exist that the old schema cannot hold: requests
 * waiting for a bed, and requests cancelled before getting one. The old bed_bookings
 * needs a bed on every row, and deleting them would lose clinical records.
 */
export const ROLLBACK_GUARD_SQL = `
DO $guard$
DECLARE
  bedless INTEGER;
BEGIN
  SELECT COUNT(*) INTO bedless FROM bed_bookings WHERE bed_id IS NULL;
  IF bedless > 0 THEN
    RAISE EXCEPTION 'Rollback refused: % admission record(s) have no bed (waiting or cancelled requests), which the previous schema cannot hold. Nothing was changed.', bedless
      USING HINT = 'Export these rows (SELECT * FROM bed_bookings WHERE bed_id IS NULL) and decide what to keep before rolling back; this rollback will not delete them.';
  END IF;
END
$guard$;
`;
