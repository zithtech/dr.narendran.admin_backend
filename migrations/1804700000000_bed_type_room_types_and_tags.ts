import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Links room types, bed types and bed tags, as each hospital configures them:
 * - a bed type lists the room types it can be used in (bed_types.room_types);
 * - a bed type lists the tags its beds can carry (bed_type_tags);
 * - Isolation becomes a room type, and a Ventilator tag is added for ICU beds.
 *
 * Existing data stays valid: every bed type is allowed in the room types its beds are
 * already in, and every tag already on a bed is linked to that bed's type. Tags that no
 * default places get every bed type, as before. Row level security on bed_type_tags is
 * added by the existing trg_enforce_tenant_isolation event trigger.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE rooms DROP CONSTRAINT IF EXISTS ck_rooms_type;
    ALTER TABLE rooms ADD CONSTRAINT ck_rooms_type
      CHECK (room_type IN ('General', 'Private', 'ICU', 'Isolation'));

    -- Room types each bed type can be used in --------------------------------
    ALTER TABLE bed_types ADD COLUMN IF NOT EXISTS room_types TEXT[];

    UPDATE bed_types t
       SET room_types = ARRAY(
         SELECT DISTINCT x FROM unnest(
           CASE LOWER(t.name)
             WHEN 'general' THEN ARRAY['General']
             WHEN 'icu' THEN ARRAY['ICU']
             WHEN 'private' THEN ARRAY['Private']
             WHEN 'isolation' THEN ARRAY['Isolation']
             ELSE ARRAY[]::text[]
           END
           || ARRAY(SELECT r.room_type::text FROM beds d JOIN rooms r ON r.id = d.room_id
                     WHERE d.bed_type_id = t.id)
         ) AS x ORDER BY x)
     WHERE t.room_types IS NULL;

    -- A type with no default and no beds yet stays usable everywhere.
    UPDATE bed_types SET room_types = ARRAY['General', 'Private', 'ICU', 'Isolation']
     WHERE cardinality(room_types) = 0;

    ALTER TABLE bed_types
      ALTER COLUMN room_types SET DEFAULT ARRAY['General', 'Private', 'ICU', 'Isolation'],
      ALTER COLUMN room_types SET NOT NULL,
      ADD CONSTRAINT ck_bed_types_room_types CHECK (
        cardinality(room_types) >= 1
        AND room_types <@ ARRAY['General', 'Private', 'ICU', 'Isolation']::text[]
      );

    -- Tags each bed type can carry --------------------------------------------
    CREATE TABLE IF NOT EXISTS bed_type_tags (
      bed_type_id UUID NOT NULL,
      tag_id UUID NOT NULL,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bed_type_id, tag_id),
      CONSTRAINT fk_bed_type_tags_type FOREIGN KEY (bed_type_id, tenant_id)
        REFERENCES bed_types (id, tenant_id) ON DELETE CASCADE,
      CONSTRAINT fk_bed_type_tags_tag FOREIGN KEY (tag_id, tenant_id)
        REFERENCES bed_tags (id, tenant_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_bed_type_tags_tag ON bed_type_tags (tag_id);

    INSERT INTO bed_tags (tenant_id, name, description)
    SELECT id, 'Ventilator', 'Mechanical ventilator at the bed' FROM tenants
    ON CONFLICT DO NOTHING;

    -- Starting links: oxygen and maintenance for every type, the rest where they belong.
    INSERT INTO bed_type_tags (bed_type_id, tag_id, tenant_id)
    SELECT t.id, g.id, t.tenant_id
      FROM bed_types t JOIN bed_tags g ON g.tenant_id = t.tenant_id
     WHERE LOWER(g.name) IN ('oxygen', 'maintenance')
        OR (LOWER(g.name) = 'isolation' AND LOWER(t.name) = 'isolation')
        OR (LOWER(g.name) IN ('special equipment', 'ventilator') AND LOWER(t.name) = 'icu')
    ON CONFLICT DO NOTHING;

    -- Every tag already on a bed stays allowed for that bed's type.
    INSERT INTO bed_type_tags (bed_type_id, tag_id, tenant_id)
    SELECT DISTINCT d.bed_type_id, l.tag_id, d.tenant_id
      FROM bed_tag_links l JOIN beds d ON d.id = l.bed_id
     WHERE d.bed_type_id IS NOT NULL
    ON CONFLICT DO NOTHING;

    -- Tags no default places keep working with every bed type.
    INSERT INTO bed_type_tags (bed_type_id, tag_id, tenant_id)
    SELECT t.id, g.id, t.tenant_id
      FROM bed_tags g JOIN bed_types t ON t.tenant_id = g.tenant_id
     WHERE NOT EXISTS (SELECT 1 FROM bed_type_tags x WHERE x.tag_id = g.id)
    ON CONFLICT DO NOTHING;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    DROP TABLE IF EXISTS bed_type_tags;
    DELETE FROM bed_tags g
     WHERE g.name = 'Ventilator'
       AND NOT EXISTS (SELECT 1 FROM bed_tag_links l WHERE l.tag_id = g.id);
    ALTER TABLE bed_types DROP CONSTRAINT IF EXISTS ck_bed_types_room_types;
    ALTER TABLE bed_types DROP COLUMN IF EXISTS room_types;

    -- Isolation rooms go back to General, the closest of the original types.
    UPDATE rooms SET room_type = 'General' WHERE room_type = 'Isolation';
    ALTER TABLE rooms DROP CONSTRAINT IF EXISTS ck_rooms_type;
    ALTER TABLE rooms ADD CONSTRAINT ck_rooms_type
      CHECK (room_type IN ('General', 'Private', 'ICU'));
  `);
}
