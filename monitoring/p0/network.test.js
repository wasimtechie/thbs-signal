import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4173';
const signoz = new URL(process.env.SIGNOZ_URL);
assert.equal(signoz.hostname, '127.0.0.1', 'Run the protocol check against local SigNoz.');

async function eventually(check, message, seconds = 65) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(1000);
  }
  assert.fail(message);
}

async function snapshot() {
  const response = await fetch(`${origin}/api/p0/network`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function query(requestType, options) {
  const end = Date.now();
  const response = await fetch(new URL('/api/v5/query_range', signoz), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'SIGNOZ-API-KEY': process.env.SIGNOZ_API_KEY },
    body: JSON.stringify({
      start: end - 15 * 60_000, end, requestType,
      compositeQuery: { queries: [{ type: 'builder_query', spec: {
        name: 'A', filter: { expression: "service.name = 'pulse-network-collector'" }, ...options,
      } }] },
    }),
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(response.status, 200);
  return (await response.json()).data.data.results;
}

test('live network collector passes SNMP and syslog data to Signal and SigNoz', { timeout: 185_000 }, async (t) => {
  await t.test('all private fixture endpoints reply to SNMP and return evolving counters', async () => {
    const first = await eventually(async () => {
      const data = await snapshot();
      return data.collector.status === 'online' && data.collector.poll_ok === 20 &&
        data.devices.every((device) => device.reading) && data;
    }, 'Expected current SNMP readings from all 20 devices.');
    assert.equal(first.devices.length, 20);
    assert.equal(new Set(first.devices.map((device) => device.id)).size, 20);
    assert.ok(first.devices.every((device) => device.status === 'reachable'));
    assert.ok(first.devices.every((device) => device.last_seen && device.reading.uptime_ticks > 0));
    const previous = first.devices.find((device) => device.name === 'north-aggregation-01');
    await eventually(async () => {
      const data = await snapshot();
      const target = data.devices.find((device) => device.id === previous.id);
      return target.status === 'reachable' && target.reading.interface_state === 'down' &&
        target.reading.in_octets > previous.reading.in_octets;
    }, 'A polled interface-down state should coexist with a reachable device.');
  });

  await t.test('duplicate trap frames produce one accepted event per ID and link-up clears the alarm', async () => {
    const data = await eventually(async () => {
      const next = await snapshot();
      if (!(next.totals.syslog && next.collector.traps_received > next.totals.traps)) return false;
      const relevant = next.events.filter((event) => event.device === 'north-aggregation-01');
      const latestTrap = relevant.find((event) => event.source === 'trap');
      const target = next.devices.find((device) => device.name === 'north-aggregation-01');
      return latestTrap?.detail.interface_state === 'up' && target.alarm_state === 'cleared' &&
        relevant.some((event) => event.source === 'trap' && event.detail.interface_state === 'down') && next;
    }, 'Expected captured traps, syslog, and a link-up clear after the outage.');
    assert.equal(new Set(data.events.map((event) => event.id)).size, data.events.length);
    const simulatorEvents = data.events.filter((event) => event.device === 'north-aggregation-01');
    assert.ok(simulatorEvents.every((event) => Date.parse(event.received_at) >= Date.parse(event.observed_at)));
  });

  await t.test('SigNoz stores network metrics and both source types as logs', async () => {
    await eventually(async () => {
      const [metrics, logs] = await Promise.all([
        query('time_series', {
          signal: 'metrics', stepInterval: 60,
          aggregations: [{ metricName: 'pulse.network.snmp.if.in_octets', temporality: 'Unspecified',
            timeAggregation: 'latest', spaceAggregation: 'max' }],
        }),
        query('raw', { signal: 'logs', limit: 40, order: [{ key: { name: 'timestamp' }, direction: 'desc' }] }),
      ]);
      const rows = logs.flatMap((result) => result.rows ?? []);
      return metrics.some((result) => result.aggregations?.[0]?.series?.[0]?.values?.length) &&
        rows.some((row) => row.data.body?.startsWith('SNMP link')) &&
        rows.some((row) => row.data.body?.startsWith('Fixture interface'));
    }, 'Expected the SNMP gauge and both trap and syslog records in local SigNoz.');
  });
});
