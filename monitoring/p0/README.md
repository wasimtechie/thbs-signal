# Network Pulse P0 incident demo

Signal shows incidents opened from the local SNMP collector, measured checkout and triage activity, and approval-controlled sandbox recovery. FastAPI and PostgreSQL own operational state. The worker sends traces, logs, and metrics to the local SigNoz instance from durable outboxes.

## Run locally

Start the existing [local SigNoz stack](../local/README.md) first. Its Docker project must provide the `bt-signal-network` network and `bt-signal-ingester` collector alias. Use the existing Node.js 22+ runtime and Docker Compose.

```sh
npm run monitoring:p0:init
npm run monitoring:p0:model-init
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml up --build -d --wait
npm run monitoring:p0
```

The local dashboard is available at [Signal](http://127.0.0.1:4173/#incidents). Running the init command again adds missing credentials while preserving the existing local configuration. The operations API and UI bind to loopback. The checkout services, PostgreSQL, and protocol listeners have no host ports. The existing synthetic stream can continue separately with `npm run monitoring:stream`. [FastAPI OpenAPI schema](http://127.0.0.1:4180/openapi.json)

## Walk through the scenario

1. Open **Network inventory** and use **Open incident** on the North aggregation switch. The incident preserves the original SNMP event ID, time, and verified lab dependency path to checkout. The West firewall opens its own incident. Repeated link transitions update the existing incident until an operator resolves it.
2. Choose **View SigNoz trace**. A real request goes from the private edge to checkout over HTTP with W3C trace context. Checkout queries PostgreSQL, adds 350 ms of simulated latency, and returns HTTP 503 for the captured fault. SigNoz receives the measured spans, linked log and probe metrics. In **Agent registry**, inspect the two model calls, delegated run, read-only evidence tool, token counts and pricing version. **Alert delivery** on the incident shows the receiver acknowledgement and attempt count.
3. Open **Applications** for the local and planned pilot deployments. The worker probes checkout every 15 seconds. Signal counts unavailable requests as failures and marks the probe stale after 45 seconds without a scheduled sample. It calculates request and error rates, p50/p95, observed checkout concurrency, and a 15-minute SLO from the samples. The demo target is 99.9% of samples returning HTTP 2xx or 3xx within 250 ms. A threshold breach links to its trace when one was captured.
4. Sign in as **Operator** using the generated `PULSE_OPERATOR_PASSWORD` and request checkout fallback. Sign in as **Approver** with `PULSE_APPROVER_PASSWORD` to approve the exact scope. Return to **Operator** to queue it. The worker verifies the order against the proposed fallback in the same transaction. A forced postcheck failure rolls back the change. The link alarm follows collector evidence. After a matching link-up, an operator can resolve the incident.
5. Use **Run fixture replay** to demonstrate the original circuit restore, parent and child alarms, and 100 downstream events with deduplicated replay. The replay has its own synthetic model and tool records.

The Signal viewer opens automatically. Demo role tokens live in the tab’s memory. The init script stores generated demo credentials in `.env.network-pulse`, which is excluded from version control.

Operators can change the checkout SLO, trace evidence lifetime, and network correlation window in **Applications**. The topology lists inferred trace edges and when they expire. The order policy sandbox is a real HTTP dependency that returns a response without emitting its own spans or logs. In **Incidents**, **Run independent application fault** generates a separate catalogue trace. Use **Acknowledge** and **Start investigation** to advance new incidents. An approved sandbox recovery records a durable receipt before updating checkout. An operator can cancel before execution or escalate a rolled-back job for review.

## Model runtime and usage

The model-init command downloads the 491 MB Qwen2.5 0.5B Instruct GGUF weights from their publisher at a pinned revision and verifies their SHA-256 checksum. The llama.cpp server uses a pinned container and runs on a private Docker network with no host port or outbound network route. Signal queues the model job after collecting checkout evidence. Operators can select **Run model triage** on an earlier incident with a completed checkout probe. [Model card and license](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF) · [llama.cpp server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

The circuit triage agent asks the model to classify priority. The registered network evidence reviewer runs one allowlisted read-only tool and asks the model to assess the result. The service checks both active versions before executing, and the decision schema accepts only fixed classifications. The prompt contains HTTP status and boolean evidence, with no device names, raw logs, IDs, or credentials. Only the bounded advisory result is retained. Recovery uses the separate approval workflow.

The run IDs, parent and session IDs, model request counts, measured duration, and the server-reported input and output tokens are persisted in PostgreSQL. Model and tool spans join the original checkout trace. `pulse.agent.model.*` contains per-call metrics in local SigNoz. The `agent_model_prices` table holds USD rates per million input and output tokens. The `local-v1` rate estimates $0 in model fees for local inference. It excludes infrastructure costs. For an internal chargeback rate, an administrator can add a versioned row for the same model and set `PULSE_MODEL_PRICE_VERSION` before restarting the agent worker. Each call snapshots the pricing version and computed amount. Unknown token usage or pricing appears as unavailable. Explicit reruns create a separate run on the same checkout trace.

Register additional telemetry producers in **Agent registry**. They require operator submission and separate approval. They can report observations with authenticated OTLP JSON to `/api/v1/internal/agents/v1/traces`. That endpoint stores normalized agent, version, action and correlation IDs, and discards arbitrary attributes and span names. Unknown or suspended identities are flagged. Distinct repeated tool observations for an active run can produce one alert per action. Registered telemetry producers have no platform tool scopes. The two local runtime agents retain their approved read-only tool scopes.

## Webhook alert delivery

For an incident probe that breaches the checkout threshold, Signal queues one `checkout.degraded` notification. An approved fallback that passes its postcheck queues `checkout.recovered`. Deliveries are durable and retried after timeouts, HTTP 408, HTTP 429, or HTTP 5xx, up to five attempts. The default endpoint is an independent sandbox receiver with a persistent idempotency ledger. Signal and SigNoz store the delivery outcome.

To use a destination outside the sandbox, set `PULSE_ALERT_WEBHOOK_URL` to its approved HTTPS endpoint in `.env.network-pulse` and restart the checkout and alert workers through Compose. The receiver should respond with HTTP 2xx only after accepting the event. It must deduplicate the `Idempotency-Key` for at-least-once delivery. Each JSON body carries only the event and incident IDs, environment, service name, severity, event type, timestamp and a fixed summary. Checkout and model telemetry stays in local SigNoz. Requests include `X-Signal-Timestamp` and `X-Signal-Signature`, which is `sha256=` plus the HMAC-SHA256 of the timestamp, a period, and the raw request body using `PULSE_ALERT_SIGNING_KEY`. Verify the signature and timestamp before accepting an event. Pending alerts keep their original destination binding. A receiver URL change will fail those deliveries and applies to future events.

## Network collection

The collector polls 20 fixed SNMP endpoints every 15 seconds and sends a heartbeat every five seconds. A successful poll reports reachability, interface state, uptime, raw octet counters, and input errors. The North aggregation link changes state every 27 seconds and the West firewall changes independently every other cycle. Each transition sends the same trap twice and a separate RFC 5424 UDP syslog message. Operators can start a bounded per-device maintenance window in the inventory. The collector still retains observations and updates alarm status during maintenance. New incident creation resumes on the next accepted link-down after the window. [Network inventory](http://127.0.0.1:4173/#network)

The simulator and collector share an internal Docker network with no published protocol ports. The lab uses SNMPv2c with a generated community for polling and traps. SNMPv3 and external device adapters remain separate integration work. The collector checks the simulator address, protocol and fixture device identity before accepting notifications.

The collector writes accepted observations to a named-volume SQLite spool before posting them to the P0 API. PostgreSQL deduplicates event IDs, retains original observation time, updates link alarm state, and durably queues the SigNoz export. If the API is unavailable, the collector retries from the spool. Signal displays buffered and dropped counts alongside the last successful export. UDP delivery before the collector receives a frame is best effort.

A 20-second heartbeat timeout marks the collector and device telemetry stale. An isolated unsuccessful poll can mark a device unreachable while the collector is online. A reachable device can still have a down interface.

In SigNoz, filter network logs by `service.name = 'pulse-network-collector'`. Metrics use `pulse.network.snmp.*` for SNMP and `pulse.checkout.probe.*` for the instrumented checkout. Network logs carry `network.source`, `device.name`, and `event.id`. [Local SigNoz](http://127.0.0.1:8080/)

## Sign-off coverage

The [sign-off record](SIGNOFF.md) maps requirements to test evidence and lists the BT pilot dependencies. The sandbox uses fixtures for network inventory, local webhook delivery, and the independent recovery receipt. ServiceNow, real device and legacy application adapters, BT identity, and production scale validation follow in the pilot.

The local Node.js server uses an allowlisted same-origin proxy. The fixed tenant is selected server-side. The lab uses generated application, webhook signing, and collector credentials. Suspending an active runtime version blocks that agent’s future calls. OTLP retries reuse the stored payload and its IDs. Network transitions and incident writes commit before the worker runs checkout and queues model activity.

## Verify and stop

With the stack running, run `npm run monitoring:p0:network-check` to verify all 20 SNMP poll responses, counter changes, trap deduplication and clears, and SigNoz metric and log readback. Timing covers at least one simulator link cycle and one SigNoz metric bucket. Stop and restart only `network-collector` to exercise the stale heartbeat state. Stopping and starting `api` while the collector stays online exercises spool replay.

Run `npm run monitoring:p0:check` for the incident workflow. The checks create isolated scenario records in the local database and verify inventory and replay, real SigNoz trace/log readback, rejected actions, successful recovery, and forced rollback. Check the scenario selector for prior runs.

Run `npm run monitoring:p0:live-check` with the sandbox webhook for real simulator receipts, parent and delegated model traces, token usage, versioned fees, webhook retry and duplicate detection, scoped recovery, and tenant checks. The suite briefly stops the alert receiver, checkout edge, and recovery worker in sequence and restores them. It creates acceptance records and a one-minute maintenance window for a lab router.

Run `npm run monitoring:p0:signoff` for the standard suites and the additional acceptance cases. The full run uses the existing local instance and sandbox receiver. It stops and restores selected lab components to exercise outage handling, creates disposable test databases for backup/restore, and keeps the Signal frontend and the separate SigNoz stack up. Run `npm run monitoring:p0:verify-source` from a clean checkout for the source gate.

To stop the new local containers and keep the demo data, run:

```sh
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml stop
```

Stop Signal with Ctrl+C in its terminal. The independent SigNoz stack follows its existing local runbook.
