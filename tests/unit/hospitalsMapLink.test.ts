import { afterEach, describe, expect, it, vi } from 'vitest';

import { hospitalSchema, mapLinkQuerySchema } from '../../src/modules/hospitals/hospitals.schema.js';
import { resolveShortMapLink } from '../../src/modules/hospitals/mapLink.js';

const parse = (map_link: unknown) =>
  hospitalSchema.safeParse({ name: 'City Care', status: 'ACTIVE', map_link });

const redirectTo = (location: string | null) =>
  new Response(null, { status: location ? 302 : 404, headers: location ? { location } : {} });

afterEach(() => vi.unstubAllGlobals());

describe('hospital map_link validation', () => {
  it.each(['https://maps.app.goo.gl/AbC123', ' https://www.google.com/maps?q=13.06,80.25 ', '', null, undefined])(
    'accepts %s',
    (value) => expect(parse(value).success).toBe(true),
  );

  it.each(['javascript:alert(1)', 'maps.google.com', 'https://', `https://a.co/${'x'.repeat(2048)}`, 5])(
    'rejects %s',
    (value) => expect(parse(value).success).toBe(false),
  );
});

describe('expanding a Google Maps short link', () => {
  it('only takes short-link hosts', () => {
    const ok = (url: string) => mapLinkQuerySchema.safeParse({ url }).success;
    expect(ok('https://maps.app.goo.gl/AbC123')).toBe(true);
    expect(ok('http://169.254.169.254/latest')).toBe(false);
    expect(ok('https://maps.app.goo.gl.evil.com/x')).toBe(false);
    expect(ok('https://maps.app.goo.gl:8443/x')).toBe(false);
  });

  it('follows short links and stops at the Google Maps address without opening it', async () => {
    const full = 'https://www.google.com/maps/place/X/@13.06,80.25,17z';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectTo('https://maps.app.goo.gl/second'))
      .mockResolvedValueOnce(redirectTo(full));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveShortMapLink('https://goo.gl/maps/first')).toBe(full);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never follows a redirect to another host', async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectTo('http://localhost:5000/secret'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveShortMapLink('https://goo.gl/x')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives null for a dead link or a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(redirectTo(null)));
    expect(await resolveShortMapLink('https://goo.gl/x')).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    expect(await resolveShortMapLink('https://goo.gl/x')).toBeNull();
  });
});
