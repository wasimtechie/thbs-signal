# Network Pulse P0 local sign-off

The scope is one local sandbox tenant, a 20-device simulator, synthetic applications, private model inference, and the independently running local SigNoz stack. The development requirements define the acceptance cases. The BT High-Level Design defines the architecture for later deployment.

## Results on 10 December 2026

| Gate | Result |
| --- | --- |
| Incident fixture suite | 5 passed |
| Live network suite | 4 passed |
| Live application, model, alerts and recovery suite | 10 passed |
| Additional P0 acceptance suite | 9 passed |
| Clean source export | `npm ci` and the source checks passed |

The alarm-storm test processed 121 unique observations, 100 frame replays, two clears, and a concurrent health read in 1.93 seconds. The restart drill recorded one sandbox receipt across two delivery attempts. The backup drill restored a 1,161,465-byte operational PostgreSQL archive with all seven migrations. The timed restore and fresh seed verification took 4.31 seconds on the local machine. These are sandbox measurements.

Signal displayed inferred dependencies, the order-policy instrumentation gap, and the linked SQL span from SigNoz. The independent catalogue incident from this run is available for inspection. [Open the sign-off incident](http://127.0.0.1:4173/#incidents?scenario=cd589b3d-ebdb-4f2a-bc9a-a8c5c1bdc9db)

## Reproduce the sign-off

Run `npm run monitoring:p0:signoff` from the repository root with the local sandbox running and the alert dispatcher set to the sandbox receiver. Run `npm run monitoring:p0:verify-source` after a clean `npm ci` to validate the source baseline. The test runner names each acceptance case and reports the measurements for the bounded alarm storm and restore.

| Area | Local verification |
| --- | --- |
| NET-01–03 and AT-01/02 | Seed the inventory twice. Poll 20 devices, read SNMP gauges, traps and syslog back from SigNoz, then check a 100-trap storm, 100 replayed frames, a stale collector, and durable spool reopen. An out-of-order clear leaves the fault open. |
| APP-01/02/04 and AT-03 | Confirm the local and planned pilot deployments share one service ID. Check measured checkout spans, the linked log, adjustable SLO thresholds, trace-derived edges with expiry, and the order-policy instrumentation gap. An independent catalogue failure has its own trace and incident. |
| AGT-01–03 and AT-05/06 | Register, approve and suspend a telemetry identity. Verify a real local model and delegated run, token counts, a nonzero fixed-rate cost case, unknown usage, an unknown identity, a single repeat-action alert, and denial of the protected delegation after suspension. |
| COR-01/02 and AT-07 | Verify that only the known network path links the North event to checkout, and that the independent catalogue and West firewall stay separate. Exercise new, acknowledged, investigating, recovered and resolved transitions. |
| REM-01/03 and AT-08/09 | Reject wrong roles, payloads, targets and expired approvals. Verify cancellation, rollback and escalation. Kill the controlled worker after the separate sandbox service commits its receipt, then verify reconciliation on restart with one stored receipt. |
| Integration and AT-11 | Exercise signed webhook delivery and deduplication across a sandbox receiver outage. Check forged tenant headers, cross-tenant scenario access, tenant-rescoping on ingest, and synthetic secrets stripped from observed agent and syslog data. |
| Local resilience and AT-12 | Exercise the bounded mixed-signal drill and a real collector outage. Restore a PostgreSQL dump into a temporary database and seed another clean database twice. The test restores each stopped component. |

## Operating and security boundaries

- The checkout incident uses approved inventory evidence and a configurable event window. Trace-derived links have an expiry and do not establish a physical network cause. The independent catalogue probe is a deliberately separate fault.
- The server selects the sandbox tenant. Unknown and inactive identities remain visible as normalized evidence. The local version policy controls built-in calls. Registered telemetry producers receive no protected tool scopes.
- The collector stores allowlisted simulator messages. The OTLP identity adapter retains only validated identifiers and bounded action labels. Credentials, raw agent prompts, and arbitrary span attributes are excluded from those records. Other telemetry sources require their own redaction before use in the pilot.
- The local worker uses an exact approved scope and a separate sandbox receipt identity. Recovery can be cancelled before the effect starts. In-flight recovery retries the same receipt ID and escalates uncertainty after bounded attempts.
- The webhook receipt, temporary restore, outage drills, and measured traffic use the local environment. Signal and the separate SigNoz application remain available while individual lab components are exercised.

## BT pilot gates

P1 retains the agreed real device and application adapters, BT identity and authorised access, ServiceNow sandbox ticket reconciliation, an approved external alert endpoint, and the wider security and performance tests. The local restore evidence covers the operational PostgreSQL database. SigNoz backup, retention, tenant isolation at deployment scale, enterprise failover, and production load targets require the appropriate pilot or enterprise environment.
