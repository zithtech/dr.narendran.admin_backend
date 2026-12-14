/**
 * Makes sure the columns behind previous visits exist, so the module works on
 * a database where migration 1803600000000 has not been applied yet (the same
 * approach as ensureMedicalHistoryTables). The migration remains the record of
 * the schema; this only adds what is missing, and is idempotent.
 *
 *  - patients.is_existing_patient   BOOLEAN NOT NULL DEFAULT FALSE
 *  - patients.previous_visits       JSONB   NOT NULL DEFAULT '[]'
 *  - patient_medical_documents.previous_visit_id  UUID
 *
 * It also drops any foreign key left on previous_visit_id: visit ids now live
 * inside patients.previous_visits, so a key pointing at the old
 * patient_previous_visits table rejects every document linked to a visit.
 *
 * The catalog is checked first and DDL runs only when something is missing or
 * left over, so the normal case takes no table lock. Checked once per database.
 */
const ensured = new Map<string, Promise<void>>();

const REQUIRED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  {
    table: 'patients',
    column: 'is_existing_patient',
    ddl: `ALTER TABLE patients ADD COLUMN IF NOT EXISTS is_existing_patient BOOLEAN NOT NULL DEFAULT FALSE`,
  },
  {
    table: 'patients',
    column: 'previous_visits',
    ddl: `ALTER TABLE patients ADD COLUMN IF NOT EXISTS previous_visits JSONB NOT NULL DEFAULT '[]'::jsonb`,
  },
  {
    table: 'patient_medical_documents',
    column: 'previous_visit_id',
    ddl: `ALTER TABLE patient_medical_documents ADD COLUMN IF NOT EXISTS previous_visit_id UUID`,
  },
];

async function run(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }): Promise<void> {
  const { rows } = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (table_name, column_name) IN (
          ('patients', 'is_existing_patient'),
          ('patients', 'previous_visits'),
          ('patient_medical_documents', 'previous_visit_id'))`,
  );
  const present = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  for (const col of REQUIRED_COLUMNS) {
    if (!present.has(`${col.table}.${col.column}`)) {
      await client.query(col.ddl);
    }
  }

  const fks = await client.query(
    `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f'
        AND c.conrelid = to_regclass('patient_medical_documents')
        AND a.attname = 'previous_visit_id'`,
  );
  for (const { conname } of fks.rows) {
    await client.query(
      `ALTER TABLE patient_medical_documents DROP CONSTRAINT IF EXISTS "${String(conname).replace(/"/g, '""')}"`,
    );
  }
}

export async function ensurePreviousVisitsSchema(client: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}): Promise<void> {
  // Tenants use separate databases, so remember the result per database.
  const key =
    (client as { connectionParameters?: { database?: string } }).connectionParameters?.database ??
    (await client.query(`SELECT current_database() AS db`)).rows[0]?.db ??
    'default';
  let pending = ensured.get(key);
  if (!pending) {
    pending = run(client).catch((err) => {
      ensured.delete(key); // retry on the next request
      throw err;
    });
    ensured.set(key, pending);
  }
  return pending;
}
