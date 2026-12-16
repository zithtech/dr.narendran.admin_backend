import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Rooms, beds and bed bookings.
 *
 * tenant_id and branch_id are repeated on every table and tied together with
 * composite foreign keys, so a bed can never sit in another branch's room and a
 * booking can never mix tenants or branches. Row level security is added by the
 * existing trg_enforce_tenant_isolation event trigger.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS rooms (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      room_number VARCHAR(50) NOT NULL,
      room_name VARCHAR(100),
      room_type VARCHAR(50) NOT NULL,
      floor VARCHAR(50),
      description TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'Active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_rooms_type CHECK (room_type IN ('General', 'Private', 'ICU')),
      CONSTRAINT ck_rooms_status CHECK (status IN ('Active', 'Inactive')),
      CONSTRAINT uq_rooms_scope UNIQUE (id, tenant_id, branch_id)
    );

    -- Case-insensitive, so "a101" and "A101" are the same room.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_rooms_branch_number
      ON rooms (tenant_id, branch_id, LOWER(room_number));

    CREATE TABLE IF NOT EXISTS beds (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      room_id UUID NOT NULL,
      bed_number VARCHAR(50) NOT NULL,
      bed_type VARCHAR(50),
      status VARCHAR(20) NOT NULL DEFAULT 'Available',
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_beds_type CHECK (bed_type IS NULL OR bed_type IN ('General', 'ICU', 'Private')),
      CONSTRAINT ck_beds_status CHECK (status IN ('Available', 'Occupied', 'Maintenance', 'Inactive')),
      CONSTRAINT fk_beds_room FOREIGN KEY (room_id, tenant_id, branch_id)
        REFERENCES rooms (id, tenant_id, branch_id),
      CONSTRAINT uq_beds_scope UNIQUE (id, tenant_id, branch_id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_beds_room_number ON beds (room_id, LOWER(bed_number));
    CREATE INDEX IF NOT EXISTS idx_beds_branch_status ON beds (tenant_id, branch_id, status);

    CREATE TABLE IF NOT EXISTS bed_bookings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      branch_id UUID NOT NULL REFERENCES hospital_branches(id),
      patient_id UUID NOT NULL REFERENCES patients(id),
      room_id UUID NOT NULL,
      bed_id UUID NOT NULL,
      admission_date TIMESTAMPTZ NOT NULL,
      discharge_date TIMESTAMPTZ,
      booking_status VARCHAR(20) NOT NULL DEFAULT 'Active',
      remarks TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT ck_bed_bookings_status CHECK (booking_status IN ('Active', 'Discharged', 'Cancelled')),
      CONSTRAINT ck_bed_bookings_discharge CHECK (
        (booking_status = 'Discharged') = (discharge_date IS NOT NULL)
        AND (discharge_date IS NULL OR discharge_date >= admission_date)
      ),
      CONSTRAINT fk_bed_bookings_room FOREIGN KEY (room_id, tenant_id, branch_id)
        REFERENCES rooms (id, tenant_id, branch_id),
      CONSTRAINT fk_bed_bookings_bed FOREIGN KEY (bed_id, tenant_id, branch_id)
        REFERENCES beds (id, tenant_id, branch_id)
    );

    -- A bed has at most one active booking.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bed_bookings_active_bed
      ON bed_bookings (bed_id) WHERE booking_status = 'Active';
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_branch_status
      ON bed_bookings (tenant_id, branch_id, booking_status);
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_patient ON bed_bookings (patient_id);
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_room ON bed_bookings (room_id);
    CREATE INDEX IF NOT EXISTS idx_bed_bookings_bed ON bed_bookings (bed_id);

    INSERT INTO rbac_modules (slug, name, description) VALUES
      ('ROOMS', 'Room Management', 'Manage hospital rooms, room types, floors and availability'),
      ('BEDS', 'Bed Management', 'Manage beds in each room and their current status'),
      ('BED_BOOKINGS', 'Bed Booking', 'Assign beds to patients, discharge patients and cancel bookings')
    ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description;

    -- Starting permissions, editable in Roles & Permissions: each role gets what it
    -- already has on Branches. Create also gives Update here: a role that can admit a
    -- patient must be able to discharge them. Bed bookings show patient names, so a
    -- role also needs to be able to see Patients.
    INSERT INTO rbac_role_permissions
      (role_name, module_slug, can_read, can_write, can_delete, can_create, can_update, can_manage)
    SELECT b.role_name, m.slug, b.can_read, b.can_write, b.can_delete, b.can_create,
           (b.can_update OR b.can_create), b.can_manage
      FROM rbac_role_permissions b
      CROSS JOIN (VALUES ('ROOMS'), ('BEDS'), ('BED_BOOKINGS')) AS m(slug)
     WHERE b.module_slug = 'BRANCHES'
       AND (b.can_read OR b.can_manage)
       AND (
         m.slug <> 'BED_BOOKINGS'
         OR EXISTS (
           SELECT 1 FROM rbac_role_permissions p
            WHERE p.role_name = b.role_name
              AND p.module_slug = 'PATIENTS'
              AND (p.can_read OR p.can_manage)
         )
       )
    ON CONFLICT (role_name, module_slug) DO NOTHING;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS bed_bookings;
    DROP TABLE IF EXISTS beds;
    DROP TABLE IF EXISTS rooms;
    DELETE FROM rbac_role_permissions WHERE module_slug IN ('ROOMS', 'BEDS', 'BED_BOOKINGS');
    DELETE FROM rbac_modules WHERE slug IN ('ROOMS', 'BEDS', 'BED_BOOKINGS');
  `);
}
