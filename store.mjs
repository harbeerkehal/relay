import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dataDir = new URL('./data/', import.meta.url);
mkdirSync(dataDir, { recursive: true });
export const db = new DatabaseSync(process.env.RELAY_DB || fileURLToPath(new URL('relay.sqlite', dataDir)));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS monitors (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
    interval INTEGER NOT NULL, expected INTEGER NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0, sample INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY, monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, ok INTEGER NOT NULL, code INTEGER, ms INTEGER NOT NULL, error TEXT
  );
  CREATE INDEX IF NOT EXISTS checks_monitor_at ON checks(monitor_id, at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY, monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    opened INTEGER NOT NULL, closed INTEGER, error TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident ON incidents(monitor_id) WHERE closed IS NULL;
`);

export function transaction(action) {
  db.exec('BEGIN');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const insertCheck = db.prepare('INSERT INTO checks (monitor_id, at, ok, code, ms, error) VALUES (?, ?, ?, ?, ?, ?)');
export const openIncident = db.prepare('INSERT OR IGNORE INTO incidents (monitor_id, opened, error) VALUES (?, ?, ?)');
export const closeIncident = db.prepare('UPDATE incidents SET closed = ? WHERE monitor_id = ? AND closed IS NULL');

if (!db.prepare('PRAGMA user_version').get().user_version) {
  transaction(() => {
    if (process.env.RELAY_DEMO !== '0') seed();
    db.exec('PRAGMA user_version = 1');
  });
}

transaction(() => {
  if (db.prepare('PRAGMA user_version').get().user_version >= 2) return;
  db.exec(`
    ALTER TABLE monitors ADD COLUMN failure_threshold INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE monitors ADD COLUMN maintenance INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE incidents ADD COLUMN down_muted INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE incidents ADD COLUMN recovery_muted INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 2;
  `);
});

function seed() {
  const now = Date.now();
  const insert = db.prepare('INSERT INTO monitors (name, url, interval, expected, paused, sample, next_at) VALUES (?, ?, 300, 200, ?, 1, ?)');
  const examples = [
    ['Accounts API', 'https://accounts.example.com/health', 122],
    ['Payments API', 'https://payments.example.com/health', 213],
    ['Public Status Page', 'https://status.example.com/', 88],
    ['Search API', 'https://search.example.com/health', 158],
    ['Notifications Worker', 'https://notifications.example.com/health', 176],
    ['Staging API', 'https://staging.example.com/health', 105, 1],
  ];
  examples.forEach(([name, url, base, paused = 0], index) => {
    const id = insert.run(name, url, paused, now + 300000).lastInsertRowid;
    for (let i = 288; i >= (paused ? 30 : 0); i--) {
      const at = now - i * 300000 - index * 4000 - 30000;
      const failed = index === 4 && i < 7;
      const spike = i > 86 && i < 122 ? Math.max(0, 19 - Math.abs(104 - i)) * 5 : 0;
      const ms = Math.round(base + Math.sin(i * .19 + index) * 14 + Math.cos(i * .61) * 10 + spike);
      insertCheck.run(id, at, +!failed, failed ? 503 : 200, ms, failed ? 'Expected HTTP 200, got 503' : null);
      if (index === 4 && i === 6) openIncident.run(id, at, 'Expected HTTP 200, got 503');
    }
    if (index === 1) {
      openIncident.run(id, now - 8 * 3600000, 'Request timed out');
      closeIncident.run(now - 8 * 3600000 + 600000, id);
      for (let i = 96; i > 94; i--) {
        const at = now - i * 300000 - index * 4000 - 30000;
        db.prepare("UPDATE checks SET ok = 0, code = NULL, ms = 6000, error = 'Request timed out' WHERE monitor_id = ? AND at = ?").run(id, at);
      }
    }
  });
}
