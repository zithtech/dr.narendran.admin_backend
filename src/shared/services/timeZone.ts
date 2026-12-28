import { z } from 'zod';

import { pool } from '@/db/pool.js';

/**
 * Zones that Chrome still reports under their old name. The database may know only the
 * current one: "Asia/Calcutta" is what Chrome sends from India.
 */
const CURRENT_NAMES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return /^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz);
  } catch {
    return false;
  }
}

/** Query parameter `tz`: the viewer's IANA zone, which months are counted in. */
export const timeZoneSchema = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z
    .string()
    .max(64)
    .refine(isTimeZone, { message: 'tz must be an IANA time zone such as Asia/Kolkata' })
    .default('UTC'),
);

let knownZones: Promise<Set<string>> | null = null;

/** The name the database uses for a zone; UTC when it has none, instead of a failed query. */
export async function databaseTimeZone(tz: string): Promise<string> {
  if (tz === 'UTC') return tz;
  knownZones ??= pool
    .query<{ name: string }>('SELECT name FROM pg_timezone_names')
    .then(({ rows }) => new Set(rows.map((row) => row.name)));
  try {
    const zones = await knownZones;
    return [tz, CURRENT_NAMES[tz]].find((name) => name !== undefined && zones.has(name)) ?? 'UTC';
  } catch (err) {
    knownZones = null; // asked again next time
    throw err;
  }
}
