import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const serviceName = 'bt-pilot-checkout';
const scope = { name: 'bt-monitoring.synthetic' };
const str = (key, stringValue) => ({ key, value: { stringValue } });
const nanos = (millis) => String(BigInt(millis) * 1_000_000n);
const isLoopback = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);

function telemetry(failure, varied = false) {
  const end = Date.now();
  const baseline = [58, 62, 66, 72, 74, 81, 84, 90, 96, 99, 103, 110, 114, 122, 132, 147, 159, 174, 193, 213];
  const batchSize = varied ? 15 + Math.floor(Math.random() * 18) : baseline.length;
  const durations = varied ? Array.from({ length: batchSize }, (_, index) =>
    Math.round(55 + index * 6 + Math.random() * 55)) : baseline;
  const resource = { attributes: [str('service.name', serviceName), str('deployment.environment.name', 'pilot')] };
  const spans = durations.map((normalDuration, index) => {
    const failed = failure && index >= durations.length - 5;
    const duration = failed ? normalDuration + 580 : normalDuration;
    const spanEnd = end - durations.length + 1 + index;
    return {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      name: 'POST /checkout',
      kind: 2,
      startTimeUnixNano: nanos(spanEnd - duration),
      endTimeUnixNano: nanos(spanEnd),
      attributes: [
        str('http.request.method', 'POST'),
        str('http.route', '/checkout'),
        { key: 'http.response.status_code', value: { intValue: failed ? '503' : '200' } },
      ],
      status: { code: failed ? 2 : 1 },
    };
  });

  const example = spans.at(-1);
  const errors = spans.filter((span) => span.status.code === 2).length;
  const observedDurations = spans.map((span) => Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6);
  const p95 = observedDurations.sort((a, b) => a - b)[Math.ceil(spans.length * 0.95) - 1];
  const gauge = (name, unit, asDouble) => ({
    name, unit, gauge: { dataPoints: [{ timeUnixNano: nanos(end), asDouble }] },
  });

  return {
    traceId: example.traceId,
    payloads: {
      traces: { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] },
      logs: { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [{
        timeUnixNano: example.endTimeUnixNano,
        severityNumber: failure ? 17 : 9,
        severityText: failure ? 'ERROR' : 'INFO',
        body: { stringValue: failure ? 'Synthetic checkout service failure' : 'Synthetic checkout request completed' },
        traceId: example.traceId,
        spanId: example.spanId,
      }] }] }] },
      metrics: { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [
        gauge('bt.pilot.request_rate', '{request}/s', spans.length),
        gauge('bt.pilot.error_rate', '%', 100 * errors / spans.length),
        gauge('bt.pilot.request_latency_p95', 'ms', p95),
      ] }] }] },
    },
  };
}

function getEndpoint(value) {
  if (!value) throw new Error('Set OTEL_EXPORTER_OTLP_ENDPOINT to your approved OTLP/HTTP endpoint.');
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(isLoopback(url) && url.protocol === 'http:')) {
    throw new Error('Use HTTPS for remote OTLP endpoints.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Use an OTLP endpoint without embedded credentials, query parameters or fragments.');
  }
  return url;
}

async function credentials(endpoint) {
  const files = {
    ca: process.env.BT_PILOT_OTLP_CA,
    cert: process.env.BT_PILOT_OTLP_CLIENT_CERT,
    key: process.env.BT_PILOT_OTLP_CLIENT_KEY,
  };
  if (Boolean(files.cert) !== Boolean(files.key)) throw new Error('Set both client certificate and key paths for mTLS.');
  if (!isLoopback(endpoint) && !files.cert) throw new Error('A client certificate and key are required for the remote pilot gateway.');
  const configured = Object.entries(files).filter(([, path]) => path);
  if (configured.length && endpoint.protocol !== 'https:') throw new Error('Client TLS options require HTTPS.');
  return Object.fromEntries(await Promise.all(configured.map(async ([name, path]) => [name, await readFile(path)])));
}

function send(endpoint, tls, signal, payload) {
  const url = new URL(endpoint);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/${signal}`;
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      ...tls,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(10_000),
    }, async (response) => {
      try {
        if (response.statusCode !== 200) {
          response.resume();
          throw new Error(`collector returned HTTP ${response.statusCode}`);
        }
        response.setEncoding('utf8');
        let reply = '';
        for await (const chunk of response) {
          reply += chunk;
          if (reply.length > 64_000) throw new Error('collector response exceeded 64 KB');
        }
        const result = reply ? JSON.parse(reply) : {};
        const partial = result.partialSuccess;
        if (partial && Object.values(partial).some((value) => value && value !== '0')) {
          throw new Error('collector reported partial success; inspect collector logs before retrying');
        }
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

async function emit(endpoint, tls, failure, watch) {
  const { traceId, payloads } = telemetry(failure, watch);
  const signals = Object.keys(payloads);
  const results = await Promise.allSettled(signals.map((signal) => send(endpoint, tls, signal, payloads[signal])));
  const failures = results.flatMap((result, index) =>
    result.status === 'rejected' ? [`${signals[index]}: ${result.reason.message}`] : []);
  if (failures.length) {
    console.error(`${failures.join(' | ')} · trace ${traceId}`);
    return false;
  }
  if (watch) console.log(`${new Date().toISOString()} ${failure ? 'Failure' : 'Healthy'} batch · trace ${traceId}`);
  else console.log(`Accepted traces, logs and metrics\nSynthetic service: ${serviceName}\nCorrelated trace ID: ${traceId}`);
  return true;
}

try {
  const { values } = parseArgs({ options: { failure: { type: 'boolean' }, watch: { type: 'boolean' } } });
  const endpoint = getEndpoint(process.env.OTEL_EXPORTER_OTLP_ENDPOINT);
  if (values.watch && !isLoopback(endpoint)) {
    throw new Error('The continuous synthetic stream uses a local collector.');
  }
  const tls = await credentials(endpoint);
  let batch = 0;
  do {
    const failure = values.failure || (values.watch && batch % 7 === 0);
    const accepted = await emit(endpoint, tls, failure, values.watch);
    if (!values.watch && !accepted) process.exitCode = 1;
    if (values.watch) await delay(15_000);
    batch += 1;
  } while (values.watch);
} catch (error) {
  console.error(`Pilot telemetry failed: ${error.message}`);
  process.exitCode = 1;
}
