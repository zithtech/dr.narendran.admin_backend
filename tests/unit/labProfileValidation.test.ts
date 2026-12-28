import {describe, expect, it} from 'vitest';

import {
  isGoogleMapsUrl,
  labProfileSchema,
  labSchema,
} from '../../src/modules/labs/labs.schema.js';

const profile = {
  name: 'City Center Lab',
  phone: '+91 98765 43210',
  email: 'lab@example.com',
  address_line_1: 'No. 12, Anna Salai',
  address_line_2: 'Near Gemini Bridge',
  city: 'Chennai',
  state: 'Tamil Nadu',
  pincode: '600002',
  map_link: 'https://maps.google.com/?q=city+center+lab',
  start_time: '08:00',
  end_time: '20:00',
  contact_visibility: true,
};

const firstError = (body: Record<string, unknown>) => {
  const result = labProfileSchema.safeParse(body);
  return result.success ? undefined : result.error.issues[0]?.message;
};

describe('Google Maps links', () => {
  it.each([
    'https://maps.google.com/?q=metropolis',
    'https://www.google.com/maps/place/Chennai/@13.08,80.27,12z',
    'https://www.google.co.in/maps?q=13.08,80.27',
    'https://maps.app.goo.gl/AbCdEf123',
    'https://goo.gl/maps/AbCdEf123',
  ])('accepts %s', link => {
    expect(isGoogleMapsUrl(link)).toBe(true);
  });

  it.each([
    'not a link',
    'maps.google.com',
    'https://example.com/maps',
    'https://www.google.com/search?q=lab',
    'https://goo.gl/abc',
    'javascript:alert(1)',
    'https://evil.google.com.example.org/maps',
  ])('rejects %s', link => {
    expect(isGoogleMapsUrl(link)).toBe(false);
  });

  it('rejects a non-Google link when an admin saves a lab', () => {
    const result = labSchema.safeParse({
      ...profile,
      status: 'ACTIVE',
      map_link: 'https://example.com',
    });
    expect(result.success).toBe(false);
  });
});

describe('lab profile saved from the lab portal', () => {
  it('accepts a valid profile and an empty map link', () => {
    expect(labProfileSchema.safeParse(profile).success).toBe(true);
    expect(labProfileSchema.safeParse({...profile, map_link: ''}).success).toBe(
      true,
    );
    expect(
      labProfileSchema.safeParse({...profile, map_link: null}).success,
    ).toBe(true);
  });

  it('rejects unsupported characters in the address lines', () => {
    expect(
      firstError({...profile, address_line_1: '12 @Main $treet!'}),
    ).toMatch(/Address line 1 contains invalid characters/);
    expect(firstError({...profile, address_line_2: 'Near *park*'})).toMatch(
      /Address line 2 contains invalid characters/,
    );
  });

  it('accepts only letters, spaces and hyphens in the city', () => {
    expect(firstError({...profile, city: 'Chennai 600'})).toMatch(
      /City can only contain/,
    );
    expect(firstError({...profile, city: 'Chen@i'})).toMatch(
      /City can only contain/,
    );
    expect(firstError({...profile, city: 'Navi-Mumbai'})).toBeUndefined();
  });

  it('rejects a map link that is not Google Maps', () => {
    expect(firstError({...profile, map_link: 'hello'})).toMatch(
      /valid Google Maps link/,
    );
  });

  it('rejects the other fields when they break their rules', () => {
    expect(firstError({...profile, name: 'L'})).toMatch(
      /at least 2 characters/,
    );
    expect(firstError({...profile, name: 'Lab <script>'})).toMatch(
      /invalid characters/,
    );
    expect(firstError({...profile, phone: '12ab'})).toMatch(/Phone number/);
    expect(firstError({...profile, email: 'lab@'})).toMatch(/valid email/);
    expect(firstError({...profile, state: 'Tamil Nadu 1'})).toMatch(
      /State can only contain/,
    );
    expect(firstError({...profile, pincode: '60A'})).toMatch(/Pincode/);
  });

  it('accepts opening hours that are both blank, or set with closing after opening', () => {
    expect(
      firstError({...profile, start_time: null, end_time: null}),
    ).toBeUndefined();
    expect(
      firstError({...profile, start_time: '', end_time: ''}),
    ).toBeUndefined();
    expect(
      firstError({...profile, start_time: '07:30', end_time: '21:00:00'}),
    ).toBeUndefined();
  });

  it('rejects opening hours that are malformed, half set or out of order', () => {
    expect(firstError({...profile, start_time: '7:30 AM'})).toMatch(
      /Opening time must be a valid time/,
    );
    expect(firstError({...profile, end_time: '25:00'})).toMatch(
      /Closing time must be a valid time/,
    );
    expect(firstError({...profile, end_time: null})).toMatch(
      /Set a closing time/,
    );
    expect(firstError({...profile, start_time: ''})).toMatch(
      /Set an opening time/,
    );
    expect(
      firstError({...profile, start_time: '20:00', end_time: '08:00'}),
    ).toMatch(/Closing time must be later/);
  });
});
