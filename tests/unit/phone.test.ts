import { describe, expect, it } from 'vitest';

import { normalizeContactPhones, toMobile, toStoredPhone } from '@/lib/phone.js';

describe('toStoredPhone', () => {
  it.each([
    ['+91 63821 23756', '6382123756'],
    ['+916382123756', '6382123756'],
    ['63821 23757', '6382123757'],
    ['06382123756', '6382123756'],
    ['0091 6382123756', '6382123756'],
    ['6382123756', '6382123756'],
    ['9150955655', '9150955655'],
    ['+91 44 2829 0250', '+91 44 2829 0250'],
    ['+65 9123 4567', '+65 9123 4567'],
    ['99999999999', '99999999999'],
    ['  ', null],
    ['', null],
    [null, null],
    [undefined, null],
  ])('stores %j as %j', (input, expected) => {
    expect(toStoredPhone(input)).toBe(expected);
  });
});

describe('toMobile', () => {
  it('ignores digits inside an email address', () => {
    expect(toMobile('6382123756@example.com')).toBeNull();
  });
});

describe('normalizeContactPhones', () => {
  it('normalises every known phone key and keeps other fields', () => {
    expect(
      normalizeContactPhones([
        { name: 'A', phoneNumber: '+91 98765 43210' },
        { name: 'B', phone: '+919876543211' },
      ]),
    ).toEqual([
      { name: 'A', phoneNumber: '9876543210' },
      { name: 'B', phone: '9876543211' },
    ]);
  });

  it('passes through values that are not a list', () => {
    expect(normalizeContactPhones(null)).toBeNull();
  });
});
