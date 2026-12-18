import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

// Aggregated, low-cardinality series. Match individual requests using the separate trace assertions.
export async function verifyVisitMetrics(startedAt, { includeNeedle = true, drill = false } = {}) {
  const config = parseEnv(await readFile(new URL('../../.env.signoz-local', import.meta.url), 'utf8'));
  const backend = new URL('/api/v5/query_range', config.SIGNOZ_URL);
  assert(['localhost','127.0.0.1','[::1]'].includes(backend.hostname), 'Use a local telemetry endpoint.');
  const series = [
    ['field-assist-api', 'field_assist.http.duration', 'field_assist.operation', 'visit.submit'],
    ['field-assist-api', 'field_assist.http.failed', 'field_assist.operation', 'visit.submit'],
  ];
  if (includeNeedle) series.push(['field-assist-mobile', 'needle.mobile.duration', 'field_assist.platform', 'macos-test']);
  const queries = series.map(([service, metricName, attribute, value], i) => ({
    type: 'builder_query', spec: {
      name: 'M' + i, signal: 'metrics', stepInterval: 60,
      filter: { expression: `service.name = '${service}'` + (drill ? ` AND ${attribute} = '${value}'` : '') },
      aggregations: [{ metricName, temporality: 'Unspecified', timeAggregation: 'max', spaceAggregation: 'max' }],
    },
  }));
  for (let attempt = 0; attempt < 15; attempt++) {
    const response = await fetch(backend, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'SIGNOZ-API-KEY': config.SIGNOZ_API_KEY },
      body: JSON.stringify({ start: Date.parse(startedAt) - 120000, end: Date.now(), requestType: 'time_series',
        compositeQuery: { queries } }),
    });
    assert.equal(response.status, 200, 'Local metrics query failed');
    const results = (await response.json()).data.data.results;
    const missing = queries.filter(({ spec }) => !results.some(result => result.queryName === spec.name &&
      result.aggregations.some(a => a.series?.some(s => s.values.some(sample => sample.value > 0)))));
    if (!missing.length) break;
    if (attempt === 14) assert.fail('Missing metric samples for ' + missing.map(q => q.spec.aggregations[0].metricName));
    await delay(1500);
  }
  console.log('Local metrics verified ·', series.map(([,name]) => name).join(', '));
}
