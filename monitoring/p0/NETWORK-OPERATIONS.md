# Network Pulse V2.1 compared with Signal

Reviewed on 17 December 2026. The supplied `thbs-network-pulse-main` directory is a source snapshot with a V2.1 release note and an older V1 implementation. It establishes which features the code contains. It does not establish who wrote each change or when it was deployed. The reference environment was not executed.

## Local implementation update, 18 December 2026

[Device monitoring and verification](LOCAL-STACK.md) covers the additional enrolled SNMPv3 appliance, configurable fault policies, saved polling incidents, mean recovery time, history, per-partition Kafka diagnostics, node measurements and standby. The original 20 SNMPv2c endpoints still share one ICMP address.

## What to try locally

### Follow a router failure through recovery

With the local stack and Signal running, open [router alarms](http://127.0.0.1:4173/#operations?tab=alarms&device=lab-router-01&minutes=10) and run `npm run monitoring:p0:router-drill` from the project root. The simulator withholds SNMP replies from `lab-router-01` and, one polling interval later, `lab-router-05`. This models a downstream effect on the shared lab host. No device is powered off.

1. Watch for a pending alarm after the first missed poll and a major incident after the second.
2. Open [Root cause](http://127.0.0.1:4173/#operations?tab=causes&minutes=10). Follow **Incident replay** for the group rooted at `lab-router-01` or use the link printed by the command. The replay reconstructs that moment from the recorded alarms and simulated neighbour readings. The link works for up to 31 days while the records are retained.
3. The script restores replies 55 seconds after it sees both incidents together. The first successful poll starts recovery and the second clears the alarm. The script verifies both incident timelines and the replies from `lab-router-06` as a control. Open **Poll evidence** for the observation IDs.

The simulator expires the fault after three minutes even if the command is interrupted. To restore replies immediately, run `docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml exec -T device-simulator python device_simulator.py drill-stop`. The drill creates local poll incidents and does not send external tickets.

### Explore network operations

1. Open [Network operations](http://127.0.0.1:4173/#operations) and select **10 minutes**. The collector polls 20 simulated devices every 15 seconds. The page refreshes every 10 seconds while visible. Pause it to hold a snapshot.
2. Select **north-aggregation-01** in [Performance](http://127.0.0.1:4173/#operations?tab=performance&device=north-aggregation-01). Compare SNMP replies with interface state. The interface changes every 27 seconds while the device normally continues answering SNMP. A missing measurement is shown as a gap. Traffic comes from successive counter readings.
3. Compare **Status changes** with **Events**. The first uses consecutive polls. The second shows trap and syslog messages and their arrival times. Filter on the device and select **Inspect**. Follow the alarm to the network incident and its existing operator workflow. CSV export covers filtered rows across pages.
4. Open [Topology](http://127.0.0.1:4173/#operations?tab=topology), select a node and inspect its device report. **Root cause** shows hypotheses for active faults. A quiet window can legitimately have no groups. The West firewall is independent of the North branch.
5. Ask [Network copilot](http://127.0.0.1:4173/#copilot) “Where is latency highest?” or “Which devices have the most traffic?” The local model selects a diagnostic check. Signal calculates and formats the supporting evidence. Try an exact device name to narrow the report. The report includes duration and model token usage.
6. In [Platform health](http://127.0.0.1:4173/#operations?tab=platform), compare the shared ICMP response, individual SNMP results and the last telemetry delivery. All addresses shown under device diagnostics are lab inventory values.

## Feature inventory

| Reference feature | Signal implementation | Scope |
| --- | --- | --- |
| Inventory-driven SNMP, ICMP and device history | Existing fixed SNMP inventory and durable collector, plus per-device SNMP timing, interface counter rates and a shared host echo | The simulator has one IP with 20 UDP ports. Only the common host gets ICMP probes. |
| Live overview and devices | Health ring, poll availability, traffic and latency trends, top talkers, event stream, search, site, type and state filters | Added under Network operations. The existing inventory still manages maintenance. |
| Performance reports | Inbound and outbound rates, average and p95 latency, per-device availability, fleet totals, minimum and maximum response times, CSV | Recorded polls are the denominator. A collector outage is missing coverage. Unmeasured historical latency stays blank. |
| Device status changes | Previous and current reachability and interface values, timestamp and search | Polls separated by more than 45 seconds are excluded from transition pairs. |
| Trap and syslog processing and Event Operations | Existing validation, deduplication and allowlisted messages. Added severity, device and source filters, details, pagination and CSV | The lab emits synthetic data only. Events and status changes show up to 10,000 rows each with a warning on truncation. |
| Alarm Operations | Active, pending, recovering and cleared states, occurrence counts, severity, lifecycle timestamps and links to evidence | Link alarms come from traps. Poll loss becomes confirmed on the second miss and clears on the second consecutive response. Critical severity applies to North fiber and aggregation. |
| Root cause analysis | Active upstream alarms can group affected devices through a discovered path within 120 seconds of confirmation. Paths and time differences are visible. | Uses fresh simulated CDP evidence up to seven minutes old. Supports upstream chains beyond the direct core-neighbour rule in V2.1. Findings require operator review. |
| Incidents | Search, status, details, timestamps and link to existing Signal incident actions | Poll incidents open and resolve automatically with confirmed faults unless suppressed by maintenance. Trap incidents retain the existing acknowledgement and resolution workflow. |
| Topology | Read simulated CDP cache entries through SNMP, show link state and device drill-down, zoom and CSV | The original simulator has one uplink per endpoint. Enrolled devices have a separate scheduled CDP and LLDP table. Hardware routing is opt-in. |
| Operator controls | Manual refresh, pause, 10-second updates, 10 or 30 minutes, 1, 6 or 24 hours, light and dark network views, wallboard with Escape to exit | Scoped to the local network workspace. |
| AI copilot | Local Qwen, evidence-based reports, time and token counts, previous result on error, timer, retry, dismiss, copy, TXT, Markdown and browser print to PDF | The local model selects a read-only check and can draft a summary of the evidence. Signal omits an unavailable or rejected summary and keeps the measured evidence. Reports use escaped text. One call at a time, 15-second cooldown per API process, up to 280 characters and 512 UTF-8 bytes per question. No public AI endpoint or model tools. |
| Platform visibility | API CPU, uptime, memory, filesystem, request rate, p95, 5xx, database size and sessions, collector, spool and export health | Local API process and container scope. Authenticated Prometheus text at `/metrics` on the operations API. Local readiness at `/ready`. |
| PostgreSQL, Kafka, Prometheus and exporters | Local Kafka topics for polls and events, manual consumer offsets, PostgreSQL deduplication and local telemetry delivery | [Platform health](http://127.0.0.1:4173/#operations?tab=platform) includes Kafka broker and lag, PostgreSQL, node and Signal metrics. Single local broker. |
| Bedrock Nova Lite, SSM and lab hosting | Local llama.cpp inference, local dashboard, same-origin question requests and viewer authentication at the API | No AWS resource changes, hosted inference or deployment. The restricted Field Assist pilot still excludes network and copilot endpoints. |
| V1 fallback and SSH device console | Signal [Device access](http://127.0.0.1:4173/#access) offers operator-only SSH checks with pinned keys and a fixed set of commands | Uses the existing dashboard. Eight pinned SSH checks. An independent read-only standby view runs on port 4181. No interactive shell or configuration changes. |
| Physical device monitoring | [Optional hardware profile](LOCAL-STACK.md) with SNMPv3 system identity, CDP, LLDP, per-device ICMP and selected interface polling | Explicit device list only. Tested against a local appliance simulator. Hardware routing is disabled by default. |
| ServiceNow and remediation | Signal retains its separate MCP connector and approval-controlled sandbox workflow | The V2.1 release explicitly defers ServiceNow, automatic tickets and automated remediation. No automatic external writes added. |

## Implementation references

The source comparison used `docs/releases/v2.1.0/RELEASE_NOTES.md`, `applications/network-pulse-v2/static/`, `api/routes/`, `config/fault-policy.yaml`, `processing/`, `topology/cdp.py`, `integrations/`, the legacy `applications/network-pulse-v1/api/app.py` and `platform/data-streaming/`. The middle paths are relative to `applications/network-pulse-v2/`.

Signal stores poll checkpoints and fault episodes in [migration 013](migrations/013_reachability.sql). The [reports](network_operations.py), [platform measurements](platform_health.py), [reachability policy](reachability.py) and [advisory logic](network_copilot.py) are served through [the local proxy](../p0-proxy.js). The [dashboard](../public/operations.js) uses the existing Signal shell.

SNMP round trips use `pulse.network.snmp.poll.latency` in microseconds. Local inference sends only operational metrics under `pulse.network.copilot.*` with service name `signal-network-copilot`. Questions and answers are excluded from telemetry. Model usage for the copilot is separate from Field Assist Needle 3 calls.

## Verification

Use the [local setup](README.md) and allow at least two minutes for complete poll pairs and trap cycles. Run from the repository root. The model test uses the shared cooldown, so leave 15 seconds after any manual request.

```sh
npm run monitoring:p0:verify-source
npm run monitoring:p0:network-check
npm run monitoring:p0:operations-check
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml exec -T api python -m unittest -v test_operations
npm run monitoring:servicenow:test
```

The Python alarm test writes temporary observations within one transaction and always rolls it back. The connector tests use mocked requests. These checks cover the local lab. Production identity, capacity, recovery, device interoperability and cloud costs require separate validation.
