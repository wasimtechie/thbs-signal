const tabs = {
  overview: 'Overview', devices: 'Devices', performance: 'Performance', changes: 'Status changes', events: 'Events',
  alarms: 'Alarms', causes: 'Root cause', incidents: 'Incidents', topology: 'Topology', platform: 'Platform health', history: 'History',
};
const windows = { 10: '10 minutes', 30: '30 minutes', 60: '1 hour', 360: '6 hours', 1440: '24 hours' };
const format = (n, suffix = '', digits = 2) => n == null ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: digits }) + suffix;
const time = value => value ? new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' }) : '—';
const clock = value => new Date(value).toLocaleTimeString();
const rate = n => n == null ? '—' : format(n / 1000, ' kb/s');
const ms = n => format(n, ' ms');
const bytes = n => n == null ? '—' : format(n / 1048576, ' MiB', 1);
const sum = (rows, key) => rows.reduce((total, d) => total + (d[key] ?? 0), 0);
const totalRate = d => d.stats.in_bps == null || d.stats.out_bps == null ? null : d.stats.in_bps + d.stats.out_bps;
const severity = n => n >= 17 ? 'error' : n >= 13 ? 'warning' : n >= 9 ? 'info' : 'debug';
const state = d => d.status !== 'reachable' ? d.status : d.reading?.interface_state ?? 'unknown';
const tone = value => ['error', 'open', 'critical', 'unreachable', 'down'].includes(value) ? 'red'
  : ['online', 'up', 'reachable', 'cleared', 'resolved'].includes(value) ? 'green' : 'amber';

function download(text, name, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'signal-' + name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function csv(rows) {
  const encode = value => {
    const str = String(value ?? '');
    return '"' + (/^\s*[=+@-]/.test(str) ? "'" : '') + str.replaceAll('"', '""') + '"';
  };
  if (!rows.length) return '';
  const keys = Object.keys(rows[0]).filter(k => k !== 'history');
  return [keys, ...rows.map(r => keys.map(k => r[k]))].map(row => row.map(encode).join(',')).join('\r\n');
}

function aggregate(devices) {
  const buckets = new Map();
  for (const d of devices) for (const point of d.series ?? []) {
    if (!buckets.has(point.bucket)) buckets.set(point.bucket, []);
    buckets.get(point.bucket).push(point);
  }
  return [...buckets.keys()].sort().map(bucket => {
    const rows = buckets.get(bucket);
    const total = key => rows.some(r => r[key] != null) ? sum(rows, key) : null;
    return { bucket, in_bps: total('in_bps'), out_bps: total('out_bps'), availability: sum(rows, 'ok') / sum(rows, 'polls') * 100 };
  });
}

export function createOperations({ content, escape: html, icon, session = () => null }) {
  let tab, minutes = 30, device, data, request, timer, auto = true;
  let range, replay;
  let zoom = 1, wall = false, dark = false, error = '', filters = {}, page = 0, selected, exportRows = [];
  let draft = '', answer, asking = false, started, cooldown = 0, adviceError = '', tick;
  const link = (view, name) => `#operations?tab=${view}&amp;minutes=${minutes}${name ? '&amp;device=' + encodeURIComponent(name) : ''}`;
  const deviceLink = name => `<a class="ops-link" href="${link('performance', name)}">${html(name)}</a>`;
  const badge = value => `<span class="ops-badge ${tone(value)}">${html(value)}</span>`;
  const button = (id, text, disabled = false) => `<button class="secondary-button" type="button" data-op="${id}" ${disabled ? 'disabled' : ''}>${text}</button>`;
  const options = (entries, value) => Object.entries(entries).map(([v, label]) =>
    `<option value="${html(v)}" ${String(value) === v ? 'selected' : ''}>${html(label)}</option>`).join('');
  const choices = list => Object.fromEntries(list.map(k => [k, k]));
  const panel = (title, sub, body, controls = '') => `<section class="panel ops-panel"><div class="panel-head"><div>
    <h2>${html(title)}</h2>${sub ? `<p>${html(sub)}</p>` : ''}</div>${controls}</div>${body}</section>`;
  const facts = pairs => `<dl class="ops-facts">${pairs.map(([label, value]) =>
    `<div><dt>${html(label)}</dt><dd>${html(value ?? '—')}</dd></div>`).join('')}</dl>`;
  const cards = pairs => `<div class="ops-cards">${pairs.map(([label, value, note, jump]) =>
    `<${jump ? 'a href="' + link(jump) + '"' : 'div'}><span>${html(label)}</span><strong>${html(value)}</strong><small>${html(note)}</small></${jump ? 'a' : 'div'}>`).join('')}</div>`;
  const empty = msg => `<p class="ops-empty">${html(msg)}</p>`;
  const exportButton = () => button('export', 'Export CSV', !exportRows.length);

  function plot(points, fields, print, ceiling) {
    const values = points.flatMap(p => fields.map(([k]) => p[k])).filter(Number.isFinite);
    if (!values.length) return empty('No samples in this window yet.');
    const peak = ceiling ?? (Math.max(...values) * 1.08 || 1);
    const since = Date.parse(data.since);
    const x = p => 7 + 586 * (Date.parse(p.bucket) - since) / (minutes * 60000);
    const y = n => 151 - n / peak * 140;
    const gap = Math.max(15, minutes * 60 / 96) * 1500;
    return `<div class="ops-plot"><div class="ops-legend">${fields.map(([key, label], i) =>
      `<span class="ops-line-${i}">${label} <b>${print(points.at(-1)?.[key])}</b></span>`).join('')}</div>
      <div class="ops-chart"><div>${[1, .5, 0].map(t => `<small>${print(t * peak)}</small>`).join('')}</div>
      <svg viewBox="0 0 600 160" preserveAspectRatio="none" role="img" aria-label="${fields.map(f => f[1]).join(' and ')} over ${windows[minutes]}">
        ${[11, 81, 151].map(h => `<path d="M0 ${h}H600" stroke="var(--line)" stroke-dasharray="5 4"/>`).join('')}
        ${fields.map(([key, label], i) => {
          let last, path = '', dots = '';
          for (const p of points) {
            if (p[key] == null) { last = undefined; continue; }
            const t = Date.parse(p.bucket);
            path += `${last && t - last < gap ? 'L' : 'M'}${x(p)},${y(p[key])} `;
            last = t;
            dots += `<circle cx="${x(p)}" cy="${y(p[key])}" r="2.5" opacity="${points.length > 40 ? .28 : 1}" fill="currentColor"><title>${clock(t)} · ${label} ${print(p[key])}</title></circle>`;
          }
          return `<g class="ops-line-${i}"><path d="${path}" stroke="currentColor" fill="none" stroke-width="2.4" vector-effect="non-scaling-stroke"/>${dots}</g>`;
        }).join('')}</svg></div><div class="ops-times">${[0, .5, 1].map(t => `<small>${clock(since + t * minutes * 60000)}</small>`).join('')}</div></div>`;
  }

  function overview() {
    const ds = data.devices, stats = ds.map(d => d.stats);
    const reachable = ds.filter(d => d.status === 'reachable').length;
    const healthy = ds.filter(d => state(d) === 'up').length;
    const faults = data.alarms.filter(a => ['open', 'recovering'].includes(a.state));
    const open = data.incidents.filter(i => i.status !== 'resolved').length;
    const ranks = ds.filter(d => totalRate(d) != null).sort((a, b) => totalRate(b) - totalRate(a)).slice(0, 5);
    const top = totalRate(ranks[0] ?? { stats: {} }) || 1;
    const trend = aggregate(ds);
    const slow = ds.filter(d => d.stats.p95_ms != null).sort((a, b) => b.stats.p95_ms - a.stats.p95_ms).slice(0, 3);
    const byBucket = new Map(trend.map(p => [p.bucket, p]));
    for (const d of slow) for (const p of d.series) byBucket.get(p.bucket)[d.name] = p.latency_ms;
    const ratio = healthy / (ds.length || 1);
    return cards([
      ['Reachable devices', `${reachable} / ${ds.length}`, 'Latest SNMP responses', 'devices'],
      ['Poll availability', sum(stats, 'polls') ? format(sum(stats, 'ok') / sum(stats, 'polls') * 100, '%') : '—', `${format(sum(stats, 'polls'))} recorded polls`, 'performance'],
      ['Active alarms', faults.length, `${data.groups.length} suspected causes`, 'alarms'],
      ['Open incidents', open, `${format(data.event_count)}${data.events_truncated ? '+' : ''} events in window`, 'incidents'],
    ]) + `<div class="ops-pair">${panel('Interface health', 'Current state across the lab',
      `<div class="ops-ring"><svg viewBox="0 0 140 140" aria-label="${healthy} interfaces up" role="img">
        <circle cx="70" cy="70" r="58" stroke="var(--line)" stroke-width="12" fill="none"/>
        <circle cx="70" cy="70" r="58" stroke="currentColor" stroke-width="12" fill="none" transform="rotate(-90 70 70)" pathLength="100" stroke-dasharray="${ratio * 100} 100"/>
        <text x="70" y="77" text-anchor="middle" fill="var(--ink)" font-size="25">${format(ratio * 100, '%', 0)}</text></svg>
        <div>${[['Up', healthy], ['Down', ds.filter(d => state(d) === 'down').length], ['Other', ds.filter(d => !['up', 'down'].includes(state(d))).length]]
          .map(([k, n]) => `<span>${k}<b>${n}</b></span>`).join('')}<a class="ops-link" href="${link('topology')}">View topology →</a></div></div>`)}
      ${panel('Network traffic', 'Combined throughput across responding interfaces',
        plot(trend, [['in_bps', 'Inbound'], ['out_bps', 'Outbound']], rate))}</div>
      <div class="ops-pair">${panel('Top talkers', 'Mean inbound and outbound combined',
        ranks.length ? `<div class="ops-rank">${ranks.map(d => `<div>${deviceLink(d.name)}<span>${rate(totalRate(d))}</span>
          <progress value="${totalRate(d)}" max="${top}"></progress></div>`).join('')}</div>` : empty('Waiting for two consecutive samples.'))}
      ${panel('Latest events', 'Local traps and syslog', data.events.length ? `<div class="ops-list">${data.events.slice(0, 5).map(e =>
        `<a href="${link('events', e.device)}">${badge(severity(e.detail.severity))}<span><b>${html(e.device)}</b> · ${html(e.detail.message)}</span><small>${clock(e.observed_at)}</small></a>`).join('')}</div>` : empty('No events in this window.'),
        `<a class="ops-link" href="${link('events')}">All events →</a>`)}</div>
      ${panel('Latency trends', 'Mean response times for the three devices with the highest p95 latency',
        plot(trend, slow.map(d => [d.name, d.name]), ms))}`;
  }

  function historyView() {
    const local = stamp => {
      const d = new Date(stamp);
      return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,19);
    };
    exportRows = (data?.rows ?? []).map(r => ({
      observed: r.observed_at, device: r.device, source: r.source, origin:r.origin,
      result: r.detail.message ?? (r.detail.reading ? 'SNMP reply' : 'No SNMP reply'),
      interface: r.detail.reading?.interface_state, icmp_ms:r.detail.probe?.icmp_ms,
      snmp_ms: r.detail.reading?.latency_us == null ? null : r.detail.reading.latency_us/1000,
      in_octets:r.detail.reading?.in_octets, out_octets:r.detail.reading?.out_octets,
      topic:r.kafka_topic,partition:r.kafka_partition,offset:r.kafka_offset,id:r.id,
    }));
    return panel('Observation history','Local time · Up to 31 days · Export includes the current page',
      `<form id="ops-range" class="ops-tools ops-filters">
        <label>From <input name="start" type="datetime-local" step="1" required value="${local(range.start)}"></label>
        <label>Until <input name="end" type="datetime-local" step="1" required value="${local(range.end)}"></label>
        <label>Device <input name="device" maxlength="48" placeholder="All devices" value="${html(range.device??'')}"></label>
        <label>Source <select name="source">${options({all:'All',poll:'Polls',trap:'Traps',syslog:'Syslog'},range.source)}</select></label>
        <button class="primary-button">Apply</button></form>` +
      (exportRows.length ? `<div class="table-wrap"><table><thead><tr><th>Observed</th><th>Device</th><th>Source</th><th>Result</th>
        <th>ICMP</th><th>SNMP</th><th>Evidence</th></tr></thead><tbody>${exportRows.map(r=>`<tr><td>${time(r.observed)}</td>
        <td>${deviceLink(r.device)}</td><td>${html(r.source)}</td><td>${html(r.result)}</td><td>${ms(r.icmp_ms)}</td>
        <td>${ms(r.snmp_ms)}</td><td><details><summary>Inspect</summary>${facts([['Event',r.id],['Origin',r.origin],['Interface',r.interface],
        ['Inbound octets',format(r.in_octets)],['Outbound octets',format(r.out_octets)],['Topic',r.topic],['Partition',r.partition],['Offset',r.offset]])}</details></td></tr>`).join('')}</tbody></table></div>` : empty(request?'Loading observations…':'No samples in this range.')) +
      `<div class="ops-tools ops-pager">Page ${page+1} · ${exportRows.length} records
      ${button('older-back','Previous',!page)} ${button('older-next','Next',!data?.more)}</div>`, exportButton());
  }

  function performance() {
    const d = data.devices.find(row => row.name === device) ?? data.devices[0];
    if (!d) return empty('No lab devices.');
    const s = d.stats, sample = d.reading ?? d.last_reading ?? {};
    exportRows = d.series.map(point => ({ device: d.name, ...point }));
    return `<div class="ops-tools"><label>Device <select data-select="device">${options(choices(data.devices.map(r => r.name)), d.name)}</select></label>
      ${d.origin ? `ICMP ${badge(d.probe?.icmp_status ?? 'waiting')} ${ms(d.probe?.icmp_ms)}` : ''} SNMP ${badge(d.status)} Interface ${badge(d.reading?.interface_state ?? 'unknown')}
      <a class="ops-link" href="${link('history', d.name)}">History</a>
      <a class="ops-link" href="${link('changes', d.name)}">Status changes</a> <a class="ops-link" href="${link('events', d.name)}">Events</a>
      <a class="ops-link" href="${link('alarms', d.name)}">Alarms</a> ${exportButton()}</div>` +
      cards([['Poll availability', format(s.availability, '%'), `${s.ok ?? 0} / ${s.polls ?? 0} answered`],
        ['p95 latency', ms(s.p95_ms), `Mean ${ms(s.latency_ms)}`], ['Mean inbound', rate(s.in_bps), 'Counter deltas'],
        ['Mean outbound', rate(s.out_bps), 'Counter deltas']]) +
      `<div class="ops-pair">${panel('Throughput', 'Gaps and counter resets are excluded',
        plot(d.series, [['in_bps', 'Inbound'], ['out_bps', 'Outbound']], rate))}
      ${panel('SNMP response time', 'Measured from request to response',
        plot(d.series, [['latency_ms', 'Mean'], ['p95_ms', 'p95']], ms))}</div>
      <div class="ops-pair">${panel('Availability', 'Share of recorded polls with a response',
        plot(d.series, [['availability', 'Poll success']], v => format(v, '%'), 100))}
      ${panel('Device diagnostics', 'Last known counters · read only', facts([
        ['Location', d.site], ['Model', d.profile.model], ['Address', d.profile.management_address],
        ['Interface', sample.interface ?? d.profile.interface], ['Upstream', d.upstream], ['Remote port', sample.remote_port], ['Last response', time(d.last_seen)],
        ['Uptime', format(sample.uptime_ticks == null ? null : sample.uptime_ticks / 100, ' s', 0)],
        ['Input errors', sample.in_errors], ['Octets in / out', `${format(sample.in_octets)} / ${format(sample.out_octets)}`],
        ['Link up samples', s.up], ['Maintenance ends', time(d.maintenance_until)], ['Last poll', time(d.poll_at)],
      ]))}</div>` + fleetReport();
  }

  function fleetReport() {
    const rows = data.devices.map(({ name, stats: s }) => `<tr><td>${deviceLink(name)}</td>
      <td>${format(s.latency_samples)}</td><td>${ms(s.min_ms)}</td><td>${ms(s.latency_ms)}</td><td>${ms(s.p95_ms)}</td><td>${ms(s.max_ms)}</td>
      <td>${format(s.polls)}</td><td>${format(s.ok)}</td><td>${s.polls ? format(s.polls - s.ok) : '—'}</td><td>${format(s.availability, '%')}</td></tr>`);
    return panel('Fleet latency and availability', 'Latency uses timed responses only. Availability includes all recorded polls.',
      `<div class="table-wrap ops-fleet"><table><thead><tr>${['Device', 'Timed', 'Min', 'Mean', 'p95', 'Max', 'Polls', 'Replies', 'Missed', 'Available'].map(h => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody></table></div>`, `<a class="ops-link" href="${link('devices')}">Export from Devices →</a>`);
  }

  const timeline = row => row.history?.length ? '<h3>Alarm timeline</h3><div class="ops-list">' + row.history.map(h =>
    `<div>${time(h.observed_at)} · ${html(h.previous ?? 'new')} → ${badge(h.state)} ${badge(h.severity)} · ${html(h.event_id)}</div>`).join('') + '</div>' : '';
  const duration = s => s == null ? '—' : s < 60 ? format(s,' s',1) : format(s/60,' min',1);

  function tableView() {
    let rows, columns, selectors, title = tabs[tab], sub, info;
    if (tab === 'devices') {
      rows = data.devices.map(d => ({ device: d.name, site: d.site, model: d.profile.model, address: d.profile.management_address,
        kind: d.kind, status: d.status, link: state(d), availability: d.stats.availability,
        polls: d.stats.polls, replies: d.stats.ok, timed: d.stats.latency_samples,
        min_ms: d.stats.min_ms, mean_ms: d.stats.latency_ms, p95_ms: d.stats.p95_ms, max_ms: d.stats.max_ms,
        in_bps: d.stats.in_bps, out_bps: d.stats.out_bps, last_seen: d.last_seen }));
      selectors = ['site', 'kind', 'status', 'link'];
      columns = [['Device', 'device', deviceLink], ['Site', 'site'], ['Type', 'kind'], ['SNMP', 'status', badge], ['Interface', 'link', badge],
        ['Available', 'availability', v => format(v, '%')], ['p95', 'p95_ms', ms], ['Mean in', 'in_bps', rate], ['Mean out', 'out_bps', rate], ['Last seen', 'last_seen', time]];
      sub = 'Select a device to inspect throughput, latency and availability.';
    } else if (tab === 'changes') {
      rows = data.changes;
      selectors = ['device', 'state', 'link'];
      columns = [['Observed', 'observed_at', time], ['Device', 'device', deviceLink], ['Previous SNMP', 'prior', badge],
        ['Current SNMP', 'state', badge], ['Previous interface', 'old_link', v => badge(v ?? 'unknown')],
        ['Current interface', 'link', v => badge(v ?? 'unknown')]];
      sub = 'Changes between consecutive polls within 45 seconds.' + (data.truncated ? ' Showing the latest 10,000 changes.' : '');
    } else if (tab === 'events') {
      rows = data.events.map(e => ({ id: e.id, device: e.device, source: e.source, observed_at: e.observed_at, received_at: e.received_at,
        severity: severity(e.detail.severity), message: e.detail.message, category:e.detail.category ?? (e.source==='trap'?'interface':'syslog'), trap_oid: e.detail.trap_oid, facility: e.detail.facility, interface_state: e.detail.interface_state, topic: e.kafka_topic, partition: e.kafka_partition, offset: e.kafka_offset }));
      selectors = ['source', 'category', 'severity', 'device'];
      columns = [['Observed', 'observed_at', time], ['Device', 'device', deviceLink], ['Source', 'source'], ['Severity', 'severity', badge], ['Message', 'message']];
      title = 'Event operations';
      sub = data.events_truncated ? 'Latest 10,000 lab messages. Narrow the time range for complete results.' : 'SNMP traps and syslog from simulated devices.';
      info = r => facts([['Event ID', r.id], ['Category',r.category], ['Kafka topic',r.topic], ['Partition',r.partition], ['Offset',r.offset], ['Received', time(r.received_at)], ['Trap OID', r.trap_oid], ['Interface state', r.interface_state],
        ['Syslog facility', r.facility], ['Delivery delay', ms(Date.parse(r.received_at) - Date.parse(r.observed_at))]]) +
        `<a class="ops-link" href="${link('alarms', r.device)}">Inspect device alarms →</a>`;
    } else if (tab === 'alarms') {
      rows = data.alarms;
      selectors = ['state', 'severity', 'fault', 'device'];
      columns = [['First seen', 'started_at', time], ['Device', 'device', deviceLink], ['Fault', 'fault'], ['State', 'state', badge],
        ['Severity', 'severity', badge], ['Occurrences', 'misses'], ['Duration','duration_s',duration], ['Cleared', 'cleared_at', time]];
      title = 'Alarm operations';
      sub = 'Includes active alarms from earlier windows. Poll confirmation and recovery follow the device policy.';
      info = r => facts([['First observation', r.id], ['First failure', time(r.started_at)], ['Confirmed', time(r.opened_at)],
        ['First recovery poll', time(r.recovery_at)], ['Cleared', time(r.cleared_at)], ['Poll incident suppressed', r.fault === 'Poll loss' ? (r.suppressed ? 'Yes' : 'No') : '—']]) +
        timeline(r) + `<a class="ops-link" href="${link('incidents', r.device)}">Device incidents →</a> · <a class="ops-link" href="${link('events', r.device)}">Event history →</a>`;
    } else {
      rows = data.incidents.map(i => ({ id: i.id, device: i.device, title: i.title, status: i.status, created_at: i.created_at,
        duration_s:i.duration_s, history:i.history, detection:i.detection_id, resolution:i.resolution_id, updated_at: i.updated_at, transitions: i.transition_count, scenario: i.scenario_id, source: i.scenario_id ? 'trap' : 'poll' }));
      selectors = ['status', 'source', 'device'];
      sub = 'Unresolved network incidents and recent updates. Poll incidents close automatically after recovery. Link incidents retain the operator workflow.';
      columns = [['Created', 'created_at', time], ['Device', 'device', deviceLink], ['Title', 'title'], ['Source', 'source'], ['Status', 'status', badge], ['Updated', 'updated_at', time]];
      info = r => facts([['Incident ID', r.id], ['Link transitions', r.transitions], ['Duration',duration(r.duration_s)], ['Detected by',r.detection], ['Resolved by',r.resolution]]) + timeline(r) +
        (r.scenario ? `<a class="ops-link" href="#incidents?scenario=${encodeURIComponent(r.scenario)}">Open workflow →</a>` :
          `<a class="ops-link" href="${link('alarms', r.device)}">Review poll recovery →</a>`);
    }
    const controls = `<div class="ops-tools ops-filters"><input type="search" aria-label="Search ${title}" data-op-search placeholder="Search ${title.toLowerCase()}…" value="${html(filters.query ?? '')}">
      ${selectors.map(k => `<select data-filter="${k}" aria-label="Filter by ${k}">${options({ '': 'All · ' + k, ...choices([...new Set(rows.map(r => r[k]).filter(Boolean).concat(filters[k] || []))].sort()) }, filters[k])}</select>`).join('')}
      ${button('clear', 'Clear')}</div>`;
    exportRows = rows.filter(r => selectors.every(k => !filters[k] || filters[k] === r[k]) &&
      (!filters.query || Object.values(r).join(' ').toLowerCase().includes(filters.query.toLowerCase())));
    const count = exportRows.length;
    const size = 12;
    page = Math.min(Math.max(page, 0), Math.max(0, Math.ceil(count / size) - 1));
    const body = count ? `<div class="table-wrap"><table><thead><tr>${columns.map(([label]) => `<th scope="col">${label}</th>`).join('')}${info ? '<th>Details</th>' : ''}</tr></thead>
      <tbody>${exportRows.slice(page * size, page * size + size).map(r => `<tr>${columns.map(([, k, print]) =>
        `<td>${print ? print(r[k]) : html(r[k] ?? '—')}</td>`).join('')}${info ? `<td>${button('inspect-' + r.id, selected === r.id ? 'Close' : 'Inspect')}</td>` : ''}</tr>
        ${info && selected === r.id ? `<tr><td class="ops-detail" colspan="${columns.length + 1}">${info(r)}</td></tr>` : ''}`).join('')}</tbody></table></div>` :
      empty('No matching records. Try another window or clear the filters.');
    const overview = ['alarms','incidents'].includes(tab) ? cards([
      ['Mean time to recovery',duration(data.mttr_s),'Confirmed poll incidents cleared in window'],
      ['Active alarms',data.alarms.filter(a => a.state==='open').length,'Confirmed faults'],
      ['Recovering',data.alarms.filter(a => a.state==='recovering').length,'Waiting for replies'],
      ['Open incidents',data.incidents.filter(i => i.status!=='resolved').length,'All sources']]) : '';
    return overview + panel(title, sub, controls + body + `<div class="ops-tools ops-pager"><span>${count ? `${page * size + 1}–${Math.min(count, (page + 1) * size)} of ` : ''}${format(count)} records</span>
      ${button('back', 'Previous', !page)} ${button('next', 'Next', (page + 1) * size >= count)}</div>`, exportButton());
  }

  function replayView() {
    const g = data.group;
    const back = `<a class="secondary-button" href="${link('causes')}">Live root causes →</a>`;
    if (!g) return panel('No confirmed alarm group at this time', 'Check the time and upstream device.', '', back);
    const devices = new Set(g.members.map(m => m.device));
    const resolved = g.members.every(m => m.cleared_at);
    const paths = g.members.filter(m => m.path.length > 1);
    const detail = paths.length
      ? `Signal grouped these alarms because the upstream fault came first and the alarms shared a discovered path within ${data.correlation_seconds} seconds. The timing suggests a cause but cannot prove it.`
      : 'No downstream alarm met the correlation rule at this time.';
    const root = panel('Suspected source · ' + g.root,
      'Simulated devices · Reconstructed from alarms and neighbour data at ' + time(data.replay_at),
      `<div class="ops-replay-evidence">
        <div class="ops-tools">${badge(resolved ? 'cleared' : 'active')}<b>${devices.size} ${devices.size === 1 ? 'device' : 'devices'}</b>
        ${paths.map(m => `<span>${m.path.map(deviceLink).join(' → ')} · ${html(m.fault)} · +${format(m.delay_s, ' s')}</span>`).join('')}</div>
        <p>${html(detail)}</p></div>`, back);
    const records = g.members.map(m => {
      const i = m.incident;
      const labels = { pending: 'First missed poll', open: i ? 'Incident opened' : 'Loss confirmed',
        recovering: 'Reply received', cleared: i ? 'Incident resolved' : 'Alarm cleared' };
      const status = i?.resolved_at ? 'resolved' : m.cleared_at ? 'cleared' : m.history?.at(-1)?.state ?? 'open';
      const elapsed = i?.resolved_at ? duration((Date.parse(i.resolved_at) - Date.parse(i.confirmed_at)) / 1000) : '';
      const steps = (m.history ?? []).map(h =>
        `<li><time>${clock(h.observed_at)}</time><strong>${h.state === 'open' && h.event_id !== i?.detection_id ? 'Loss confirmed' : labels[h.state]}</strong>
          ${badge(h.state)} <small>${html(h.severity)}</small></li>`).join('');
      return panel(m.device + ' · ' + m.fault, i ? 'Incident ' + i.id : 'Alarm ' + m.alarm_id,
        (steps ? `<ol class="ops-replay-steps">${steps}</ol>` :
          facts([['Alarm opened', time(Date.parse(g.started_at) + m.delay_s * 1000)], ['Cleared', time(m.cleared_at)]])) +
        `<div class="ops-tools ops-replay-footer">
        <a class="ops-link" href="${link('alarms',m.device)}">Device alarms →</a>
        <a class="ops-link" href="${link('incidents',m.device)}">Device incidents →</a>
        ${i ? `<details><summary>Poll evidence</summary>${facts(m.history.map(h => [time(h.observed_at) + ' · ' + h.state, h.event_id]))}</details>` : ''}</div>`,
        `<div class="ops-tools">${elapsed ? 'Confirmed outage · ' + elapsed : ''} ${badge(status)}</div>`);
    });
    return root + records.join('');
  }

  function causes() {
    exportRows = data.groups.flatMap(g => g.members.map(m => ({ candidate: g.root, fault: g.fault, started_at: g.started_at, device: m.device, delay_seconds: m.delay_s, path: m.path.join(' → ') })));
    return panel('Suspected root causes', 'Active faults on an upstream path within 120 seconds are grouped. A shared timestamp alone does not establish a cause.',
      data.groups.length ? `<div class="ops-groups">${data.groups.map(g =>
        `<article><div class="ops-tools">${badge('open')}<h3>${deviceLink(g.root)}</h3> ${html(g.fault)} · ${time(g.started_at)}</div>
        <p>${g.members.length > 1 ? 'Related faults' : 'Isolated fault · no correlated downstream alarm'}</p>
        ${g.members.map(m => `<div>${m.path.map(deviceLink).join(' → ')} · ${html(m.fault)} · +${format(m.delay_s, ' s')}</div>`).join('')}
        <div class="ops-tools"><a class="ops-link" href="${link('alarms', g.root)}">Review alarms →</a>
        ${data.devices.find(d => d.name === g.root)?.profile.source === 'inventory fixture'
          ? `<a class="ops-link" href="${link('incidents', g.root)}&amp;replay=${encodeURIComponent(data.at)}">Incident replay →</a>` : ''}</div></article>`).join('')}</div>` :
        empty('No confirmed active alarms to correlate.'), exportButton());
  }

  function topology() {
    const ds = data.devices, nodes = new Map(), positions = [];
    let cursor = 0;
    function arrange(d, depth) {
      if (nodes.has(d.name)) return;
      const node = { d, x: 14 + depth * 228 };
      nodes.set(d.name, node);
      positions.push(node);
      const children = ds.filter(c => c.upstream === d.name && !nodes.has(c.name));
      const first = cursor;
      for (const c of children) arrange(c, depth + 1);
      if (first === cursor) cursor++;
      node.y = 10 + (first + cursor - 1) * 30;
    }
    for (const d of ds.filter(d => !d.upstream)) arrange(d, 0);
    for (const d of ds) arrange(d, 0);
    const width = Math.max(860, ...positions.map(p => p.x + 202));
    const height = cursor * 60 + 15;
    exportRows = ds.map(d => ({ device: d.name, local_interface: d.profile.interface, upstream: d.upstream,
      remote_port: d.last_reading?.remote_port, status: state(d), observed: d.last_seen }));
    const discovered = data.links ?? [];
    exportRows.push(...discovered.map(l=>({device:l.device,local_interface:l.local,upstream:l.peer,remote_port:l.remote,status:l.status,observed:l.last})));
    const edges = positions.map(({ x, y, d }) => {
      const parent = nodes.get(d.upstream);
      if (!parent) return '';
      return `<path d="M${parent.x + 186} ${parent.y + 23} H${x - 20} V${y + 23} H${x}" stroke="var(--muted)" fill="none" opacity=".55" stroke-dasharray="${d.neighbor_fresh ? 'none' : '4 4'}">
        <title>${html(d.upstream)} · ${html(d.last_reading?.remote_port ?? 'unknown port')} → ${html(d.name)} · ${html(d.profile.interface)}</title></path>`;
    });
    return panel('Network topology', 'Upstream dependencies · Dashed links are stale and excluded from correlation.',
      `<div class="ops-tools ops-filters">${button('minus', '−', zoom <= .75)} ${format(zoom * 100, '%')} ${button('plus', '+', zoom >= 2)}
        ${button('reset', 'Reset zoom')} ${badge('up')} ${badge('down')} ${badge('unknown')} · ${ds.filter(d => d.upstream).length} links</div>
        <div class="ops-map"><svg viewBox="0 0 ${width} ${height}" width="${width * zoom}" height="${height * zoom}" aria-label="Lab device map">
        ${edges.join('')}${positions.map(({ x, y, d }) => `<a href="${link('performance', d.name)}" class="ops-node ${tone(state(d))}" aria-label="${html(d.name)} · ${html(state(d))}">
          <g transform="translate(${x} ${y})"><rect width="186" height="46" rx="10" fill="var(--panel)" stroke="var(--line)"/>
          <circle cx="14" cy="16" r="4" fill="currentColor"/><text x="26" y="20" fill="var(--ink)" font-size="13" font-weight="600">${html(d.name)}</text>
          <text x="26" y="35" fill="var(--muted)" font-size="11">${html(d.profile.interface)} · ${html(state(d))}</text></g></a>`).join('')}</svg></div>`, exportButton()) + panel('Discovered connections','SNMPv3 · Unmapped peers are never contacted.',
      discovered.length ? `<div class="table-wrap"><table><thead><tr><th>Device</th><th>Local port ID</th><th>Peer</th><th>Remote port</th><th>Protocol</th><th>State</th><th>First seen</th><th>Last seen</th></tr></thead>
      <tbody>${discovered.map(l=>`<tr><td>${deviceLink(l.device)}</td><td>${html(l.local)}</td><td>${html(l.peer)}</td><td>${html(l.remote || '—')}</td><td>${html(l.protocol)}</td><td>${badge(l.status)}</td><td>${time(l.first)}</td><td>${time(l.last)}</td></tr>`).join('')}</tbody></table></div>` : empty('Enrol an appliance in Device access to see its neighbours.'));
  }

  function streamHealth() {
    const { stream: s, collector: c } = data;
    if (!s?.jobs) return panel('Prometheus', 'Local metrics', empty('Monitoring targets ' + (s?.status ?? 'unavailable')));
    const labels = { signal: 'Signal API', kafka: 'Kafka exporter', postgres: 'PostgreSQL exporter', node: 'Node exporter', prometheus: 'Prometheus' };
    const online = Object.values(s.jobs).filter(j => j === 'online').length;
    return `<div class="ops-pair">${panel('Kafka delivery', 'Signal collector → broker → PostgreSQL',
      facts([['Delivery path', c.transport ?? 'waiting'], ['Brokers', s.brokers], ['Consumer members', s.members],
        ['Acknowledged records', format(c.kafka_acked)], ['Publish failures', c.kafka_failures], ['Spool depth', c.spool_depth]]) +
      `<div class="table-wrap"><table><thead><tr><th>Topic</th><th>Partitions</th><th>End offsets</th><th>Records/s</th><th>Lag</th></tr></thead>
      <tbody>${s.topics.map(t => `<tr><td>${html(t.topic)}</td><td>${t.partitions}</td><td>${format(t.offset)}</td><td>${format(t.per_second)}</td><td>${format(t.lag)}</td></tr>`).join('')}</tbody></table></div>`,
      badge(s.status))}
      ${panel('Prometheus targets', `${online} of ${Object.keys(s.jobs).length} responding · 10s scrape interval`,
        `<div class="ops-targets">${Object.entries(s.jobs).map(([job, status]) => `<div>${html(labels[job] ?? job)}${badge(status)}</div>`).join('')}</div>` +
        facts([['Docker VM memory free', bytes(s.memory_available)], ['Docker VM memory total', bytes(s.memory_total)],
          ['PostgreSQL probe', s.pg_up == null ? '—' : s.pg_up ? 'online' : 'down']]),
        '<a class="ops-link" href="http://127.0.0.1:9090/targets" target="_blank" rel="noopener noreferrer">Open targets ↗</a>')}</div>`;
  }

  function platform() {
    const { api: a, collector: c, database: db, outbox: q } = data;
    const s = data.stream;
    const parts = s.partitions ?? [];
    const detail = s.targets ? panel('Infrastructure','CPU, memory and disk use for each node exporter. Missing measurements are shown as gaps.',
      `<div class="ops-pair">${Object.entries(s.nodes).map(([name,n])=>`<div><h3>${html(name)}</h3>${facts([
        ['CPU',format(n.cpu,'%')],['Memory',format(n.memory,'%')],['Disk',format(n.disk,'%')]])}</div>`).join('')}</div>
        <div class="ops-pair"><div><h3>Last scrape</h3>${facts(s.targets.map(t=>[t.instance,time(t.last*1000)+' · '+t.health]))}</div>
        <div><h3>PostgreSQL databases</h3>${facts(data.databases.map(d=>[d.name,bytes(d.bytes)]))}</div></div>`,
      '<a class="ops-link" href="http://127.0.0.1:4181/" target="_blank" rel="noopener">Standby dashboard ↗</a>') +
      panel('Partition lag',`${parts.filter(p=>p.lag!=null).length} of ${parts.length} partitions reporting · signal-ingest-v1`,
        `<div class="table-wrap"><table><thead><tr><th>Topic</th><th>Partition</th><th>End offset</th><th>Lag</th></tr></thead>
        <tbody>${parts.map(p=>`<tr><td>${html(p.topic)}</td><td>${html(p.partition)}</td><td>${format(p.offset)}</td><td>${format(p.lag)}</td></tr>`).join('')}</tbody></table></div>`) : '';
    return cards([['Collector', c.status, `Last heartbeat · ${time(c.heartbeat_at)}`], ['API rate', format(a.rate, ' req/s'), 'Last minute · excludes probes'],
      ['Database', format(db.connections), 'PostgreSQL connections'], ['Export queue', q.pending, `${q.retrying} retrying`]]) + streamHealth() + detail +
      `<div class="ops-pair">${panel('Signal API', 'Local process and container filesystem', facts([
        ['Uptime', format(a.uptime_s / 60, ' min', 1)], ['CPU · one core', format(a.cpu_pct, '%')], ['Memory · RSS', bytes(a.resident_bytes)],
        ['Disk used', format(100 * a.disk_used_bytes / a.disk_bytes, '%')], ['Requests · 60 s', a.requests],
        ['Server errors · 60 s', a.errors], ['p95 · 60 s', ms(a.p95_ms)],
      ]))}
      ${panel('Collection', 'One ICMP target hosts all simulated SNMP endpoints', facts([
        ['SNMP responses', `${c.poll_ok ?? 0} / ${c.planned_devices}`], ['Poll cycle', ms(c.poll_duration_ms)],
        ['Shared host ICMP', c.icmp_status], ['ICMP response', ms(c.icmp_ms)], ['Buffered observations', c.spool_depth],
        ['Dropped', c.spool_dropped], ['Parse errors', c.parse_errors], ['Acknowledged', time(c.last_ack)],
      ]))}</div><div class="ops-pair">
      ${panel('PostgreSQL', 'Current local operations database', facts([
        ['Size', bytes(db.size_bytes)], ['Active sessions', db.active], ['Total sessions', db.connections],
      ]))}
      ${panel('Telemetry delivery', 'Durable local export queue', facts([
        ['Pending batches', q.pending], ['Retrying', q.retrying], ['Overdue', format(Math.max(0, q.oldest_due_seconds ?? 0), ' s')],
        ['Last delivered', time(data.exports.last_exported_at)],
      ]))}</div>`;
  }

  function reportText(full, markdown = false) {
    const h = markdown ? '## ' : '';
    const sections = [...(answer.briefing ? [h + 'Local model summary',answer.briefing,''] : []), h + 'Findings', ...answer.summary, '', h + 'Evidence', ...answer.evidence.map(line => '- ' + line),
      '', h + 'Suggested check', answer.recommendation];
    if (full) sections.unshift((markdown ? '# ' : '') + 'Signal · Network copilot', time(answer.at) + ' · ' + windows[answer.minutes] + ' · ' + answer.scope,
      'Question · ' + (markdown ? answer.question.replace(/[\\\x60*_{}[\]()#+.!|<>~-]/g, '\\$&') : answer.question), '');
    if (full) sections.push('', h + 'Model details', `${answer.model} · focus ${answer.model_focus} · ${answer.duration_ms} ms`,
      `${answer.input_tokens ?? '—'} input / ${answer.output_tokens ?? '—'} output tokens · local inference`);
    return sections.join('\n');
  }

  function copilot() {
    const examples = ['Which devices have the most traffic?', 'What alarms need attention?', 'Where is latency highest?', 'Show recent traps and syslog'];
    return panel('Ask about the network', 'Local Qwen selects a diagnostic check and summarises recorded evidence. Signal calculates the figures. No commands or tickets are sent.',
      `<form id="ops-question"><textarea aria-label="Network question" maxlength="280" required rows="3"
        placeholder="Ask about a device, traffic, latency or alarms…">${html(draft)}</textarea>
        <div class="ops-tools">${examples.map((q, i) => `<button type="button" class="secondary-button" data-op="example" data-example="${i}">${q}</button>`).join('')}</div>
        <div class="ops-tools"><button class="primary-button" type="submit" ${asking || cooldown > Date.now() ? 'disabled' : ''}>${icon('zap', 14)} Ask copilot</button>
          <span id="ops-progress" role="status"></span></div></form>
        ${adviceError ? `<div class="ops-tools ops-error" role="alert">${html(adviceError)} ${button('retry', 'Retry', asking || cooldown > Date.now())} ${button('dismiss', 'Dismiss')}</div>` : ''}`) +
      (answer ? `<section class="panel ops-answer"><h2>${asking || adviceError ? 'Previous analysis' : 'Network analysis'}</h2>
        <p>${html(answer.question)} · ${time(answer.at)} · ${windows[answer.minutes]} · ${html(answer.scope)}</p>
        ${answer.briefing ? `<h3>Local model summary</h3><p>${html(answer.briefing)}</p><small>Check the summary against the recorded readings below.</small>` : ''}
        <h3>Findings</h3>${answer.summary.map(s => `<p>${html(s)}</p>`).join('')}
        <h3>Evidence</h3><ul>${answer.evidence.map(s => `<li>${html(s)}</li>`).join('')}</ul>
        <h3>Suggested check</h3><p>${html(answer.recommendation)}</p>
        ${facts([['Devices in context',answer.context?.targets],['Alarms',answer.context?.alarms],['Discovered links',answer.context?.discovered_links],['Local model', answer.model], ['Model focus', answer.model_focus], ['Duration', ms(answer.duration_ms)],
          ['Input tokens', answer.input_tokens], ['Output tokens', answer.output_tokens],
          ['Total tokens', answer.input_tokens == null || answer.output_tokens == null ? '—' : answer.input_tokens + answer.output_tokens]])}
        <div class="ops-tools">${button('copy', 'Copy analysis')} ${button('full', 'Copy report')} ${button('txt', 'TXT')}
          ${button('md', 'Markdown')} ${button('print', 'Print / PDF')} ${button('forget', 'Dismiss report')} <small id="ops-copy" role="status"></small></div></section>` : '');
  }

  function updateProgress() {
    const progress = content.querySelector('#ops-progress');
    if (!progress) return;
    const seconds = Math.ceil((cooldown - Date.now()) / 1000);
    progress.textContent = asking ? `Checking lab data… ${Math.floor((Date.now() - started) / 1000)} s` :
      seconds > 0 ? `Ready in ${seconds} s` : 'Read only · 15 s between questions';
    for (const el of content.querySelectorAll('#ops-question [type="submit"], [data-op="retry"]')) el.disabled = asking || seconds > 0;
  }

  function render() {
    if (!tab) return;
    const ai = tab === 'copilot';
    const views = { history:historyView, overview, performance, topology, causes, platform, copilot };
    if (replay) views.incidents = replayView;
    const body = ai || data || tab==='history' ? (views[tab] ?? tableView)() : error ? '' : empty('Reading the local collector…');
    const header = replay ? 'Incident replay' : ai ? 'Network copilot' : 'Network operations';
    content.setAttribute('aria-busy', String(Boolean(request && !data)));
    document.body.classList.toggle('ops-wall', wall);
    document.body.classList.toggle('ops-dark', dark);
    content.innerHTML = `<div class="ops"><div class="page-intro"><div><h1>${header}</h1>
      <p>${replay ? 'The path shows the original fault. Each timeline includes subsequent recovery polls.' : ai ? 'Read-only analysis of the current network view.' :
        tab==='history' ? 'Search individual polls, traps and syslog.' : data ? `${data.collector.planned_devices} simulated devices ${data.devices ? `· ${data.devices.filter(d=>d.enabled).length} enrolled` : ''} · Collector ${html(data.collector.status)} · Updated ${clock(data.at ?? Date.now())}` : 'Local simulator'}</p></div>
      <div class="ops-tools">
      ${!replay && tab !== 'platform' && tab !== 'history' ? `<select data-select="window" aria-label="Report window">${options(windows, minutes)}</select>` : ''}
      ${replay ? button('refresh', 'Refresh timeline') : tab==='history' ? '' : ai ? `<a class="secondary-button" href="${link('overview')}">Network overview</a>` :
        button('auto', auto ? 'Pause · 10s' : 'Resume · 10s') + button('refresh', icon('refresh', 14) + ' Refresh')}
      ${button('dark', dark ? 'Light' : 'Dark')} ${button('wall', wall ? 'Exit wallboard' : 'Wallboard')}</div></div>
      ${ai ? '' : `<nav aria-label="Network reports" class="ops-tabs">${Object.entries(tabs).map(([key, label]) =>
        `<a href="${link(key)}" ${tab === key ? 'aria-current="page"' : ''}>${label}</a>`).join('')}<a href="#access">Device access</a><a href="#copilot?minutes=${minutes}">${icon('zap', 14)} Copilot</a></nav>`}
      ${error ? `<div class="ops-error" role="alert">${html(error)} ${data ? 'Showing the last successful snapshot.' : ''}</div>` : ''}
      ${body}</div>`;
    if (ai) updateProgress();
  }

  async function load(quiet = false) {
    if (!tab || tab === 'copilot' || request) return;
    const controller = request = new AbortController();
    const scope = tab === 'performance' && device ? '&device=' + encodeURIComponent(device) : '';
    const path = replay ? 'operations?' + new URLSearchParams({ view:'incidents', device, replay }) : tab==='history' ? 'history?' + new URLSearchParams({...range,offset:page*50}) : tab === 'platform' ? 'platform' : `operations?view=${tab}&minutes=${minutes}${scope}`;
    if (!quiet) render();
    try {
      const response = await fetch('/api/p0/' + path, { signal: controller.signal, redirect: 'error', headers: session() ? { Authorization: 'Bearer ' + session() } : {} });
      const result = await response.json();
      if (request !== controller) return;
      if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'The report could not be loaded.');
      if (quiet && (selected || content.querySelector('input:focus,select:focus,summary:focus'))) return;
      data = result;
      error = '';
    } catch (e) {
      if (request !== controller) return;
      error = e.message;
    } finally {
      if (request === controller) request = undefined;
    }
    const scroll = quiet ? [...content.querySelectorAll('.ops-map,.table-wrap')].map(el => [el.scrollLeft, el.scrollTop]) : [];
    render();
    content.querySelectorAll('.ops-map,.table-wrap').forEach((el, index) => {
      if (scroll[index]) el.scrollTo(...scroll[index]);
    });
  }

  async function ask() {
    if (asking || !draft.trim() || cooldown > Date.now()) return;
    asking = true;
    started = Date.now();
    const caller = session();
    const question = draft.trim();
    adviceError = '';
    render();
    try {
      const result = await fetch('/api/p0/copilot', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json', ...(session() ? { Authorization: 'Bearer ' + session() } : {}) }, body: JSON.stringify({ question, minutes }) });
      const payload = await result.json();
      if (!result.ok) {
        if (result.status === 429) cooldown = Date.now() + 1000 * Number(payload.detail?.match?.(/(\d+) second/)?.[1] ?? 15);
        throw new Error(typeof payload.detail === 'string' ? payload.detail : 'Check the question and retry.');
      }
      if (caller !== session()) return;
      answer = { ...payload, question };
      cooldown = Date.now() + payload.cooldown * 1000;
    } catch (e) {
      adviceError = e.message;
    } finally {
      asking = false;
      if (tab === 'copilot') render();
    }
  }

  content.addEventListener('submit', event => {
    if (event.target.id === 'ops-range') {
      event.preventDefault();
      const f = Object.fromEntries(new FormData(event.target));
      range = {start:new Date(f.start).toISOString(), end:new Date(f.end).toISOString(),source:f.source};
      if (f.device.trim()) range.device = f.device.trim();
      request?.abort();
      page = 0;
      request = data = undefined;
      return load();
    }
    if (event.target.id !== 'ops-question') return;
    event.preventDefault();
    ask();
  });
  content.addEventListener('input', ({ target }) => {
    if (!tab) return;
    if (target.matches('#ops-question textarea')) draft = target.value;
    if (!target.matches('[data-op-search]')) return;
    const pos = target.selectionStart;
    filters.query = target.value;
    page = 0;
    selected = undefined;
    render();
    const input = content.querySelector('[data-op-search]');
    input.focus({ preventScroll: true });
    input.setSelectionRange(pos, pos);
  });
  content.addEventListener('change', ({ target }) => {
    if (!tab) return;
    if (target.dataset.filter) {
      filters[target.dataset.filter] = target.value;
      page = 0;
      selected = undefined;
      render();
    }
    if (target.dataset.select === 'device') location.hash = `operations?tab=performance&minutes=${minutes}&device=${encodeURIComponent(target.value)}`;
    if (target.dataset.select === 'window') {
      minutes = Number(target.value);
      const url = new URL(location.href);
      const params = new URLSearchParams(url.hash.split('?')[1]);
      params.set('minutes', minutes);
      url.hash = url.hash.split('?')[0] + '?' + params;
      history.replaceState(null, '', url);
      if (tab !== 'copilot') {
        request?.abort();
        request = data = selected = undefined;
        page = 0;
        load();
      }
    }
  });
  content.addEventListener('click', async event => {
    const el = event.target.closest('[data-op]');
    if (!tab || !el) return;
    const op = el.dataset.op;
    if (op==='older-next' || op==='older-back') {
      if (request) return;
      page += op==='older-next' ? 1 : -1;
      return load();
    }
    if (op === 'refresh') return load();
    if (op === 'auto') auto = !auto;
    if (op === 'dark') dark = !dark;
    if (op === 'wall') wall = !wall;
    if (op === 'next') page++;
    if (op === 'back') page--;
    if (op === 'clear') { filters = {}; page = 0; }
    if (['clear', 'next', 'back'].includes(op)) selected = undefined;
    if (op.startsWith('inspect-')) selected = selected === op.slice(8) ? undefined : op.slice(8);
    if (op === 'plus') zoom += .25;
    if (op === 'minus') zoom -= .25;
    if (op === 'reset') zoom = 1;
    if (op === 'export') return download(csv(exportRows), tab + '.csv', 'text/csv');
    if (op === 'example') draft = el.textContent;
    if (op === 'retry') return ask();
    if (op === 'dismiss') adviceError = '';
    if (op === 'forget') answer = undefined;
    if (op === 'print') return window.print();
    if (op === 'txt' || op === 'md') return download(reportText(true, op === 'md'), 'analysis.' + op);
    if (op === 'copy' || op === 'full') {
      const status = content.querySelector('#ops-copy');
      try { await navigator.clipboard.writeText(reportText(op === 'full')); status.textContent = 'Copied'; }
      catch { status.textContent = 'Clipboard unavailable. Download the report instead.'; }
      return;
    }
    render();
  });

  document.addEventListener('keydown', event => {
    if (tab && wall && event.key === 'Escape') { wall = false; render(); }
  });
  function stop() {
    clearInterval(timer);
    clearInterval(tick);
    request?.abort();
    request = data = selected = tab = undefined;
    page = 0;
    zoom = 1;
    error = '';
    filters = {};
  }
  return {
    show(pageName, route) {
      stop();
      tab = pageName === 'copilot' ? 'copilot' : Object.hasOwn(tabs, route.get('tab')) ? route.get('tab') : 'overview';
      device = route.get('device');
      replay = tab === 'incidents' && device ? route.get('replay') : null;
      if (device && ['events', 'alarms', 'incidents', 'changes'].includes(tab)) filters.device = device;
      if (Object.hasOwn(windows, route.get('minutes'))) minutes = Number(route.get('minutes'));
      if (tab==='history') {
        range = {start:new Date(Date.now()-minutes*60000).toISOString(),end:new Date().toISOString(),source:'all'};
        if (device) range.device=device;
        return load();
      }
      if (tab === 'copilot') {
        render();
        tick = setInterval(updateProgress, 500);
      } else {
        load();
        timer = setInterval(() => {
          if (auto && (!replay || data?.group?.members.some(m => !m.cleared_at)) && !document.hidden && !selected && !content.querySelector('input:focus,select:focus,summary:focus')) load(true);
        }, 10000);
      }
    },
    leave() {
      if (answer?.scope !== 'Simulated devices') { answer = undefined; draft = ''; }
      if (!tab) return;
      stop();
      wall = false;
      document.body.classList.remove('ops-wall', 'ops-dark');
    },
  };
}
