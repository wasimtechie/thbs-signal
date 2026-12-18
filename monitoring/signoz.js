import { windows } from './demo-data.js';

const service = 'bt-pilot-checkout';
const serviceFilter = `service.name = '${service}'`;
const auxiliaryService = 'bt-p0-catalogue';
const needleService = 'field-assist-needle';
const fieldAssistService = 'field-assist-mobile';
const apiService = 'field-assist-api';
const fieldServices = [fieldAssistService, apiService, 'field-assist-postgres', 'field-assist-client'];
const fieldOnly = process.env.PULSE_INTERNAL_PILOT === '1';
const pulseServices = fieldOnly ? fieldServices :
  [service, 'bt-p0-edge', 'bt-p0-database', 'bt-p0-triage', auxiliaryService, needleService, ...fieldServices];
const pulseServiceFilter = `service.name IN (${pulseServices.map((name) => `'${name}'`).join(', ')})`;
const metricNames = {
  requests: 'bt.pilot.request_rate',
  errors: 'bt.pilot.error_rate',
  latency: 'bt.pilot.request_latency_p95',
};
const stepSeconds = { '15m': 60, '1h': 60, '6h': 120, '24h': 600, '7d': 3600 };
const traceIdPattern = /^[a-f0-9]{32}$/i;

function queryTime(range) {
  const end = Date.now();
  return { start: end - windows[range].minutes * 60_000, end };
}

function pointsFrom(results) {
  const buckets = new Map();
  const summary = { requests: null, errors: null, latency: null };
  for (const result of results) {
    const key = result.queryName;
    if (!Object.hasOwn(metricNames, key)) continue;
    const values = result.aggregations?.[0]?.series?.[0]?.values ?? [];
    for (const { timestamp, value } of values) {
      if (!Number.isFinite(timestamp) || !Number.isFinite(value)) continue;
      const bucket = buckets.get(timestamp) ?? { time: timestamp };
      bucket[key] = value;
      buckets.set(timestamp, bucket);
      summary[key] = value;
    }
  }
  return { summary, points: [...buckets.values()].sort((a, b) => a.time - b.time) };
}

function parseTrace({ timestamp, data }, serviceName = service) {
  const id = data.trace_id;
  const time = Date.parse(timestamp);
  const duration = Number(data.duration_nano) / 1e6;
  if (!traceIdPattern.test(id) || !Number.isFinite(time) || !Number.isFinite(duration)) return null;
  return {
    id, time, duration: Math.round(duration), service: serviceName,
    spanId: data.span_id || null, parentSpanId: data.parent_span_id || null,
    operation: typeof data.name === 'string' ? data.name : 'Request',
    status: [true, 1, 'true', '1'].includes(data.has_error) ? 'Error' : 'OK',
  };
}

function parseLog({ timestamp, data }, serviceName = service) {
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return null;
  return {
    time, service: serviceName,
    traceId: traceIdPattern.test(data.trace_id) ? data.trace_id : null,
    level: (data.severity_text || 'INFO').toUpperCase(),
    message: typeof data.body === 'string' ? data.body : JSON.stringify(data.body ?? ''),
  };
}

export function createSigNozClient(baseUrl, apiKey) {
  if (!baseUrl || !apiKey) throw new Error('Set both SIGNOZ_URL and SIGNOZ_API_KEY for live telemetry.');
  const endpoint = new URL(baseUrl);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) {
    throw new Error('Use HTTPS for remote SigNoz instances.');
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Set SIGNOZ_URL without credentials, query parameters or a fragment.');
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/api/v5/query_range`;

  async function query(time, requestType, specs) {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'SIGNOZ-API-KEY': apiKey },
      body: JSON.stringify({
        ...time, requestType,
        compositeQuery: { queries: specs.map((spec) => ({ type: 'builder_query', spec })) },
      }),
    });
    const body = await response.json();
    if (!response.ok || body.status !== 'success' || !('results' in (body.data?.data ?? {}))) {
      const code = body.error?.code;
      throw new Error(`SigNoz ${specs[0].signal} query failed (HTTP ${response.status}${code ? `, ${code}` : ''}).`);
    }
    return body.data.data.results ?? [];
  }

  async function raw(time, signal, id, pulseTrace = false) {
    const fieldContext = signal === 'traces' ? 'span' : 'log';
    const names = signal === 'traces'
      ? ['trace_id', 'span_id', 'parent_span_id', 'name', 'duration_nano', 'has_error']
      : ['trace_id', 'body', 'severity_text'];
    const filter = pulseTrace === 'overview'
      ? `service.name IN ('${service}', '${apiService}', '${fieldAssistService}')`
      : pulseTrace ? pulseServiceFilter : serviceFilter;
    const selectFields = names.map((name) => ({ name, fieldContext }));
    if (pulseTrace) selectFields.push({ name: 'service.name', fieldContext: 'resource' });
    const [result] = await query(time, 'raw', [{
      name: 'A', signal,
      filter: { expression: id ? `${filter} AND trace_id = '${id}'` : filter },
      selectFields,
      order: [{ key: { name: 'timestamp', fieldContext }, direction: 'desc' }],
      limit: signal === 'traces' ? 100 : 50,
    }]);
    return (result?.rows ?? []).map((row) => {
      if (signal === 'logs') return parseLog(row, pulseTrace ? row.data['service.name'] : service);
      const name = pulseTrace ? row.data['service.name'] : service;
      return pulseServices.includes(name) ? parseTrace(row, name) : null;
    }).filter(Boolean);
  }

  return {
    async snapshot(range, includeField = false) {
      const time = queryTime(range);
      const step = stepSeconds[range];
      const metrics = Object.entries(metricNames).map(([name, metricName]) => ({
        name, signal: 'metrics', stepInterval: step,
        filter: { expression: serviceFilter },
        aggregations: [{ metricName, temporality: 'Unspecified', timeAggregation: 'latest', spaceAggregation: 'max' }],
      }));
      const [results, traces, logs] = await Promise.all([
        query(time, 'time_series', metrics),
        raw(time, 'traces', null, includeField ? 'overview' : false),
        raw(time, 'logs', null, includeField ? 'overview' : false),
      ]);
      const { points, summary } = pointsFrom(results);
      const services = points.length || traces.some(t => t.service === service) || logs.some(l => l.service === service) ? [{
        name: service, type: 'Synthetic checkout', icon: 'box',
        requests: summary.requests, error: summary.errors, latency: summary.latency,
        status: summary.errors === null ? 'Unknown' : summary.errors > 5 ? 'Degraded' : 'Healthy',
      }] : [];
      return { source: 'live', environment: 'pilot', range, ...time, step, summary, points, traces, logs, services, alerts: [] };
    },
    async trace(range, id, includePulseServices = false) {
      if (!traceIdPattern.test(id)) throw new Error('Invalid trace ID.');
      if (fieldOnly) includePulseServices = true;
      const time = queryTime(range);
      const [spans, logs] = await Promise.all([
        raw(time, 'traces', id, includePulseServices),
        raw(time, 'logs', id, includePulseServices),
      ]);
      const trace = spans.find((span) => span.service === service || span.service === auxiliaryService
        || ([needleService, fieldAssistService, apiService].includes(span.service) && !span.parentSpanId)) ?? null;
      spans.sort((a, b) => a.time - b.time);
      return { trace, logs, spans };
    },
  };
}
