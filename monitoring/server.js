import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { getSnapshot, windows } from './demo-data.js';
import { createSigNozClient } from './signoz.js';
import { createPulseProxy } from './p0-proxy.js';

const pulse = createPulseProxy(process.env.PULSE_API_URL, process.env.PULSE_VIEWER_KEY);
const internal = process.env.PULSE_INTERNAL_PILOT === '1';
const serviceNow = !internal && process.env.SERVICENOW_INSTANCE
  ? (await import('./servicenow/routes.js')).serviceNowRoutes(process.env) : null;

const signoz = process.env.SIGNOZ_URL || process.env.SIGNOZ_API_KEY
  ? createSigNozClient(process.env.SIGNOZ_URL, process.env.SIGNOZ_API_KEY)
  : null;

if (internal && (!pulse || !signoz)) throw new Error('The internal pilot requires both operations and telemetry.');
let probe;
if (process.env.FIELD_ASSIST_HEALTH_URL) {
  const endpoint = new URL(process.env.FIELD_ASSIST_HEALTH_URL);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== '/api/v1/health' ||
      !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1'))) {
    throw new Error('Use the Field Assist HTTPS or loopback health endpoint.');
  }
  // The dashboard can report a failure even when Field Assist cannot send observations.
  const reportKey = !internal && pulse && process.env.PULSE_SESSION_KEY
    ? createHmac('sha256', process.env.PULSE_SESSION_KEY).update('field-probe-v1').digest('hex') : null;
  async function checkHealth() {
    const start = performance.now();
    let ready = false;
    try {
      const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(5000) });
      const result = await response.json();
      ready = response.ok && result.status === 'ready' && result.database === 'postgresql';
    } catch {
      // A missing API cannot report its own failure.
    }
    probe = { ready, at: Date.now(), duration_ms: Math.round(performance.now() - start) };
    if (reportKey) {
      try {
        const url = new URL('/api/v1/internal/field-assist/probe', process.env.PULSE_API_URL);
        const result = await fetch(url, { method: 'POST', body: JSON.stringify(probe), redirect: 'error',
          signal: AbortSignal.timeout(4000), headers: { Authorization: 'Bearer ' + reportKey, 'Content-Type': 'application/json' } });
        if (!result.ok) throw new Error('Report declined');
      } catch {
        console.warn('Could not persist the latest Field Assist health check.');
      }
    }
  }
  checkHealth();
  setInterval(checkHealth, reportKey ? 15000 : 30000).unref();
}

const assets = new Map([
  ['/reliability.js', ['reliability.js', 'text/javascript; charset=utf-8']],
  ['/operations.js', ['operations.js', 'text/javascript; charset=utf-8']],
  ['/operations.css', ['operations.css', 'text/css; charset=utf-8']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/p0-ui.js', ['p0-ui.js', 'text/javascript; charset=utf-8']],
  ['/needle-training-example.jsonl', ['needle-training-example.jsonl', 'application/x-ndjson; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/hero.jpg', ['assets/hero.jpg', 'image/jpeg']],
  ['/assets/mark.svg', ['assets/mark.svg', 'image/svg+xml']],
]);

const port = Number(process.env.MONITORING_PORT || 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('MONITORING_PORT must be an integer between 1 and 65535.');
}

function send(response, status, type, content, head = false) {
  response.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(content),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  response.end(head ? undefined : content);
}

const server = createServer(async (request, response) => {
  const head = request.method === 'HEAD';
  const plain = 'text/plain; charset=utf-8';
  try {
    const url = new URL(request.url, 'http://localhost');
    const json = 'application/json; charset=utf-8';
    if (serviceNow && url.pathname === '/api/servicenow' && !url.search) {
      const result = await serviceNow(request, port);
      return send(response, result.status, json, JSON.stringify(result.data), head);
    }
    if (url.pathname === '/healthz') {
      const result = pulse && await pulse(request, new URL('/api/p0/field-assist', url), port);
      const ready = result?.status === 200;
      return send(response, ready ? 200 : 503, json, JSON.stringify({ ready }), head);
    }
    if (url.pathname.startsWith('/api/p0/')) {
      if (internal && (request.method !== 'GET' || !url.pathname.startsWith('/api/p0/field-assist'))) {
        return send(response, 404, json, '{}', head);
      }
      const result = pulse
        ? await pulse(request, url, port)
        : { status: 503, data: { detail: 'Start Signal with the local Network Pulse configuration.' } };
      if (url.pathname === '/api/p0/field-assist' && result.status === 200) result.data.probe = probe;
      return send(response, result.status, json, JSON.stringify(result.data), head);
    }
    if (request.method !== 'GET' && !head) {
      response.setHeader('Allow', 'GET, HEAD');
      return send(response, 405, plain, 'Method not allowed');
    }

    const range = url.searchParams.get('range') ?? (signoz ? '15m' : '24h');
    if (url.pathname === '/api/trace' && signoz) {
      const id = url.searchParams.get('id');
      if (!id || !/^[a-f0-9]{32}$/i.test(id) || !Object.hasOwn(windows, range)) {
        return send(response, 400, plain, 'Invalid trace ID or range', head);
      }
      try {
        const data = await signoz.trace(range, id, url.searchParams.get('scope') === 'p0' && Boolean(pulse));
        if (data.trace?.service === 'field-assist-mobile' && pulse && !head) {
          const call = await pulse(request, new URL(`/api/p0/field-assist/needle/${id.toLowerCase()}`, url), port);
          if (call.status === 200) data.needleCall = call.data;
        }
        return send(response, data.trace ? 200 : 404, json, JSON.stringify(data), head);
      } catch (error) {
        console.error(error.message);
        return send(response, 502, plain, 'Trace query is unavailable', head);
      }
    }
    if (url.pathname === '/api/snapshot' && !internal) {
      const environment = url.searchParams.get('environment') ?? 'production';
      if (!Object.hasOwn(windows, range) || !['production', 'staging'].includes(environment)) {
        return send(response, 400, plain, 'Invalid range or environment', head);
      }
      try {
        const includeField = Boolean(signoz && pulse && process.env.FIELD_ASSIST_HEALTH_URL && !head);
        const [data, field] = await Promise.all([
          signoz ? signoz.snapshot(range, includeField) : getSnapshot(range, environment),
          includeField ? pulse(request, new URL('/api/p0/reliability?window=' + range, url), port) : null,
        ]);
        if (includeField && field?.status === 200 && field.data.traffic) {
          const { traffic, reliability } = field.data;
          Object.assign(data, traffic, { focus: 'field-assist-api' });
          const problem = reliability.cases.some(item => !item.recovered_at && item.kind !== 'poll');
          const status = problem ? 'Degraded'
            : reliability.status === 'reachable' && reliability.telemetry === 'fresh' ? 'Healthy' : 'Unknown';
          data.services.unshift({ name: data.focus, type: 'Field Assist API', icon: 'activity', status,
            requests: traffic.summary.requests, error: traffic.summary.errors, latency: traffic.summary.latency });
        }
        return send(response, 200, json, JSON.stringify(data), head);
      } catch (error) {
        console.error(error.message);
        return send(response, 502, plain, 'Telemetry is unavailable', head);
      }
    }

    const asset = assets.get(url.pathname);
    if (!asset) return send(response, 404, plain, 'Not found', head);
    const [file, type] = asset;
    let body = await readFile(new URL(`./public/${file}`, import.meta.url));
    if (serviceNow && file === 'index.html') {
      body = body.toString().replace('<html lang="en">', '<html lang="en" data-servicenow>');
    }
    if (pulse && !internal && file === 'index.html') {
      body = body.toString().replace('<html lang="en"', '<html lang="en" data-operations');
    }
    if (internal && file === 'index.html') {
      body = body.toString().replace('<html lang="en">', '<html lang="en" data-internal>')
        .replaceAll('BT monitoring pilot', 'Internal monitoring').replace('BT pilot workspace', 'Internal workspace')
        .replace('>BT</span>', '>FA</span>').replace('Local pilot workspace', 'Field Assist');
    }
    return send(response, 200, type, body, head);
  } catch (error) {
    if (error.code === 'ENOENT') return send(response, 404, plain, 'Not found', head);
    if (error instanceof TypeError && error.code === 'ERR_INVALID_URL') {
      return send(response, 400, plain, 'Invalid URL', head);
    }
    console.error(error);
    return send(response, 500, plain, 'Unable to serve request', head);
  }
});

server.listen(port, internal ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Signal dashboard is running on port ${port}`);
});
