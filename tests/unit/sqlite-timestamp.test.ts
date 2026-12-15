/**
 * Unit tests for SQLite timestamp parsing.
 *
 * `datetime('now')` stores UTC as `YYYY-MM-DD HH:MM:SS` with no zone
 * designator, which ECMAScript would read as host-local time. The helper must
 * return the same instant on every host timezone.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { parseSqliteTimestamp } from '@/core/db/sqlite-timestamp.js';

const ZONES = ['UTC', 'America/Chicago', 'Asia/Tokyo'] as const;
const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe.each(ZONES)('parseSqliteTimestamp under TZ=%s', (zone) => {
  const iso = (value: string): string => {
    process.env.TZ = zone;
    return parseSqliteTimestamp(value).toISOString();
  };

  it('reads a bare SQLite timestamp as UTC', () => {
    expect(iso('2026-12-14 06:30:15')).toBe('2026-12-14T06:30:15.000Z');
  });

  it('reads fractional seconds of a bare timestamp as UTC', () => {
    expect(iso('2026-12-14 06:30:15.250')).toBe('2026-12-14T06:30:15.250Z');
  });

  it('keeps an RFC 3339 timestamp with Z unchanged', () => {
    expect(iso('2026-12-14T06:30:15.000Z')).toBe('2026-12-14T06:30:15.000Z');
  });

  it.each([
    ['2026-12-14T06:30:15+02:00', '2026-12-14T04:30:15.000Z'],
    ['2026-12-14T06:30:15-05:00', '2026-12-14T11:30:15.000Z'],
    ['2026-12-14T06:30:15.500+02:00', '2026-12-14T04:30:15.500Z'],
    ['2026-12-14 06:30:15+02:00', '2026-12-14T04:30:15.000Z'],
    ['2026-12-14 06:30:15 -05:00', '2026-12-14T11:30:15.000Z'],
    ['2026-12-14T06:30:15+0200', '2026-12-14T04:30:15.000Z'],
    ['2026-12-14T06:30:15-0500', '2026-12-14T11:30:15.000Z'],
  ])('keeps the explicit offset of %s', (input, expected) => {
    expect(iso(input)).toBe(expected);
  });

  it('returns an Invalid Date for empty and unparseable input, like new Date()', () => {
    process.env.TZ = zone;
    for (const input of ['', 'not a date', '2026-13-45 99:99:99']) {
      expect(Number.isNaN(parseSqliteTimestamp(input).getTime())).toBe(true);
    }
  });

  it('copies a Date instead of reinterpreting it', () => {
    process.env.TZ = zone;
    const source = new Date('2026-12-14T06:30:15.000Z');
    const parsed = parseSqliteTimestamp(source);
    expect(parsed).not.toBe(source);
    expect(parsed.getTime()).toBe(source.getTime());
  });
});
