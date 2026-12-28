import { db, transaction } from './store.mjs';

const day = 86400000;
const batchSize = 1000;

function retentionDays(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(days) || days < 1 || days > 3650) {
    throw new Error(`${name} must be a whole number from 1 to 3650.`);
  }
  return days;
}

const checkAge = retentionDays('RELAY_CHECK_RETENTION_DAYS', 30) * day;
const responseAge = retentionDays('RELAY_RESPONSE_RETENTION_DAYS', 14) * day;

db.exec(`
  CREATE INDEX IF NOT EXISTS checks_by_age ON checks(at, id);
  CREATE INDEX IF NOT EXISTS webhook_response_age ON webhook_attempts(finished_at)
    WHERE body IS NOT NULL;
`);

const pruneChecks = db.prepare(`
  DELETE FROM checks WHERE id IN (
    SELECT c.id FROM checks c
    WHERE c.at < ? AND c.id <> (
      SELECT latest.id FROM checks latest
      WHERE latest.monitor_id = c.monitor_id
      ORDER BY latest.at DESC, latest.id DESC LIMIT 1
    )
    ORDER BY c.at, c.id LIMIT ?
  )
`);

const pruneResponses = db.prepare(`
  UPDATE webhook_attempts SET body = NULL, note = 'Response body expired under the retention policy.'
  WHERE rowid IN (
    SELECT rowid FROM webhook_attempts
    WHERE finished_at < ? AND body IS NOT NULL
    ORDER BY finished_at LIMIT ?
  )
`);

export function startRetention() {
  function sweep() {
    const now = Date.now();
    function runBatch() {
      try {
        const more = transaction(() => {
          const checks = pruneChecks.run(now - checkAge, batchSize).changes;
          const responses = pruneResponses.run(now - responseAge, batchSize).changes;
          return checks === batchSize || responses === batchSize;
        });
        if (more) {
          setTimeout(runBatch, 25).unref();
          return;
        }
      } catch (error) {
        console.error('Retention cleanup failed:', error.message);
      }
      setTimeout(sweep, 3600000).unref();
    }
    runBatch();
  }
  setTimeout(sweep, 0).unref();
}
