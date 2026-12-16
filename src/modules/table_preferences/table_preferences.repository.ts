import {query, queryOne} from '@/db/query.js';

import type {TablePreferences} from './table_preferences.schema.js';

export async function find(
  userId: string,
  tableKey: string,
): Promise<TablePreferences | null> {
  const row = await queryOne<{prefs: TablePreferences}>(
    `SELECT prefs
     FROM table_view_preferences
     WHERE user_id = $1::uuid AND table_key = $2`,
    [userId, tableKey],
  );
  return row?.prefs ?? null;
}

export async function save(
  userId: string,
  tableKey: string,
  prefs: TablePreferences,
): Promise<void> {
  await query(
    `INSERT INTO table_view_preferences (user_id, table_key, prefs, updated_at)
     VALUES ($1::uuid, $2, $3::jsonb, now())
     ON CONFLICT (user_id, table_key) DO UPDATE
     SET prefs = EXCLUDED.prefs, updated_at = now()`,
    [userId, tableKey, JSON.stringify(prefs)],
  );
}

export async function remove(userId: string, tableKey: string): Promise<void> {
  await query(
    `DELETE FROM table_view_preferences
     WHERE user_id = $1::uuid AND table_key = $2`,
    [userId, tableKey],
  );
}
