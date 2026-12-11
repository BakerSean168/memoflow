import { afterEach, describe, expect, it } from 'vitest';
import {
  asInstant,
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
  sqliteIsoInstantMsExpr,
} from '../index';

const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('Persistence strict ISO instant codec', () => {
  const EXPECTED_MS = Date.parse('2026-12-11T03:37:09.452Z');

  it('decodes Z, 6-digit Z, space-separated Z, and explicit numeric offsets identically across host timezones', () => {
    const inputs = [
      '2026-12-11T03:37:09.452Z',
      '2026-12-11T03:37:09.452000Z',
      '2026-12-11 03:37:09.452Z',
      '2026-12-11T11:37:09.452+08:00',
      '2026-12-11T12:37:09.452+0900',
      '2026-12-10T19:37:09.452-08:00',
    ];

    for (const tz of [
      'UTC',
      'Asia/Shanghai',
      'Asia/Tokyo',
      'America/Los_Angeles',
      'America/New_York',
    ]) {
      process.env.TZ = tz;
      for (const raw of inputs) {
        expect(decodeIsoInstant(raw), `${tz} -> ${raw}`).toBe(EXPECTED_MS);
      }
    }
  });

  it('truncates sub-millisecond fractional digits instead of rounding', () => {
    expect(decodeIsoInstant('2026-12-11T03:37:09.452999Z')).toBe(EXPECTED_MS);
    expect(decodeIsoInstant('2026-12-11T03:37:09.4Z')).toBe(Date.parse('2026-12-11T03:37:09.400Z'));
    expect(decodeIsoInstant('2026-12-11T03:37:09Z')).toBe(Date.parse('2026-12-11T03:37:09.000Z'));
  });

  it('rejects timezone-less timestamps, bare Ymd dates, and impossible calendar dates', () => {
    const invalidInputs = [
      '',
      'not-a-date',
      '2026-12-11',
      '2026-12-11T03:37:09',
      '2026-12-11T03:37:09.452000',
      '2026-12-11 03:37:09.452',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-11T24:00:00Z',
      '2026-12-11T03:37:09+25:00',
    ];

    for (const raw of invalidInputs) {
      expect(() => decodeIsoInstant(raw), raw).toThrow(TypeError);
      expect(decodeIsoInstant(raw, { onInvalid: 'null' }), raw).toBeNull();
    }
  });

  it('handles nullable decoding strictly for non-null values', () => {
    expect(decodeNullableIsoInstant(null)).toBeNull();
    expect(decodeNullableIsoInstant(undefined)).toBeNull();
    expect(decodeNullableIsoInstant('2026-12-11T03:37:09.452Z')).toBe(EXPECTED_MS);
    expect(() => decodeNullableIsoInstant('2026-12-11T03:37:09.452000')).toThrow(TypeError);
  });

  it('encodes instants and JS Dates into canonical UTC ISO-8601 strings', () => {
    expect(encodeIsoInstant(asInstant(EXPECTED_MS))).toBe('2026-12-11T03:37:09.452Z');
    expect(encodeIsoInstant(new Date(EXPECTED_MS))).toBe('2026-12-11T03:37:09.452Z');
    expect(encodeNullableIsoInstant(null)).toBeNull();
    expect(encodeNullableIsoInstant(undefined)).toBeNull();
    expect(encodeNullableIsoInstant(EXPECTED_MS)).toBe('2026-12-11T03:37:09.452Z');

    expect(() => encodeIsoInstant(Number.NaN)).toThrow(TypeError);
    expect(() => encodeIsoInstant(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => encodeIsoInstant(new Date('invalid'))).toThrow(TypeError);
  });

  it('builds a deterministic SQLite instant ms expression', () => {
    expect(sqliteIsoInstantMsExpr('run_at')).toBe(
      "CAST(ROUND(unixepoch(run_at, 'subsec') * 1000) AS INTEGER)",
    );
  });
});
