# Signal reliability checks for Field Assist

18 December 2026 · Local synthetic environment

## What passed

| Exercise | Observed result |
| --- | --- |
| Visit submission, before and after a service outage | In both runs a future confirmation timestamp produced HTTP 422. Signal opened one incident. A viewer received 403 on acknowledgement. The local operator acknowledged it. Correcting the timestamp produced HTTP 201 and replaying the same visit returned the identical receipt. Exactly one visit appeared on the supervisor list. |
| Verification | Signal kept the case in verification until an authenticated supervisor opened the matching visit and the API returned 200. The test compared the returned fields with the submitted values. The operational closure flag remained false. |
| Needle 3 | The pinned original model ran on macOS on fixed synthetic text. It returned completed at 86.11% confidence and passed at 81.20%. Signal labels these calls as local tests. This exercise bypassed the mobile UI. |
| Application outage | Stopping only the local Field Assist web server caused three failed probes. The second miss opened one visible alert. The operator acknowledged it in Signal. After restart the first success kept the incident open and the second verified recovery. Signal's own readiness remained healthy throughout the observed failure. |
| Delivery | The independent sandbox receiver contained one opening receipt and one recovery receipt per case, six distinct receipts in total. A separate isolated test dropped a receiver response and verified deduplication and delivery order on retry. |
| Observability | Each visit had six linked traces. The checks verified database child spans, correlated request logs, Needle results and confidence, and local duration and failure metrics. All five dashboard time ranges returned Field Assist data. |
| Regression | 26 API and database tests and three local device gateway checks passed. Browser checks covered search, incident history, trace reload, linked visits and desktop and mobile widths. A separate isolated database smoke test confirmed the internal pilot's route restrictions. |

## Local evidence

The following links use this machine's synthetic lab. Visit history covers 24 hours and traces depend on local retention. A fresh checkout creates its own records.

- [Application outage](http://127.0.0.1:4173/#alerts?case=9b34ccb6-9d68-43b3-a9d5-038fa58c533c) · The first failed check was at 19:30:28 IST. The opening alert arrived at 19:30:44. Recovery was confirmed at 19:31:28 on 18 December.
- [First visit incident](http://127.0.0.1:4173/#alerts?case=b7a68cef-373c-419a-87c6-07f942d26986) · [Post-restart incident](http://127.0.0.1:4173/#alerts?case=e0af5c47-e8d8-4701-9d98-b250d26059c7) · [Visit journey](http://127.0.0.1:4173/#applications?journey=9053f5e0d4d89c18fb228bc09ffa6b3d)
- [Needle outcome trace](http://127.0.0.1:4173/#applications?journey=9053f5e0d4d89c18fb228bc09ffa6b3d&trace=968c60e4bc89598ba0ca3f6ac820b872) · [Rejected submission](http://127.0.0.1:4173/#alerts?case=e0af5c47-e8d8-4701-9d98-b250d26059c7&trace=e5feb59fdbe94b0db4030578e99e7a54)

## Run locally

Follow the [local startup guide](README.md) with a seeded development instance of Field Assist. The Signal startup command enables the signed, loopback-only probe. Keep client forwarding and external alert delivery disabled. The visit script signs in with synthetic engineer and supervisor accounts and creates a new synthetic visit on each successful run.

```sh
npm run monitoring:phase1:recovery -- --needle
npm run monitoring:phase1:recovery-ui
```

The optional `--needle` flag uses the locally installed toolchain and pinned model. Omit it to test the HTTP workflow using fixed values. The browser checks use Playwright from the Field Assist checkout and installed Chrome. The original iOS test remains separate.

For the outage drill, run `npm run monitoring:phase1:availability` with both web apps healthy. Wait until the watcher reports readiness. Stop only the dedicated development Field Assist web process. Restart it with `npm run monitoring:field-assist` when the watcher reports acknowledgement. The watcher signs into Signal as the sandbox operator and checks for a single new availability incident. It never manages server processes. Restart the web app even if the test fails.

```sh
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml exec -T api python -m unittest test_reliability test_field_journeys test_fleet test_operations test_maintenance test_network_copilot
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml run --rm --no-deps -T device-gateway python -m unittest test_device_access
```

## How to interpret the results

- Local health checks run every 15 seconds. Two failed checks confirm an outage and two successful checks confirm recovery. The alert worker reports a missing probe after 50 seconds and overdue health exports after 90 seconds while the API is reachable. No user activity with fresh checks is idle. A combined probe cannot identify which dependency failed.
- A mobile extraction alone can be a draft or offline work. Signal waits for submission evidence. A failed submission opens a case, a successful retry starts verification and a later successful dashboard read confirms delivery. Signal stores the original failure trace and final read trace. It cannot see a device that never reports any events.
- The new inbox covers Field Assist and confirmed device polling incidents. The separate checkout simulation, manual link incidents and ServiceNow developer demonstration retain their own workflows. The new alerts always target the signed local sandbox receiver. No production paging, named identity, long-term retention, external destination, cloud deployment or autonomous changes were tested.
- The next milestone is a read-only investigator that correlates recent changes with failed journeys and shows evidence for competing causes. Test escalation to a named owner, agent quality and permissions before introducing any approved write actions.
