/**
 * Regression: session, event and usage reads parse SQLite `datetime('now')`
 * timestamps as UTC on every host timezone.
 *
 * A bare `YYYY-MM-DD HH:MM:SS` string parsed with `new Date(...)` is read as
 * host-local time, so on a UTC-6 host `created_at` landed six hours in the
 * future (clamping `duration_seconds` to 0) and on a UTC+9 host nine hours in
 * the past. The rows below are written with the bare spelling the column
 * default produces, then read back under each timezone.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Database } from '@/core/db/database.js';
import { EventLogger } from '@/core/session/event-logger.js';
import { rowToSession, type SessionRow } from '@/core/session/session-records.js';
import { activeSecondsFromTicks } from '@/core/session/session-usage.js';

const ZONES = ['UTC', 'America/Chicago', 'Asia/Tokyo'] as const;
const originalTz = process.env.TZ;

describe.each(ZONES)('session timestamps under TZ=%s', (zone) => {
  let db: Database;
  let tmpDir: string;

  beforeEach(() => {
    process.env.TZ = zone;
    tmpDir = mkdtempSync(join(tmpdir(), 'ma-tz-'));
    db = new Database(join(tmpDir, 'test.db'));
    db.runMigrations();
    db.exec(`INSERT INTO environments (id, name, config) VALUES ('env_tz', 'local', '{}')`);
    db.exec(`INSERT INTO agents (id, name, definition) VALUES ('agent_tz', 'tz-agent', '{}')`);
    db.exec(
      `INSERT INTO sessions (id, agent_id, agent_name, environment_id, status, created_at, updated_at, completed_at)
       VALUES ('sess_tz', 'agent_tz', 'tz-agent', 'env_tz', 'idle',
               '2026-12-14 06:00:00', '2026-12-14 06:00:30', '2026-12-14 06:00:45')`,
    );
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('rowToSession returns the exact UTC instants for created/updated/completed/archived', () => {
    const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get('sess_tz') as unknown as SessionRow;
    const session = rowToSession({ ...row, archived_at: '2026-12-14 06:01:00' });
    expect(session.createdAt.toISOString()).toBe('2026-12-14T06:00:00.000Z');
    expect(session.updatedAt.toISOString()).toBe('2026-12-14T06:00:30.000Z');
    expect(session.completedAt?.toISOString()).toBe('2026-12-14T06:00:45.000Z');
    expect(session.archivedAt?.toISOString()).toBe('2026-12-14T06:01:00.000Z');
    // The projection `duration_seconds` is built from: terminal end - start.
    expect((session.updatedAt.getTime() - session.createdAt.getTime()) / 1000).toBe(30);
  });

  it('EventLogger reads bare created_at as UTC on every read path', () => {
    db.exec(
      `INSERT INTO events (id, session_id, seq, type, content, created_at)
       VALUES ('sevt_tz_1', 'sess_tz', 1, 'session.status_running', '[]', '2026-12-14 06:00:00'),
              ('sevt_tz_2', 'sess_tz', 2, 'session.status_idle', '[]', '2026-12-14 06:00:10')`,
    );
    const logger = new EventLogger(db);

    const events = logger.getEvents('sess_tz');
    expect(events.map((e) => e.createdAt.toISOString())).toEqual([
      '2026-12-14T06:00:00.000Z',
      '2026-12-14T06:00:10.000Z',
    ]);

    const ticks = logger.getStatusEventTicks(['sess_tz']);
    expect(ticks.map((t) => t.createdAt?.toISOString())).toEqual([
      '2026-12-14T06:00:00.000Z',
      '2026-12-14T06:00:10.000Z',
    ]);
  });

  it('getOutcomeEventRows reads bare created_at as UTC', () => {
    db.exec(
      `INSERT INTO events (id, session_id, seq, type, content, created_at)
       VALUES ('sevt_tz_o', 'sess_tz', 1, 'user.define_outcome', '[]', '2026-12-14 06:00:05')`,
    );
    const rows = new EventLogger(db).getOutcomeEventRows(['sess_tz']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.createdAt?.toISOString()).toBe('2026-12-14T06:00:05.000Z');
  });

  it('activeSecondsFromTicks measures bare string timestamps in UTC', () => {
    const now = new Date('2026-12-14T06:01:00.000Z');
    const ticks = [
      { type: 'session.status_running', createdAt: '2026-12-14 06:00:00' },
      { type: 'session.status_idle', createdAt: '2026-12-14 06:00:10' },
    ];
    expect(activeSecondsFromTicks(ticks, now)).toBe(10);

    // A still-open interval counts up to `now`, not to a zone-shifted instant.
    expect(activeSecondsFromTicks([ticks[0]!], now)).toBe(60);
  });
});
