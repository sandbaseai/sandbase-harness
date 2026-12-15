/**
 * SQLite `datetime('now')` (the column default across the schema) writes UTC
 * as `YYYY-MM-DD HH:MM:SS` with no zone designator. ECMAScript parses a
 * date-time string without a designator as host-local time, so
 * `new Date(row.created_at)` is shifted by the host's UTC offset on any
 * non-UTC machine. Parse stored timestamps through this helper instead.
 */

/** `YYYY-MM-DD HH:MM:SS` with optional fractional seconds and no zone. */
const BARE_SQLITE_UTC = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

/**
 * Parse a stored timestamp as an instant. A bare SQLite UTC timestamp is read
 * as UTC; every other spelling (RFC 3339 with `Z` or an offset, an existing
 * `Date`) keeps the meaning `new Date(value)` already gives it. Unparseable
 * input yields an Invalid Date, exactly like `new Date(value)`.
 */
export function parseSqliteTimestamp(value: string | Date): Date {
  if (value instanceof Date) return new Date(value.getTime());
  const bare = BARE_SQLITE_UTC.exec(value);
  return new Date(bare ? `${bare[1]}T${bare[2]}Z` : value);
}
