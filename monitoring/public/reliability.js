// The same case can be opened from the overview, an application or a handover link.
const labels = {
  poll: 'Device unreachable', availability: 'Field Assist unavailable',
  telemetry: 'Telemetry delayed', probe: 'Health check interrupted', visit: 'Visit delivery',
};
const steps = {
  poll: 'Check collector health and neighbouring devices before diagnosing the device.',
  availability: 'Check the API and database from a separate client. Two consecutive successful checks confirm recovery.',
  telemetry: 'Inspect the export queue and collector. A missing observation cannot prove an outage.',
  probe: 'Check the Signal health reporter and its connection to the operations API.',
  visit: 'Inspect the rejected request and check for an existing receipt before resubmission.',
};
const time = value => value ? new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' }) : 'No observation';
const active = c => !c.recovered_at;
const route = c => `#alerts?case=${encodeURIComponent(c.id)}`;
const label = c => (c.device || (c.journey && 'Visit ' + c.journey.slice(0, 8))
  || (c.kind === 'availability' && !active(c) ? 'Field Assist availability' : labels[c.kind]));
const failed = c => c.alerts.some(a => a.status === 'failed');
function next(c) {
  if (failed(c)) return 'Webhook delivery failed. Contact the owner manually and check the receiver.';
  if (c.verification) return c.verification;
  if (c.state === 'verifying') return 'Submission accepted. Open this visit in the supervisor dashboard to verify delivery.';
  if (c.kind === 'visit' && c.accepted_at) return 'Check supervisor access, then open the accepted visit again.';
  return steps[c.kind];
}

export function serviceStrip(r, escape, page) {
  if (!r) return '<div class="panel pulse-panel" role="status">Monitoring status unavailable. <a href="#alerts">Check alerts →</a></div>';
  const status = r.status;
  const idle = status === 'reachable' && r.telemetry === 'fresh' && r.requests === 0;
  const check = r.probe?.observed_at;
  const incident = r.cases.find(active) || r.cases.find(failed);
  const pending = r.cases.some(c => c.kind === 'availability' && active(c));
  const state = status === 'reachable' && pending ? 'Checking recovery' : idle ? 'Healthy · idle'
    : ({ reachable: 'Reachable', checking: 'Probe failed once', unreachable: 'Unreachable', unknown: 'Unknown' })[status];
  const service = status === 'unreachable' ? 'red' : status === 'reachable' && !pending ? 'green' : 'amber';
  return `<section class="panel service-strip" aria-label="Current Field Assist health">
    <div><small>Field Assist · live check</small><strong><i class="signal-dot ${service}"></i>${state}</strong>
      <small>${check ? 'Checked ' + time(check) : 'Awaiting first report'}</small></div>
    <div><small>Health telemetry</small><strong><i class="signal-dot ${r.telemetry === 'fresh' ? 'green' : 'amber'}"></i>${escape(r.telemetry[0].toUpperCase() + r.telemetry.slice(1))}</strong>
      <small>${time(r.last_export)}</small></div>
    <div><small>Last verified visit · 24h</small><strong>${r.last_verified ? new Date(r.last_verified).toLocaleTimeString() : 'None observed'}</strong>
      <small>${r.requests} API requests in 15 min</small></div>
    <div><small>${page === 'field' ? 'Field Assist' : 'Local'} incidents</small><strong>${r.active} active</strong>
      <small>${r.unacknowledged} awaiting acknowledgement</small></div>
    ${page !== 'alerts' ? `<a href="#alerts" class="secondary-button">View alerts →</a>` : ''}
    ${incident && page !== 'alerts' ? `<a class="signal-warning" href="${route(incident)}"><b>${escape(label(incident))}</b>
      <span>${escape(failed(incident) ? next(incident) : incident.reason)} · ${escape(incident.owner)}</span><b>Investigate →</b></a>` : ''}
  </section>`;
}

export function alertInbox({ data, selected, escape, status, identityPanel, button }) {
  const r = data.reliability;
  const c = selected ? r.cases.find(item => item.id === selected) : r.cases[0];
  const row = item => `<a class="case-item" href="${route(item)}" ${item === c ? 'aria-current="true"' : ''}>
    <span><b>${escape(label(item))}</b>${status(failed(item) ? 'failed' : item.state)}</span>
    <small>${escape(item.reason)}</small><small>${time(item.opened_at)}</small></a>`;
  const group = (title, rows) => rows.length ? `<h3>${title}</h3>${rows.map(row).join('')}` : '';
  const point = (at, name, detail, trace) => at ? `<li><time>${time(at)}</time><strong>${escape(name)}</strong>
    <p>${escape(detail)}</p>${trace ? `<button class="secondary-button" data-pulse-action="dependency-trace"
    data-trace-ref="${escape(trace)}">View trace ↗</button>` : ''}</li>` : '';
  function detail() {
    if (!c) return `<section class="panel pulse-panel">${selected ? 'The requested incident was not found.' : 'No recorded incidents yet.'}</section>`;
    const needsAck = active(c) && !c.acknowledged_at;
    const action = needsAck && data.role === 'operator'
      ? `<button class="primary-button" data-pulse-action="ack-case" data-case="${c.id}">Acknowledge</button>` : '';
    const evidence = c.device ? `#operations?tab=incidents&amp;minutes=60&amp;device=${encodeURIComponent(c.device)}`
      : c.journey ? `#applications?journey=${c.journey}` : '#applications';
    const events = [
      [c.opened_at, 'Detected', c.reason, c.first_trace],
      [c.acknowledged_at, 'Acknowledged', 'Local ' + c.acknowledged_by],
      [c.accepted_at, 'Submission accepted', 'The API accepted the visit for supervisor review.'],
      [c.recovered_at, 'Recovery verified', c.verification, c.final_trace],
      ...c.alerts.map(a => [a.delivered_at, a.phase === 'opened' ? 'Opening alert delivered' : 'Recovery alert delivered',
        `Signed local webhook · ${a.attempts} attempt${a.attempts === 1 ? '' : 's'}`]),
    ].filter(item => item[0]).sort((a,b) => Date.parse(a[0]) - Date.parse(b[0]));
    return `<article class="panel pulse-panel case-detail"><div class="pulse-section-intro"><div>
      <h2>${escape(label(c))}</h2><p>${escape(c.owner)} · Incident ${c.id.slice(0,8)}</p></div>${status(c.state)}</div>
      <div class="case-next ${failed(c) ? 'danger' : ''}"><strong>${failed(c) ? 'Delivery needs attention' : active(c) ? 'Next action' : 'Outcome'}</strong>
      <p>${escape(next(c))}</p></div>
      <div class="pulse-evidence-actions">${action}<a class="secondary-button" href="${evidence}">${c.device ? 'Network evidence' : c.journey ? 'Visit journey' : 'Application health'} →</a>
      <button class="secondary-button" data-pulse-action="copy-case" data-case="${c.id}">Copy case link</button></div>
      ${c.alerts.filter(a => !a.delivered_at).map(a => `<p class="signal-warning">${escape(a.phase)} alert · ${escape(a.status)} · ${a.attempts} attempts · ${escape(a.error || 'Local delivery pending')}</p>`).join('')}
      <h3>Incident timeline</h3><ol class="case-events">${events.map(pointArgs => point(...pointArgs)).join('')}</ol>
      ${needsAck && !action ? '<p>Sign in below as an operator to acknowledge this incident.</p>' : ''}</article>`;
  }
  return `<div class="page-intro pulse-network-intro"><div><h1>Alerts</h1>
    <p>Field Assist and device availability · Local sandbox</p></div>${button('refresh','Refresh')}</div>
    <div class="pulse-stack">${serviceStrip(r, escape, 'alerts')}
    <div class="inbox-grid"><nav aria-label="Incident history" class="panel pulse-panel case-list">
      ${group('Active',r.cases.filter(active)) || '<p>No active incidents</p>'}
      ${group('Recovered',r.cases.filter(item => !active(item)))}
      ${r.cases.length >= 50 ? '<p>Showing 50 incidents. Active cases appear first.</p>' : ''}
    </nav><div class="pulse-stack">${detail()}${identityPanel()}</div></div></div>`;
}
