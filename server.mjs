import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { db, transaction, insertCheck, closeIncident } from './store.mjs';
import { endpoint, probe } from './probe.mjs';
import { alertsView, deliveryDetails, retryDelivery, setDestination, queueWebhook, deliverWebhook,
  cancelMonitorDeliveries, createFailedExample } from './alerts.mjs';
import { startRetention } from './retention.mjs';

const port = Number(process.env.PORT ?? 4173);
const lastPort = process.env.PORT === undefined ? 4182 : port;
const host = process.env.HOST ?? '127.0.0.1';
const find = db.prepare('SELECT * FROM monitors WHERE id = ?');
const active = new Set();
const limit = 5;
const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) {
    throw problem(415, 'Use application/json for this request.');
  }
  let body = '';
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue;
    body += chunk;
    tooLarge = body.length > 8192;
  }
  if (tooLarge) throw problem(413, 'Request is too large.');
  try {
    return JSON.parse(body);
  } catch {
    throw problem(400, 'Enter a valid JSON request.');
  }
}

async function readMonitor(req) {
  const data = await readJson(req);
  try {
    const name = data.name.trim();
    const url = endpoint(data.url.trim()).href;
    if (!name || name.length > 80) throw new Error('Enter a name of 1 to 80 characters.');
    if (url.length > 2048) throw new Error('Endpoint is too long.');
    if (![30, 60, 300, 900, 3600].includes(data.interval)) throw new Error('Choose a supported check interval.');
    if (!Number.isInteger(data.expected) || data.expected < 100 || data.expected > 599) {
      throw new Error('Enter an HTTP status code from 100 to 599.');
    }
    const threshold = data.failure_threshold ?? 1;
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 10) {
      throw new Error('Enter a failure threshold from 1 to 10 checks.');
    }
    return { name, url, interval: data.interval, expected: data.expected, threshold };
  } catch (error) {
    const message = error instanceof TypeError || error instanceof SyntaxError
      ? 'Enter a name and a valid public HTTP or HTTPS URL.' : error.message;
    throw problem(400, message);
  }
}

const startIncident = db.prepare(`
  INSERT OR IGNORE INTO incidents (monitor_id, opened, error, down_muted) VALUES (?, ?, ?, ?)
  RETURNING id, opened
`);
const resolveIncident = db.prepare(`
  UPDATE incidents SET closed = ?, recovery_muted = ? WHERE monitor_id = ? AND closed IS NULL
  RETURNING id, opened
`);
const recentOutcomes = db.prepare('SELECT ok FROM checks WHERE monitor_id = ? ORDER BY at DESC, id DESC LIMIT ?');

function reachedThreshold(monitor) {
  if (monitor.failure_threshold === 1) return true;
  const recent = recentOutcomes.all(monitor.id, monitor.failure_threshold);
  return recent.length === monitor.failure_threshold && recent.every(({ ok }) => !ok);
}

async function run(monitor) {
  if (active.has(monitor.id) || active.size >= limit) return false;
  active.add(monitor.id);
  try {
    const check = await probe(monitor);
    const now = Date.now();
    return transaction(() => {
      const current = find.get(monitor.id);
      if (!current || current.paused || current.url !== monitor.url || current.expected !== monitor.expected) return false;
      insertCheck.run(monitor.id, now, +check.ok, check.code, check.ms, check.error);
      let incident;
      if (check.ok) incident = resolveIncident.get(now, current.maintenance, monitor.id);
      else if (reachedThreshold(current)) incident = startIncident.get(monitor.id, now, check.error, current.maintenance);
      if (incident && !current.maintenance) {
        queueWebhook(check.ok ? 'monitor.recovered' : 'monitor.down', now, current, incident, check);
      }
      db.prepare('UPDATE monitors SET next_at = ? WHERE id = ?').run(now + current.interval * 1000, monitor.id);
      return true;
    });
  } finally {
    active.delete(monitor.id);
  }
}

const due = db.prepare('SELECT * FROM monitors WHERE paused = 0 AND sample = 0 AND next_at <= ? ORDER BY next_at LIMIT 5');
setInterval(() => {
  for (const monitor of due.all(Date.now())) run(monitor).catch(console.error);
  deliverWebhook().catch(console.error);
}, 1000).unref();

const history = db.prepare('SELECT monitor_id, at, ok, code, ms, error FROM checks WHERE at >= ? ORDER BY at, id');
const list = db.prepare(`
  SELECT m.*, c.at AS last_at, c.ok AS last_ok, c.code AS last_code, c.ms AS last_ms, c.error AS last_error,
    EXISTS(SELECT 1 FROM incidents i WHERE i.monitor_id = m.id AND i.closed IS NULL) AS incident_open
  FROM monitors m LEFT JOIN checks c ON c.id = (
    SELECT id FROM checks WHERE monitor_id = m.id ORDER BY at DESC, id DESC LIMIT 1
  ) ORDER BY m.id
`);
const readWorkspace = db.prepare('SELECT id FROM monitors LIMIT 1');

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  try {
    const request = new URL(req.url, 'http://localhost');
    const path = request.pathname;
    if (path === '/healthz' && req.method === 'GET') {
      try {
        readWorkspace.get();
        return json(res, { status: 'ok', database: 'readable' });
      } catch {
        return json(res, { status: 'unavailable', database: 'unavailable' }, 503);
      }
    }
    if (req.method === 'GET' && publicFiles.has(path)) {
      const [file, type] = publicFiles.get(path);
      const body = await readFile(new URL(`./public/${file}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      res.end(body);
      return;
    }
    if (path.startsWith('/api/') && req.method !== 'GET') {
      if (req.headers['x-relay-client'] !== 'dashboard' || req.headers['sec-fetch-site'] === 'cross-site') {
        throw problem(403, 'Request must come from the dashboard.');
      }
    }

    if (req.method === 'GET' && path === '/api/dashboard') {
      const now = Date.now();
      const checks = history.all(now - 7 * 86400000);
      const incidents = db.prepare(`
        SELECT i.*, m.name, m.sample FROM incidents i JOIN monitors m ON m.id = i.monitor_id
        ORDER BY (i.closed IS NULL) DESC, i.opened DESC LIMIT 100
      `).all();
      return json(res, { now, monitors: list.all(), checks, incidents });
    }
    if (path === '/api/alerts') {
      if (req.method === 'GET') {
        const value = request.searchParams.get('incident');
        if (value === null) return json(res, alertsView());
        const id = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id < 1) {
          throw problem(400, 'Invalid incident ID.');
        }
        const view = alertsView(id);
        if (!view) throw problem(404, 'Incident not found.');
        return json(res, view);
      }
      if (req.method === 'PUT') {
        const body = await readJson(req);
        try {
          setDestination(body?.url);
        } catch (error) {
          if (error.code) throw error;
          throw problem(400, error.message);
        }
        return json(res, alertsView());
      }
    }
    if (req.method === 'POST' && path === '/api/alerts/test') {
      if (!queueWebhook('webhook.test', Date.now())) throw problem(409, 'Save a webhook destination first.');
      return json(res, alertsView(), 202);
    }
    if (req.method === 'POST' && path === '/api/alerts/failed-example') {
      createFailedExample();
      return json(res, alertsView(), 201);
    }
    const delivery = path.match(/^\/api\/alerts\/deliveries\/([a-f0-9-]{36})(\/retry)?$/);
    if (req.method === 'POST' && delivery?.[2]) {
      const result = retryDelivery(delivery[1]);
      if (result.error) throw problem(result.status, result.error);
      return json(res, result.delivery, result.status);
    }
    if (req.method === 'GET' && delivery && !delivery[2]) {
      const details = deliveryDetails(delivery[1]);
      if (!details) throw problem(404, 'Delivery not found.');
      return json(res, details);
    }
    if (req.method === 'POST' && path === '/api/monitors') {
      const { name, url, interval, expected, threshold } = await readMonitor(req);
      const id = db.prepare('INSERT INTO monitors (name, url, interval, expected, failure_threshold, next_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(name, url, interval, expected, threshold, Date.now()).lastInsertRowid;
      return json(res, { id }, 201);
    }

    const match = path.match(/^\/api\/monitors\/(\d+)(?:\/(check|pause|resume|pause-alerts|resume-alerts))?$/);
    if (match) {
      const id = Number(match[1]);
      const monitor = find.get(id);
      if (!monitor) throw problem(404, 'Monitor not found.');
      if (req.method === 'DELETE' && !match[2]) {
        db.prepare('DELETE FROM monitors WHERE id = ?').run(id);
        return json(res, { deleted: true });
      }
      if (monitor.sample) throw problem(409, 'Sample monitors are read-only.');
      if (req.method === 'PATCH' && !match[2]) {
        const { name, url, interval, expected, threshold } = await readMonitor(req);
        if (!find.get(id)) throw problem(404, 'Monitor not found.');
        const current = find.get(id);
        if (active.has(id)) throw problem(409, 'Wait for the current check to finish before editing.');
        transaction(() => {
          db.prepare('UPDATE monitors SET name = ?, url = ?, interval = ?, expected = ?, failure_threshold = ?, next_at = ? WHERE id = ?')
            .run(name, url, interval, expected, threshold, Date.now(), id);
          if (current.url !== url || current.expected !== expected) {
            db.prepare('DELETE FROM checks WHERE monitor_id = ?').run(id);
            closeIncident.run(Date.now(), id);
          }
        });
        return json(res, { id });
      }
      if (req.method === 'POST' && match[2] === 'check') {
        if (monitor.paused) throw problem(409, 'Resume this monitor before running a check.');
        if (!await run(monitor)) throw problem(409, 'A check could not start. Try again in a moment.');
        return json(res, { id });
      }
      if (req.method === 'POST' && ['pause', 'resume'].includes(match[2])) {
        db.prepare('UPDATE monitors SET paused = ?, next_at = ? WHERE id = ?')
          .run(+(match[2] === 'pause'), Date.now(), id);
        return json(res, { id });
      }
      if (req.method === 'POST' && ['pause-alerts', 'resume-alerts'].includes(match[2])) {
        const pause = match[2] === 'pause-alerts';
        transaction(() => {
          db.prepare('UPDATE monitors SET maintenance = ? WHERE id = ?').run(+pause, id);
          if (pause) cancelMonitorDeliveries(id);
        });
        return json(res, { id });
      }
    }
    throw problem(404, 'Page not found.');
  } catch (error) {
    if (!error.status) console.error(error);
    if (!res.destroyed) json(res, { error: error.status ? error.message : 'An unexpected error occurred.' }, error.status ?? 500);
  }
});
let requestedPort = port;
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE' && requestedPort < lastPort) {
    console.log(`Port ${requestedPort} is in use. Trying ${requestedPort + 1}.`);
    server.listen(++requestedPort, host);
    return;
  }
  const message = error.code === 'EADDRINUSE'
    ? 'The configured ports are in use. Set PORT to an available port and run npm start again.'
    : error.message;
  console.error(`Relay could not start: ${message}`);
  process.exitCode = 1;
});
server.once('listening', () => {
  const address = server.address();
  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log(`Relay listening on http://${displayHost}:${address.port}`);
  startRetention();
});
server.listen(requestedPort, host);
