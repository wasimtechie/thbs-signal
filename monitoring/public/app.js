import { serviceStrip } from './reliability.js';
import { createPulseUI, pulsePages } from './p0-ui.js';

const icons = {
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5"/>',
  chart: '<path d="M3 3v18h18M7 15l4-5 4 3 5-7"/>',
  logs: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 8h8m-8 4h8m-8 4h5"/>',
  trace: '<rect x="3" y="3" width="5" height="5" rx="1"/><rect x="16" y="9" width="5" height="5" rx="1"/><rect x="16" y="16" width="5" height="5" rx="1"/><path d="M5.5 8v8a2.5 2.5 0 0 0 2.5 2.5h8m-10.5-7H16"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0"/>',
  settings: '<path d="m9.4 3-.5 2.1-1.8 1-2-.6-2 3.4 1.5 1.5v2.2l-1.5 1.5 2 3.4 2-.6 1.8 1 .5 2.1h4l.5-2.1 1.8-1 2 .6 2-3.4-1.5-1.5v-2.2l1.5-1.5-2-3.4-2 .6-1.8-1-.5-2.1z"/><circle cx="11.4" cy="11.5" r="3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  refresh: '<path d="M20 4v5h-5M4 20v-5h5m11-6a8 8 0 0 0-14-3l-2 3m16 6-2 3a8 8 0 0 1-14-3"/>',
  'arrow-right': '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  'arrow-up-right': '<path d="M6 18 18 6M8 6h10v10"/>',
  alert: '<path d="M10.2 4.5 2.6 18A1.5 1.5 0 0 0 4 20h16a1.5 1.5 0 0 0 1.4-2L13.8 4.5a2 2 0 0 0-3.6 0ZM12 9v4m0 3h.01"/>',
  gauge: '<path d="M4 18a9 9 0 1 1 16 0H4Zm8-4 4-5"/><circle cx="12" cy="14" r="1"/>',
  shield: '<path d="m12 22 2-1c4-2 6-4.5 6-9V5l-8-3-8 3v7c0 4.5 2 7 6 9l2 1Z"/><path d="m9 12 2 2 4-4"/>',
  box: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Zm0 9 8-4.5M12 12v9m0-9L4 7.5"/>',
  zap: '<path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
};

function icon(name, size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

const pages = {
  overview: { title: 'Overview', icon: 'grid' },
  services: { title: 'Services', icon: 'layers', description: 'Request rate, errors and latency by service.' },
  metrics: { title: 'Metrics', icon: 'chart', description: 'Explore telemetry over the selected time range.' },
  logs: { title: 'Logs', icon: 'logs', description: 'Find application events and follow them to a trace.' },
  traces: { title: 'Traces', icon: 'trace', description: 'Inspect individual requests and their correlated logs.' },
  alerts: { title: 'Alerts', icon: 'bell', description: 'Review active alerts or run a local failure drill.' },
  ...pulsePages,
  setup: { title: 'Pilot setup', icon: 'settings', description: 'Connect a private telemetry deployment.' },
};

const $ = (selector) => document.querySelector(selector);
const internal = document.documentElement.hasAttribute('data-internal');
if (internal) {
  for (const id of Object.keys(pages)) {
    if (!['applications', 'agents'].includes(id)) delete pages[id];
  }
  $('.footer-link').hidden = true;
  $('#open-alerts').hidden = true;
  $('.brand').href = '#applications';
}
const hasInbox = Boolean(pulsePages.alerts);
let reliability;
let directory = [];
const content = $('#content');
const pulse = createPulseUI({ content, escape, icon, showTrace });
const search = $('#search-dialog');
const detail = $('#detail-dialog');
const searchInput = $('#search-input');
const environment = $('#environment');
const range = $('#range');
const simulations = new Map();
const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const clockFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const integerFormat = new Intl.NumberFormat('en-GB');
let snapshot;
let request;
let currentPage = 'overview';
let metric = 'requests';
let chartObserver;
let toastTimeout;
let live = false;
let logLevel = '';

function escape(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function formatRate(value) {
  if (!Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.001) return '≤0.001';
  return value > 0 && value < 1 ? value.toFixed(3) : integerFormat.format(value);
}

function measure(value, unit, decimals) {
  if (!Number.isFinite(value)) return '—';
  return `${decimals === undefined ? formatRate(value) : value.toFixed(decimals)}${unit ? ` ${unit}` : ''}`;
}

function tone(status) {
  return { Healthy: 'green', OK: 'green', Error: 'red', ERROR: 'red', Critical: 'red', Degraded: 'amber', Warning: 'amber', INFO: 'neutral' }[status] ?? 'neutral';
}

function badge(status) {
  return `<span class="status ${tone(status)}"><i></i>${escape(status)}</span>`;
}

function getData() {
  const drill = simulations.get(snapshot.environment);
  if (!drill) return snapshot;
  const firstMinute = snapshot.start;
  return {
    ...snapshot,
    alerts: [drill.alert, ...snapshot.alerts].filter(({ time }) => time >= firstMinute),
    traces: [drill.trace, ...snapshot.traces].filter(({ time }) => time >= firstMinute),
    logs: [drill.log, ...snapshot.logs].filter(({ time }) => time >= firstMinute),
  };
}

function fillIcons() {
  document.querySelectorAll('[data-icon]').forEach((element) => {
    element.innerHTML = icon(element.dataset.icon);
  });
}

function renderNav() {
  const link = ([id, page]) => `<a class="nav-link" href="#${id}" ${id === currentPage ? 'aria-current="page"' : ''}>${icon(page.icon)}<span>${page.title}</span>${id === currentPage ? '<i class="nav-marker"></i>' : ''}</a>`;
  const links = (keys) => keys.map((id) => link([id, pages[id]])).join('');
  $('#navigation').innerHTML = internal ? links(Object.keys(pages)) : `<p class="nav-label">Workspace</p>${links(hasInbox ? ['overview','alerts','services'] : ['overview','services'])}
    <p class="nav-label section-label">Network Pulse</p>${links(Object.keys(pulsePages).filter(key => key !== 'alerts'))}
    <p class="nav-label section-label">Telemetry</p>${links(hasInbox ? ['metrics','logs','traces'] : ['metrics', 'logs', 'traces', 'alerts'])}`;
  const setup = $('.footer-link');
  if (currentPage === 'setup') setup.setAttribute('aria-current', 'page');
  else setup.removeAttribute('aria-current');
  $('#breadcrumb').textContent = pages[currentPage].title;
}

async function load({ initial = false } = {}) {
  if (Object.hasOwn(pulsePages, currentPage)) return;
  request?.abort();
  const controller = new AbortController();
  request = controller;
  content.setAttribute('aria-busy', 'true');
  $('#refresh').classList.add('is-loading');
  $('#refresh').disabled = true;

  try {
    const params = new URLSearchParams({ environment: environment.value });
    if (!initial) params.set('range', range.value);
    const response = await fetch(`/api/snapshot?${params}`, { signal: controller.signal });
    if (!response.ok) throw new Error('Unable to fetch telemetry');
    const data = await response.json();
    if (request !== controller) return;
    snapshot = data;
    live = data.source === 'live';
    range.value = data.range;
    $('#environment-control').hidden = live;
    $('#source-name').textContent = live ? 'Live telemetry' : 'Synthetic telemetry';
    $('#source-detail').textContent = live ? `Updated at ${clockFormat.format(data.end)}` : 'Local pilot workspace';
    render();
  } catch (error) {
    if (request !== controller || error.name === 'AbortError') return;
    snapshot = undefined;
    if (live) $('#source-detail').textContent = 'Connection unavailable';
    chartObserver?.disconnect();
    content.innerHTML = (hasInbox ? '<div id="overview-health"></div>' : '') + '<div class="panel state-message"><h2>Telemetry is unavailable</h2><p>Try refreshing the snapshot.</p><button class="primary-button" data-action="retry">Try again</button></div>';
    paintHealth();
  } finally {
    if (request === controller) {
      request = undefined;
      content.setAttribute('aria-busy', 'false');
      $('#refresh').classList.remove('is-loading');
      $('#refresh').disabled = false;
    }
  }
}

function metricCards(data) {
  const cards = [
    { title: 'Request rate', value: formatRate(data.summary.requests), unit: 'req/s', subtitle: data.focus ? `Field Assist · ${data.total} requests` : live ? 'Latest synthetic batch' : 'Across monitored services', icon: 'activity', metric: 'requests', color: 'lime' },
    { title: 'Error rate', value: measure(data.summary.errors, '', 2), unit: '%', subtitle: data.focus ? 'Field Assist · HTTP 4xx and 5xx' : 'Of all requests', icon: 'alert', metric: 'errors', color: 'peach' },
    { title: 'p95 latency', value: formatRate(data.summary.latency), unit: 'ms', subtitle: data.focus ? 'Field Assist · excludes health checks' : '95th percentile', icon: 'gauge', metric: 'latency', color: 'lavender' },
    live
      ? { title: 'Recent traces', value: data.traces.length, unit: '', subtitle: 'Latest 100 in the selected range', icon: 'trace', target: 'traces', color: 'mint' }
      : { title: 'Uptime', value: data.summary.uptime, unit: '%', subtitle: 'Synthetic availability', icon: 'shield', target: 'services', color: 'mint' },
  ];

  return `<div class="metric-grid">${cards.map((card) => `<button class="metric-card" ${card.metric ? `data-open-metric="${card.metric}"` : `data-page="${card.target}"`}>
    <span class="metric-top"><span class="metric-icon ${card.color}">${icon(card.icon, 17)}</span><span>${card.title}</span><span class="metric-arrow">${icon('arrow-up-right', 15)}</span></span>
    <span class="metric-number">${card.value}<small>${card.unit}</small></span>
    <span class="metric-note">${card.subtitle}</span>
  </button>`).join('')}</div>`;
}

const metricOptions = {
  requests: { title: 'Requests', label: 'Requests / sec', unit: 'req/s', max: 1500 },
  latency: { title: 'Latency', label: 'Latency (ms)', unit: 'ms', max: 300 },
  errors: { title: 'Errors', label: 'Error rate (%)', unit: '%', max: 0.6 },
};

function chartPanel(data) {
  return `<section class="panel chart-panel" aria-labelledby="chart-title">
    <div class="panel-head chart-head"><div><h2 id="chart-title">Traffic overview</h2><p>${data?.focus ? 'Field Assist API · observed requests' : 'Service performance over time'}</p></div>
      <div class="segments" aria-label="Chart metric">${Object.entries(metricOptions).map(([id, item]) =>
        `<button data-metric="${id}" aria-pressed="${id === metric}">${item.title}</button>`).join('')}</div>
    </div>
    <div class="chart-key"><i></i><span>${metricOptions[metric].label}</span></div>
    <div class="plot"><canvas id="chart" tabindex="0" role="img" aria-label="${metricOptions[metric].label} over the selected time range. Use arrow keys to inspect points."></canvas><div id="chart-tip" class="chart-tip" hidden></div></div>
  </section>`;
}

function healthPanel(data) {
  const healthy = data.services.filter((service) => service.status === 'Healthy').length;
  const count = data.services.length;
  const degraded = data.services.filter((service) => service.status === 'Degraded').length;
  const percentage = count ? healthy / count * 100 : 0;

  return `<section class="panel health-panel" aria-labelledby="health-title">
    <div class="panel-head"><div><h2 id="health-title">Service health</h2><p>${data.focus ? 'Live checks and active incidents' : live ? 'Based on the latest test batch' : 'Current status across your services'}</p></div><span class="health-icon">${icon('activity', 18)}</span></div>
    <div class="health-body">
      ${count ? `<div id="health-ring" class="health-ring" data-healthy="${percentage}"><div><strong>${count}</strong><span>Total services</span></div></div>
      <div class="health-legend">
        <div><i class="good-dot"></i> Healthy <strong>${healthy}</strong></div>
        <div><i class="warn-dot"></i> Degraded <strong>${degraded}</strong></div>
        <div><i class="off-dot"></i> ${live ? 'Unknown' : 'Down'} <strong>${count - healthy - degraded}</strong></div>
      </div>` : '<p class="empty-cell">Waiting for pilot telemetry.</p>'}
    </div>
    <a href="#services" class="health-link">View all services ${icon('arrow-right', 17)}</a>
  </section>`;
}

function serviceTable(services, compact = false) {
  return `<section class="panel table-panel">
    <div class="panel-head"><div><h2>${compact ? 'Monitored services' : 'Service inventory'}</h2><p>${compact ? 'A closer look at the services in this workspace' : `${services.length} services in this workspace`}</p></div>${compact ? `<a class="secondary-button" href="#services">View all ${icon('arrow-right', 15)}</a>` : ''}</div>
    <div class="table-wrap"><table><thead><tr><th scope="col">Service name</th><th scope="col">Status</th><th scope="col">Request rate</th><th scope="col">Error rate</th><th scope="col">p95 latency</th></tr></thead>
    <tbody>${(compact ? services.slice(0, 4) : services).map((service) => `<tr>
      <th scope="row"><button class="service-button" data-service="${escape(service.name)}"><span class="table-icon">${icon(service.icon, 16)}</span><span><strong>${escape(service.name)}</strong><small>${service.type}</small></span></button></th>
      <td>${badge(service.status)}</td><td>${measure(service.requests, 'req/s')}</td><td>${measure(service.error, '%', 2)}</td><td>${measure(service.latency, 'ms')}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="empty-cell">No services reported in this time range.</td></tr>'}</tbody></table></div>
  </section>`;
}

function overview(data) {
  const count = data.alerts.length;
  return `<section class="hero" aria-labelledby="overview-title">
    <div class="hero-copy"><p class="hero-date">${dateFormat.format(data.end)}</p><h1 id="overview-title">System <em>overview.</em></h1><p class="hero-subtitle">Monitor the health and performance of your services.</p></div>
    <div class="hero-badges"><span class="synthetic-badge"><i></i> ${live ? 'Live telemetry' : 'Synthetic data'}</span>${data.focus ? '<a href="#applications" class="alert-badge">Field Assist · local test →</a>' : live ? '<span class="alert-badge">Synthetic pilot traffic</span>' : `<a href="#alerts" class="alert-badge">${icon('bell', 14)} ${count ? `${count} active ${count === 1 ? 'alert' : 'alerts'}` : 'No active alerts'} ${icon('chevron-right', 13)}</a>`}</div>
  </section>
${hasInbox ? '<div id="overview-health"></div>' : '<div class="pulse-overview-link"><a class="secondary-button" href="#incidents">Open Network Pulse incidents →</a></div>'}
  ${metricCards(data)}
  <div class="insights-grid">${chartPanel(data)}${healthPanel(data)}</div>
  ${serviceTable(data.services, true)}`;
}

function pageHeader(page) {
  return `<div class="page-intro"><h1>${page.title}</h1><p>${page.description}</p></div>`;
}

function logRows(logs) {
  logs = logs.filter((log) => !logLevel || log.level === logLevel);
  return logs.length ? logs.map((log) => `<tr><td>${clockFormat.format(log.time)}</td><td>${badge(log.level)}</td><td>${escape(log.service)}</td><td>${escape(log.message)}</td><td>${log.traceId ? `<button class="text-button mono" data-trace="${log.traceId}">${log.traceId.slice(0, 8)} ${icon('arrow-up-right', 13)}</button>` : '—'}</td></tr>`).join('')
    : '<tr><td colspan="5" class="empty-cell">No logs match your filters.</td></tr>';
}

function logsPage(data) {
  return `<section class="panel table-panel"><div class="panel-head"><h2>Recent logs</h2><label class="select-control"><select id="level-filter" aria-label="Log level"><option value="">All levels</option><option ${logLevel === 'INFO' ? 'selected' : ''}>INFO</option><option ${logLevel === 'ERROR' ? 'selected' : ''}>ERROR</option></select><span>${icon('chevron-down', 15)}</span></label></div>
    <div class="table-wrap"><table><thead><tr><th>Time</th><th>Level</th><th>Service</th><th>Message</th><th>Trace</th></tr></thead><tbody id="log-rows">${logRows(data.logs)}</tbody></table></div>
  </section>`;
}

function tracesPage(data) {
  return `<section class="panel table-panel"><div class="panel-head"><h2>Recent traces</h2></div><div class="table-wrap"><table><thead><tr><th>Operation</th><th>Service</th><th>Status</th><th>Duration</th><th>Time</th></tr></thead><tbody>${data.traces.map((trace) => `<tr><th scope="row"><button class="text-button" data-trace="${trace.id}">${escape(trace.operation)} ${icon('arrow-up-right', 14)}</button></th><td>${escape(trace.service)}</td><td>${badge(trace.status)}</td><td>${trace.duration} ms</td><td>${clockFormat.format(trace.time)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty-cell">No traces in this time range.</td></tr>'}</tbody></table></div></section>`;
}

function alertsPage(data) {
  if (live) return '<div class="panel state-message"><h2>Pilot alerts</h2><p>Manage alert rules in the telemetry backend. Signal shows test metrics, logs, and traces.</p><a class="secondary-button" href="#logs">View live logs</a></div>';
  const rows = data.alerts.map((alert) => `<button class="alert-row" data-alert="${alert.id}"><span class="metric-icon peach">${icon('alert', 17)}</span><span><strong>${escape(alert.title)}</strong><small>${escape(alert.service)} · ${timeFormat.format(alert.time)}</small></span>${badge(alert.severity)}${icon('chevron-right', 16)}</button>`).join('');

  return `<section class="panel alert-panel"><div class="panel-head"><div><h2>Active alerts</h2><p>${data.alerts.length} in the selected environment</p></div><button class="primary-button" data-action="simulate">${icon('zap', 16)} Simulate failure</button></div>
    ${rows || '<div class="state-message"><h3>No active alerts</h3><p>Alert events will appear here when a demo rule fires.</p></div>'}
  </section>`;
}

function setupPage() {
  return `<section class="panel setup-panel">
    <div class="panel-head"><div><h2>Telemetry & deployment</h2><p>${live ? 'This workspace reads synthetic pilot telemetry from the local backend.' : 'This workspace uses synthetic demo snapshots.'}</p></div><span class="status green"><i></i> ${live ? 'Live' : 'Demo ready'}</span></div>
    <ol><li><strong>Deploy the telemetry backend</strong><p>Use the pinned Helm chart in a BT-approved Kubernetes environment.</p></li>
      <li><strong>Send synthetic OpenTelemetry data</strong><p>Run the repository's test emitter against an approved OTLP endpoint.</p><code>npm run monitoring:emit -- --failure</code></li>
      <li><strong>Verify the drill</strong><p>Check service metrics, alert delivery and trace-to-log correlation.</p></li></ol>
  </section>`;
}

function render() {
  chartObserver?.disconnect();
  renderNav();
  if (Object.hasOwn(pulsePages, currentPage)) {
    $('#filters').hidden = true;
    const route = location.hash.split('?')[1];
    pulse.show(currentPage, new URLSearchParams(route));
    return;
  }
  pulse.leave();
  $('#filters').hidden = currentPage === 'setup';
  if (!snapshot) return;
  const data = getData();
  if (!hasInbox) $('#notification-dot').hidden = data.alerts.length === 0;
  $('#open-alerts').hidden = live && !hasInbox;
  $('#filters').hidden = currentPage === 'setup';

  const views = {
    overview: () => overview(data),
    services: () => serviceTable(data.services),
    metrics: () => metricCards(data) + chartPanel(data),
    logs: () => logsPage(data),
    traces: () => tracesPage(data),
    alerts: () => alertsPage(data),
    setup: setupPage,
  };
  content.innerHTML = (currentPage === 'overview' ? '' : pageHeader(pages[currentPage])) + views[currentPage]();

  paintHealth();
  const ring = $('#health-ring');
  if (ring) ring.style.setProperty('--healthy', `${ring.dataset.healthy}%`);
  if ($('#chart')) drawChart(data);
}

function drawChart(data) {
  const canvas = $('#chart');
  const tip = $('#chart-tip');
  const context = canvas.getContext('2d');
  const options = metricOptions[metric];
  const points = data.points.filter((point) => Number.isFinite(point[metric]));
  canvas.tabIndex = points.length ? 0 : -1;
  const max = live
    ? [metric === 'requests' && data.focus ? 0.01 : options.unit === '%' ? 1 : 4, ...points.map((point) => point[metric])].reduce((a, b) => Math.max(a, b)) * 1.15
    : options.max;
  let active = -1;
  let width;
  let height;
  const left = 44;
  const top = 13;
  const bottom = 27;
  const right = 14;
  const x = (i) => left + (points[i].time - data.start) * (width - left - right) / (data.end - data.start);
  const y = (value) => height - bottom - (height - top - bottom) * value / max;
  const segments = [];
  points.forEach((point, index) => {
    const gap = index && live && point.time - points[index - 1].time > data.step * 1500;
    if (index === 0 || gap) segments.push([]);
    segments.at(-1).push(index);
  });
  const formatX = data.range === '7d' ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }) : timeFormat;

  function paint() {
    const ratio = window.devicePixelRatio || 1;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.scale(ratio, ratio);
    context.font = '11px system-ui, sans-serif';
    context.textBaseline = 'middle';

    for (let i = 0; i <= 4; i++) {
      const value = max * i / 4;
      const lineY = y(value);
      context.strokeStyle = '#e8e9e5';
      context.setLineDash(i ? [3, 4] : []);
      context.beginPath();
      context.moveTo(left, lineY);
      context.lineTo(width - right, lineY);
      context.stroke();
      context.fillStyle = '#747972';
      context.textAlign = 'left';
      context.fillText(max < 1 ? value.toFixed(3) : metric === 'errors' ? value.toFixed(2) : (value >= 1000 ? `${value / 1000}k` : Math.round(value)), 1, lineY);
    }

    context.setLineDash([]);
    const labels = width < 510 ? 4 : 6;
    for (let i = 0; i <= labels; i++) {
      context.textAlign = i === 0 ? 'left' : i === labels ? 'right' : 'center';
      const time = data.start + (data.end - data.start) * i / labels;
      context.fillText(formatX.format(time), left + (width - left - right) * i / labels, height - 8);
    }

    if (!points.length) {
      context.textAlign = 'center';
      context.fillText('No samples in this time range', width / 2, height / 2);
      return;
    }

    const gradient = context.createLinearGradient(0, top, 0, height - bottom);
    gradient.addColorStop(0, '#cbea9a99');
    gradient.addColorStop(1, '#edf7df20');
    for (const segment of segments) {
      const first = segment[0];
      context.beginPath();
      if (segment.length === 1) {
        context.fillStyle = '#6c8c44';
        context.arc(x(first), y(points[first][metric]), 3, 0, 2 * Math.PI);
        context.fill();
        continue;
      }
      context.moveTo(x(first), y(points[first][metric]));
      for (const index of segment.slice(1)) context.lineTo(x(index), y(points[index][metric]));
      context.strokeStyle = '#6c8c44';
      context.lineWidth = 2.15;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.stroke();
      context.lineTo(x(segment.at(-1)), height - bottom);
      context.lineTo(x(first), height - bottom);
      context.closePath();
      context.fillStyle = gradient;
      context.globalCompositeOperation = 'destination-over';
      context.fill();
      context.globalCompositeOperation = 'source-over';
      context.lineWidth = 1;
    }

    if (active < 0) {
      tip.hidden = true;
      return;
    }

    const activeX = x(active);
    const activeY = y(points[active][metric]);
    context.beginPath();
    context.setLineDash([3, 4]);
    context.strokeStyle = '#7c886c';
    context.moveTo(activeX, top);
    context.lineTo(activeX, height - bottom);
    context.stroke();
    context.beginPath();
    context.fillStyle = '#557336';
    context.arc(activeX, activeY, 4, 0, 2 * Math.PI);
    context.fill();
    const time = formatX.format(points[active].time);
    const value = metric === 'errors' ? points[active][metric].toFixed(2) : formatRate(points[active][metric]);
    const label = `${time} · ${value} ${options.unit}`;
    tip.textContent = label;
    tip.hidden = false;
    tip.style.left = `${Math.max(0, Math.min(activeX - tip.offsetWidth / 2, width - tip.offsetWidth))}px`;
    canvas.setAttribute('aria-description', label);
  }

  canvas.addEventListener('pointermove', (event) => {
    active = points.reduce((nearest, _, index) =>
      nearest < 0 || Math.abs(x(index) - event.offsetX) < Math.abs(x(nearest) - event.offsetX) ? index : nearest, -1);
    if (active >= 0 && live && Math.abs(x(active) - event.offsetX) > 20) active = -1;
    paint();
  });
  function clearPoint() {
    active = -1;
    canvas.removeAttribute('aria-description');
    paint();
  }
  canvas.addEventListener('pointerleave', clearPoint);
  canvas.addEventListener('blur', clearPoint);
  canvas.addEventListener('keydown', (event) => {
    if (!points.length || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    active = Math.min(points.length - 1, Math.max(0, active + (event.key === 'ArrowLeft' ? -1 : 1)));
    paint();
  });
  chartObserver = new ResizeObserver(paint);
  chartObserver.observe(canvas);
  paint();
}

function openDetail(kind, title, body) {
  if (search.open) search.close();
  $('#detail-kind').textContent = kind;
  $('#detail-title').textContent = title;
  $('#detail-body').innerHTML = body;
  if (!detail.open) detail.showModal();
}

function facts(items) {
  return `<dl class="fact-list">${items.map(([key, value]) => `<div><dt>${key}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl>`;
}

function needleTrace(call) {
  const details = call?.details;
  const score = call?.confidence;
  const confidence = typeof score === 'number'
    ? new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 }).format(score)
    : 'Unavailable';
  const output = details?.output;
  return `<section class="needle-trace">
    <h3>Needle 3 call</h3>
    ${facts([['Confidence', confidence]])}
    <h4>Input</h4>
    ${details ? `<pre class="needle-trace-value">${escape(details.input || '(empty input)')}</pre>` : '<p>No input recorded.</p>'}
    <h4>Extracted output</h4>
    ${output === null || output === undefined ? '<p>No output recorded.</p>' : output.length
      ? `<pre class="needle-trace-value">${escape(JSON.stringify(output, null, 2))}</pre>`
      : '<p>No tool calls proposed.</p>'}
    ${details?.truncated ? '<p>Some call details exceeded the capture limits.</p>' : ''}
  </section>`;
}

function paintHealth() {
  if (!hasInbox) return;
  const strip = $('#overview-health');
  if (strip) strip.innerHTML = serviceStrip(reliability, escape, 'overview');
  $('#notification-dot').hidden = !reliability?.active && !reliability?.cases.some(c => c.alerts.some(a => a.status === 'failed'));
}

async function updateHealth() {
  if (!hasInbox || document.hidden) return;
  try {
    const response = await fetch('/api/p0/reliability', { signal: AbortSignal.timeout(4600) });
    if (!response.ok) throw new Error();
    reliability = (await response.json()).reliability;
  } catch { reliability = null; }
  paintHealth();
}

function tracePath(id) {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  if (id) params.set('trace', id);
  else params.delete('trace');
  history.replaceState(null, '', '#' + currentPage + (params.size ? '?' + params : ''));
}

detail.addEventListener('close', () => {
  if (new URLSearchParams(location.hash.split('?')[1]).has('trace')) tracePath();
});

async function showTrace(id, pulseTrace = false) {
  if (pulseTrace && /^[0-9a-f]{32}$/.test(id)) tracePath(id);
  const data = snapshot ? getData() : null;
  let trace = data?.traces.find((item) => item.id === id);
  let logs = data?.logs.filter((item) => item.traceId === id) ?? [];
  let spans = [];
  let needleCall;
  if (pulseTrace || (live && !trace)) {
    openDetail('Trace detail', 'Loading trace…', '<p>Fetching the linked trace.</p>');
    try {
      const query = new URLSearchParams({ id, range: pulseTrace ? '7d' : data.range });
      if (pulseTrace) query.set('scope', 'p0');
      const response = await fetch(`/api/trace?${query}`);
      if (response.status !== 404 && !response.ok) throw new Error('The telemetry backend is unavailable');
      ({ trace, logs, spans = [], needleCall } = await response.json());
    } catch {
      if (detail.open && (!pulseTrace || new URLSearchParams(location.hash.split('?')[1]).get('trace') === id)) openDetail('Trace detail', 'Trace unavailable', '<p>Try opening this trace again.</p>');
      return;
    }
    if (!detail.open || (pulseTrace && new URLSearchParams(location.hash.split('?')[1]).get('trace') !== id)) return;
  }
  if (!trace) {
    openDetail('Trace detail', 'Trace unavailable', '<p>The linked span is unavailable for this time range.</p>');
    return;
  }
  openDetail('Trace detail', trace.operation, `${badge(trace.status)}
    ${facts([['Service', trace.service], ['Duration', `${trace.duration} ms`], ['Time', clockFormat.format(trace.time)], ['Trace ID', trace.id]])}
    ${trace.service === 'field-assist-mobile' ? needleTrace(needleCall) : ''}
    ${pulseTrace && spans.length ? `<h3>Linked spans</h3><ol class="pulse-timeline">${spans.map((span) =>
      `<li><strong>${escape(span.service)}</strong><p>${escape(span.operation)} · ${span.duration} ms · ${escape(span.status)}</p></li>`).join('')}</ol>` : ''}
    <h3>Correlated logs</h3>${logs.map((log) => `<div class="detail-log">${badge(log.level)} <p>${escape(log.message)}</p></div>`).join('') || '<p>No correlated logs in this snapshot.</p>'}`);
}

function showService(name) {
  const data = getData();
  const service = data.services.find((item) => item.name === name);
  if (!service) return;
  const traces = data.traces.filter((item) => item.service === name);
  openDetail(service.type, service.name, `${badge(service.status)}
    ${facts([['Request rate', measure(service.requests, 'req/s')], ['Error rate', measure(service.error, '%', 2)], ['p95 latency', measure(service.latency, 'ms')]])}
    <h3>Recent traces</h3>${traces.map((trace) => `<button class="detail-action" data-trace="${trace.id}">${escape(trace.operation)}${icon('arrow-right', 16)}</button>`).join('') || '<p>No recent traces in this snapshot.</p>'}`);
}

function showAlert(id) {
  const alert = getData().alerts.find((item) => item.id === id);
  if (!alert) return;
  openDetail('Alert detail', alert.title, `${badge(alert.severity)}<p class="detail-summary">${escape(alert.detail)}</p>
    ${facts([['Service', alert.service], ['Triggered', timeFormat.format(alert.time)]])}
    ${alert.traceId ? `<button class="detail-action" data-trace="${alert.traceId}">Inspect related trace ${icon('arrow-right', 16)}</button>` : ''}`);
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('visible');
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => element.classList.remove('visible'), 3200);
}

function simulate() {
  const id = crypto.randomUUID().replaceAll('-', '');
  const time = Date.now();
  const service = 'checkout-service';
  const trace = { id, service, time, operation: 'POST /checkout', status: 'Error', duration: 812 };
  simulations.set(snapshot.environment, {
    trace,
    alert: { id: 'local-drill', time, service, title: 'Simulated checkout failure', severity: 'Critical', traceId: id, detail: 'The local failure drill generated a synthetic error and a correlated trace and log.' },
    log: { time, service, message: 'Synthetic checkout request failed during pilot drill', level: 'ERROR', traceId: id },
  });
  render();
  $('[data-alert="local-drill"]')?.focus();
  toast('Synthetic alert and correlated telemetry generated');
}

function searchResults() {
  const query = searchInput.value.trim().toLowerCase();
  const available = [
    ...(query ? directory : []),
    ...Object.entries(pages).map(([id, page]) => ({ id, title: page.title, icon: page.icon, type: 'page' })),
    ...(snapshot?.services ?? []).map((service) => ({ id: service.name, title: service.name, icon: service.icon, type: 'service' })),
  ];
  $('#search-results').innerHTML = available.filter((item) => item.title.toLowerCase().includes(query)).map((item) =>
    `<button class="search-result" data-${item.type}="${escape(item.id)}">${icon(item.icon, 17)}<span>${escape(item.title)}</span>${icon('arrow-right', 15)}</button>`).join('') || '<p class="empty-search">No matching results.</p>';
}

async function indexOperations() {
  if (!hasInbox) return;
  const fetchRows = async path => {
    try {
      const res = await fetch('/api/p0/' + path, { signal: AbortSignal.timeout(4000) });
      return res.ok ? await res.json() : {};
    } catch { return {}; }
  };
  const [network, app] = await Promise.all([fetchRows('network'), fetchRows('field-assist')]);
  const item = (id, title, icon) => ({ id, title, icon, type: 'page' });
  directory = [
    item('applications','Field Assist','activity'),
    ...(network.devices || []).map(d => item('operations?tab=performance&device=' + encodeURIComponent(d.name), d.name, 'layers')),
    ...(reliability?.cases || []).map(c => item('alerts?case=' + c.id, 'Incident ' + c.id + ' · ' + c.reason, 'bell')),
    ...Object.keys(app.journeys || {}).map(id => item('applications?journey=' + id, 'Visit ' + id, 'activity')),
    ...[...new Set([...(app.events || []), ...(app.requests || [])].map(e => e.trace_id))]
      .map(id => item('applications?trace=' + id, 'Trace ' + id, 'trace')),
  ];
  if (search.open) searchResults();
}

function openSearch() {
  if (hasInbox) {
    searchInput.placeholder = 'Search devices, visits, traces and incidents';
    indexOperations();
  }
  if (detail.open) detail.close();
  searchInput.value = '';
  searchResults();
  if (!search.open) search.showModal();
  searchInput.focus();
}

function closeNavigation() {
  $('#sidebar').classList.remove('open');
  $('#mobile-nav').setAttribute('aria-expanded', 'false');
}

function navigate() {
  const destination = location.hash.slice(1).split('?')[0];
  if (destination === 'main') return;
  currentPage = Object.hasOwn(pages, destination) ? destination : internal ? 'applications' : 'overview';
  closeNavigation();
  if (search.open) search.close();
  const trace = new URLSearchParams(location.hash.split('?')[1]).get('trace');
  if (detail.open && !trace) detail.close();
  if (Object.hasOwn(pulsePages, currentPage)) request?.abort();
  if ((hasInbox || internal) && /^[0-9a-f]{32}$/.test(trace)) showTrace(trace, true);
  render();
  if (!snapshot && !Object.hasOwn(pulsePages, currentPage)) load({ initial: true });
  if (snapshot || Object.hasOwn(pulsePages, currentPage)) {
    $('#main').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('button, a');
  if (!target) {
    if (event.target === search || event.target === detail) event.target.close();
    return;
  }

  if (target.matches('.sidebar a')) closeNavigation();

  const { page, service, trace, alert, action, openMetric } = target.dataset;
  const selectedMetric = target.dataset.metric;
  if (page) {
    if (search.open) search.close();
    location.hash = page;
  }
  if (snapshot && service) showService(service);
  if (snapshot && trace) showTrace(trace, hasInbox && live);
  if (snapshot && alert) showAlert(alert);
  if (action === 'simulate' && snapshot) simulate();
  if (action === 'retry') load();
  if (openMetric) {
    metric = openMetric;
    if (currentPage === 'metrics') {
      render();
      document.querySelector(`[data-open-metric="${metric}"]`)?.focus();
    } else location.hash = 'metrics';
  }
  if (selectedMetric) {
    metric = selectedMetric;
    render();
    document.querySelector(`[data-metric="${metric}"]`)?.focus();
  }
});

searchInput.addEventListener('input', searchResults);
searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    search.close();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    $('.search-result')?.click();
  }
});
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    openSearch();
  }
  if (event.key === 'Escape') closeNavigation();
});
$('#open-search').addEventListener('click', openSearch);
$('#open-alerts').addEventListener('click', () => { location.hash = 'alerts'; });
$('#mobile-nav').addEventListener('click', (event) => {
  const open = $('#sidebar').classList.toggle('open');
  event.currentTarget.setAttribute('aria-expanded', open);
});
$('#refresh').addEventListener('click', load);
environment.addEventListener('change', load);
range.addEventListener('change', load);
content.addEventListener('change', (event) => {
  if (event.target.id === 'level-filter' && snapshot) {
    logLevel = event.target.value;
    $('#log-rows').innerHTML = logRows(getData().logs);
  }
});
window.addEventListener('hashchange', navigate);

fillIcons();
if (hasInbox) {
  updateHealth();
  setInterval(updateHealth, 5000);
}
navigate();
setInterval(() => {
  if (live && !Object.hasOwn(pulsePages, currentPage) && !document.hidden && !request && !detail.open && !search.open &&
      !content.contains(document.activeElement) && !$('#chart-tip:not([hidden])')) load();
}, 10_000);
