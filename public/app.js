const $ = (selector) => document.querySelector(selector);
const content = $('#content');
const form = $('#monitor-form');
const formDialog = $('#form-dialog');
const detailDialog = $('#detail-dialog');
const deleteDialog = $('#delete-dialog');
const deliveryDialog = $('#delivery-dialog');
const pages = {
  overview: ['Overview', 'Track endpoint availability, response times, and incidents.'],
  monitors: ['Monitors', 'Configure and manage your endpoint checks.'],
  incidents: ['Incidents', 'Review service interruptions and recovery times.'],
  alerts: ['Alerts', 'Send outage and recovery events to an HTTPS webhook.'],
};
const labels = { up: 'Operational', down: 'Down', failing: 'Failing', paused: 'Paused', pending: 'Pending' };
const deliveryStates = {
  delivered: ['up', 'Delivered'], failed: ['down', 'Failed'], pending: ['pending', 'Pending'],
  cancelled: ['paused', 'Cancelled'], missing: ['paused', 'Not queued'], awaiting: ['paused', 'Awaiting recovery'],
};
const deliveryEvents = { 'monitor.down': 'Endpoint down', 'monitor.recovered': 'Endpoint recovered', 'webhook.test': 'Test event' };
let data;
let days = 1;
let filter = 'all';
let search = '';
let cadence = 'all';
let source = 'all';
let sort = { key: null, direction: 1 };
let alertsRequest = 0;
let deliveryRequest = 0;
let inspectedDelivery;
let pollingDelivery = false;
let detailId;
let editId;
let deleteId;
let chartObserver;
let refreshing;
let requestCount = 0;
let latestRequest = 0;

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const page = () => {
  const name = location.hash.slice(1).split('?')[0];
  return Object.hasOwn(pages, name) ? name : 'overview';
};
const alertIncident = () => new URLSearchParams(location.hash.split('?')[1]).get('incident') || '';
function status(monitor) {
  if (monitor.paused) return 'paused';
  if (monitor.last_ok == null) return 'pending';
  if (monitor.last_ok) return 'up';
  return monitor.incident_open ? 'down' : 'failing';
}
const badge = (state, label = labels[state]) => '<span class="badge ' + state + '"><i></i>' + label + '</span>';
const date = (time) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(time);
const humanInterval = (seconds) => seconds < 60 ? seconds + ' sec' : seconds === 3600 ? '1 hr' : seconds / 60 + ' min';
const latency = (ms) => ms == null ? '—' : ms.toLocaleString() + ' ms';
const elapsed = (ms) => ms < 60000 ? 'under 1 min' : ms < 3600000 ? Math.floor(ms / 60000) + ' min'
  : Math.floor(ms / 3600000) + 'h ' + Math.floor(ms % 3600000 / 60000) + 'm';
const monitorSort = {
  name: (monitor) => monitor.name,
  status: (monitor) => labels[status(monitor)],
  last_ms: (monitor) => monitor.last_ms,
  interval: (monitor) => monitor.interval,
  last_at: (monitor) => monitor.last_at,
};

async function api(path, method = 'GET', payload) {
  const response = await fetch('/api/' + path, {
    method,
    headers: method === 'GET' ? {} : { 'X-Relay-Client': 'dashboard', 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function showError(element, message = '') {
  element.textContent = message;
  element.hidden = !message;
}

async function refresh(force = false) {
  if (refreshing && !force) return refreshing;
  const requestId = ++requestCount;
  latestRequest = requestId;
  const operation = (async () => {
    try {
      const updated = await api('dashboard');
      if (requestId !== latestRequest) return;
      data = updated;
      $('#freshness').textContent = data.public_demo ? 'Public demo · sample data' :
        'Updated ' + new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(data.now);
      showError($('#page-error'));
      render();
      if (detailDialog.open && !detailDialog.contains(document.activeElement)) renderDetail();
    } catch (error) {
      if (requestId !== latestRequest) return;
      $('#freshness').textContent = 'Connection unavailable';
      showError($('#page-error'), 'Could not load the workspace. ' + error.message);
    } finally {
      if (requestId === latestRequest) content.setAttribute('aria-busy', 'false');
    }
  })();
  refreshing = operation;
  try { await operation; } finally { if (refreshing === operation) refreshing = null; }
}

function render() {
  const view = page();
  const [title, subtitle] = pages[view];
  $('#title').textContent = title;
  $('#crumb').textContent = title;
  $('#subtitle').textContent = subtitle;
  $('#add').hidden = view === 'alerts' || Boolean(data?.public_demo);
  document.title = title + ' | Relay';
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (!data) return;

  const open = data.incidents.filter((incident) => !incident.closed).length;
  $('#nav-count').hidden = !open;
  $('#nav-count').textContent = open;
  chartObserver?.disconnect();
  if (view === 'alerts') {
    const incident = alertIncident();
    if ($('#delivery-log')?.dataset.incident !== incident) {
      renderAlerts(incident);
      refreshAlerts();
    }
    return;
  }
  const sample = data.monitors.some((monitor) => monitor.sample);
  const notice = data.public_demo ? '<div class="sample-note"><span>Public demo</span> Explore a recorded workspace with sample monitors, incidents, and deliveries.</div>' :
    sample ? '<div class="sample-note"><span>Sample data</span> Sample monitors are read-only. Edit and alert controls are available on live monitors.</div>' : '';
  const active = content.contains(document.activeElement) ? document.activeElement : null;
  const { monitor, monitorAction: rowAction, monitorId: actionId } = active?.dataset ?? {};
  if (view === 'overview') {
    content.innerHTML = notice + overview(open) + monitorTable(false);
    const canvas = $('#latency-chart');
    if (canvas) {
      chartObserver = new ResizeObserver(() => drawChart(canvas));
      chartObserver.observe(canvas);
      drawChart(canvas);
    }
  } else if (view === 'monitors') {
    const focused = active?.id;
    const cursor = focused === 'search' ? $('#search').selectionStart : null;
    const sortKey = active?.dataset.sort;
    content.innerHTML = notice + monitorTable(true);
    if (focused === 'search') {
      $('#search').focus();
      $('#search').setSelectionRange(cursor, cursor);
    } else if (focused) document.getElementById(focused)?.focus();
    else if (sortKey) content.querySelector('[data-sort="' + sortKey + '"]')?.focus();
  } else {
    content.innerHTML = notice + incidents();
  }
  if (monitor) content.querySelector('[data-monitor="' + monitor + '"]')?.focus();
  else if (rowAction) focusMonitorAction(actionId, rowAction);
}

function overview(open) {
  const windowChecks = data.checks.filter(({ at }) => at >= data.now - days * 86400000);
  const successes = windowChecks.filter(({ ok }) => ok);
  const mean = successes.length ? Math.round(successes.reduce((total, check) => total + check.ms, 0) / successes.length) : null;
  const up = data.monitors.filter((monitor) => status(monitor) === 'up').length;
  const active = data.monitors.filter((monitor) => !monitor.paused).length;
  const percent = windowChecks.length ? (successes.length / windowChecks.length * 100).toFixed(2) + '%' : '—';
  const period = days === 1 ? 'Last 24 hours' : 'Last 7 days';
  const tiles = [
    ['Operational', up + ' <span class="metric-denominator">/ ' + active + '</span>', 'Active monitors', 'up'],
    ['Check success rate', percent, period, 'blue'],
    ['Avg. response time', latency(mean), 'Successful checks', 'blue'],
    ['Open incidents', String(open), open ? 'Needs attention' : 'No active incidents', open ? 'down' : 'up'],
  ].map(([label, value, description, color]) =>
    '<article class="metric"><div class="metric-label"><i class="' + color + '"></i>' + label + '</div><strong>' + value + '</strong><small>' + description + '</small></article>'
  ).join('');
  return '<section class="metrics" aria-label="Workspace metrics">' + tiles + '</section>' +
    '<section class="panel chart-panel"><div class="panel-head"><div><h2>Response time</h2><p>Average latency across successful checks</p></div>' +
    '<div class="segments" aria-label="History range"><button data-days="1" aria-pressed="' + (days === 1) + '">24 hours</button><button data-days="7" aria-pressed="' + (days === 7) + '">7 days</button></div></div>' +
    (successes.length ? '<div class="chart"><canvas id="latency-chart" role="img" aria-label="Response time chart. Average ' + latency(mean) + ' over the selected period."></canvas></div>'
      : '<div class="empty chart-empty">Response times will appear after a successful check.</div>') + '</section>';
}

function drawChart(canvas) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const left = 53, right = width - 16, top = 12, bottom = height - 28;
  const span = days * 86400000;
  const start = data.now - span;
  const buckets = Array.from({ length: 48 }, () => ({ sum: 0, count: 0 }));
  for (const check of data.checks) {
    if (!check.ok || check.at < start) continue;
    const bucket = buckets[Math.min(47, Math.floor((check.at - start) / span * 48))];
    bucket.sum += check.ms;
    bucket.count++;
  }
  const values = buckets.map(({ sum, count }) => count ? sum / count : null);
  const step = Math.max(25, Math.ceil(Math.max(...values) / 4 / 25) * 25);
  ctx.font = '11px system-ui';
  ctx.fillStyle = '#667085';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = bottom - i * (bottom - top) / 4;
    ctx.beginPath();
    ctx.strokeStyle = '#e8edf4';
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(i * step + ' ms', left - 8, y + 4);
  }
  const segments = width < 480 ? 3 : 6;
  for (let i = 0; i <= segments; i++) {
    const x = left + i * (right - left) / segments;
    ctx.textAlign = i === 0 ? 'left' : i === segments ? 'right' : 'center';
    const label = new Intl.DateTimeFormat(undefined, days === 1
      ? { hour: 'numeric' } : { month: 'short', day: 'numeric' }).format(start + span * i / segments);
    ctx.fillText(label, x, height - 6);
  }
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#315de0';
  ctx.fillStyle = '#315de0';
  ctx.beginPath();
  let previous = false;
  const isolated = [];
  values.forEach((value, i) => {
    if (value == null) { previous = false; return; }
    const x = left + (i + .5) * (right - left) / values.length;
    const y = bottom - value / (4 * step) * (bottom - top);
    if (previous) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
    if (!previous && values[i + 1] == null) isolated.push([x, y]);
    previous = true;
  });
  ctx.stroke();
  for (const [x, y] of isolated) {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

function monitorTable(full) {
  const text = search.trim().toLowerCase();
  const visible = full ? data.monitors.filter((monitor) =>
    (filter === 'all' || status(monitor) === filter) &&
    (cadence === 'all' || monitor.interval === Number(cadence)) &&
    (source === 'all' || Boolean(monitor.sample) === (source === 'sample')) &&
    (monitor.name + ' ' + monitor.url).toLowerCase().includes(text)
  ) : data.monitors;
  if (full && sort.key) {
    const value = monitorSort[sort.key];
    visible.sort((a, b) => {
      const left = value(a), right = value(b);
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      const order = typeof left === 'string' ? left.localeCompare(right) : left - right;
      return order * sort.direction;
    });
  }
  const select = (id, label, choices, current) => '<label>' + label + '<select id="' + id + '">' +
    choices.map(([key, name]) => '<option value="' + key + '"' + (String(key) === current ? ' selected' : '') + '>' + name + '</option>').join('') + '</select></label>';
  const tools = full ? '<div class="filter-bar">' +
    '<label class="monitor-search">Search<input type="search" id="search" placeholder="Name or endpoint URL" value="' + escape(search) + '"></label>' +
    select('status-filter', 'Status', [['all', 'All statuses'], ...Object.entries(labels)], filter) +
    select('interval-filter', 'Interval', [['all', 'All intervals'], ...[30, 60, 300, 900, 3600].map((seconds) => [seconds, humanInterval(seconds)])], cadence) +
    select('source-filter', 'Source', [['all', 'All sources'], ['live', 'Live'], ['sample', 'Sample']], source) +
    '<button id="clear-filters" type="button">Reset view</button></div>' : '';
  const headings = [['name', 'Endpoint'], ['status', 'Status'], ['last_ms', 'Last response'], ['interval', 'Interval'], ['last_at', 'Last checked']]
    .map(([key, label]) => {
      if (!full) return '<th scope="col">' + label + '</th>';
      const selected = sort.key === key;
      const direction = sort.direction === 1 ? 'ascending' : 'descending';
      return '<th scope="col"' + (selected ? ' aria-sort="' + direction + '"' : '') + '><button type="button" class="sort-button" data-sort="' +
        key + '">' + label + '<span aria-hidden="true">' + (selected ? sort.direction === 1 ? '↑' : '↓' : '↕') + '</span></button></th>';
    }).join('');
  const rows = visible.map((monitor) => {
    const displayUrl = monitor.url.replace(/^https?:\/\//, '');
    const alertAction = monitor.maintenance ? 'resume-alerts' : 'pause-alerts';
    const rowActions = !monitor.sample && !data.public_demo ? '<span class="monitor-row-actions">' +
      monitorActionButton(monitor, 'edit', 'Edit') +
      monitorActionButton(monitor, alertAction, monitor.maintenance ? 'Resume alerts' : 'Pause alerts') + '</span>' : '';
    return '<tr><td><div class="monitor-title"><button data-monitor="' + monitor.id + '" class="text-button monitor-name" title="' +
      escape(monitor.name) + '">' + escape(monitor.name) + '</button>' +
      (monitor.sample ? '<span class="sample-tag">Sample</span>' : '') +
      rowActions + '</div><small class="endpoint" title="' + escape(displayUrl) + '">' + escape(displayUrl) + '</small>' +
      '</td><td><div class="monitor-badges">' + badge(status(monitor)) +
      (monitor.maintenance ? badge('paused', 'Alerts paused') : '') +
      '</div></td><td class="number">' + latency(monitor.last_ms) + '</td><td class="number">' + humanInterval(monitor.interval) +
      '</td><td class="number">' + (monitor.last_at ? date(monitor.last_at) : 'Awaiting first check') + '</td></tr>';
  }).join('');
  const table = rows ? '<div class="table-wrap"><table><thead><tr>' + headings + '</tr></thead><tbody>' + rows + '</tbody></table></div>'
    : '<div class="empty">' + (data.monitors.length ? 'No monitors match these filters.' : 'Add a monitor to start checking an endpoint.') + '</div>';
  const count = full && visible.length !== data.monitors.length
    ? visible.length + ' of ' + data.monitors.length : String(visible.length);
  return '<section class="panel"><div class="panel-head"><div><h2>Endpoint monitors</h2><p>' + count + ' ' +
    (data.monitors.length === 1 ? 'endpoint' : 'endpoints') + '</p></div>' +
    (full ? '' : '<a class="button" href="#monitors">View all</a>') + '</div>' + tools + table + '</section>';
}

function monitorActionButton(monitor, action, label) {
  return '<button type="button" class="monitor-icon-button" data-monitor-id="' + monitor.id + '" data-monitor-action="' + action +
    '" title="' + escape(label) + '" aria-label="' + escape(label + ' for ' + monitor.name) +
    '"><span class="monitor-action-icon" aria-hidden="true"></span></button>';
}

function focusMonitorAction(id, action) {
  content.querySelector('[data-monitor-id="' + id + '"][data-monitor-action="' + action + '"]')?.focus();
}

function incidents() {
  const rows = data.incidents.map((incident) =>
    '<tr><td><button class="text-button" data-monitor="' + incident.monitor_id + '">' + escape(incident.name) + '</button><small class="endpoint">' + escape(incident.error) +
    '</small></td><td>' + (incident.closed ? badge('up', 'Resolved') : badge('down', 'Open')) +
    '</td><td class="number">' + date(incident.opened) + '</td><td class="number">' + (incident.closed ? date(incident.closed) : '—') +
    '</td><td class="number">' + elapsed((incident.closed ?? data.now) - incident.opened) + '</td><td>' +
    '<a class="delivery-link" href="#alerts?incident=' + incident.id + '" aria-label="View deliveries for ' +
    escape(incident.name + ', incident ' + incident.id) + '">View deliveries</a></td></tr>'
  ).join('');
  return '<section class="panel"><div class="panel-head"><div><h2>Incident history</h2><p>Most recent 100 incidents</p></div></div>' +
    (rows ? '<div class="table-wrap"><table><thead><tr><th scope="col">Monitor</th><th scope="col">Status</th><th scope="col">Opened</th><th scope="col">Resolved</th><th scope="col">Duration</th><th scope="col">Webhook</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<div class="empty">Incidents appear here when a check fails.</div>') + '</section>';
}

function renderAlerts(incident) {
  if (incident) {
    content.innerHTML = '<section class="panel"><div class="panel-head"><div><h2>Incident deliveries</h2>' +
      '<p id="incident-delivery-context">Loading incident…</p></div><div class="incident-links">' +
      '<a class="button" href="#incidents">Back to incidents</a><a class="button" href="#alerts">All deliveries</a></div></div>' +
      '<div id="delivery-log" data-incident="' + escape(incident) + '"><div class="empty">Loading deliveries…</div></div></section>';
    return;
  }
  const settings = data.public_demo ? '' : '<section class="panel"><div class="panel-head"><div><h2>Webhook destination</h2>' +
    '<p id="webhook-host">Loading destination…</p></div></div>' +
    '<form id="webhook-form"><label for="webhook-url">Destination URL</label>' +
    '<input id="webhook-url" type="url" required maxlength="2048" placeholder="https://receiver.example.com/relay" aria-describedby="webhook-help">' +
    '<p class="muted" id="webhook-help">Relay sends JSON when a monitor opens an incident and when it recovers.</p>' +
    '<div class="webhook-actions"><button class="primary" type="submit">Save webhook</button>' +
    '<button type="button" data-webhook="test" disabled>Send test event</button>' +
    '<button type="button" data-webhook="disable" disabled>Disable webhook</button>' +
    '<button type="button" data-webhook="failed-example">Create failed example</button></div>' +
    '<p id="webhook-message" role="status" hidden></p><p id="webhook-error" class="error" role="alert" hidden></p></form></section>';
  const description = data.public_demo ? 'Sample outage and recovery deliveries' : 'Most recent 50 events';
  content.innerHTML = settings + '<section class="panel"><div class="panel-head"><div><h2>Delivery log</h2><p>' + description + '</p></div></div>' +
    '<div id="delivery-log" data-incident=""><div class="empty">Loading deliveries…</div></div></section>';
}

function updateAlerts(view) {
  const host = $('#webhook-host');
  const incident = view.incident;
  if (incident) {
    const phase = incident.closed ? 'Resolved ' + date(incident.closed) : 'Still open';
    $('#incident-delivery-context').textContent = incident.name + ' · Incident #' + incident.id + ' · ' + phase;
  } else if (host) {
    host.textContent = view.host ? 'Enabled · ' + view.host : 'No destination configured';
    for (const button of content.querySelectorAll('[data-webhook]:not([data-webhook="failed-example"])')) button.disabled = !view.host;
  }
  const deliveries = incident ? ['monitor.down', 'monitor.recovered'].flatMap((event) => {
    const matches = view.deliveries.filter((delivery) => delivery.event === event);
    if (matches.length) return matches;
    const awaiting = event === 'monitor.recovered' && !incident.closed;
    const muted = event === 'monitor.down' ? incident.down_muted : incident.recovery_muted;
    const reason = muted ? 'Alerts were paused for maintenance.' : incident.sample
      ? 'Sample incidents do not send alerts.' : 'No webhook event was queued.';
    return [{ event, state: awaiting ? 'awaiting' : 'missing',
      result: awaiting ? 'The incident is still open.' : reason }];
  }) : view.deliveries;
  const rows = deliveries.map((delivery) => {
    const [style, label] = deliveryStates[delivery.state];
    const event = deliveryEvents[delivery.event];
    const name = delivery.event_id
      ? '<button type="button" class="text-button delivery-link" data-delivery="' + escape(delivery.event_id) + '">' +
        event + ' <span aria-hidden="true">↗</span></button>'
      : '<strong>' + event + '</strong>';
    return '<tr><td>' + name + (incident ? '' :
      '<small class="endpoint">' + escape(delivery.monitor_name ?? 'Webhook destination') + '</small>') + '</td><td>' + badge(style, label) + '</td><td class="number">' +
      (delivery.created ? date(delivery.created) : '—') + '</td><td class="number">' + (delivery.attempts ?? '—') +
      '</td><td>' + escape(delivery.result ?? '—') + '</td></tr>';
  }).join('');
  const focusedDelivery = document.activeElement?.dataset.delivery;
  $('#delivery-log').innerHTML = rows ? '<div class="table-wrap"><table><thead><tr><th scope="col">Event</th>' +
    '<th scope="col">Delivery</th><th scope="col">Queued</th><th scope="col">Attempts</th><th scope="col">Last result</th></tr></thead><tbody>' +
    rows + '</tbody></table></div>' : '<div class="empty">Webhook deliveries will appear here.</div>';
  if (focusedDelivery) {
    const buttons = $('#delivery-log').querySelectorAll('[data-delivery]');
    [...buttons].find((button) => button.dataset.delivery === focusedDelivery)?.focus();
  }
}

function formatPayload(value) {
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

function showResponse(response, target) {
  const label = response.status ? 'HTTP ' + response.status : 'No HTTP response';
  target.innerHTML = '<div class="response-meta"><strong>' + label + '</strong><span>' +
    escape(response.content_type ?? '') + '</span><span>' + date(response.finished_at) + '</span></div>' +
    (response.note ? '<p class="capture-note">' + escape(response.note) + '</p>' : '') +
    (response.body ? '<pre class="wire-code">' + escape(response.body) + '</pre>' :
      response.body === '' && !response.note ? '<p class="capture-note">The response body was empty.</p>' : '');
}

function renderDelivery(delivery) {
  inspectedDelivery = delivery;
  $('#delivery-title').textContent = deliveryEvents[delivery.event];
  $('#delivery-summary').textContent = (delivery.monitor_name ?? 'Webhook test') + ' · ' + date(delivery.created);
  const detail = $('#delivery-detail');
  const focused = detail.contains(document.activeElement) ? document.activeElement.id : null;
  const selectedAttempt = focused === 'delivery-attempt' ? $('#delivery-attempt').value : null;
  const [style, label] = deliveryStates[delivery.state];
  const attemptOptions = delivery.responses.map((response) =>
    '<option value="' + response.attempt + '"' + (String(response.attempt) === selectedAttempt ? ' selected' : '') +
    '>Attempt ' + response.attempt + '</option>').join('');
  const count = delivery.attempts + (delivery.attempts === 1 ? ' attempt' : ' attempts');
  const emptyResponse = delivery.result
    ? 'Response details were not captured for this delivery. Last recorded result: ' + delivery.result + '.'
    : delivery.attempts ? 'The response has not been recorded yet.' : 'This delivery has not been attempted yet.';
  const retry = !data.public_demo && delivery.state === 'failed' ? '<div class="delivery-retry"><span>' +
    (delivery.retry_block ? escape(delivery.retry_block) : 'Resend to <strong>' + escape(delivery.retry_host) + '</strong>.') +
    '</span><button type="button" id="retry-delivery"' + (delivery.retry_block ? ' disabled' : '') +
    '>Retry delivery</button></div>' : '';
  detail.innerHTML = '<div class="delivery-meta">' + badge(style, label) +
    '<span>' + count + '</span><code>' + escape(delivery.event_id) + '</code></div>' +
    '<div class="wire-grid"><section class="wire-panel"><header><h3>Request JSON</h3>' +
    '<button type="button" id="copy-delivery-json">Copy JSON</button></header>' +
    '<pre class="wire-code">' + escape(formatPayload(delivery.payload)) + '</pre></section>' +
    '<section class="wire-panel"><header><h3>Receiver response</h3>' +
    (attemptOptions ? '<select id="delivery-attempt" aria-label="Delivery attempt">' + attemptOptions + '</select>' : '') +
    '</header><div id="response-preview">' + (attemptOptions ? '' : '<p class="capture-note">' + escape(emptyResponse) + '</p>') +
    '</div></section></div>' + retry;
  if (delivery.responses.length) {
    const preview = $('#response-preview');
    const select = $('#delivery-attempt');
    const showSelected = () => {
      const selected = delivery.responses.find(({ attempt }) => attempt === Number(select.value));
      if (selected) showResponse(selected, preview);
    };
    showSelected();
    select.onchange = showSelected;
  }
  $('#copy-delivery-json').onclick = async () => {
    const feedback = $('#delivery-feedback');
    try {
      await navigator.clipboard.writeText(delivery.payload);
      if (inspectedDelivery?.event_id === delivery.event_id) showError(feedback, 'Request JSON copied.');
    } catch {
      if (inspectedDelivery?.event_id === delivery.event_id) {
        showError(feedback, 'Clipboard access is unavailable. You can select and copy the JSON in the request panel.');
      }
    }
  };
  if ($('#retry-delivery')) $('#retry-delivery').onclick = retryInspectedDelivery;
  if (focused) (document.getElementById(focused) ?? $('#copy-delivery-json')).focus();
}

const deliveryPath = (id) => 'alerts/deliveries/' + encodeURIComponent(id);

async function openDelivery(id) {
  const request = ++deliveryRequest;
  const detail = $('#delivery-detail');
  inspectedDelivery = null;
  $('#delivery-title').textContent = 'Webhook delivery';
  $('#delivery-summary').textContent = '';
  showError($('#delivery-feedback'));
  detail.innerHTML = '<p class="empty">Loading delivery…</p>';
  deliveryDialog.showModal();
  try {
    const delivery = await api(deliveryPath(id));
    if (!deliveryDialog.open || request !== deliveryRequest) return;
    renderDelivery(delivery);
  } catch (error) {
    if (deliveryDialog.open && request === deliveryRequest) {
      detail.innerHTML = '<p class="empty error">' + escape(error.message) + '</p>';
    }
  }
}

async function retryInspectedDelivery(event) {
  const button = event.currentTarget;
  const request = deliveryRequest;
  const id = inspectedDelivery.event_id;
  button.disabled = true;
  try {
    const delivery = await api(deliveryPath(id) + '/retry', 'POST');
    if (deliveryDialog.open && request === deliveryRequest) {
      renderDelivery(delivery);
      showError($('#delivery-feedback'), 'Retry queued.');
    }
  } catch (error) {
    if (deliveryDialog.open && request === deliveryRequest) showError($('#delivery-feedback'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function refreshInspectedDelivery() {
  if (pollingDelivery || inspectedDelivery?.state !== 'pending') return;
  pollingDelivery = true;
  const current = inspectedDelivery;
  const request = deliveryRequest;
  try {
    const latest = await api(deliveryPath(current.event_id));
    if (deliveryDialog.open && request === deliveryRequest &&
        (latest.state !== current.state || latest.attempts !== current.attempts ||
          latest.responses.length !== current.responses.length)) {
      renderDelivery(latest);
      if (latest.state !== 'pending') showError($('#delivery-feedback'), 'Latest attempt: ' + (latest.result ?? deliveryStates[latest.state][1]) + '.');
    }
  } catch {
    if (deliveryDialog.open && request === deliveryRequest) showError($('#delivery-feedback'), 'Could not refresh delivery status. Relay will try again.');
  } finally {
    pollingDelivery = false;
  }
}

async function refreshAlerts() {
  const request = ++alertsRequest;
  const incident = alertIncident();
  const currentView = () => request === alertsRequest && page() === 'alerts' && alertIncident() === incident;
  try {
    const result = await api(incident ? 'alerts?incident=' + encodeURIComponent(incident) : 'alerts');
    if (currentView() && !deliveryDialog.open && !$('#webhook-form')?.hasAttribute('aria-busy')) {
      updateAlerts(result);
    }
  } catch (error) {
    const log = $('#delivery-log');
    if (currentView() && log) {
      const message = document.createElement('div');
      message.className = 'empty';
      message.textContent = error.message;
      log.replaceChildren(message);
    }
  }
}

async function changeWebhook(action) {
  const webhookForm = $('#webhook-form');
  if (!webhookForm || webhookForm.hasAttribute('aria-busy')) return;
  alertsRequest++;
  const controls = [...webhookForm.querySelectorAll('button, input')];
  const disabled = controls.map((control) => control.disabled);
  const input = $('#webhook-url');
  const url = input.value.trim();
  let result;
  webhookForm.setAttribute('aria-busy', 'true');
  controls.forEach((control) => { control.disabled = true; });
  showError($('#webhook-message'));
  showError($('#webhook-error'));
  try {
    result = ['test', 'failed-example'].includes(action)
      ? await api('alerts/' + action, 'POST')
      : await api('alerts', 'PUT', { url: action === 'disable' ? null : url });
    if (webhookForm.isConnected) {
      if (['save', 'disable'].includes(action)) input.value = '';
      const message = action === 'test' ? 'Test event queued. Check the delivery log for its result.'
        : action === 'failed-example' ? 'Failed test example added. Open it in the delivery log to try a retry.'
        : action === 'disable' ? 'Webhook disabled.' : 'Webhook saved.';
      showError($('#webhook-message'), message);
    }
  } catch (error) {
    if (webhookForm.isConnected) showError($('#webhook-error'), error.message);
  } finally {
    webhookForm.removeAttribute('aria-busy');
    controls.forEach((control, index) => { control.disabled = disabled[index]; });
    if (result && webhookForm.isConnected) updateAlerts(result);
  }
}

function openForm(monitor) {
  editId = monitor?.id;
  form.reset();
  if (monitor) {
    for (const key of ['name', 'url', 'interval', 'expected', 'failure_threshold']) form.elements[key].value = monitor[key];
  }
  $('#form-title').textContent = monitor ? 'Edit monitor' : 'New monitor';
  $('#form-submit').textContent = monitor ? 'Save changes' : 'Create monitor';
  $('#edit-note').hidden = !monitor;
  showError($('#form-error'));
  formDialog.showModal();
}

function renderDetail() {
  const monitor = data.monitors.find(({ id }) => id === detailId);
  if (!monitor) return detailDialog.close();
  const recent = data.checks.filter(({ monitor_id }) => monitor_id === monitor.id).slice(-12).reverse();
  const rows = recent.map((check) => '<tr><td class="number">' + date(check.at) + '</td><td>' +
    (check.ok ? badge('up', 'Passed') : badge('down', 'Failed')) +
    '</td><td class="number">' + (check.code ?? '—') + '</td><td class="number">' + latency(check.ms) +
    '</td><td>' + escape(check.error || '—') + '</td></tr>').join('');
  $('#detail').innerHTML = '<div class="dialog-head"><div><h2>' + escape(monitor.name) +
    '</h2><p class="detail-url">' + escape(monitor.url) +
    '</p></div><button class="icon-button" data-close aria-label="Close">×</button></div>' +
    '<div class="detail-meta">' + badge(status(monitor)) + '<span>Every ' + humanInterval(monitor.interval) +
    '</span><span>Expected HTTP ' + monitor.expected + '</span><span>Threshold: ' + monitor.failure_threshold +
    (monitor.failure_threshold === 1 ? ' failure' : ' failures') + '</span>' + (monitor.sample ? '<span>Sample monitor</span>' : '') +
    '</div>' + (data.public_demo ? '<p class="sample-detail">This monitor shows recorded sample checks.</p>' :
      monitor.sample ? '<p class="sample-detail">This sample is read-only. Select a live monitor to edit settings or pause alerts.</p>' :
      '<section class="maintenance-strip"><div><h3>Maintenance</h3><p>' +
      (monitor.maintenance ? 'Webhook alerts are paused. Health checks and incident history continue.'
        : 'Pause webhook alerts while keeping checks and incident history active.') +
      '</p></div><button type="button" data-action="' + (monitor.maintenance ? 'resume-alerts">Resume alerts' : 'pause-alerts">Pause alerts') +
      '</button></section>') + '<p class="error detail-error" id="detail-error" role="alert" hidden></p>' +
    '<h3 class="detail-heading">Recent checks</h3>' +
    (rows ? '<div class="table-wrap check-log"><table><thead><tr><th>Checked</th><th>Result</th><th>HTTP</th><th>Latency</th><th>Details</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
      : '<div class="empty">No recorded checks yet.</div>') +
    (data.public_demo ? '' : '<div class="dialog-foot detail-actions">' +
    (monitor.sample ? '' : '<button data-action="edit">Edit monitor</button><button data-action="' +
      (monitor.paused ? 'resume">Resume' : 'pause">Pause') +
      ' checks</button><button class="primary" data-action="check"' + (monitor.paused ? ' disabled' : '') + '>Run check</button>') +
    '<button class="delete-button" data-action="delete">Delete</button></div>');
}

$('#add').onclick = () => openForm();
form.onsubmit = async (event) => {
  event.preventDefault();
  const fields = new FormData(form);
  const submit = $('#form-submit');
  submit.disabled = true;
  showError($('#form-error'));
  try {
    await api(editId ? 'monitors/' + editId : 'monitors', editId ? 'PATCH' : 'POST', {
      name: fields.get('name'), url: fields.get('url'),
      interval: Number(fields.get('interval')), expected: Number(fields.get('expected')),
      failure_threshold: Number(fields.get('failure_threshold')),
    });
    formDialog.close();
    if (!editId && page() === 'incidents') location.hash = 'monitors';
    await refresh(true);
  } catch (error) {
    showError($('#form-error'), error.message);
  } finally {
    submit.disabled = false;
  }
};

document.addEventListener('click', async (event) => {
  const rowAction = event.target.closest('[data-monitor-action]');
  if (rowAction) {
    const { monitorId, monitorAction } = rowAction.dataset;
    const monitor = data?.monitors.find(({ id }) => id === Number(monitorId));
    if (!monitor || monitor.sample) return;
    if (monitorAction === 'edit') {
      openForm(monitor);
      return;
    }
    rowAction.disabled = true;
    showError($('#page-error'));
    try {
      await api('monitors/' + monitorId + '/' + monitorAction, 'POST');
      await refresh(true);
      if (['overview', 'monitors'].includes(page())) {
        focusMonitorAction(monitorId, monitorAction === 'pause-alerts' ? 'resume-alerts' : 'pause-alerts');
      }
    } catch (error) {
      showError($('#page-error'), error.message);
    } finally {
      rowAction.disabled = false;
    }
    return;
  }
  const deliveryButton = event.target.closest('[data-delivery]');
  if (deliveryButton) {
    openDelivery(deliveryButton.dataset.delivery);
    return;
  }
  const sortButton = event.target.closest('[data-sort]');
  if (sortButton) {
    const key = sortButton.dataset.sort;
    sort = { key, direction: sort.key === key ? -sort.direction : key === 'last_at' ? -1 : 1 };
    render();
  }
  if (event.target.closest('#clear-filters')) {
    search = '';
    filter = cadence = source = 'all';
    sort = { key: null, direction: 1 };
    render();
  }
  const webhookButton = event.target.closest('[data-webhook]');
  if (webhookButton) await changeWebhook(webhookButton.dataset.webhook);

  const close = event.target.closest('[data-close]');
  if (close) close.closest('dialog').close();

  const range = event.target.closest('[data-days]');
  if (range) {
    days = Number(range.dataset.days);
    render();
    $('[data-days="' + days + '"]').focus();
  }

  const open = event.target.closest('[data-monitor]');
  if (open) {
    detailId = Number(open.dataset.monitor);
    renderDetail();
    detailDialog.showModal();
  }

  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  const monitor = data.monitors.find(({ id }) => id === detailId);
  if (!monitor) return;
  if (action === 'edit') {
    detailDialog.close();
    return openForm(monitor);
  }
  if (action === 'delete') {
    deleteId = monitor.id;
    $('#delete-description').textContent = monitor.name + ' and its check and incident history will be removed.';
    deleteDialog.showModal();
    return;
  }
  button.disabled = true;
  const previous = button.textContent;
  if (action === 'check') button.textContent = 'Checking…';
  showError($('#detail-error'));
  try {
    await api('monitors/' + monitor.id + '/' + action, 'POST');
    await refresh(true);
    if (detailDialog.open && detailId === monitor.id) {
      renderDetail();
      const nextAction = { pause: 'resume', resume: 'pause', 'pause-alerts': 'resume-alerts', 'resume-alerts': 'pause-alerts' }[action] ?? action;
      detailDialog.querySelector('[data-action="' + nextAction + '"]')?.focus();
    }
  } catch (error) {
    showError($('#detail-error'), error.message);
  } finally {
    button.disabled = false;
    button.textContent = previous;
  }
});

$('#confirm-delete').onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('monitors/' + deleteId, 'DELETE');
    deleteDialog.close();
    detailDialog.close();
    await refresh(true);
  } catch (error) {
    deleteDialog.close();
    showError($('#detail-error'), error.message);
  } finally {
    button.disabled = false;
  }
};

content.addEventListener('input', (event) => {
  if (event.target.id === 'search') {
    search = event.target.value;
    render();
  }
});
content.addEventListener('change', (event) => {
  const { id, value } = event.target;
  if (id === 'status-filter') filter = value;
  else if (id === 'interval-filter') cadence = value;
  else if (id === 'source-filter') source = value;
  else return;
  render();
});
content.addEventListener('submit', (event) => {
  if (event.target.id !== 'webhook-form') return;
  event.preventDefault();
  changeWebhook('save');
});
window.addEventListener('hashchange', render);
render();
refresh();
setInterval(() => { if (!document.hidden && !document.querySelector('dialog[open]')) refresh(); }, 10000);
deliveryDialog.addEventListener('close', () => {
  if (page() === 'alerts') refreshAlerts();
});
setInterval(() => {
  if (document.hidden || page() !== 'alerts') return;
  if (deliveryDialog.open) refreshInspectedDelivery();
  else refreshAlerts();
}, 3000);
