export const pulsePages = {
  incidents: { title: 'Incidents', icon: 'alert' },
  network: { title: 'Network inventory', icon: 'layers' },
  applications: { title: 'Applications', icon: 'activity' },
  agents: { title: 'Agent registry', icon: 'shield' },
};

export function createPulseUI({ content, escape, icon, showTrace }) {
  let currentPage;
  let data;
  let selectedScenario;
  let environment = 'All environments';
  let login;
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
      signal: AbortSignal.timeout(10000), body: body && JSON.stringify(body) });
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
        scenario.has_probe && !scenario.http_status ? 'Waiting for checkout probe' : 'Sending telemetry to SigNoz';
      return status(state);
    }
    return button('trace', `View SigNoz trace ${icon('arrow-up-right', 14)}`);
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
      <h1>Incident <em>workspace.</em></h1><p class="hero-subtitle">Investigate a simulated network fault and follow a checkout transaction in SigNoz.</p></div>
      <div class="hero-badges"><span class="synthetic-badge"><i></i> Synthetic sandbox</span></div></section>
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
          <p>Sign in as Operator to replay the network alarms and generate the correlated SigNoz trace.</p></div>${identityPanel()}</div>`}`;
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
        ${field('Pending SigNoz batches', exports.pending)}
        ${field('Last exported to SigNoz', displayedTime(exports.last_exported_at))}
      </dl>
      ${collector.status === 'stale' ? '<p class="pulse-network-warning">The heartbeat is stale. Device readings show the last known state.</p>' : ''}
    </section>`;
  }

  function networkEvents(events) {
    return `<section class="panel table-panel pulse-card"><div class="panel-head"><div><h2>Received network events</h2>
      <p>SNMP traps and syslog from the simulator. Each accepted event is exported to SigNoz.</p></div></div>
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
        return `<tr><th scope="row"><span class="pulse-device-name">${escape(device.name)}</span>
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
      ${button('refresh', `Refresh ${icon('refresh', 15)}`)}</div>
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
    const total = (fieldName) => calls.length && calls.every((call) => call[fieldName] != null)
      ? calls.reduce((sum, call) => sum + Number(call[fieldName]), 0) : null;
    return `<dl class="pulse-facts">
      ${field('Model calls', calls.length)}${field('Input tokens', count(total('input_tokens')))}
      ${field('Output tokens', count(total('output_tokens')))}${field('Estimated model fees', cost(total('estimated_cost_usd')))}
      </dl>
      ${runs.map((run) => `<section class="pulse-finding"><div class="pulse-section-intro">
        <div><h3>${escape(run.name)}</h3><p>${run.parent_run_id ? 'Delegated run' : 'Parent run'} · v${escape(run.agent_version)}</p></div>
        ${status(run.status)}</div>
        ${runActivity(run)}
        ${run.model_calls.map((call) => `<dl class="pulse-facts">
          ${field('Model', call.model)}${field('Runtime', call.provider)}${field('Result', call.status)}
          ${field('Duration', `${Math.round(call.duration_ms)} ms`)}
          ${field('Input tokens', count(call.input_tokens))}${field('Output tokens', count(call.output_tokens))}
          ${field('Estimated model fees', cost(call.estimated_cost_usd))}${field('Pricing version', call.price_version ?? 'Unavailable')}
        </dl>`).join('')}
      </section>`).join('')}
      <p>Local model fees exclude hardware and electricity.</p>`;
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
    const scenario = data.scenario;
    const run = scenario?.agent_run;
    const model = run?.execution === 'model';
    const job = scenario?.agent_job;
    const runtimeAgents = new Map(data.agents.filter((record) => record.policy_version !== 'p0-read-only-v1')
      .map((record) => [record.agent_id, record.name]));
    return `<div class="page-intro"><h1>Agent registry</h1><p>Review approved tools and activity for the selected incident.</p></div>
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
      `<p>${job.last_error ? 'Retrying model telemetry export.' : 'Sending model spans and usage metrics to SigNoz.'}</p>` : ''}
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

  function applicationsPage() {
    const app = data.application;
    if (!app) return '<p class="loading">Loading application health…</p>';
    const healthy = !app.samples.probe_fresh ? 'stale' : app.observed_percent >= app.target_percent ? 'healthy' : 'below target';
    const value = (metric, unit, decimals = 1) => metric == null ? '—' : `${metric.toFixed(decimals)}${unit}`;
    const deployments = app.deployments.filter((record) => environment === 'All environments' || record.environment === environment);
    return `<div class="page-intro pulse-network-intro"><div><h1>Applications</h1>
      <p>Service health and deployment coverage</p></div>${button('refresh', 'Refresh')}</div>
      <div class="pulse-stack"><section class="panel pulse-panel">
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
        ${app.breach.trace_id ? button('application-trace', 'View evidence in SigNoz') : ''}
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
    const pages = { incidents: incidentPage, network: networkPage, applications: applicationsPage, agents: agentPage };
    content.setAttribute('aria-busy', String(pending && !data));
    content.innerHTML = `${notice ? `<p class="pulse-notice" role="status">${escape(notice)}</p>` : ''}
      ${data ? pages[currentPage]() : pending ? '<p class="loading">Loading Network Pulse…</p>' :
        `<div class="panel state-message"><h2>Network Pulse is unavailable</h2>${button('refresh', 'Try again')}</div>`}`;
  }

  async function refresh({ quiet = false } = {}) {
    const version = ++viewRequest;
    const page = currentPage;
    if (!quiet) {
      pending = true;
      render();
    }
    try {
      const query = selectedScenario ? `?${new URLSearchParams({ scenario: selectedScenario })}` : '';
      const [next, details] = await Promise.all([
        api(`workspace${query}`), page === 'network' || page === 'applications' ? api(page) : Promise.resolve(undefined),
      ]);
      if (page === 'network') next.network = details;
      if (page === 'applications') next.application = details;
      if (version !== viewRequest) return;
      // Preserve the form and focused controls during background polling.
      if (quiet) {
        const changed = JSON.stringify(next) !== JSON.stringify(data);
        if (!changed) return;
        if (content.contains(document.activeElement) && document.activeElement.matches('button, select, input')
            && !document.activeElement.matches('[data-pulse-action="refresh"]')) return;
      }
      if (quiet && !data) notice = '';
      data = next;
    } catch (error) {
      if (version !== viewRequest) return;
      if (error.status === 401 && login) {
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
    const version = form.dataset.agentVersion;
    if (!version && !['pulse-login', 'pulse-maintenance', 'pulse-agent-draft', 'pulse-agent-register', 'pulse-objective'].includes(form.id)) return;
    event.preventDefault();
    if (pending) return;
    const input = Object.fromEntries(new FormData(form, event.submitter));
    ++viewRequest;
    pending = true;
    notice = '';
    render();
    try {
      if (form.id === 'pulse-login') {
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
  });

  content.addEventListener('click', async (event) => {
    const control = event.target.closest('[data-pulse-action]');
    const action = control?.dataset.pulseAction;
    if (!action || pending || !currentPage) return;
    if (action === 'trace') return showTrace(data.scenario.trace_id, true);
    if (action === 'application-trace') return showTrace(data.application.breach.trace_id, true);
    if (action === 'dependency-trace') return showTrace(control.dataset.traceRef, true);
    notice = '';
    if (action === 'refresh') return refresh();
    if (action === 'signout') {
      login = undefined;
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
      } else {
        await api(`remediations/${scenario.job.id}/${action}`, { payload_hash: scenario.job.payload_hash });
      }
    } catch (error) {
      notice = error.message;
    }
    await refresh();
  });

  let lastNetworkRefresh = 0;
  setInterval(() => {
    const scenario = data?.scenario;
    if (document.hidden || !currentPage || pending || content.querySelector('.pulse-login :focus')) return;
    if (currentPage === 'network' || currentPage === 'applications') {
      if (Date.now() - lastNetworkRefresh >= 5000) {
        lastNetworkRefresh = Date.now();
        refresh({ quiet: true });
      }
    } else if (!scenario || scenario.source !== 'fixture' || !scenario.delivered_at || ['queued', 'executing'].includes(scenario.job?.status)) {
      refresh({ quiet: true });
    }
  }, 2000);

  return {
    show(page, scenario) {
      const next = /^[a-f0-9-]{36}$/i.test(scenario) ? scenario : selectedScenario;
      if (page === currentPage && next === selectedScenario) return;
      selectedScenario = next;
      currentPage = page;
      notice = '';
      refresh();
    },
    leave() {
      if (!currentPage) return;
      currentPage = undefined;
      ++viewRequest;
      pending = false;
    },
  };
}
