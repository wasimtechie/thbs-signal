import { alertInbox, serviceStrip } from './reliability.js';
import { createOperations } from './operations.js';

export const pulsePages = {
  ...(document.documentElement.hasAttribute('data-operations') ? { alerts: { title: 'Alerts', icon: 'bell' } } : {}),
  incidents: { title: 'Incidents', icon: 'alert' },
  network: { title: 'Network inventory', icon: 'layers' },
  operations: { title: 'Network operations', icon: 'gauge', description: 'Traffic, performance, alarms, root cause, topology and platform health.' },
  access: { title: 'Device access', icon: 'shield', description: 'SNMPv3 discovery and read-only SSH diagnostics.' },
  copilot: { title: 'Network copilot', icon: 'zap', description: 'Ask a read-only question about the local network.' },
  applications: { title: 'Applications', icon: 'activity' },
  agents: { title: 'Agent monitoring', icon: 'trace' },
  knowledge: { title: 'Knowledge Base', icon: 'logs' },
  ...(document.documentElement.hasAttribute('data-servicenow') ?
    { servicenow: { title: 'ServiceNow', icon: 'box', description: 'Test incident delivery through MCP.' } } : {}),
};

export function createPulseUI({ content, escape, icon, showTrace }) {
  const operations = createOperations({ content, escape, icon, session: () => login?.token });
  const internal = document.documentElement.hasAttribute('data-internal');
  let currentPage;
  let agentSource;
  let data;
  let selectedScenario;
  let selectedCase;
  let selectedJourney;
  let environment = 'All environments';
  let runFilter = '';
  let login;
  let accessDevice = 'lab-access-01';
  let diagnostic;
  let selectedCheck = 'interfaces';
  let pending = false;
  let notice = '';
  let viewRequest = 0;
  const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });
  const time = (value) => localTime.format(new Date(value));
  const tone = (state) => ({
    open: 'amber', new: 'amber', investigating: 'amber', executing: 'amber', escalated: 'red',
    'awaiting approval': 'amber', queued: 'amber',
    recovered: 'green', resolved: 'green', cleared: 'green', active: 'green', approved: 'green', succeeded: 'green', healthy: 'green',
    delivered: 'green', retrying: 'amber', failed: 'red', denied: 'red', unavailable: 'red',
    unknown: 'amber', inactive: 'amber', enabled: 'green', running: 'amber',
    'below target': 'amber', 'pending approval': 'amber',
    'rolled back': 'red', expired: 'red',
    online: 'green', reachable: 'green', up: 'green', stale: 'amber', unreachable: 'red', down: 'red',
  })[state] || 'neutral';
  const status = (state) => `<span class="status ${tone(state)}"><i></i>${escape(state)}</span>`;
  const scenarioLink = (page, id) => id ? `#${page}?scenario=${encodeURIComponent(id)}` : `#${page}`;
  const field = (label, value, extra = '') => `<div><dt>${label}</dt><dd class="${extra}">${escape(value)}</dd></div>`;
  const button = (action, label, kind = 'secondary') =>
    `<button type="button" class="${kind}-button" data-pulse-action="${action}" ${pending ? 'disabled' : ''}>${label}</button>`;

  async function api(path, body, useSession = true) {
    const headers = {};
    if (useSession && login) headers.Authorization = `Bearer ${login.token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`/api/p0/${path}`, { method: body ? 'POST' : 'GET', headers,
      signal: AbortSignal.timeout(path === 'device-access' ? 12000 : 10000), body: body && JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(typeof result.detail === 'string' ? result.detail : 'The local API rejected the request.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function traceButton(scenario) {
    if (scenario.source === 'collector' && !scenario.has_probe) return '';
    if (!scenario.delivered_at) {
      const state = scenario.last_error ? scenario.last_error :
        scenario.has_probe && !scenario.http_status ? 'Waiting for checkout probe' : 'Sending telemetry';
      return status(state);
    }
    return button('trace', `View trace ${icon('arrow-up-right', 14)}`);
  }

  function identityPanel() {
    return `<section class="panel pulse-panel pulse-session">
      <div class="pulse-section-intro"><div><h2>Local session</h2><p>Signed in as <strong>${escape(data.role)}</strong></p></div>
      ${login ? button('signout', 'Return to viewer') : ''}</div>
      <form class="pulse-login" id="pulse-login">
        <label>Demo role <select name="role" aria-label="Demo role"><option value="operator">Operator</option><option value="approver">Approver</option></select></label>
        <label>Demo password <input name="password" type="password" required maxlength="128" autocomplete="current-password"></label>
        <button class="secondary-button" ${pending ? 'disabled' : ''}>Sign in</button>
      </form>
      <p>Use the matching demo password in <code>.env.network-pulse</code>.</p>
    </section>`;
  }

  function deviceAccessPage() {
    const canRun = data.role === 'operator';
    const target = data.devices.find(d => d.device === accessDevice) ?? data.devices[0];
    accessDevice = target.device;
    const last = data.snapshots.find(s => s.device === accessDevice);
    const observed = last?.discovery;
    const watch = target.monitoring;
    const history = data.history.filter(e => e.device === accessDevice);
    const disabled = pending || !canRun ? 'disabled' : '';
    const label = target.kind === 'simulator' ? 'Local appliance simulator' : 'Approved physical device';
    return `<div class="page-intro pulse-network-intro"><div><h1>Device access</h1>
      <p>Discover approved devices and inspect their state with read-only commands.</p></div>
      <div><a class="secondary-button" href="#operations?tab=platform">Platform health ${icon('arrow-right', 14)}</a>
      ${button('refresh', 'Refresh')}</div></div>
      <div class="pulse-stack">
      ${canRun ? '' : identityPanel()}
      <section class="panel pulse-panel">
        <div class="pulse-section-intro"><div><h2>Approved devices</h2>
        <p>${data.physical_enabled ? 'Physical inventory enabled. Only operators can view hardware.' : 'Local simulator only. Hardware access is disabled.'}
        ${canRun ? '' : ' Sign in as Operator to run a check.'}</p></div>${status(data.role)}</div>
        <div class="ops-tools access-controls"><label>Target <select id="access-device" ${pending ? 'disabled' : ''}>${data.devices.map(d =>
          `<option value="${escape(d.device)}" ${d.device === accessDevice ? 'selected' : ''}>${escape(d.device)}</option>`).join('')}</select></label>
        <span>${label}</span><button type="button" data-pulse-action="discover" class="primary-button" ${disabled}>Discover via SNMPv3</button></div>
      </section>
      <section class="panel pulse-panel">
        <div class="pulse-section-intro"><div><h2>Continuous monitoring</h2>
          <p>ICMP and SNMPv3 every 15 seconds · Neighbours every 5 minutes</p></div>
          ${status(watch?.enabled ? 'active' : watch ? 'paused' : 'not enrolled')}</div>
        ${watch ? `<div class="ops-tools"><a class="ops-link" href="#operations?tab=performance&device=${escape(accessDevice)}">Performance →</a>
          <a class="ops-link" href="#operations?tab=incidents&device=${escape(accessDevice)}">Incidents →</a>
          <a class="ops-link" href="#operations?tab=topology">Topology →</a>
          <span>Last discovery · ${time(watch.discovery_at)}</span></div>` : ''}
        ${canRun ? `<form id="watch-policy" class="pulse-login">
          <label>Confirm after <input name="failures" type="number" min="1" max="10" required value="${watch?.failures ?? 2}"> misses</label>
          <label>Recover after <input name="successes" type="number" min="1" max="10" required value="${watch?.successes ?? 2}"> replies</label>
          <label>Priority <select name="priority"><option>Major</option><option ${watch?.critical ? 'selected' : ''}>Critical</option></select></label>
          <button class="primary-button" name="mode" value="start" ${disabled}>${watch?.enabled ? 'Save policy' : 'Start monitoring'}</button>
          ${watch?.enabled ? `<button class="secondary-button" name="mode" value="pause" ${disabled}>Pause monitoring</button>` : ''}
        </form><p>Policy changes apply to the next outage. Pausing preserves history and open incidents.</p>` :
          `<p>${watch ? `Confirm after ${watch.failures} misses · Recover after ${watch.successes} replies · ${watch.critical ? 'Critical' : 'Major'} priority` : 'Sign in as Operator to start monitoring.'}</p>`}
      </section>
      <div class="ops-pair">
        <section class="panel pulse-panel"><h2>Discovery results</h2>
          ${observed ? `<p>Last successful check · ${time(last.finished_at)}</p>
          <dl class="ops-facts">${field('System name', observed.name)}${field('System object ID', observed.object_id ?? '—')}
          ${field('Interfaces', observed.interfaces ?? '—')}${field('Uptime', observed.uptime_s == null ? '—' : observed.uptime_s + ' s')}
          ${field('SNMP response', observed.response_ms + ' ms')}${field('Security', 'SNMPv3 · authPriv')}</dl>
          <h3>Reported neighbours</h3><p>These peers are listed for review. Signal does not contact them.</p>
          ${observed.neighbors.length ? `<div class="ops-targets">${observed.neighbors.map(n =>
            `<div><strong>${escape(n.name)}</strong><small>${escape(n.protocol)} · ${escape(n.index)}</small></div>`).join('')}</div>` :
            '<p>No neighbour entries returned.</p>'}
          ${observed.partial ? '<p>Some neighbour records were unavailable or exceeded the collection limit.</p>' : ''}` :
          '<p>Run discovery to read system identity, interface count and CDP or LLDP neighbours.</p>'}
        </section>
        <section class="panel pulse-panel"><h2>Read-only SSH</h2>
          <p>${target.ssh ? 'Pinned host key · key-based login · fixed diagnostics' : 'SSH has not been configured on this device.'}</p>
          <div class="ops-tools access-controls"><label>Command <select id="access-command" ${pending ? 'disabled' : ''}>
          ${Object.entries(data.commands).map(([id, name]) => `<option value="${escape(id)}" ${selectedCheck === id ? 'selected' : ''}>${escape(name)}</option>`).join('')}
          </select></label><button class="secondary-button" data-pulse-action="run-check" ${disabled} ${target.ssh ? '' : 'disabled'}>Run check</button></div>
          ${canRun && diagnostic?.device === accessDevice ? `<pre class="access-terminal">${escape(diagnostic.command)}\n\n${escape(diagnostic.output || 'No output returned.')}\n${diagnostic.truncated ? 'Output truncated at 16 KiB.' : ''}</pre>
            ${button('clear-output', 'Clear output')}` : '<p>Output appears here for the current session only.</p>'}
        </section>
      </div>
      <section class="panel table-panel"><div class="panel-head"><div><h2>Recent device checks</h2>
        <p>Actions on this device from the latest 20 checks. SSH output is excluded.</p></div></div>
        ${history.length ? `<div class="table-wrap"><table><thead><tr><th>Started</th><th>Role</th><th>Check</th><th>Outcome</th></tr></thead>
        <tbody>${history.map(item => `<tr><td>${time(item.started_at)}</td><td>${escape(item.actor)}</td>
        <td>${escape(data.commands[item.operation] ?? 'SNMPv3 discovery')}</td><td>${status(item.status)}</td></tr>`).join('')}</tbody></table></div>` :
        '<p class="ops-empty">No recent checks for this device.</p>'}
      </section>${canRun ? identityPanel() : ''}</div>`;
  }

  function topology() {
    return `<section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Verified fixture dependencies</h2>
      <p>These relationships come from the simulated inventory.</p></div></div>
      <ul class="pulse-dependencies">${data.dependencies.map((edge) => `<li><strong>${escape(edge.source)}</strong>
      <span>${escape(edge.relation)} ${icon('arrow-right', 15)}</span><strong>${escape(edge.target)}</strong></li>`).join('')}</ul>
    </section>`;
  }

  function alarms(scenario) {
    return `<section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Network alarms</h2><p>Preserved source counts and incident assignment</p></div></div>
      <div class="table-wrap"><table><thead><tr><th scope="col">Device</th><th scope="col">Fault</th><th scope="col">Relationship</th><th scope="col">Occurrences</th><th scope="col">State</th></tr></thead>
      <tbody>${scenario.alarms.map((alarm) => `<tr><th scope="row">${escape(alarm.resource)}</th><td>${escape(alarm.fault_type)}</td>
        <td>${alarm.incident_id === scenario.unrelated?.id ? 'Separate incident' :
      scenario.source === 'collector' ? 'Observed fault' : alarm.parent_id ? 'Downstream symptom' : 'Upstream fault'}</td>
        <td>${alarm.occurrence_count}</td><td>${status(alarm.status)}</td></tr>`).join('')}</tbody></table></div>
    </section>`;
  }

  function workflow(scenario) {
    const job = scenario.job;
    let body;
    if (!job || (['expired', 'rolled back', 'cancelled', 'escalated'].includes(job.status) && data.role === 'operator'
        && scenario.incident.status === 'investigating')) {
      body = data.role === 'operator'
        ? `${job?.result ? `<p>${escape(job.result.summary)}</p>` : ''}
           <label class="pulse-checkbox"><input id="pulse-fail-postcheck" type="checkbox"> Simulate a failed postcheck</label>
           ${button('request', 'Request sandbox recovery', 'primary')}
           ${job?.status === 'rolled back' ? button('escalate', 'Escalate for review') : ''}`
        : '<p>Sign in as Operator to request a sandbox recovery.</p>';
    } else {
      const stateControls = {
        'awaiting approval': data.role === 'approver' ? button('approve', 'Approve this scope', 'primary') :
          '<p>Sign in as Approver to review and approve this exact scope.</p>',
        approved: data.role === 'operator' ? button('execute', 'Run sandbox recovery', 'primary') :
          '<p>Sign in as Operator to queue the approved recovery.</p>',
        queued: '<p>The local worker is running prechecks and postchecks.</p>',
        executing: '<p>The worker is confirming the sandbox receipt and postcheck.</p>',
        expired: '<p>This approval expired. An operator can request a new one.</p>',
      };
      body = `<dl class="pulse-facts">
        ${field('Target', job.payload.target)}
        ${field('Runbook', `${job.payload.runbook} v${job.payload.runbook_version}`)}
        ${field('Policy', job.payload.policy_version)}
        ${field('Requested by', job.requester)}
        ${field('Approved by', job.approver || 'Pending')}
        ${field('Approval expires', time(job.expires_at))}
        ${field('Postcheck mode', job.payload.force_postcheck_failure ? 'Simulated failure' : 'Verify recovery')}
        ${field('Payload SHA-256', job.payload_hash, 'mono')}
        ${job.result?.receipt_id ? field('Sandbox effect receipt', job.result.receipt_id, 'mono') : ''}
        </dl>
        ${job.result ? `<p>${escape(job.result.summary)}</p>` : stateControls[job.status] ?? ''}
        ${data.role === 'operator' && ['awaiting approval', 'approved', 'queued'].includes(job.status)
      ? button('cancel', 'Cancel recovery') : ''}`;
    }
    return `<section class="panel pulse-panel"><div class="pulse-section-intro">
      <div><h2>Sandbox recovery</h2><p>${scenario.source === 'collector' ? 'Enable the fallback route for this checkout scenario.' :
      'Only the simulated north circuit is in scope.'}</p></div>
      ${job ? status(job.status) : ''}</div>${body}</section>`;
  }

  function timeline(scenario) {
    return `<section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Incident audit</h2>
      <p>Actions recorded by the rule, demo roles, and execution worker</p></div></div>
      <ol class="pulse-timeline">${scenario.audit.map((entry) => `<li><strong>${escape(entry.action)}</strong>
        <small>${escape(entry.actor)} · ${time(entry.at)}</small>
        ${entry.detail.detail || entry.detail.reason ? `<p>${escape(entry.detail.detail || entry.detail.reason)}</p>` : ''}
        ${entry.detail.event_id ? `<p class="mono">${escape(entry.detail.event_id)}</p>` : ''}
      </li>`).join('')}</ol>
    </section>`;
  }

  function incidentPage() {
    const scenario = data.scenario;
    const observed = scenario?.source === 'collector';
    const independent = scenario?.source === 'application';
    const source = scenario?.source_event;
    const canResolve = ['acknowledged', 'investigating', 'recovered'].includes(scenario?.incident.status) &&
      scenario?.alarms.every((alarm) => alarm.status === 'cleared');
    return `<section class="hero pulse-hero"><div><p class="hero-date">Network Pulse · Local P0</p>
      <h1>Incident <em>workspace.</em></h1><p class="hero-subtitle">Investigate a simulated network fault and follow its linked checkout trace.</p></div>
      <div class="hero-badges"><span class="synthetic-badge"><i></i> Synthetic sandbox</span><a href="#alerts">Field Assist and device alerts →</a></div></section>
      <div class="pulse-toolbar">
        ${data.scenarios.length ? `<label>Scenario <select id="pulse-scenario">
          ${data.scenarios.map((item) => `<option value="${escape(item.id)}" ${item.id === scenario?.id ? 'selected' : ''}>
          ${({ collector: 'Collector', fixture: 'Replay', application: 'Application' })[item.source]} · ${escape(item.title)} · ${time(item.created_at)}</option>`).join('')}
          </select></label>` : '<span>No scenarios yet</span>'}
        ${button('refresh', 'Refresh')}${data.role === 'operator'
      ? button('start', 'Run fixture replay') + button('app-failure', 'Run independent application fault') : ''}
      </div>
      ${scenario ? `<div class="pulse-grid"><div class="pulse-stack">
        <section class="panel pulse-panel">
          <div class="pulse-section-intro"><div><p class="pulse-kicker">${observed ? 'SNMP collector' : independent ? 'Application probe' : 'Fixture replay'}</p>
            <h2>${escape(scenario.incident.title)}</h2></div>${status(scenario.incident.status)}</div>
          <div class="pulse-finding"><strong>Candidate cause</strong><p>${escape(scenario.incident.candidate.summary)}</p>
            <small>${escape(scenario.incident.candidate.reason)}</small></div>
          ${source ? `<dl class="pulse-facts">
            ${field('Observed at', time(source.observed_at))}${field('Link state changes', source.transition_count)}
            ${scenario.http_status ? field('Checkout probe', `HTTP ${scenario.http_status} · ${scenario.latency_ms.toFixed(1)} ms`) : ''}
            ${scenario.incident.acknowledged_at ? field('Acknowledged at', time(scenario.incident.acknowledged_at)) : ''}
          </dl>` : ''}
          <div class="pulse-evidence-actions">${traceButton(scenario)}
            ${scenario.agent_run || scenario.has_probe ? `<a class="secondary-button" href="${scenarioLink('agents', scenario.id)}">Agent activity ${icon('arrow-right', 14)}</a>` : ''}
            ${(observed || independent) && data.role === 'operator' && scenario.incident.status !== 'resolved'
      && !scenario.incident.acknowledged_at ? button('acknowledge', 'Acknowledge') : ''}
            ${(observed || independent) && data.role === 'operator' && ['new', 'acknowledged'].includes(scenario.incident.status)
      ? button('investigate', 'Start investigation') : ''}
            ${observed && canResolve && data.role === 'operator' ? button('resolve', 'Resolve incident') : ''}
          </div>
          ${scenario.unrelated ? `<p class="pulse-unrelated"><strong>Separate incident</strong> ${escape(scenario.unrelated.title)} · ${escape(scenario.unrelated.status)}</p>` : ''}
        </section>
        ${independent ? '' : alarms(scenario) + topology()}
        </div><div class="pulse-stack">${identityPanel()}
        ${!independent && (!observed || scenario.job || (scenario.http_status === 503 &&
        ['new', 'acknowledged', 'investigating'].includes(scenario.incident.status))) ? workflow(scenario) : ''}
        ${alertDeliveries(scenario)}${timeline(scenario)}</div></div>`
        : `<div class="pulse-grid"><div class="panel state-message"><h2>Run the first scenario</h2>
          <p>Sign in as Operator to replay the network alarms and generate a correlated trace.</p></div>${identityPanel()}</div>`}`;
  }

  function alertDeliveries(scenario) {
    if (!scenario.alert_deliveries?.length) return '';
    const titles = { 'checkout.degraded': 'Checkout threshold breach', 'checkout.recovered': 'Checkout recovery' };
    return `<section class="panel pulse-panel"><h2>Alert delivery</h2><ol class="pulse-timeline">
      ${scenario.alert_deliveries.map((delivery) => `<li>
        <strong>${escape(titles[delivery.event_type] || delivery.event_type)} ${status(delivery.status)}</strong>
        <small>${escape(delivery.destination)} · ${delivery.attempts} ${delivery.attempts === 1 ? 'attempt' : 'attempts'}
        ${delivery.last_http_status ? ` · HTTP ${delivery.last_http_status}` : ''}</small>
        ${delivery.delivered_at ? `<p>Delivered ${time(delivery.delivered_at)}</p>` : ''}
        ${delivery.last_error ? `<p>${escape(delivery.last_error)}</p>` : ''}
      </li>`).join('')}</ol></section>`;
  }

  function networkHealth({ collector, totals, exports }) {
    const displayedTime = (value) => value ? time(value) : '—';
    const pollCount = collector.last_poll_at ? `${collector.poll_ok} / ${collector.planned_devices}` : '—';
    return `<section class="panel pulse-panel" aria-labelledby="collector-title">
      <div class="pulse-section-intro"><div><h2 id="collector-title">Collector health</h2><p>Private device simulator</p></div>
        ${status(collector.status)}</div>
      <div class="pulse-collector-grid">
        <div><span>Successful SNMP polls</span><strong>${pollCount}</strong><small>${displayedTime(collector.last_poll_at)}</small></div>
        <div><span>Accepted traps</span><strong>${totals.traps}</strong><small>${collector.traps_received ?? 0} decoded frames</small></div>
        <div><span>Accepted syslog messages</span><strong>${totals.syslog}</strong><small>${collector.syslog_received ?? 0} decoded frames</small></div>
        <div><span>Buffered observations</span><strong>${collector.spool_depth ?? '—'}</strong><small>${collector.spool_dropped ?? 0} dropped at limit</small></div>
      </div>
      <dl class="pulse-facts pulse-collector-facts">
        ${field('Collector heartbeat', displayedTime(collector.heartbeat_at))}
        ${field('Poll duration', collector.poll_duration_ms == null ? '—' : `${collector.poll_duration_ms} ms`)}
        ${field('Last batch accepted', displayedTime(collector.last_ack))}
        ${field('Invalid frames', collector.parse_errors ?? '—')}
        ${field('Pending telemetry batches', exports.pending)}
        ${field('Last telemetry export', displayedTime(exports.last_exported_at))}
      </dl>
      ${collector.status === 'stale' ? '<p class="pulse-network-warning">The heartbeat is stale. Device readings show the last known state.</p>' : ''}
    </section>`;
  }

  function networkEvents(events) {
    return `<section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Received network events</h2>
      <p>SNMP traps and syslog from the simulator.</p></div></div>
      <div class="table-wrap"><table><thead><tr><th scope="col">Observed at</th><th scope="col">Device</th><th scope="col">Protocol</th><th scope="col">Event</th></tr></thead>
      <tbody>${events.length ? events.map((event) => `<tr><td><time datetime="${escape(event.observed_at)}">${time(event.observed_at)}</time></td>
      <th scope="row">${escape(event.device)}</th><td>${event.source === 'trap' ? 'SNMP trap' : 'Syslog'}</td>
      <td>${escape(event.detail.message)}${event.detail.trap_oid ? ` <small class="mono">${escape(event.detail.trap_oid)}</small>` : ''}</td></tr>`).join('') :
        '<tr><td colspan="4" class="empty-cell">Waiting for traps and syslog.</td></tr>'}</tbody></table></div></section>`;
  }

  function networkDevices(devices) {
    const amount = new Intl.NumberFormat(undefined, { notation: 'compact' });
    const counter = (value, unit = '') => value == null ? '—' : `${amount.format(value)}${unit ? ` ${unit}` : ''}`;
    return `<section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Devices</h2>
      <p>Interface counters and availability from SNMP GET responses.</p></div></div>
      <div class="table-wrap"><table><thead><tr><th scope="col">Device</th><th scope="col">Polling</th><th scope="col">Interface</th>
        <th scope="col">Inbound</th><th scope="col">Outbound</th><th scope="col">Input errors</th><th scope="col">Link alarm</th><th scope="col">Last seen</th></tr></thead>
      <tbody>${devices.map((device) => {
        const reading = device.status === 'reachable' ? device.reading : device.last_reading;
        const previous = device.status !== 'reachable' && reading;
        return `<tr><th scope="row"><a class="pulse-device-name" href="#operations?tab=performance&device=${encodeURIComponent(device.name)}">${escape(device.name)}</a>
          <small class="pulse-device-site">${escape(device.kind)} · ${escape(device.site)}</small></th>
          <td>${status(device.status)}</td><td>${escape(device.profile.interface)} ·
          ${previous ? `<small>Last known ${escape(reading.interface_state)}</small>` : status(reading?.interface_state ?? 'unknown')}</td>
          <td>${counter(reading?.in_octets, 'B')}</td><td>${counter(reading?.out_octets, 'B')}</td><td>${counter(reading?.in_errors)}</td>
          <td>${device.alarm_state ? status(device.alarm_state) : '—'}
          ${device.maintenance_until ? `<small class="pulse-device-site">Maintenance until ${time(device.maintenance_until)}</small>` : ''}
          ${device.scenario_id ? `<a href="${scenarioLink('incidents', device.scenario_id)}">Open incident</a>` : ''}</td>
          <td>${device.last_seen ? time(device.last_seen) : '—'}</td></tr>`;
      }).join('')}</tbody></table></div></section>`;
  }

  function networkPage() {
    const network = data.network;
    if (!network) return '<p class="loading">Loading the network collector…</p>';
    return `<div class="page-intro pulse-network-intro"><div><h1>Network inventory</h1>
      <p>${network.devices.length} simulated devices monitored by the local collector.</p></div>
      <div><a class="secondary-button" href="#operations">Network operations ${icon('arrow-right', 15)}</a>
      ${button('refresh', `Refresh ${icon('refresh', 15)}`)}</div></div>
      <div class="pulse-stack">${networkHealth(network)}${data.role === 'operator' ? maintenanceForm(network.devices) : ''}
        ${networkEvents(network.events)}${networkDevices(network.devices)}${topology()}${identityPanel()}</div>`;
  }

  function maintenanceForm(devices) {
    return `<section class="panel pulse-panel"><h2>Device maintenance</h2>
      <form class="pulse-login" id="pulse-maintenance">
        <label>Device <select name="device_id">${devices.filter((device) => !device.maintenance_until)
          .map((device) => `<option value="${escape(device.id)}">${escape(device.name)}</option>`).join('')}</select></label>
        <label>Minutes <input name="minutes" type="number" min="1" max="120" value="15" required></label>
        <label>Reason <input name="reason" required maxlength="200"></label>
        <button class="secondary-button" ${pending ? 'disabled' : ''}>Start maintenance</button>
      </form></section>`;
  }

  function agentControls(record) {
    if (record.policy_version === 'p0-read-only-v1') return '';
    const transitions = {
      operator: { draft: ['submit'], suspended: ['submit'] },
      approver: { 'pending approval': ['activate', 'retire'], active: ['suspend'], suspended: ['retire'], draft: ['retire'] },
    };
    const operations = transitions[data.role]?.[record.status];
    if (!operations) return '';
    return `<form class="pulse-login" data-agent-version="${escape(record.version)}" data-agent-id="${escape(record.agent_id)}"
      data-status="${escape(record.status)}">
      <label>Reason <input name="reason" required maxlength="200"></label>
      ${operations.map((operation) => `<button class="secondary-button" name="operation" value="${operation}"
        ${pending ? 'disabled' : ''}>${operation[0].toUpperCase() + operation.slice(1)} version</button>`).join('')}
      </form>`;
  }

  const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 12 });
  const cost = (amount) => amount == null ? 'Unavailable' : currency.format(Number(amount));
  const count = (amount) => amount == null ? 'Unavailable' : amount.toLocaleString();

  function runActivity(run) {
    return `<ol class="pulse-timeline">${run.activity.map((item) =>
      `<li><small>${escape(item.kind)}</small><strong>${escape(item.name)}</strong><p>${escape(item.outcome)}</p></li>`).join('')}</ol>`;
  }

  function modelRuns(runs) {
    const calls = runs.flatMap((run) => run.model_calls);
    return `<dl class="pulse-facts">
      ${field('Model calls', calls.length)}${field('Input tokens', count(callTotal(calls, 'input_tokens')))}
      ${field('Output tokens', count(callTotal(calls, 'output_tokens')))}
      ${field('Estimated model fees', cost(callTotal(calls, 'estimated_cost_usd')))}
      </dl>
      ${runs.map((run) => `<section class="pulse-finding"><div class="pulse-section-intro">
        <div><h3>${escape(run.name)}</h3><p>${run.parent_run_id ? 'Delegated run' : 'Parent run'} · v${escape(run.agent_version)}</p></div>
        ${status(run.status)}</div>
        ${runActivity(run)}
        ${run.model_calls.map((call) => `<dl class="pulse-facts">
          ${field('Model', call.model)}${field('Runtime', call.provider)}${field('Result', call.status)}
          ${field('Started', time(call.at))}
          ${field('Duration', `${Math.round(call.duration_ms)} ms`)}
          ${field('Input tokens', count(call.input_tokens))}${field('Output tokens', count(call.output_tokens))}
          ${field('Estimated model fees', cost(call.estimated_cost_usd))}${field('Pricing version', call.price_version ?? 'Unavailable')}
        </dl>`).join('')}
      </section>`).join('')}
      <p>Local model fees exclude hardware and electricity.</p>`;
  }

  function callTotal(calls, key) {
    return calls.length && calls.every((call) => call[key] != null)
      ? calls.reduce((sum, call) => sum + Number(call[key]), 0) : null;
  }

  function sessionCard(session) {
    const calls = session.runs.flatMap((run) => run.model_calls);
    const elapsed = session.completed_at ? Date.parse(session.completed_at) - Date.parse(session.created_at) : null;
    return `<details class="pulse-run" data-session-ref="${escape(session.id)}">
      <summary><span><strong>${escape(session.agent)}</strong><small>${escape(session.incident)} · ${time(session.created_at)}</small></span>
      <span>${calls.length} model ${calls.length === 1 ? 'call' : 'calls'}</span>${status(session.status)}</summary>
      <div class="pulse-run-body">
        <dl class="pulse-facts">${field('Session', session.id, 'mono')}${field('Trace', session.trace_id, 'mono')}
        ${field('Time to completion', elapsed == null ? 'In progress' : `${count(elapsed)} ms`)}</dl>
        ${calls.length ? modelRuns(session.runs) : `<p>${session.status === 'denied' ?
          'An active authorized runtime was unavailable.' : 'Waiting for the local model worker.'}</p>`}
        <div class="pulse-evidence-actions">
          ${session.delivered_at ? `<button type="button" class="secondary-button" data-pulse-action="dependency-trace"
            data-trace-ref="${escape(session.trace_id)}">View trace ${icon('arrow-up-right', 14)}</button>` : ''}
          <a class="secondary-button" href="${scenarioLink('incidents', session.scenario_id)}">Open incident ${icon('arrow-right', 14)}</a>
        </div>
      </div></details>`;
  }

  function agentMonitor() {
    const monitor = data.monitor;
    if (!monitor) return '<p class="loading">Loading agent activity…</p>';
    const sessions = monitor.sessions.filter((session) => !runFilter || session.status === runFilter);
    const calls = sessions.flatMap((session) => session.runs.flatMap((run) => run.model_calls));
    const input = callTotal(calls, 'input_tokens');
    const output = callTotal(calls, 'output_tokens');
    const cards = [
      ['Triage runs', sessions.length], ['Model calls', calls.length],
      ['Total tokens', input == null || output == null ? '—' : count(input + output)],
      ['Estimated model fees', calls.length ? cost(callTotal(calls, 'estimated_cost_usd')) : '—'],
    ];
    return `<div class="pulse-stack">
      <section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Model run history</h2>
      <p>Latest 25 triage sessions across incidents. Expand a run to inspect delegation, tools, and model calls.</p></div>
      <label class="pulse-run-filter">Run status <select id="pulse-run-filter">
      ${['', 'queued', 'succeeded', 'failed', 'denied'].map((value) =>
        `<option value="${value}" ${value === runFilter ? 'selected' : ''}>${value || 'All statuses'}</option>`).join('')}
      </select></label></div>
      <div class="pulse-collector-grid">${cards.map(([label, value]) =>
        `<div><span>${label}</span><strong>${escape(value)}</strong></div>`).join('')}</div>
      <div class="pulse-run-list">${sessions.map(sessionCard).join('') || '<p>No triage runs match this view.</p>'}</div></section>
      <section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Workload observations</h2>
      <p>Latest 30 actions received from instrumented agents.</p></div></div>
      ${monitor.observations.length ?
        `<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Action</th>
        <th scope="col">Identity</th><th scope="col">Observed</th><th scope="col">Correlation</th></tr></thead>
        <tbody>${monitor.observations.map((item) => `<tr><th scope="row">${escape(item.name ?? 'Unregistered agent')}
        <small class="pulse-device-site">${escape(item.agent_version)} · ${escape(item.agent_id)}</small></th>
        <td>${escape(item.action)}</td><td>${status(item.identity_state)}</td><td>${time(item.received_at)}</td>
        <td><span class="mono">${escape(item.trace_id)}</span>
        ${item.run_id ? `<small class="pulse-device-site">Run ${escape(item.run_id)}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="pulse-empty">No workload observations received.</p>'}</section>
    </div>`;
  }

  function agentRegistration() {
    const labels = [
      ['name', 'Agent name'], ['owner', 'Owner'], ['runtime', 'Runtime'], ['deployment', 'Deployment reference'],
      ['model_provider', 'Model provider'], ['model_name', 'Model name'], ['description', 'Purpose'],
    ];
    return `<section class="panel pulse-panel"><h2>Register an agent</h2>
      <form class="pulse-login" id="pulse-agent-register">
      ${labels.map(([name, label]) => `<label>${label} <input name="${name}" maxlength="100" required></label>`).join('')}
      <label>Version <input name="version" value="1.0" pattern="[0-9]{1,4}[.][0-9]{1,4}" required></label>
      <label>Risk <select name="risk"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
      <label>Loop threshold <input name="loop_limit" type="number" value="5" min="2" max="30" required></label>
      <button class="secondary-button" ${pending ? 'disabled' : ''}>Register draft</button>
      </form></section>`;
  }

  function agentPage() {
    const fieldAssist = agentSource === 'needle';
    if (internal) return `<div class="page-intro pulse-network-intro"><h1>Agent monitoring</h1>
      ${button('refresh', 'Refresh')}</div>${mobileNeedleCalls()}`;
    return `<div class="page-intro pulse-network-intro"><div><h1>Agent monitoring</h1>
      <p>${fieldAssist ? 'Field Assist call receipts and offline Needle 3 comparisons.' :
        'Incident triage runs, workload observations, and agent registry for the Network Pulse demo.'}</p></div>
      <div class="pulse-evidence-actions"><a class="secondary-button" href="#knowledge">Knowledge Base ${icon('arrow-right', 14)}</a>
      ${button('refresh', 'Refresh')}</div></div>
      <nav class="pulse-agent-sources" aria-label="Agent monitoring source">
        <a href="#agents" ${fieldAssist ? 'aria-current="page"' : ''}>Field Assist Needle 3</a>
        <a href="#agents?source=triage" ${fieldAssist ? '' : 'aria-current="page"'}>Network Pulse demo</a>
      </nav>
      ${fieldAssist ? `<div class="pulse-stack">${mobileNeedleCalls()}${needleComparisons({ expandLatest: true })}</div>` : triageAgentPage()}`;
  }

  const needlePlatforms = { ios: 'iOS', android: 'Android', 'macos-test': 'macOS · local test' };
  function mobileActivity(calls) {
    const mobile = calls.find((call) => ['ios', 'android'].includes(call.platform));
    if (!mobile) return 'No iOS or Android call in this window.';
    const age = Math.max(0, Math.floor((Date.now() - Date.parse(mobile.received_at)) / 1000));
    const elapsed = age < 60 ? `${age}s` : age < 3600 ? `${Math.floor(age / 60)}m` :
      age < 86400 ? `${Math.floor(age / 3600)}h` : `${Math.floor(age / 86400)}d`;
    return `${age < 300 ? 'Recent mobile activity' : 'No recent mobile activity'} · Last mobile inference received ${elapsed} ago.`;
  }

  function mobileNeedleCalls() {
    const calls = data.calls;
    const operations = {
      'visit.outcome': 'Visit outcome',
      'visit.test': 'Service test result',
      'form.extract': 'Form extraction',
      'readiness.check': 'Model readiness check',
    };
    return `<section class="panel table-panel pulse-card">
      <div class="panel-head"><div><h2>Needle 3 calls</h2>
      <p>Latest 30 receipts · <span data-mobile-age>${mobileActivity(calls)}</span></p></div></div>
      ${calls.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">Operation</th><th scope="col">App</th>
        <th scope="col">Status</th><th scope="col">Latency</th><th scope="col">Proposals</th>
        <th scope="col">Received</th><th scope="col">Trace</th></tr></thead>
        <tbody>${calls.map((call) => `<tr><th scope="row">${escape(operations[call.operation] ?? call.operation)}</th>
          <td>${needlePlatforms[call.platform] ?? 'Unknown'}</td><td>${status(call.outcome)}</td>
          <td>${Math.round(call.duration_us / 100) / 10} ms</td><td>${call.proposals ?? '—'}</td>
          <td>${time(call.received_at)}</td><td>${call.delivered_at
            ? `<button type="button" class="secondary-button" data-pulse-action="dependency-trace"
              data-trace-ref="${escape(call.trace_id)}">View trace ${icon('arrow-up-right', 14)}</button>`
            : 'Export pending'}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="pulse-empty">No calls received from the mobile app. Run a visit extraction in a telemetry-enabled Field Assist build.</p>'}
    </section>`;
  }

  function triageAgentPage() {
    const scenario = data.scenario;
    const run = scenario?.agent_run;
    const model = run?.execution === 'model';
    const job = scenario?.agent_job;
    const runtimeAgents = new Map(data.agents.filter((record) => record.policy_version !== 'p0-read-only-v1')
      .map((record) => [record.agent_id, record.name]));
    return `${agentMonitor()}
      <div class="page-intro pulse-subsection"><h2>Agent registry</h2><p>Manage approved versions and run triage on the selected incident.</p></div>
      <div class="pulse-grid"><div class="pulse-stack">${data.agents.map((record) => `<section class="panel pulse-panel"><div class="pulse-section-intro">
      <div><h2>${escape(record.name)}</h2><p>${escape(record.description.replace(
        /^Local deterministic incident triage$/, 'Local checkout incident triage',
      ))}</p></div>${status(record.status)}</div>
      <dl class="pulse-facts">${field('Version', record.version)}${field('Owner', record.owner)}
      ${field('Policy', record.policy_version)}${field('Allowed tool', record.tool_scopes.join(', ') || 'None')}
      ${record.runtime ? field('Runtime', record.runtime) + field('Deployment', record.deployment) +
      field('Model', `${record.model_provider} · ${record.model_name}`) + field('Risk', record.risk) +
      field('Loop threshold', record.loop_limit) : ''}</dl>
      ${agentControls(record)}</section>`).join('')}
      ${data.role === 'operator' ? `<section class="panel pulse-panel"><h2>Draft a runtime version</h2>
      <form class="pulse-login" id="pulse-agent-draft">
      <label>Agent <select name="agent_id">${[...runtimeAgents].map(([id, name]) =>
        `<option value="${escape(id)}">${escape(name)}</option>`).join('')}</select></label>
      <label>Version <input name="version" placeholder="2.1" pattern="[0-9]{1,4}[.][0-9]{1,4}" required></label>
      <label>Purpose <input name="description" required maxlength="200"></label>
      <button class="secondary-button" ${pending ? 'disabled' : ''}>Create draft</button>
      </form></section>${agentRegistration()}` : ''}</div>
      <div class="pulse-stack"><section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Latest triage run</h2>
      <p>${escape(scenario?.incident.title || 'Select an incident in the incident workspace.')}</p></div>
      ${job ? status(job.status) : ''}</div>
      ${job?.status === 'queued' ? '<p>Waiting for the local model worker.</p>' : ''}
      ${job?.status === 'denied' ? '<p>The latest run was blocked by the agent registry policy.</p>' : ''}
      ${model && job?.id === run.session_id && !job.delivered_at ?
      `<p>${job.last_error ? 'Retrying model telemetry export.' : 'Sending model spans and usage metrics.'}</p>` : ''}
      ${model ? modelRuns(scenario.agent_runs) : run ? `<p>${scenario.source === 'collector' ? 'Earlier deterministic run' : 'Fixture replay'}</p>${runActivity(run)}` :
        !job ? '<p>No agent run recorded.</p>' : ''}
      <div class="pulse-evidence-actions">
      ${scenario?.has_probe && scenario.http_status && data.role === 'operator' && job?.status !== 'queued' ? button('triage', 'Run model triage', 'primary') : ''}
      ${run ? traceButton(scenario) : ''}</div>
      <a class="secondary-button" href="${scenarioLink('incidents', scenario?.id)}">Open incident workspace ${icon('arrow-right', 14)}</a>
      </section>
      ${data.agent_alerts?.length ? `<section class="panel pulse-panel"><h2>Agent behavior alerts</h2>
      <ol class="pulse-timeline">${data.agent_alerts.map((entry) => `<li><strong>Repeated tool action</strong>
        <small>${escape(entry.action)} · threshold ${entry.threshold} · ${time(entry.created_at)}</small>
        <p class="mono">${escape(entry.run_id)}</p></li>`).join('')}</ol></section>` : ''}
      <section class="panel pulse-panel"><h2>Registry audit</h2>
      ${data.agent_audit.length ? `<ol class="pulse-timeline">${data.agent_audit.map((entry) =>
        `<li><strong>${escape(entry.action)}</strong><small>v${escape(entry.agent_version)} · ${escape(entry.actor)} · ${time(entry.at)}</small>
        <p>${escape(entry.reason)}</p></li>`).join('')}</ol>` : '<p>No registry changes recorded.</p>'}
      </section>${identityPanel()}</div></div>`;
  }

  function needleComparison(run) {
    const result = run.result;
    if (!result) return '';
    const score = (label, read) => `<tr><th scope="row">${label}</th>
      <td>${escape(read(result.baseline, 'baseline'))}</td><td>${escape(read(result.candidate, 'candidate'))}</td></tr>`;
    const prediction = (value) => value.valid ? value.prediction ?? 'No call' : 'Invalid response';
    return `<div class="table-wrap"><table><thead><tr><th scope="col">Held-out test</th>
      <th scope="col">Original Field Assist</th><th scope="col">Trained candidate</th></tr></thead><tbody>
      ${score('Exact matches', (model) => `${model.matches} / ${result.test_count}`)}
      ${score('False calls on no-call examples', (model) => model.false_calls)}
      ${score('Calls at or above 0.7 confidence', (model, variant) =>
        variant === 'candidate' ? 'Uncalibrated' : model.confidence_gate_passes)}
      ${score('Mean case latency', (model) => `${Math.round(model.mean_ms)} ms`)}
      </tbody></table></div>
      <p>Training took ${Math.round(result.training_ms / 1000)} s. Local fine-tuned exports lack calibrated confidence.
      The comparison runs outside the Field Assist mobile app.</p>
      <details class="pulse-upload-example" data-needle-result="${escape(run.id)}"><summary>Compare individual cases</summary>
      <div class="table-wrap"><table><thead><tr><th scope="col">Case</th><th scope="col">Field</th><th scope="col">Expected</th>
      <th scope="col">Original</th><th scope="col">Candidate</th></tr></thead><tbody>
      ${result.cases.map((item, index) => `<tr><th scope="row">${index + 1}</th><td>${escape(item.field)}</td>
        <td>${escape(item.expected ?? 'No call')}</td><td>${escape(prediction(item.baseline))}</td>
        <td>${escape(prediction(item.candidate))}</td></tr>`).join('')}
      </tbody></table></div></details>`;
  }

  function needleTraining() {
    const training = data.needle;
    if (!training) return '';
    const busy = training.runs.some((run) => ['queued', 'running'].includes(run.status));
    return `<section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Field Assist Needle 3</h2>
      <p>Fine-tune a local candidate and compare it with the original model on separate test examples.</p></div>
      <a class="secondary-button" href="/needle-training-example.jsonl" download>Download example JSONL</a></div>
      ${data.role === 'operator' ? `<form class="pulse-login pulse-knowledge-form" id="pulse-needle-upload">
        <label>Training dataset name <input name="name" maxlength="100" required></label>
        <label>Training JSONL file <input type="file" name="file" accept=".jsonl" required></label>
        <button class="primary-button" ${pending ? 'disabled' : ''}>Upload training examples</button>
      </form>` : '<p>Sign in as Operator to upload training examples and start a comparison.</p>'}
      <p>Each line contains <code>split</code>, <code>field</code>, <code>transcript</code>, and <code>expected</code>.
      Use <code>train</code> and <code>test</code> splits, with <code>null</code> for cases that should return no label.</p>
      <div class="pulse-run-list">
      ${training.datasets.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">Training dataset</th>
      <th scope="col">Train</th><th scope="col">Test</th>${data.role === 'operator' ? '<th scope="col">Action</th>' : ''}</tr></thead>
      <tbody>${training.datasets.map((dataset) => `<tr><th scope="row">${escape(dataset.name)}
      <small class="pulse-device-site">${escape(dataset.filename)}</small></th><td>${dataset.train_count}</td><td>${dataset.test_count}</td>
      ${data.role === 'operator' ? `<td><button type="button" class="secondary-button" data-pulse-action="needle-train"
      data-dataset-id="${escape(dataset.id)}" ${pending || busy ? 'disabled' : ''}>Train and compare</button></td>` : ''}</tr>`).join('')}</tbody>
      </table></div>` : '<p>No training datasets uploaded yet.</p>'}</div></section>`;
  }

  function needleComparisons({ showRefresh = false, expandLatest = false } = {}) {
    const runs = data.needle?.runs ?? [];
    const expanded = expandLatest ? runs.find((run) => run.result)?.id : undefined;
    const verdict = ({ candidate, baseline }) => {
      if (candidate.matches < baseline.matches || candidate.false_calls > baseline.false_calls) return 'Regression · Hold';
      if (candidate.matches === baseline.matches && candidate.false_calls === baseline.false_calls) return 'No improvement · Hold';
      return candidate.false_calls ? 'False calls · Hold' : 'Needs calibration · Hold';
    };
    return `<section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Needle comparisons</h2>
      <p>Original and trained models evaluated on held-out dataset examples.</p></div>
      ${showRefresh ? button('refresh', 'Refresh') : ''}</div>
      ${runs.map((run) => `<details class="pulse-run" data-session-ref="${escape(run.id)}" ${run.id === expanded ? 'open' : ''}>
        <summary><span><strong>${escape(run.name)}</strong><small>${run.completed_at ? time(run.completed_at) :
          run.started_at ? time(run.started_at) : 'Waiting for the local worker'}</small></span>
          <span>${run.result ? `Training complete · ${run.result.test_count} test cases` : ''}</span>
          ${run.result ? `<span class="status amber"><i></i>${verdict(run.result)}</span>` : status(run.status)}</summary>
        <div class="pulse-run-body">${run.failure ? `<p>Stopped during ${escape(run.failure)}.</p>` : ''}
          ${needleComparison(run)}
          ${run.delivered_at ? `<div class="pulse-evidence-actions"><button type="button" class="secondary-button"
            data-pulse-action="dependency-trace" data-trace-ref="${escape(run.id.replaceAll('-', ''))}">View trace ${icon('arrow-up-right', 14)}</button></div>`
            : run.completed_at ? '<p>Sending run telemetry.</p>' : ''}
        </div></details>`).join('') || '<p>No comparisons recorded yet.</p>'}</section>`;
  }

  function knowledgePage() {
    return `<div class="page-intro pulse-network-intro"><div><h1>Knowledge Base</h1>
      <p>Manage local model training examples and triage references.</p></div>
      <a class="secondary-button" href="#agents">Agent monitoring ${icon('arrow-right', 14)}</a></div>
      <div class="pulse-stack">${needleTraining()}${needleComparisons({ showRefresh: true })}<section class="panel pulse-panel">
      <div class="pulse-section-intro"><div><h2>Upload triage references</h2>
      <p>UTF-8 CSV or JSONL with <code>title</code> and <code>content</code> fields. Up to 500 entries and 256 KB per file.</p></div></div>
      ${data.role === 'operator' ? `<form class="pulse-login pulse-knowledge-form" id="pulse-knowledge-upload">
      <label>Dataset name <input name="name" maxlength="100" required></label>
      <label>Dataset file <input type="file" name="file" accept=".csv,.jsonl" required></label>
      <button class="primary-button" ${pending ? 'disabled' : ''}>Upload dataset</button></form>
      <p>New datasets start disabled. Enable a dataset to make its entries available to future runs.</p>`
      : '<p>Sign in as Operator to upload or enable datasets.</p>'}
      <details class="pulse-upload-example"><summary>Example CSV</summary>
      <pre>title,content
"Checkout HTTP 503","Check the service health probe and recent link events."</pre></details></section>
      <section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Datasets</h2>
      <p>Uploaded references for the local reviewer</p></div></div>
      ${data.datasets?.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">Dataset</th>
      <th scope="col">Entries</th><th scope="col">Availability</th><th scope="col">Uploaded</th>
      ${data.role === 'operator' ? '<th scope="col">Action</th>' : ''}</tr></thead>
      <tbody>${data.datasets.map((dataset) => `<tr><th scope="row">${escape(dataset.name)}
      <small class="pulse-device-site">${escape(dataset.filename)}</small></th><td>${count(dataset.row_count)}</td>
      <td>${status(dataset.enabled ? 'enabled' : 'disabled')}</td><td>${time(dataset.created_at)}</td>
      ${data.role === 'operator' ? `<td><button type="button" class="secondary-button" data-pulse-action="dataset-availability"
        data-dataset-id="${escape(dataset.id)}" data-dataset-enabled="${!dataset.enabled}" ${pending ? 'disabled' : ''}>
        ${dataset.enabled ? 'Disable' : 'Enable'}</button></td>` : ''}</tr>`).join('')}</tbody></table></div>`
        : '<p class="pulse-empty">No datasets uploaded yet.</p>'}</section>
      ${identityPanel()}</div>`;
  }

  function fieldTrace(row) {
    if (!row.delivered_at) return '<span class="pulse-device-site">Export pending</span>';
    return `<button type="button" class="secondary-button" data-pulse-action="dependency-trace"
      data-trace-ref="${escape(row.trace_id)}">View trace ${icon('arrow-up-right', 14)}</button>`;
  }

  const fieldOperations = {
    'visit.submit': 'Submit visit', 'visit.open': 'Open visit', 'visit.list': 'List visits',
    'visit.outcome': 'Needle 3 · Visit outcome', 'visit.test': 'Needle 3 · Service test',
    'report.submit': 'Submit report', session: 'Session', dashboard: 'Dashboard',
    api: 'API', sync: 'Sync', device: 'Device', assistant: 'AI assistant',
  };
  const fieldDuration = (row) => `${(row.duration_us / 1000).toFixed(1)} ms`;
  const fieldResult = (result) => Number(result)
    ? `<span class="status ${Number(result) >= 400 ? 'red' : Number(result) >= 300 ? 'amber' : 'green'}"><i></i>HTTP ${escape(result)}</span>`
    : status(result);

  const journeyStates = {
    pending: ['amber', 'Awaiting submission', 'Mobile activity received. A draft or offline visit may still be on the phone.'],
    unknown: ['amber', 'Delivery unknown', 'No conclusive submission result. Check the receipt before retrying.'],
    submit_failed: ['red', 'Submission failed', 'The most recent submission failed. Inspect the request and check for an existing receipt before retrying.'],
    accepted: ['amber', 'Submission accepted', 'The API accepted the submission. Open this visit in the supervisor dashboard to verify access.'],
    read_failed: ['red', 'Read failed', 'The submission was accepted but the subsequent dashboard read failed. Check access and retry the read.'],
    verified: ['green', 'Read verified', 'The API accepted the submission and the dashboard successfully retrieved the visit.'],
  };

  function journeyCard([key, events], index) {
    const latest = events[0];
    const summary = data.journeys?.[key];
    const [color, label, detail] = journeyStates[summary?.state] ?? journeyStates.unknown;
    const omitted = (summary?.event_count ?? events.length) - events.length;
    return `<details class="pulse-run" data-session-ref="${key}" ${(selectedJourney ? selectedJourney === key : index === 0) ? 'open' : ''}>
      <summary><span><strong>Visit ${key.slice(0, 8)}</strong><small>${time(latest.started_at)}</small></span>
      <span>${summary ? `${summary.calls} model calls · ${summary.attempts} submission attempts` : ''}</span>
      <span class="status ${color}"><i></i>${label}</span></summary>
      <div class="pulse-run-body"><p>${detail}</p>
      ${summary?.failures ? `<p>${summary.failures} of ${summary.attempts} submission attempts failed.</p>` : ''}
      ${omitted > 0 ? `<p>Showing the latest events and key steps. ${omitted} earlier events omitted.</p>` : ''}
      <ol class="visit-events">${events.slice().reverse().map((event) =>
        `<li><div><strong>${escape(fieldOperations[event.operation] ?? event.operation)}</strong>
          <small>${event.platform ? `${needlePlatforms[event.platform] ?? 'Unknown'} · ` : ''}${time(event.started_at)} · ${fieldDuration(event)}${event.confidence == null
            ? '' : ` · ${(event.confidence * 100).toFixed(2)}% confidence`}</small></div>
          ${fieldResult(event.outcome)}${fieldTrace(event)}</li>`).join('')}</ol></div>
    </details>`;
  }

  function fieldAssistPage() {
    const { totals, requests, events, health, probe, delivery } = data;
    const visits = new Map();
    for (const event of events) {
      if (!visits.has(event.journey)) visits.set(event.journey, []);
      visits.get(event.journey).push(event);
    }
    const apiState = probe && !probe.ready ? 'unreachable' : !health?.fresh ? 'stale'
      : health.status === 200 && health.db_calls ? 'healthy' : 'unavailable';
    const cards = [
      ['API requests', totals.requests], ['HTTP errors', totals.requests ? `${(100 * totals.errors / totals.requests).toFixed(1)}%` : '—'],
      ['Latency p95', totals.p95_ms == null ? '—' : `${totals.p95_ms.toFixed(1)} ms`],
      ['Visits received', totals.visits],
    ];
    return `<div class="pulse-stack">
      ${data.reliability ? serviceStrip(data.reliability, escape, 'field') : ''}
      <section class="panel pulse-panel">
        <div class="pulse-section-intro"><div><h2>Field Assist</h2>
          <p>Last 15 minutes · ${totals.server_errors} server errors · Health checks excluded</p></div>
          <a class="secondary-button" href="#agents">Needle 3 calls ${icon('arrow-right', 14)}</a></div>
        <div class="pulse-collector-grid">${cards.map(([label, value]) =>
          `<div><span>${label}</span><strong>${escape(value)}</strong></div>`).join('')}</div>
        <div class="field-check"><strong>API &amp; PostgreSQL</strong>${status(apiState)}
          <span>${probe ? `Checked ${time(probe.at)} · ${probe.duration_ms} ms` : 'Waiting for a probe'}</span>
          ${health?.fresh ? fieldTrace(health) : '<span>Awaiting fresh telemetry</span>'}</div>
        ${delivery?.pending ? `<p role="status">Telemetry export · ${delivery.pending} pending · ${delivery.retrying} retrying</p>` : ''}
      </section>
      <section class="panel pulse-panel"><div class="pulse-section-intro"><div><h2>Visit journeys</h2>
        <p>Latest eight visits active in the last 24 hours. Mobile times reflect receipt and may include offline delays.</p></div></div>
        ${selectedJourney && !visits.has(selectedJourney) ? '<p class="pulse-notice">The linked journey is outside the 24-hour view or unavailable.</p>' : ''}
        ${[...visits].sort(([a],[b]) => Number(b === selectedJourney) - Number(a === selectedJourney)).map(journeyCard).join('') || '<p>Waiting for extraction or submission activity from Field Assist.</p>'}
      </section>
      <section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>API activity</h2>
        <p>Latest 30 requests in the last 24 hours</p></div></div>
        ${requests.length ? `<div class="table-wrap"><table><thead><tr><th>Operation</th><th>Access</th>
          <th>Status</th><th>Latency</th><th>DB calls</th><th>Started</th><th>Trace</th></tr></thead><tbody>
          ${requests.map((row) => `<tr><th scope="row">${escape(fieldOperations[row.operation] ?? row.operation)}
            <small class="pulse-device-site">${escape(row.method)}</small></th><td>${escape(row.channel)}</td>
            <td>${fieldResult(row.status)}</td><td>${fieldDuration(row)}</td>
            <td>${row.db_calls}${row.omitted ? ' + more' : ''}</td><td>${time(row.started_at)}</td><td>${fieldTrace(row)}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="pulse-empty">Waiting for Field Assist API traffic.</p>'}
      </section></div>`;
  }

  function serviceNowPage() {
    const ticket = data.ticket;
    const state = { 1: 'New', 2: 'In progress', 3: 'On hold', 6: 'Resolved', 7: 'Closed', 8: 'Cancelled' };
    const host = escape(data.instance) + '.service-now.com';
    const create = data.allowWrite && !ticket;
    return `<div class="page-intro pulse-network-intro"><div><h1>ServiceNow</h1>
      <p>Developer instance · Incident management through MCP</p></div>
      <a class="secondary-button" href="#applications">Field Assist ${icon('arrow-right', 14)}</a></div>
      <div class="pulse-grid"><div class="pulse-stack">
      <section class="panel pulse-panel sn-panel">
        <div class="pulse-section-intro"><div><h2>Field Assist test incident</h2>
        <p>One synthetic ticket per developer instance</p></div>${status(ticket ? 'delivered' : 'sandbox')}</div>
        <div class="pulse-finding"><strong>${ticket ? 'Linked ServiceNow incident' : 'Ticket preview'}</strong>
          <p>${escape(data.test.short_description)}</p><small>${escape(data.test.description)}</small></div>
        <dl class="pulse-facts">
          ${ticket ? field('Ticket number', ticket.number) + field('Status', state[ticket.state] ?? ticket.state) +
            field('Priority', 'P' + ticket.priority) + field('Receipt source', data.source === 'explorer' ? 'REST API Explorer' : 'Signal MCP') +
            field('Last recorded', time(data.verified)) : field('Impact and urgency', 'Low')}
          ${field('Correlation ID', data.test.correlation_id, 'mono')}
        </dl>
        ${ticket ? `<a class="primary-button" target="_blank" rel="noopener noreferrer"
          href="https://${host}/incident.do?sys_id=${escape(ticket.sys_id)}">Open ${escape(ticket.number)} ${icon('arrow-up-right', 14)}</a>` :
          '<p>Signal checks for a matching ticket before creating one. No visit text, customer details or logs are sent.</p>'}
      </section></div>
      <div class="pulse-stack"><section class="panel pulse-panel sn-panel">
        <div class="pulse-section-intro"><div><h2>Developer API</h2>
          <p><a href="https://${host}/" target="_blank" rel="noopener noreferrer">${host} ${icon('arrow-up-right', 13)}</a></p></div>
          ${data.checked ? status('connected') : status(data.allowWrite ? 'test mode' : 'read-only')}</div>
        ${data.source === 'explorer' ? '<p>This receipt came from the developer portal. Check status to read the live ticket through MCP.</p>' : ''}
        <form id="sn-test" method="post" autocomplete="off">
        ${data.savedAuth ? '<p>Using the configured server credential.</p>' : `
          <p>Use the instance credentials from <a href="https://developer.servicenow.com/dev.do" target="_blank" rel="noreferrer">Developer Portal</a> → Your instance.</p>
          <div class="pulse-login"><label>Instance username<input name="username" value="admin" autocomplete="off" spellcheck="false" maxlength="120" required></label>
          <label>Instance password<input type="password" name="password" autocomplete="off" maxlength="1024" required></label></div>
          <p>Signal uses the password for this request only.</p>`}
          <div class="pulse-evidence-actions">
          <button class="secondary-button" name="action" value="check" ${pending ? 'disabled' : ''}>Check status</button>
          ${create ? `<button class="primary-button" name="action" value="ensure" ${pending ? 'disabled' : ''}>Create test incident</button>` : ''}
          </div>
        </form>
        ${pending ? '<p role="status">Contacting ServiceNow…</p>' : ''}
        ${data.checked ? `<dl class="pulse-facts">${field('Last API check', time(data.checked))}${field('MCP tool', data.tool, 'mono')}</dl>` : ''}
      </section></div></div>`;
  }

  function applicationsPage() {
    const field = agentSource === 'field';
    return `<div class="page-intro pulse-network-intro"><div><h1>Applications</h1>
      <p>Service health and request traces</p></div><div class="pulse-evidence-actions">
      ${field && pulsePages.servicenow ? `<a href="#servicenow" class="secondary-button">ServiceNow ${icon('arrow-right', 14)}</a>` : ''}
      ${button('refresh', 'Refresh')}</div></div>
      ${internal ? '' : `<nav class="pulse-agent-sources" aria-label="Monitored application">
        <a href="#applications" ${field ? 'aria-current="page"' : ''}>Field Assist</a>
        <a href="#applications?source=checkout" ${field ? '' : 'aria-current="page"'}>Checkout demo</a></nav>`}
      ${field ? fieldAssistPage() : checkoutPage()}`;
  }

  function checkoutPage() {
    const app = data.application;
    if (!app) return '<p class="loading">Loading application health…</p>';
    const healthy = !app.samples.probe_fresh ? 'stale' : app.observed_percent >= app.target_percent ? 'healthy' : 'below target';
    const value = (metric, unit, decimals = 1) => metric == null ? '—' : `${metric.toFixed(decimals)}${unit}`;
    const deployments = app.deployments.filter((record) => environment === 'All environments' || record.environment === environment);
    return `<div class="pulse-stack"><section class="panel pulse-panel">
      <div class="pulse-section-intro"><div><h2>${escape(app.service.name)}</h2>
      <p>${escape(app.service.business_service)} · ${escape(app.service.owner)} · Local probes</p></div>${status(healthy)}</div>
      <dl class="pulse-facts">
        ${field('Criticality', app.service.criticality)}
        ${field('Requests per minute', value(app.requests_per_minute, ''))}
        ${field('Error rate', value(app.error_percent, '%'))}
        ${field('Latency p50', value(app.samples.p50_ms, ' ms'))}
        ${field('Latency p95', value(app.samples.p95_ms, ' ms'))}
        ${field('Peak checkout concurrency', value(app.samples.peak_saturation, '%'))}
        ${field('Observed SLO', value(app.observed_percent, '%', 2))}
        ${field('SLO target', value(app.target_percent, '%'))}
      </dl>
      <p>Last ${app.window_minutes} minutes · ${app.samples.requests} synthetic samples · Good requests return HTTP 2xx or 3xx within ${app.latency_limit_ms} ms.</p>
      ${app.samples.last_scheduled_at ? `<p>Last scheduled check ${time(app.samples.last_scheduled_at)}</p>` : '<p>Waiting for a scheduled check.</p>'}
      ${app.breach ? `<div class="pulse-finding"><strong>Recent threshold breach</strong>
        <p>${app.breach.http_status ? `HTTP ${app.breach.http_status}` : 'Checkout unavailable · no trace captured'}
          · ${value(app.breach.latency_ms, ' ms')} · ${time(app.breach.at)}</p>
        ${app.breach.trace_id ? button('application-trace', 'View linked trace') : ''}
        ${app.breach.scenario_id ? `<a class="secondary-button" href="${scenarioLink('incidents', app.breach.scenario_id)}">Open incident</a>` : ''}
      </div>` : ''}
      </section>
      <section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Deployments</h2>
       <p>Telemetry coverage for the registered checkout service</p></div>
       <label>Environment <select id="pulse-environment">${['All environments', 'Local', 'Pilot']
        .map((item) => `<option ${item === environment ? 'selected' : ''}>${item}</option>`).join('')}</select></label></div>
       <div class="table-wrap"><table><thead><tr><th scope="col">Environment</th><th scope="col">Coverage</th>
        <th scope="col">Runtime</th><th scope="col">Hosting</th><th scope="col">Telemetry</th></tr></thead>
       <tbody>${deployments.map((record) => `<tr><th scope="row">${escape(record.environment)}</th>
        <td>${status(record.status)}</td><td>${escape(record.runtime ?? '—')}</td>
        <td>${escape(record.hosting ?? '—')}</td><td>${escape(record.telemetry ?? 'Unavailable')}</td></tr>`).join('')}</tbody>
       </table></div></section>
       <section class="panel pulse-panel"><h2>Trace-derived dependencies</h2>
       <ul class="pulse-dependencies">${(app.trace_dependencies ?? []).map((edge) => `<li><strong>${escape(edge.source)}</strong>
       <span>${icon('arrow-right', 15)} ${escape(edge.target)} · ${escape(edge.status)} · Expires ${time(edge.expires_at)}</span>
       <button class="secondary-button" data-pulse-action="dependency-trace" data-trace-ref="${escape(edge.trace_id)}">View trace</button>
       </li>`).join('') || '<li>Waiting for trace evidence.</li>'}</ul>
       <h3>Instrumentation gaps</h3>
       <ul>${(app.visibility_gaps ?? []).map((gap) => `<li>${escape(gap.dependency)} · ${escape(gap.boundary)} · Missing ${escape(gap.missing)}</li>`).join('')}</ul>
       </section>${data.role === 'operator' && app.objective ? objectiveForm(app.objective) : ''}${identityPanel()}</div>`;
  }

  function objectiveForm(objective) {
    const controls = [
      ['window_minutes', 'SLO window (minutes)', 5, 60, 1], ['latency_limit_ms', 'Latency target (ms)', 50, 5000, 1],
      ['target_percent', 'Good request target (%)', 50, 100, 0.01],
      ['inference_ttl_minutes', 'Trace edge lifetime (minutes)', 1, 1440, 1],
      ['evidence_window_minutes', 'Correlation window (minutes)', 1, 60, 1],
    ];
    return `<section class="panel pulse-panel"><h2>Service objectives and evidence</h2>
      <form class="pulse-login" id="pulse-objective">
      ${controls.map(([name, label, min, max, step]) => `<label>${label} <input name="${name}" type="number" min="${min}"
        max="${max}" step="${step}" value="${escape(objective[name])}" required></label>`).join('')}
      <button class="secondary-button" ${pending ? 'disabled' : ''}>Save objectives</button></form></section>`;
  }

  function render() {
    if (!currentPage) return;
    const pages = {
      alerts: () => alertInbox({ data, selected: selectedCase, escape, status, identityPanel, button }),
      incidents: incidentPage, network: networkPage, applications: applicationsPage, agents: agentPage, knowledge: knowledgePage,
      servicenow: serviceNowPage, access: deviceAccessPage,
    };
    const focusRef = document.activeElement?.closest('[data-session-ref]')?.dataset.sessionRef;
    const sessions = new Map([...content.querySelectorAll('[data-session-ref]')].map((row) => [row.dataset.sessionRef, row.open]));
    const openCases = new Set([...content.querySelectorAll('[data-needle-result][open]')].map((row) => row.dataset.needleResult));
    content.setAttribute('aria-busy', String(pending && !data));
    content.innerHTML = `${notice ? `<p class="pulse-notice" role="status">${escape(notice)}</p>` : ''}
      ${data ? pages[currentPage]() : pending ? '<p class="loading">Loading Network Pulse…</p>' :
        `<div class="panel state-message"><h2>Network Pulse is unavailable</h2>${button('refresh', 'Try again')}</div>`}`;
    for (const row of content.querySelectorAll('[data-session-ref]')) {
      if (sessions.has(row.dataset.sessionRef)) row.open = sessions.get(row.dataset.sessionRef);
      if (focusRef === row.dataset.sessionRef) row.querySelector('summary')?.focus({ preventScroll: true });
    }
    for (const row of content.querySelectorAll('[data-needle-result]')) row.open = openCases.has(row.dataset.needleResult);
  }

  async function serviceNowRequest(input) {
    const version = ++viewRequest;
    pending = true;
    notice = '';
    render();
    try {
      const response = await fetch('/api/servicenow', {
        method: input ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(50000),
        headers: input ? { 'Content-Type': 'application/json' } : {},
        body: input ? JSON.stringify(input) : undefined,
      });
      const result = await response.json();
      if (version !== viewRequest) return;
      if (!response.ok) {
        if (data) data.checked = null;
        notice = result.detail;
        return;
      }
      data = result;
      notice = { absent: 'Connected. No matching test incident yet.', created: 'Test incident created and verified.',
        found: 'Verified the existing test incident. No new ticket was created.' }[result.action] ?? '';
    } catch {
      if (version !== viewRequest) return;
      if (data) data.checked = null;
      notice = 'ServiceNow status could not be confirmed. Check status before trying again.';
    } finally {
      if (version === viewRequest) {
        pending = false;
        render();
      }
    }
  }

  async function refresh({ quiet = false } = {}) {
    if (currentPage === 'servicenow') return serviceNowRequest();
    const version = ++viewRequest;
    const page = currentPage;
    if (!quiet) {
      pending = true;
      render();
    }
    try {
      const query = selectedScenario ? `?${new URLSearchParams({ scenario: selectedScenario })}` : '';
      const needleView = page === 'agents' && agentSource === 'needle';
      const fieldView = page === 'applications' && agentSource === 'field';
      const detailRoute = needleView || fieldView ? undefined : { network: 'network', applications: 'applications', agents: 'agent-monitor' }[page];
      const [next, details] = await Promise.all([
        api(page === 'alerts' ? 'reliability' + (selectedCase ? '?case=' + selectedCase : '')
          : page === 'access' ? 'device-access' : fieldView ? 'field-assist' + (selectedJourney ? '?journey=' + selectedJourney : '') : needleView ? 'field-assist/needle' : page === 'knowledge' ? 'knowledge' : `workspace${query}`),
        detailRoute ? api(detailRoute) : Promise.resolve(undefined),
      ]);
      if (page === 'network') next.network = details;
      if (page === 'applications' && !fieldView) next.application = details;
      if (page === 'agents' && !needleView) next.monitor = details;
      if (version !== viewRequest) return;
      // Preserve the form and focused controls during background polling.
      if (quiet) {
        const changed = JSON.stringify(next) !== JSON.stringify(data);
        if (!changed) {
          const age = needleView && content.querySelector('[data-mobile-age]');
          if (age) age.textContent = mobileActivity(next.calls);
          return;
        }
        if (!fieldView && page !== 'alerts' && content.contains(document.activeElement) && document.activeElement.matches('button, select, input, a, summary')
            && !document.activeElement.matches('[data-pulse-action="refresh"]')) return;
      }
      if (quiet && (!data || page === 'alerts')) notice = '';
      data = next;
    } catch (error) {
      if (version !== viewRequest) return;
      if (error.status === 401 && login) {
        diagnostic = undefined;
        login = undefined;
        return refresh();
      }
      notice = error.message;
      data = undefined;
    } finally {
      if (!quiet && version === viewRequest) {
        pending = false;
        render();
      }
    }
    if (quiet) render();
  }

  content.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.id === 'sn-test') {
      event.preventDefault();
      if (!pending && currentPage === 'servicenow') {
        const input = Object.fromEntries(new FormData(form, event.submitter));
        form.reset();
        await serviceNowRequest(input);
      }
      return;
    }
    const version = form.dataset.agentVersion;
    if (!version && !['watch-policy', 'pulse-login', 'pulse-maintenance', 'pulse-agent-draft', 'pulse-agent-register',
      'pulse-objective', 'pulse-knowledge-upload', 'pulse-needle-upload'].includes(form.id)) return;
    event.preventDefault();
    if (pending) return;
    const input = Object.fromEntries(new FormData(form, event.submitter));
    ++viewRequest;
    pending = true;
    notice = '';
    render();
    try {
      if (form.id === 'watch-policy') {
        await api('monitoring', { device: accessDevice, enabled: input.mode === 'start',
          failures: Number(input.failures), successes: Number(input.successes), critical: input.priority === 'Critical' });
        notice = input.mode === 'pause' ? 'Monitoring paused.' : 'Monitoring enabled. The first readings can take up to 30 seconds.';
      } else if (form.id === 'pulse-login') {
        diagnostic = undefined;
        login = await api('session', input, false);
      } else if (form.id === 'pulse-maintenance') {
        await api('maintenance', { ...input, minutes: Number(input.minutes), request_id: crypto.randomUUID() });
        notice = 'Maintenance window started.';
      } else if (form.id === 'pulse-agent-draft') {
        const { agent_id: agentId, ...details } = input;
        await api(`agents/${agentId}/versions`, details);
        notice = 'Agent version drafted.';
      } else if (form.id === 'pulse-agent-register') {
        await api('agents', { ...input, loop_limit: Number(input.loop_limit) });
        notice = 'Agent registered as a draft.';
      } else if (form.id === 'pulse-objective') {
        await api('applications/objective', Object.fromEntries(Object.entries(input).map(([name, value]) => [name, Number(value)])));
        notice = 'Service objectives updated.';
      } else if (form.id === 'pulse-knowledge-upload' || form.id === 'pulse-needle-upload') {
        const training = form.id === 'pulse-needle-upload';
        if (input.file.size > 256 * 1024) throw new Error('Choose a dataset file up to 256 KB.');
        let content;
        try {
          content = new TextDecoder('utf-8', { fatal: true }).decode(await input.file.arrayBuffer());
        } catch {
          throw new Error('Choose a readable UTF-8 CSV or JSONL file.');
        }
        await api(training ? 'knowledge/needle' : 'knowledge', { name: input.name, filename: input.file.name, content });
        notice = training ? 'Training examples uploaded.' : 'Dataset uploaded. Enable it when it is ready for agent runs.';
      } else if (version) {
        await api(`agents/${form.dataset.agentId}/versions/${version}/transition`, { ...input, expected_status: form.dataset.status });
        notice = 'Agent version updated.';
      }
    } catch (error) {
      notice = error.message;
    }
    await refresh();
  });

  content.addEventListener('change', (event) => {
    if (event.target.id === 'access-device' || event.target.id === 'access-command') {
      if (event.target.id === 'access-device') accessDevice = event.target.value;
      else selectedCheck = event.target.value;
      diagnostic = undefined;
      notice = '';
      render();
      return;
    }
    if (event.target.id === 'pulse-scenario') {
      selectedScenario = event.target.value;
      history.replaceState(null, '', scenarioLink(currentPage, selectedScenario));
      notice = '';
      refresh();
    }
    if (event.target.id === 'pulse-environment') {
      environment = event.target.value;
      render();
      content.querySelector('#pulse-environment')?.focus();
    }
    if (event.target.id === 'pulse-run-filter') {
      runFilter = event.target.value;
      render();
      content.querySelector('#pulse-run-filter')?.focus();
    }
  });

  content.addEventListener('click', async (event) => {
    const control = event.target.closest('[data-pulse-action]');
    const action = control?.dataset.pulseAction;
    if (!action || pending || !currentPage) return;
    if (action === 'copy-case') {
      const link = new URL('#alerts?case=' + control.dataset.case, location.href).href;
      try { await navigator.clipboard.writeText(link); notice = 'Case link copied.'; }
      catch { notice = link; }
      return render();
    }
    if (action === 'ack-case') {
      pending = true;
      ++viewRequest;
      try {
        await api('reliability/cases/' + control.dataset.case + '/acknowledge', {});
        notice = 'Acknowledged by local operator.';
      } catch (error) { notice = error.message; }
      pending = false;
      return refresh();
    }
    if (action === 'trace') return showTrace(data.scenario.trace_id, true);
    if (action === 'application-trace') return showTrace(data.application.breach.trace_id, true);
    if (action === 'dependency-trace') return showTrace(control.dataset.traceRef, true);
    notice = '';
    if (action === 'refresh') return refresh();
    if (action === 'signout') {
      diagnostic = undefined;
      login = undefined;
      return refresh();
    }
    if (action === 'clear-output') {
      diagnostic = undefined;
      return render();
    }
    if (currentPage === 'access' && ['discover', 'run-check'].includes(action)) {
      const version = ++viewRequest;
      const check = action === 'discover' ? 'discover' : selectedCheck;
      pending = true;
      diagnostic = undefined;
      notice = 'Checking ' + accessDevice + '…';
      render();
      try {
        const result = await api('device-access', { device: accessDevice, check });
        if (version !== viewRequest) return;
        if (check !== 'discover') diagnostic = { ...result, device: accessDevice };
        notice = check === 'discover' ? 'SNMPv3 discovery complete.' : 'Read-only check complete.';
      } catch (error) {
        if (version !== viewRequest) return;
        if (error.status === 401) login = undefined;
        notice = error.message;
      }
      return refresh();
    }
    const scenario = data.scenario;
    const forcePostcheck = content.querySelector('#pulse-fail-postcheck')?.checked ?? false;
    ++viewRequest;
    pending = true;
    render();
    try {
      if (action === 'start' || action === 'app-failure') {
        const result = await api('scenarios', { request_id: crypto.randomUUID(),
          kind: action === 'start' ? 'fixture' : 'independent application' });
        selectedScenario = result.id;
        history.replaceState(null, '', scenarioLink(currentPage, selectedScenario));
      } else if (action === 'request') {
        await api('remediations', { scenario_id: scenario.id, force_postcheck_failure: forcePostcheck });
      } else if (['acknowledge', 'investigate', 'resolve'].includes(action)) {
        await api(`incidents/${scenario.id}/${action}`, {});
      } else if (action === 'triage') {
        await api(`incidents/${scenario.id}/triage`, { request_id: crypto.randomUUID() });
      } else if (action === 'dataset-availability') {
        const enabled = control.dataset.datasetEnabled === 'true';
        await api(`knowledge/${control.dataset.datasetId}/availability`, { enabled });
        notice = enabled ? 'Dataset enabled for future runs.' : 'Dataset disabled.';
      } else if (action === 'needle-train') {
        await api(`knowledge/needle/${control.dataset.datasetId}/train`, {});
        notice = 'Needle training run queued.';
      } else {
        await api(`remediations/${scenario.job.id}/${action}`, { payload_hash: scenario.job.payload_hash });
      }
    } catch (error) {
      notice = error.message;
    }
    await refresh();
  });

  let lastBackgroundRefresh = 0;
  setInterval(() => {
    const scenario = data?.scenario;
    if (document.hidden || !currentPage || ['servicenow', 'access'].includes(currentPage) || pending || content.querySelector('.pulse-login :focus')) return;
    if (['alerts', 'network', 'applications', 'agents', 'knowledge'].includes(currentPage)) {
      if (Date.now() - lastBackgroundRefresh >= 5000) {
        lastBackgroundRefresh = Date.now();
        refresh({ quiet: true });
      }
    } else if (!scenario || scenario.source !== 'fixture' || !scenario.delivered_at || ['queued', 'executing'].includes(scenario.job?.status)) {
      refresh({ quiet: true });
    }
  }, 2000);

  return {
    show(page, route) {
      if (page !== 'access') diagnostic = undefined;
      if (!internal && (page === 'operations' || page === 'copilot')) {
        currentPage = undefined;
        ++viewRequest;
        pending = false;
        operations.show(page, route);
        return;
      }
      operations.leave();
      const scenario = route.get('scenario');
      const linkedScenario = /^[a-f0-9-]{36}$/i.test(scenario);
      const next = linkedScenario ? scenario : selectedScenario;
      let source;
      if (page === 'agents') source = !internal && (route.get('source') === 'triage' || linkedScenario) ? 'triage' : 'needle';
      if (page === 'applications') source = !internal && (route.get('source') === 'checkout' || linkedScenario) ? 'checkout' : 'field';
      const incident = page === 'alerts' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(route.get('case')) ? route.get('case') : null;
      const visit = source === 'field' && /^[0-9a-f]{32}$/.test(route.get('journey')) ? route.get('journey') : null;
      if (page === currentPage && next === selectedScenario && source === agentSource && incident === selectedCase && visit === selectedJourney) return;
      selectedCase = incident;
      selectedJourney = visit;
      if (page !== currentPage || source !== agentSource) data = undefined;
      selectedScenario = next;
      agentSource = source;
      currentPage = page;
      notice = '';
      refresh();
    },
    leave() {
      diagnostic = undefined;
      operations.leave();
      if (!currentPage) return;
      currentPage = undefined;
      ++viewRequest;
      pending = false;
    },
  };
}
