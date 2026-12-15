import { describe, expect, it } from 'vitest';

import {
  normalizeContactPhones,
  toMobile,
  toPhoneKey,
  toStoredPhone,
} from '@/lib/phone.js';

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

describe('toPhoneKey', () => {
  it.each([
    ['+91 63821 23756', '+916382123756'],
    ['06382123756', '+916382123756'],
    ['0091 6382123756', '+916382123756'],
    ['6382123756', '+916382123756'],
    ['+91 44 2829 0250', '+914428290250'],
    ['044 2829 0250', '04428290250'],
    ['+65 6382 1237', '+6563821237'],
    ['0065 6382 1237', '+6563821237'],
    ['+1 (638) 212-3756', '+16382123756'],
    ['+65 9123', null],
    ['12345', null],
    ['6382123756@example.com', null],
    ['', null],
    [null, null],
  ])('keys %j as %j', (input, expected) => {
    expect(toPhoneKey(input)).toBe(expected);
  });

  it.each([
    ['+1 638 212 3756', '6382123756'],
    ['+44 7638 212 3756', '+91 63821 23756'],
    ['+65 6382 1237', '6563821237'],
    ['+971 50 638 2123', '9715063821'],
  ])(
    'never matches %j to the Indian mobile %j, even with the same last digits',
    (foreign, indian) => {
      expect(toPhoneKey(foreign)).not.toBeNull();
      expect(toPhoneKey(foreign)).not.toBe(toPhoneKey(indian));
    },
  );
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
