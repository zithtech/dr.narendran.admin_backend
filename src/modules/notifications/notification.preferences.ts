import { query, queryOne } from '@/db/query.js';
import { logger } from '@/lib/logger.js';

import {
  categoryOfType,
  type NotificationCategory,
  OPTIONAL_CATEGORIES,
} from './notification.categories.js';

/**
 * Per-user notification preferences: the optional categories a user has
 * switched off. Stored in notification_preferences (one row per user, keyed
 * by any of the user's ids), not in user_preferences, whose save replaces the
 * whole document and would silently drop these settings.
 */

export type NotificationPreferences = Record<NotificationCategory, boolean>;

function allEnabled(): NotificationPreferences {
  return {
    appointments: true,
    reminders: true,
    prescriptions: true,
    records: true,
    chat: true,
    announcements: true,
    system: true,
  };
}

function fromDisabled(disabled: readonly string[]): NotificationPreferences {
  const prefs = allEnabled();
  for (const category of OPTIONAL_CATEGORIES) {
    if (disabled.includes(category)) prefs[category] = false;
  }
  return prefs;
}

export const notificationPreferences = {
  async get(userId: string): Promise<NotificationPreferences> {
    const row = await queryOne<{ disabled_categories: string[] | null }>(
      `SELECT disabled_categories FROM notification_preferences WHERE user_id = $1::uuid`,
      [userId],
    );
    return fromDisabled(row?.disabled_categories ?? []);
  },

  /**
   * Merge the given switches into the stored ones. `system` cannot be turned off.
   *
   * Done in one upsert so the merge happens in the database against the row's
   * current value: two overlapping requests (quick toggles) each apply their
   * own change instead of the later one overwriting the earlier one with a
   * stale read. ON CONFLICT also serializes two first-time inserts.
   */
  async update(userId: string, changes: Partial<Record<string, unknown>>): Promise<NotificationPreferences> {
    const disable: string[] = [];
    const enable: string[] = [];
    for (const category of OPTIONAL_CATEGORIES) {
      const value = changes[category];
      if (value === false) disable.push(category);
      else if (value === true) enable.push(category);
    }
    const row = await queryOne<{ disabled_categories: string[] | null }>(
      `INSERT INTO notification_preferences (user_id, disabled_categories, updated_at)
       VALUES ($1::uuid, $2::text[], now())
       ON CONFLICT (user_id) DO UPDATE
       SET disabled_categories = ARRAY(
             SELECT DISTINCT category
             FROM unnest(
               COALESCE(notification_preferences.disabled_categories, '{}'::text[]) || $2::text[]
             ) AS category
             WHERE NOT (category = ANY($3::text[]))
             ORDER BY category
           ),
           updated_at = now()
       RETURNING disabled_categories`,
      [userId, disable, enable],
    );
    return fromDisabled(row?.disabled_categories ?? disable);
  },

  /**
   * Whether a notification of this type may be created for any of these ids.
   * Fails open: if preferences cannot be read, the notification is sent.
   */
  async allows(userIds: string[], type: string): Promise<boolean> {
    const category = categoryOfType(type);
    if (!(OPTIONAL_CATEGORIES as readonly string[]).includes(category)) return true;
    const ids = userIds.filter(Boolean);
    if (ids.length === 0) return true;
    try {
      const row = await queryOne<{ blocked: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM notification_preferences
           WHERE user_id = ANY($1::uuid[]) AND $2 = ANY(disabled_categories)
         ) AS blocked`,
        [ids, category],
      );
      return !row?.blocked;
    } catch (err) {
      logger.warn({ err, category }, '[Notification] Could not read preferences; sending anyway');
      return true;
    }
  },
};
