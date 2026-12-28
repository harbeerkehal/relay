import { randomUUID } from 'node:crypto';
import { db, transaction } from './store.mjs';
import { endpoint, requestPublic } from './probe.mjs';

db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    url TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    event TEXT NOT NULL,
    monitor_name TEXT,
    incident_id INTEGER,
    payload TEXT NOT NULL,
    created INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    result TEXT
  );
  CREATE INDEX IF NOT EXISTS webhook_due ON webhook_deliveries(state, next_at);
  CREATE INDEX IF NOT EXISTS webhook_incident ON webhook_deliveries(incident_id, id);
  CREATE TABLE IF NOT EXISTS webhook_attempts (
    delivery_id INTEGER NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    finished_at INTEGER NOT NULL,
    status INTEGER,
    content_type TEXT,
    body TEXT,
    note TEXT,
    PRIMARY KEY (delivery_id, attempt)
  );
`);
transaction(() => {
  const columns = db.prepare('PRAGMA table_info(webhook_deliveries)').all();
  if (!columns.some(({ name }) => name === 'manual_retry')) {
    db.exec('ALTER TABLE webhook_deliveries ADD COLUMN manual_retry INTEGER NOT NULL DEFAULT 0');
  }
});

const destination = db.prepare('SELECT url FROM webhook_settings WHERE id = 1');
const addDelivery = db.prepare(`
  INSERT INTO webhook_deliveries (event_id, event, monitor_name, incident_id, payload, created, next_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const claim = db.prepare(`
  UPDATE webhook_deliveries
  SET attempts = attempts + 1, next_at = ?
  WHERE id = (
    SELECT current.id FROM webhook_deliveries current
    WHERE current.state = 'pending' AND current.next_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM webhook_deliveries earlier
        WHERE earlier.state = 'pending' AND earlier.incident_id = current.incident_id
          AND earlier.id < current.id
      )
    ORDER BY current.next_at, current.id LIMIT 1
  )
  RETURNING id, event_id, event, payload, attempts, manual_retry
`);
const finish = db.prepare(`
  UPDATE webhook_deliveries SET state = ?, result = ?, next_at = ?
  WHERE id = ? AND attempts = ? AND state = 'pending'
`);
const recordAttempt = db.prepare(`
  INSERT INTO webhook_attempts (delivery_id, attempt, finished_at, status, content_type, body, note)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const retrySeconds = [15, 60, 300, 900];
let delivering = false;

const deliveryColumns = 'event_id, event, monitor_name, created, attempts, state, result, next_at';
const recentDeliveries = db.prepare(`SELECT ${deliveryColumns} FROM webhook_deliveries ORDER BY id DESC LIMIT 50`);
const incidentDeliveries = db.prepare(`SELECT ${deliveryColumns} FROM webhook_deliveries WHERE incident_id = ? ORDER BY id`);
const findIncident = db.prepare(`
  SELECT i.id, i.opened, i.closed, i.down_muted, i.recovery_muted, m.name, m.sample FROM incidents i
  JOIN monitors m ON m.id = i.monitor_id WHERE i.id = ?
`);

export function alertsView(incidentId = null) {
  if (incidentId !== null) {
    const incident = findIncident.get(incidentId);
    return incident ? { incident, deliveries: incidentDeliveries.all(incidentId) } : null;
  }
  const configured = destination.get();
  return { host: configured ? new URL(configured.url).hostname : null, deliveries: recentDeliveries.all() };
}

export function deliveryDetails(eventId) {
  const delivery = db.prepare(`SELECT id, incident_id, ${deliveryColumns}, payload FROM webhook_deliveries WHERE event_id = ?`).get(eventId);
  if (!delivery) return null;
  const { id, incident_id, ...details } = delivery;
  const responses = db.prepare(`
    SELECT attempt, finished_at, status, content_type, body, note
    FROM webhook_attempts WHERE delivery_id = ? ORDER BY attempt DESC
  `).all(id);
  const settings = destination.get();
  const paused = db.prepare(`
    SELECT m.maintenance FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE i.id = ?
  `).get(incident_id)?.maintenance;
  const retry_block = paused ? 'Resume alerts for this monitor before retrying.'
    : settings ? null : 'Save a webhook destination before retrying.';
  return { ...details, responses, retry_block, retry_host: settings ? new URL(settings.url).hostname : null };
}

const requeueFailed = db.prepare(`
  UPDATE webhook_deliveries
  SET state = 'pending', next_at = ?, manual_retry = 1
  WHERE event_id = ? AND state = 'failed'
`);

export function retryDelivery(eventId) {
  return transaction(() => {
    const delivery = deliveryDetails(eventId);
    if (!delivery) return { status: 404, error: 'Delivery not found.' };
    if (delivery.state !== 'failed') return { status: 409, error: 'Only failed deliveries can be retried.' };
    if (delivery.retry_block) return { status: 409, error: delivery.retry_block };
    requeueFailed.run(Date.now(), eventId);
    return { status: 202, delivery: deliveryDetails(eventId) };
  });
}

export function cancelMonitorDeliveries(monitorId) {
  db.prepare(`
    UPDATE webhook_deliveries SET state = 'cancelled', result = 'Alerts paused for maintenance'
    WHERE state = 'pending' AND incident_id IN (SELECT id FROM incidents WHERE monitor_id = ?)
  `).run(monitorId);
}

export function createFailedExample() {
  const now = Date.now();
  const event = 'webhook.test';
  const id = randomUUID();
  const note = 'Simulated HTTP 503. No webhook request was sent.';
  const payload = JSON.stringify({
    id, event, occurred_at: new Date(now).toISOString(),
    monitor: null, incident: null, check: null, test_mode: 'manual_retry',
  });
  transaction(() => {
    const { lastInsertRowid } = addDelivery.run(id, event, 'Failed test example', null, payload, now, now);
    db.prepare("UPDATE webhook_deliveries SET state = 'failed', attempts = 1, result = 'Simulated HTTP 503' WHERE id = ?")
      .run(lastInsertRowid);
    recordAttempt.run(lastInsertRowid, 1, now, 503, null, null, note);
  });
  return deliveryDetails(id);
}

export function setDestination(input) {
  let url;
  if (input !== null) {
    if (typeof input !== 'string' || !input.trim() || input.length > 2048) throw new Error('Enter a public HTTPS URL.');
    try {
      url = endpoint(input.trim());
    } catch {
      throw new Error('Enter a public HTTPS URL on the default port, without credentials or a fragment.');
    }
    if (url.protocol !== 'https:') throw new Error('Webhook destinations must use HTTPS.');
  }
  transaction(() => {
    if (destination.get()?.url === url?.href) return;
    db.prepare("UPDATE webhook_deliveries SET state = 'cancelled', result = 'Destination changed' WHERE state = 'pending'").run();
    if (url) {
      db.prepare('INSERT INTO webhook_settings (id, url) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET url = excluded.url').run(url.href);
    } else {
      db.prepare('DELETE FROM webhook_settings WHERE id = 1').run();
    }
  });
}

export function queueWebhook(event, occurred, monitor = null, incident = null, check = null) {
  if (!destination.get()) return false;

  const id = randomUUID();
  const payload = {
    id, event, occurred_at: new Date(occurred).toISOString(),
    monitor: monitor ? { id: monitor.id, name: monitor.name, expected_status: monitor.expected } : null,
    incident: incident ? {
      id: incident.id,
      opened_at: new Date(incident.opened).toISOString(),
      resolved_at: event === 'monitor.recovered' ? new Date(occurred).toISOString() : null,
    } : null,
    check: check ? { status_code: check.code, response_ms: check.ms, error: check.error } : null,
  };
  addDelivery.run(id, event, monitor?.name ?? null, incident?.id ?? null, JSON.stringify(payload), occurred, occurred);
  return true;
}

export async function deliverWebhook() {
  if (delivering) return;
  const settings = destination.get();
  if (!settings) return;

  const now = Date.now();
  const job = claim.get(now + 30000, now);
  if (!job) return;
  delivering = true;
  try {
    let state = 'pending';
    let result;
    let response;
    try {
      response = await requestPublic(new URL(settings.url), {
        method: 'POST',
        body: job.payload,
        capture: true,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(job.payload),
          'X-Relay-Event': job.event,
          'X-Relay-Delivery': job.event_id,
        },
      });
      const code = response.status;
      result = `HTTP ${code}`;
      if (code >= 200 && code < 300) state = 'delivered';
      else if (code < 500 && code !== 408 && code !== 429) state = 'failed';
    } catch (error) {
      result = error.message === 'Request timed out' ? 'Request timed out' : 'Could not reach destination';
    }
    const delay = job.manual_retry ? undefined : retrySeconds[job.attempts - 1];
    if (state === 'pending' && delay === undefined) state = 'failed';
    const finishedAt = Date.now();
    transaction(() => {
      recordAttempt.run(job.id, job.attempts, finishedAt, response?.status ?? null, response?.contentType ?? null,
        response?.body ?? null, response ? response.note : result);
      finish.run(state, result, finishedAt + (delay ?? 0) * 1000, job.id, job.attempts);
    });
  } finally {
    delivering = false;
  }
}
