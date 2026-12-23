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
  // Ids that are not admin_users would break the old key, so clear them first.
  pgm.sql(`
    UPDATE support_tickets t SET assigned_to = NULL
    WHERE t.assigned_to IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM admin_users a WHERE a.id = t.assigned_to)
  `);
  pgm.addConstraint('support_tickets', 'support_tickets_assigned_to_fkey', {
    foreignKeys: { columns: 'assigned_to', references: 'admin_users(id)', onDelete: 'SET NULL' },
  });
}
