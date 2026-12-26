import path from 'node:path';
import type {Readable} from 'node:stream';

import {pool} from '@/db/pool.js';
import {NotFoundError, ValidationError} from '@/http/errors.js';
import {s3Service} from '@/modules/s3/s3.service.js';
import {storageKeyFromUrl} from '@/modules/s3/signStoredUrl.js';
import {publicLogoDisplayUrl} from '@/modules/settings/settings.service.js';

/**
 * Each lab's own Client Portal logo, set by the lab in its portal (Administration
 * → Settings), with the same behaviour as the Admin App logo: an original upload,
 * an optional cropped version, and which of the two is active. It is kept apart
 * from the Admin App logo (app_settings.logo_url): changing one never changes the
 * other, and one lab cannot change another lab's logo.
 *
 * Stored in app_settings, per lab:
 *   client_portal_logo_url:<labId>       the ACTIVE logo (what the portal shows)
 *   client_portal_logo_versions:<labId>  {original, cropped, active} as JSON
 * A lab with only the first key (an upload before versions existed) has that logo
 * as its original. The files sit in the lab's own branding folder, so the
 * signed-out Client Portal pages can be given a short-lived link to them.
 */
const activeKey = (labId: string) => `client_portal_logo_url:${labId}`;
const versionsKey = (labId: string) => `client_portal_logo_versions:${labId}`;
const logoFolder = (labId: string) => `branding/client-portal-logos/${labId}/`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isLabId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

export type LogoVersion = 'original' | 'cropped';

export const isLogoVersion = (value: unknown): value is LogoVersion =>
  value === 'original' || value === 'cropped';

interface LogoState {
  original: string;
  cropped: string;
  active: LogoVersion;
}

const EMPTY: LogoState = {original: '', cropped: '', active: 'original'};

export interface LabPortalLogo {
  /** The active logo ('' = the Client Portal's default logo). */
  logoUrl: string;
  /** A short-lived link to the active logo ('' = the default logo). */
  logoDisplayUrl: string;
  /** Which version is active (original when there is no logo). */
  activeVersion: LogoVersion;
  original: {url: string; displayUrl: string};
  cropped: {url: string; displayUrl: string};
}

/** Only a file in this lab's own logo folder is ever read, shown or deleted. */
function ownLogoKey(labId: string, url: string): string | null {
  if (!url) return null;
  const key = storageKeyFromUrl(url);
  return key?.startsWith(logoFolder(labId)) && !key.includes('..') ? key : null;
}

function activeUrl(state: LogoState): string {
  return state.active === 'cropped' && state.cropped
    ? state.cropped
    : state.original;
}

async function readState(labId: string): Promise<LogoState> {
  const {rows} = await pool.query<{key: string; value: string}>(
    'SELECT key, value FROM app_settings WHERE key = ANY($1::text[])',
    [[activeKey(labId), versionsKey(labId)]],
  );
  const saved = new Map(rows.map(r => [r.key, r.value]));

  let state: LogoState = {...EMPTY};
  const versions = saved.get(versionsKey(labId));
  if (versions) {
    try {
      const parsed = JSON.parse(versions) as Partial<LogoState>;
      state = {
        original: typeof parsed.original === 'string' ? parsed.original : '',
        cropped: typeof parsed.cropped === 'string' ? parsed.cropped : '',
        active: isLogoVersion(parsed.active) ? parsed.active : 'original',
      };
    } catch {
      state = {...EMPTY};
    }
  } else {
    state.original = saved.get(activeKey(labId))?.trim() ?? '';
  }

  // Never use a file outside this lab's own folder.
  if (!ownLogoKey(labId, state.original)) state.original = '';
  if (!ownLogoKey(labId, state.cropped)) state.cropped = '';
  if (!state.original && !state.cropped) return {...EMPTY};
  if (state.active === 'cropped' && !state.cropped) state.active = 'original';
  if (state.active === 'original' && !state.original) state.active = 'cropped';
  return state;
}

async function writeState(labId: string, state: LogoState): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const active = activeUrl(state);
    if (active) {
      const upsert = `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;
      await client.query(upsert, [activeKey(labId), active]);
      await client.query(upsert, [versionsKey(labId), JSON.stringify(state)]);
    } else {
      await client.query(
        'DELETE FROM app_settings WHERE key = ANY($1::text[])',
        [[activeKey(labId), versionsKey(labId)]],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Files no longer used by the lab (best-effort; deleteFile logs a failure). */
async function removeFiles(
  labId: string,
  urls: string[],
  keep: LogoState,
): Promise<void> {
  const inUse = new Set([keep.original, keep.cropped].filter(Boolean));
  for (const url of new Set(urls)) {
    const key = ownLogoKey(labId, url);
    if (key && !inUse.has(url)) await s3Service.deleteFile(key);
  }
}

async function toResponse(state: LogoState): Promise<LabPortalLogo> {
  const [originalLink, croppedLink] = await Promise.all([
    state.original ? publicLogoDisplayUrl(state.original) : Promise.resolve(''),
    state.cropped ? publicLogoDisplayUrl(state.cropped) : Promise.resolve(''),
  ]);
  const active = activeUrl(state);
  return {
    logoUrl: active,
    logoDisplayUrl:
      active === state.cropped && state.cropped ? croppedLink : originalLink,
    activeVersion: state.active,
    original: {url: state.original, displayUrl: originalLink},
    cropped: {url: state.cropped, displayUrl: croppedLink},
  };
}

function storageKeyFor(
  labId: string,
  version: LogoVersion,
  originalName: string,
): string {
  const ext = path.extname(originalName) || '.png';
  const base = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefix = version === 'cropped' ? 'cropped' : 'logo';
  return `${logoFolder(labId)}${prefix}-${Date.now()}-${base}${ext}`;
}

export const labPortalLogoService = {
  async getLogo(labId: string): Promise<LabPortalLogo> {
    return toResponse(await readState(labId));
  },

  /** The active logo's link only, for the signed-out Client Portal pages. */
  async getPublicLogo(labId: string): Promise<{logoDisplayUrl: string}> {
    const {logoDisplayUrl} = await toResponse(await readState(labId));
    return {logoDisplayUrl};
  },

  /**
   * An original upload replaces the logo (any cropped version of the old one is
   * dropped) and becomes active. A cropped upload is made from the original and
   * becomes the active version, as in the Admin App.
   */
  async uploadLogo(
    labId: string,
    buffer: Buffer,
    originalName: string,
    mimeType: string,
    version: LogoVersion = 'original',
  ): Promise<LabPortalLogo & {message: string}> {
    const before = await readState(labId);
    if (version === 'cropped' && !before.original) {
      throw new ValidationError(
        'Upload a logo before saving a cropped version.',
      );
    }

    const {fileUrl} = await s3Service.uploadBuffer(
      storageKeyFor(labId, version, originalName),
      buffer,
      mimeType,
    );
    const after: LogoState =
      version === 'cropped'
        ? {original: before.original, cropped: fileUrl, active: 'cropped'}
        : {original: fileUrl, cropped: '', active: 'original'};
    await writeState(labId, after);
    await removeFiles(labId, [before.original, before.cropped], after);

    return {
      ...(await toResponse(after)),
      message:
        version === 'cropped'
          ? 'Cropped logo saved and set as active'
          : 'Client Portal logo uploaded successfully',
    };
  },

  /** Makes the original or the cropped version the active logo. */
  async setActiveVersion(
    labId: string,
    version: LogoVersion,
  ): Promise<LabPortalLogo & {message: string}> {
    const state = await readState(labId);
    if (!(version === 'cropped' ? state.cropped : state.original)) {
      throw new NotFoundError(
        version === 'cropped'
          ? 'There is no cropped version.'
          : 'There is no original logo.',
      );
    }
    const after = {...state, active: version};
    await writeState(labId, after);
    return {
      ...(await toResponse(after)),
      message:
        version === 'cropped'
          ? 'Cropped version is now active'
          : 'Original logo is now active',
    };
  },

  /** Removes the cropped version; the original becomes active again. */
  async deleteCropped(
    labId: string,
  ): Promise<LabPortalLogo & {message: string}> {
    const state = await readState(labId);
    const after: LogoState = {
      original: state.original,
      cropped: '',
      active: 'original',
    };
    await writeState(labId, after);
    await removeFiles(labId, [state.cropped], after);
    return {
      ...(await toResponse(after)),
      message: 'Cropped version removed. Reverted to original logo.',
    };
  },

  /** Back to the Client Portal's default logo: both versions are removed. */
  async deleteLogo(labId: string): Promise<LabPortalLogo & {message: string}> {
    const state = await readState(labId);
    await writeState(labId, EMPTY);
    await removeFiles(labId, [state.original, state.cropped], EMPTY);
    return {
      ...(await toResponse(EMPTY)),
      message: 'Client Portal logo reset to default',
    };
  },

  /** A version's file itself, for the crop tool (the page cannot read a signed S3 link). */
  async getLogoFile(
    labId: string,
    version: LogoVersion = 'original',
  ): Promise<{stream: Readable; contentType: string}> {
    const state = await readState(labId);
    const key = ownLogoKey(
      labId,
      version === 'cropped' ? state.cropped : state.original,
    );
    if (!key) throw new NotFoundError('No Client Portal logo is uploaded.');
    return s3Service.getObjectStream(key);
  },
};
