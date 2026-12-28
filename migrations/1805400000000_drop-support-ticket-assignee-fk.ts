import { type MigrationBuilder } from 'node-pg-migrate';

/**
 * Support tickets are now assigned to user accounts whose role may work support
 * tickets, so assigned_to no longer points only at admin_users. Tickets already
 * assigned to an admin_users login keep that id and its name.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.dropConstraint('support_tickets', 'support_tickets_assigned_to_fkey', { ifExists: true });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Tickets assigned to user accounts would break the old key. Rather than clear those
  // assignments, refuse: reassign or unassign them first, then roll back.
  pgm.sql(`
    DO $$
    DECLARE stranded integer;
    BEGIN
      SELECT count(*) INTO stranded FROM support_tickets t
      WHERE t.assigned_to IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM admin_users a WHERE a.id = t.assigned_to);
      IF stranded > 0 THEN
        RAISE EXCEPTION 'Cannot roll back: % support ticket(s) are assigned to user accounts. Reassign them to admin_users logins or unassign them first.', stranded;
      END IF;
    END $$;
  `);
  pgm.addConstraint('support_tickets', 'support_tickets_assigned_to_fkey', {
    foreignKeys: { columns: 'assigned_to', references: 'admin_users(id)', onDelete: 'SET NULL' },
  });
}
