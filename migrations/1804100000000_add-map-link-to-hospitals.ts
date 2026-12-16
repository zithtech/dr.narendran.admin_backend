import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS map_link TEXT;');
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE hospitals DROP COLUMN IF EXISTS map_link;');
}
