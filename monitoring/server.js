import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { getSnapshot, windows } from './demo-data.js';
import { createSigNozClient } from './signoz.js';
import { createPulseProxy } from './p0-proxy.js';

const pulse = createPulseProxy(process.env.PULSE_API_URL, process.env.PULSE_VIEWER_KEY);

const signoz = process.env.SIGNOZ_URL || process.env.SIGNOZ_API_KEY
  ? createSigNozClient(process.env.SIGNOZ_URL, process.env.SIGNOZ_API_KEY)
  : null;

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/p0-ui.js', ['p0-ui.js', 'text/javascript; charset=utf-8']],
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
    if (url.pathname.startsWith('/api/p0/')) {
      const result = pulse
        ? await pulse(request, url, port)
        : { status: 503, data: { detail: 'Start Signal with the local Network Pulse configuration.' } };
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
        return send(response, data.trace ? 200 : 404, json, JSON.stringify(data), head);
      } catch (error) {
        console.error(error.message);
        return send(response, 502, plain, 'SigNoz trace query is unavailable', head);
      }
    }
    if (url.pathname === '/api/snapshot') {
      const environment = url.searchParams.get('environment') ?? 'production';
      if (!Object.hasOwn(windows, range) || !['production', 'staging'].includes(environment)) {
        return send(response, 400, plain, 'Invalid range or environment', head);
      }
      try {
        const data = signoz ? await signoz.snapshot(range) : getSnapshot(range, environment);
        return send(response, 200, json, JSON.stringify(data), head);
      } catch (error) {
        console.error(error.message);
        return send(response, 502, plain, 'SigNoz telemetry is unavailable', head);
      }
    }

    const asset = assets.get(url.pathname);
    if (!asset) return send(response, 404, plain, 'Not found', head);
    const [file, type] = asset;
    const body = await readFile(new URL(`./public/${file}`, import.meta.url));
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

server.listen(port, '127.0.0.1', () => {
  console.log(`BT Signal dashboard is running at http://127.0.0.1:${port}`);
});
