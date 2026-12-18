import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const origin = 'http://127.0.0.1:4173';
const signoz = new URL(process.env.SIGNOZ_URL);
assert.equal(signoz.hostname, '127.0.0.1', 'Run the comparison against local SigNoz.');
const name = 'Field Assist synthetic visit examples';
const content = await readFile(new URL('../public/needle-training-example.jsonl', import.meta.url), 'utf8');

async function api(path, { token, body, status = 200 } = {}) {
  const headers = body ? { 'Content-Type': 'application/json', Origin: origin } : {};
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(origin + '/api/p0/' + path, {
    headers, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, path + ' returned HTTP ' + response.status);
  return response.json();
}

async function waitFor(fetchResult, limit, message) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const result = await fetchResult();
    if (result) return result;
    await delay(1000);
  }
  assert.fail(message);
}

test('Needle datasets train locally and compare the original Field Assist model with an exported candidate',
  { timeout: 1_850_000 }, async (t) => {
    const { token } = await api('session', { body: { role: 'operator', password: process.env.PULSE_OPERATOR_PASSWORD } });
    const body = { name, filename: 'needle-training-example.jsonl', content };
    await api('knowledge/needle', { body, status: 401 });
    const first = JSON.parse(content.split('\n')[0]);
    const overlapping = content + JSON.stringify({ ...first, split: 'test' }) + '\n';
    await api('knowledge/needle', { token, body: { ...body, content: overlapping }, status: 422 });
    const data = await api('knowledge');
    const dataset = data.needle.datasets.find((row) => row.name === name && row.train_count === 26 && row.test_count === 12)
      ?? await api('knowledge/needle', { token, body, status: 201 });
    const path = 'knowledge/needle/' + dataset.id + '/train';
    await api(path, { body: {}, status: 401 });
    const { id } = await api(path, { token, body: {}, status: 202 });
    t.diagnostic('Training run ' + id);
    await api(path, { token, body: {}, status: 409 });
    const run = await waitFor(async () => {
      const { needle } = await api('knowledge');
      const row = needle.runs.find((entry) => entry.id === id);
      assert.notEqual(row?.status, 'failed', row?.failure ?? 'training failed');
      return row?.delivered_at && row;
    }, 1_800_000, 'The local worker did not finish and publish its comparison.');
    assert.equal(run.status, 'succeeded');
    const { baseline, candidate, test_count, cases } = run.result;
    assert.equal(baseline.sha256, 'c9d915eca282ed42d1a09b143b592adb4cc6744ffe2d294adf5cfc5548170c38');
    assert.notEqual(candidate.sha256, baseline.sha256);
    assert.equal(test_count, 12);
    assert.equal(cases.length, test_count);
    assert.equal(candidate.confidence_gate_passes, null);
    assert.equal(cases.filter((row) => row.candidate.confidence !== null).length, 0);
    assert.ok(run.result.training_ms > 0 && run.result.export_ms > 0);
    const trace = await waitFor(async () => {
      const query = new URLSearchParams({ id: id.replaceAll('-', ''), scope: 'p0', range: '1h' });
      const response = await fetch(origin + '/api/trace?' + query, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return;
      const detail = await response.json();
      return detail.trace?.service === 'field-assist-needle' && detail;
    }, 40_000, 'The comparison trace did not appear in local SigNoz.');
    assert.ok(!JSON.stringify(trace).includes(first.transcript));
    await waitFor(async () => {
      const end = Date.now();
      const response = await fetch(new URL('/api/v5/query_range', signoz), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'SIGNOZ-API-KEY': process.env.SIGNOZ_API_KEY },
        body: JSON.stringify({
          start: Date.parse(run.started_at), end, requestType: 'time_series',
          compositeQuery: { queries: [{ type: 'builder_query', spec: {
            name: 'NeedleMatches', signal: 'metrics', stepInterval: 1,
            filter: { expression: "service.name = 'field-assist-needle' AND needle.variant = 'candidate'" },
            aggregations: [{ metricName: 'needle.test.matches', temporality: 'Unspecified',
              timeAggregation: 'latest', spaceAggregation: 'max' }],
          } }] },
        }),
        signal: AbortSignal.timeout(8_000),
      });
      assert.equal(response.status, 200);
      const payload = await response.json();
      return payload.data.data.results.some((result) =>
        result.aggregations?.some((entry) => entry.series?.some((series) =>
          series.values?.some((sample) => Number(sample.value) === candidate.matches))));
    }, 30_000, 'The candidate accuracy gauge did not appear in local SigNoz.');
    t.diagnostic(JSON.stringify({ baseline, candidate, test_count, training_ms: run.result.training_ms }));
  });
