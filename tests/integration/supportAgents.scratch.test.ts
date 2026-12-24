import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { supportService } from '@/modules/support/support.service.js';

/**
 * Support agents come from User Accounts: active staff accounts whose role may work
 * support tickets (Roles & Permissions). Assigning a ticket notifies the new agent.
 *
 * Skipped unless SCRATCH_DATABASE_URL points at a Postgres the test may create a database in.
 */
const ADMIN_URL = process.env['SCRATCH_DATABASE_URL'];
const DB = `support_agents_test_${process.pid}`;

const DESK = '40000000-0000-4000-8000-000000000001'; // role "Support Desk", named
const DESK_NO_NAME = '40000000-0000-4000-8000-000000000002'; // role "Support Desk", no name
const RECEPTION = '40000000-0000-4000-8000-000000000003'; // role without support permission
const INACTIVE = '40000000-0000-4000-8000-000000000004';
const PATIENT = '40000000-0000-4000-8000-000000000005'; // a patient, even with a permitted role name
const ACTOR = '40000000-0000-4000-8000-000000000006'; // the admin who assigns
const LEGACY_ADMIN = '50000000-0000-4000-8000-000000000001'; // an admin_users login
const TICKET = '60000000-0000-4000-8000-000000000001';
const LEGACY_TICKET = '60000000-0000-4000-8000-000000000002';

const sendToUser = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('@/modules/notifications/notification.service.js', () => ({
  notificationService: { sendToUser },
}));
vi.mock('@/modules/rbac/rbac.service.js', () => ({
  rbacService: {
    hasPermission: vi.fn((role: string, slug: string, action: string) =>
      Promise.resolve(
        ['support desk', 'super admin'].includes(role.toLowerCase()) &&
          ['PATIENT_SUPPORT', 'DOCTOR_SUPPORT'].includes(slug) &&
          action === 'update',
      ),
    ),
  },
}));

describe.skipIf(!ADMIN_URL)('Support agents from User Accounts', () => {
  let server: pg.Client;
  let db: pg.Pool;
  let support: typeof supportService;

  beforeAll(async () => {
    server = new pg.Client({ connectionString: ADMIN_URL });
    await server.connect();
    await server.query(`CREATE DATABASE ${DB}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DB}`;
    vi.stubEnv('TEST_DATABASE_URL', url.toString());
    vi.resetModules();
    ({ pool: db } = await import('@/db/pool.js'));
    await db.query(`
      CREATE TABLE user_accounts (id uuid PRIMARY KEY, username text, role text, status text,
        first_name text, last_name text);
      CREATE TABLE admin_users (id uuid PRIMARY KEY, name text, username text, role text, status text);
      CREATE TABLE users (id uuid PRIMARY KEY, full_name text, email text, mobile_number text);
      CREATE TABLE patients (id uuid PRIMARY KEY, user_account_id uuid, name text, phone text);
      CREATE TABLE hospitals (id uuid PRIMARY KEY, name text);
      CREATE TABLE hospital_branches (id uuid PRIMARY KEY, name text);
      CREATE TABLE doctors (id uuid PRIMARY KEY, user_account_id uuid, name text, email text, phone text,
        specialization text, qualification text, hospital_id uuid, branch_id uuid);
      CREATE TABLE support_tickets (id uuid PRIMARY KEY, ticket_number text, user_id uuid, user_type text,
        subject text, status text DEFAULT 'OPEN', priority text DEFAULT 'MEDIUM', category text,
        assigned_to uuid, resolution_notes text, resolved_at timestamptz, closed_at timestamptz,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE support_ticket_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid,
        sender_type text, sender_id uuid, sender_name text, message_type text, message text,
        attachments jsonb, created_at timestamptz DEFAULT now());
      CREATE TABLE support_ticket_audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid,
        actor_id uuid, action text, old_value jsonb, new_value jsonb, created_at timestamptz DEFAULT now());
    `);
    ({ supportService: support } = await import('@/modules/support/support.service.js'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.end();
    await server?.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await server?.end();
  });

  beforeEach(async () => {
    sendToUser.mockClear();
    await db.query(`
      TRUNCATE user_accounts, admin_users, support_tickets, support_ticket_messages, support_ticket_audit_logs;
      INSERT INTO user_accounts (id, username, role, status, first_name, last_name) VALUES
        ('${DESK}', 'kavya@example.com', 'Support Desk', 'ACTIVE', 'Kavya', 'R'),
        ('${DESK_NO_NAME}', 'desk2@example.com', 'support desk', 'ACTIVE', NULL, NULL),
        ('${RECEPTION}', 'front@example.com', 'Reception', 'ACTIVE', 'Front', 'Desk'),
        ('${INACTIVE}', 'gone@example.com', 'Support Desk', 'INACTIVE', 'Gone', NULL),
        ('${PATIENT}', '9000000001', 'patient', 'ACTIVE', 'Meena', NULL),
        ('${ACTOR}', 'boss@example.com', 'Super admin', 'ACTIVE', 'Priya', NULL);
      INSERT INTO admin_users (id, name, username, role, status) VALUES
        ('${LEGACY_ADMIN}', 'Bharathi', 'bharathi@example.com', 'Lab Admin', 'ACTIVE');
      INSERT INTO support_tickets (id, ticket_number, user_id, user_type, subject, category, assigned_to) VALUES
        ('${TICKET}', 'TKT-2001', gen_random_uuid(), 'PATIENT', 'Cannot see my prescription', 'PRESCRIPTIONS', NULL),
        ('${LEGACY_TICKET}', 'TKT-2002', gen_random_uuid(), 'DOCTOR', 'Slot problem', 'APPOINTMENTS', '${LEGACY_ADMIN}');
    `);
  });

  it('lists only active staff accounts whose role may work support tickets', async () => {
    const agents = await support.getActiveAgents();
    expect(agents.map((a) => [a.id, a.name])).toEqual([
      [DESK_NO_NAME, 'desk2@example.com'],
      [DESK, 'Kavya R'],
      [ACTOR, 'Priya'],
    ]);
  });

  it('assigns a ticket to an agent and notifies only that agent', async () => {
    await support.assignTicket(TICKET, ACTOR, DESK);

    const ticket = await support.getAdminTicketDetails(TICKET);
    expect(ticket.ticket.assigned_to).toBe(DESK);
    expect(ticket.ticket.assigned_agent_name).toBe('Kavya R');
    const { rows } = await db.query(`SELECT message FROM support_ticket_messages WHERE ticket_id = $1`, [TICKET]);
    expect(rows).toEqual([{ message: 'Ticket assigned to Kavya R.' }]);

    expect(sendToUser).toHaveBeenCalledOnce();
    const [userId, payload] = sendToUser.mock.calls[0]!;
    expect(userId).toBe(DESK);
    expect(payload).toMatchObject({
      type: 'SUPPORT_TICKET_ASSIGNED',
      title: 'Ticket TKT-2001 assigned to you',
      entityType: 'SUPPORT_TICKET',
      entityId: TICKET,
      data: { ticketId: TICKET, userType: 'PATIENT' },
    });
  });

  it('notifies through the properties update too, but not on self-assignment or no change', async () => {
    await support.updateTicketProperties(TICKET, ACTOR, { assignedTo: DESK_NO_NAME });
    expect(sendToUser).toHaveBeenCalledOnce();
    expect(sendToUser.mock.calls[0]![0]).toBe(DESK_NO_NAME);

    sendToUser.mockClear();
    await support.updateTicketProperties(TICKET, ACTOR, { assignedTo: DESK_NO_NAME, priority: 'HIGH' });
    await support.assignTicket(TICKET, ACTOR, ACTOR);
    await support.assignTicket(TICKET, ACTOR, null);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it('refuses accounts that cannot work support tickets', async () => {
    await expect(support.assignTicket(TICKET, ACTOR, RECEPTION)).rejects.toThrow(/cannot work support tickets/);
    await expect(support.assignTicket(TICKET, ACTOR, INACTIVE)).rejects.toThrow(/inactive/);
    await expect(support.assignTicket(TICKET, ACTOR, PATIENT)).rejects.toThrow(/does not exist/);
    await expect(support.assignTicket(TICKET, ACTOR, LEGACY_ADMIN)).rejects.toThrow(/does not exist/);
    await expect(
      support.updateTicketProperties(TICKET, ACTOR, { assignedTo: RECEPTION }),
    ).rejects.toThrow(/cannot work support tickets/);
    expect(sendToUser).not.toHaveBeenCalled();
  });

  it('refuses a rollback that would drop assignments to user accounts', async () => {
    const migration = await import('../../migrations/1805400000000_drop-support-ticket-assignee-fk.js');
    const statements: string[] = [];
    await migration.down({
      sql: (q: string) => statements.push(q),
      addConstraint: () => undefined,
    } as unknown as Parameters<typeof migration.down>[0]);
    const guard = statements[0]!;

    await support.assignTicket(TICKET, ACTOR, DESK);
    await expect(db.query(guard)).rejects.toThrow(/Cannot roll back: 1 support ticket/);
    const { rows } = await db.query(`SELECT assigned_to FROM support_tickets WHERE id = $1`, [TICKET]);
    expect(rows[0].assigned_to).toBe(DESK);

    await support.assignTicket(TICKET, ACTOR, null);
    await expect(db.query(guard)).resolves.toBeDefined();
  });

  it('keeps the name of a ticket assigned earlier to an admin_users login', async () => {
    const { tickets } = await support.getAdminTickets({});
    const legacy = tickets.find((t) => t.id === LEGACY_TICKET)!;
    expect(legacy.assigned_to).toBe(LEGACY_ADMIN);
    expect(legacy.assigned_agent_name).toBe('Bharathi');
  });
});
