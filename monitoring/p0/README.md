# Network Pulse P0 incident demo

Signal shows incidents opened from the local SNMP collector, measured checkout and triage activity, and approval-controlled sandbox recovery. FastAPI and PostgreSQL own operational state. The worker sends traces, logs, and metrics to the local SigNoz instance from durable outboxes.

## Run locally

The [local streaming and device guide](LOCAL-STACK.md) covers Kafka, Prometheus, SNMPv3 discovery and read-only SSH. The default profile uses the isolated simulator and keeps hardware access disabled.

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
2. Choose **View trace**. A real request goes from the private edge to checkout over HTTP with W3C trace context. Checkout queries PostgreSQL, adds 350 ms of simulated latency, and returns HTTP 503 for the captured fault. The local telemetry backend receives the measured spans, linked log and probe metrics. In **Agent monitoring → Network Pulse demo**, expand the triage run to inspect its two model calls, delegated run, read-only evidence tool, token counts and pricing version. **Alert delivery** on the incident shows the receiver acknowledgement and attempt count.
3. Open **Applications** for the local and planned pilot deployments. The worker probes checkout every 15 seconds. Signal counts unavailable requests as failures and marks the probe stale after 45 seconds without a scheduled sample. It calculates request and error rates, p50/p95, observed checkout concurrency, and a 15-minute SLO from the samples. The demo target is 99.9% of samples returning HTTP 2xx or 3xx within 250 ms. A threshold breach links to its trace when one was captured.
4. Sign in as **Operator** using the generated `PULSE_OPERATOR_PASSWORD` and request checkout fallback. Sign in as **Approver** with `PULSE_APPROVER_PASSWORD` to approve the exact scope. Return to **Operator** to queue it. The worker verifies the order against the proposed fallback in the same transaction. A forced postcheck failure rolls back the change. The link alarm follows collector evidence. After a matching link-up, an operator can resolve the incident.
5. Use **Run fixture replay** to demonstrate the original circuit restore, parent and child alarms, and 100 downstream events with deduplicated replay. The replay has its own synthetic model and tool records.

The Signal viewer opens automatically. Demo role tokens live in the tab’s memory. The init script stores generated demo credentials in `.env.network-pulse`, which is excluded from version control.

Operators can change the checkout SLO, trace evidence lifetime, and network correlation window in **Applications**. The topology lists inferred trace edges and when they expire. The order policy sandbox is a real HTTP dependency that returns a response without emitting its own spans or logs. In **Incidents**, **Run independent application fault** generates a separate catalogue trace. Use **Acknowledge** and **Start investigation** to advance new incidents. An approved sandbox recovery records a durable receipt before updating checkout. An operator can cancel before execution or escalate a rolled-back job for review.

## Model runtime and usage

The model-init command downloads the 491 MB Qwen2.5 0.5B Instruct GGUF weights from their publisher at a pinned revision and verifies their SHA-256 checksum. The llama.cpp server uses a pinned container and runs on a private Docker network with no host port or outbound network route. Signal queues the model job after collecting checkout evidence. Operators can select **Run model triage** on an earlier incident with a completed checkout probe. [Model card and license](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF) · [llama.cpp server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

The circuit triage agent asks the model to classify priority. The registered network evidence reviewer runs one allowlisted read-only tool and asks the model to assess the result. The service checks both active versions before executing, and the decision schema accepts only fixed classifications. The prompt uses HTTP status and boolean evidence. The reviewer can also consult an enabled Knowledge Base dataset. Signal records the advisory result and the reference title when available. Recovery uses the separate approval workflow.

The run IDs, parent and session IDs, model request counts, measured duration, and the server-reported input and output tokens are persisted in PostgreSQL. Model and tool spans join the original checkout trace. `pulse.agent.model.*` contains per-call metrics in local SigNoz. The `agent_model_prices` table holds USD rates per million input and output tokens. The `local-v1` rate estimates $0 in model fees for local inference. It excludes infrastructure costs. For an internal chargeback rate, an administrator can add a versioned row for the same model and set `PULSE_MODEL_PRICE_VERSION` before restarting the agent worker. Each call snapshots the pricing version and computed amount. Unknown token usage or pricing appears as unavailable. Explicit reruns create a separate run on the same checkout trace.

Register additional telemetry producers in the **Agent registry** section of **Agent monitoring → Network Pulse demo**. They require operator submission and separate approval. They can report observations with authenticated OTLP JSON to `/api/v1/internal/agents/v1/traces`. That endpoint stores normalized agent, version, action and correlation IDs, and discards arbitrary attributes and span names. Unknown or suspended identities are flagged. Distinct repeated tool observations for an active run can produce one alert per action. Registered telemetry producers have no platform tool scopes. The two local runtime agents retain their approved read-only tool scopes.

### Agent monitoring and Knowledge Base

**Agent monitoring** opens on Field Assist Needle 3. It shows live mobile calls and the comparisons run by the local training worker. Select **Network Pulse demo** to see the latest 25 triage sessions across incidents and the latest 30 normalized workload observations. Expand a triage session to inspect the delegated run, tool outcomes, latency, tokens, and estimated model fees. **View trace** opens the linked spans for the selected run.

### Live Field Assist mobile calls

Generate a local build configuration with `node --env-file=.env.network-pulse monitoring/p0/field-assist-build-config.js`. Add the printed file with `--dart-define-from-file` when building or running Field Assist alongside its normal app configuration. The generated file is gitignored and contains a scoped ingestion token. The endpoint is Mac loopback on the iOS simulator. For an Android device connected over USB, use `adb reverse tcp:4180 tcp:4180` with the same configuration.

With the simulator booted, run `flutter test --no-uninstall -d <simulator-id> --dart-define-from-file=<telemetry-config> integration_test/needle_monitoring_test.dart` from Field Assist’s `apps/mobile` directory. The test runs the bundled native Needle model on a synthetic visit summary and waits for Signal to accept both calls. The calls appear in **Agent monitoring → Field Assist Needle 3 → Live mobile calls**. Use **View trace** after export finishes.

Field Assist sends the call category, platform, latency, outcome, and proposal count and confidence when available. The mobile app continues offline when the local receiver is unreachable. The app’s monitoring is opt-in at build time.

For local debugging, add `--capture-details` to the build configuration generator and rebuild the simulator app. This enables Signal’s trace view to show the text passed to the extractor and the tool names and arguments returned by Needle. Capture works over loopback and stores the bounded input and output in the local operations database. The telemetry exporter sends call metadata only. Use synthetic inputs for local demos. Call traces recorded before enabling capture can still show confidence when it was reported.

Sign in as Operator to upload a UTF-8 CSV or JSONL dataset in **Knowledge Base**. Each entry requires a `title` (up to 120 characters) and `content` (up to 4,000 characters). Each file can contain up to 500 entries and 256 KB. For CSV use a `title,content` header. For JSONL use one object per line, for example:

```json
{"title":"Checkout HTTP 503","content":"Check the checkout health probe and recent SNMP link events."}
```

Enable the dataset when it is ready for triage. The reviewer searches enabled entries using checkout, HTTP status, latency, and verified dependency evidence. It sends one short matching excerpt to the local model as reference context during inference. This is retrieval-augmented generation. Fine-tuning model weights would use a separate training workflow. The reviewer still bases its fixed assessment on verified evidence. Dataset entries stay in local PostgreSQL, and the retrieval span sent to SigNoz contains only a match count.

### Field Assist Needle 3 training

**Knowledge Base → Field Assist Needle 3** accepts UTF-8 JSONL files with up to 200 examples. Each row has a `split` (`train` or `test`), `field` (`outcome` or `test_result`), `transcript`, and `expected` label. Use `null` for examples where Needle should make no call. **Download example JSONL** includes synthetic visit clauses and the supported labels. Keep test clauses separate from the training examples.

As Operator, upload the dataset and choose **Train and compare**. Signal queues one job at a time. The Mac worker checks the SHA-256 of Field Assist’s installed model and links its pinned macOS inference library. It trains a two-epoch, rank-8 LoRA candidate with the public Needle 3 training checkpoint on the local CPU. It evaluates the original and candidate with the same runtime and tool schemas. The comparison shows held-out exact matches, false calls, confidence threshold counts, per-case output, and latency. This lab evaluates the extractor outside the mobile app’s additional source checks. Cactus’s locally exported candidate lacks calibrated confidence and needs separate qualification before use in the mobile app. [Cactus Needle fine-tuning](https://www.cactuscompute.com/blog/finetuning-needle)

The run trace and aggregate counts go to local SigNoz. Transcripts stay in local PostgreSQL and temporary local worker files. The worker retains the adapter, candidate archive, and training log under `.pulse-needle/runs/<run-id>/`. The current Field Assist model is opened read-only.

On an Apple Silicon Mac, prepare the worker once from the Signal workspace. Use the path to an installed Python 3.12 binary if it is outside your shell path. The toolchain uses a pinned public Cactus release and checks the staged assets before starting.

```sh
python3.12 -m venv .pulse-needle/venv
.pulse-needle/venv/bin/python -m pip install 'cactus-compute[train]==4.3.0'
export CACTUS_TELEMETRY=0 HF_HUB_DISABLE_TELEMETRY=1 HF_HUB_DISABLE_IMPLICIT_TOKEN=1
export HF_HOME="$PWD/.pulse-needle/hf"
.pulse-needle/venv/bin/cactus download needle3.safetensors --out .pulse-needle
curl -fL 'https://huggingface.co/Cactus-Compute/needle3/resolve/d6c7d6a2e9655505e0f8e23339356dd1705900eb/tokenizer/tokenizer.model' -o .pulse-needle/tokenizer.model
.pulse-needle/venv/bin/python -c 'from cactus.agent.fetch import fetch_library; fetch_library(dest_dir=".pulse-needle/render")'
.pulse-needle/venv/bin/python -B monitoring/p0/needle_worker.py
```

The worker defaults to a sibling `field-assist` checkout. Use `--field-assist /absolute/path` if yours is elsewhere. Training and inference use only staged assets after startup. With Signal, the worker, and local SigNoz running, `node --env-file=.env.signoz-local --env-file=.env.network-pulse --test monitoring/p0/needle-training.test.js` runs the synthetic comparison end to end.

## Webhook alert delivery

For an incident probe that breaches the checkout threshold, Signal queues one `checkout.degraded` notification. An approved fallback that passes its postcheck queues `checkout.recovered`. Deliveries are durable and retried after timeouts, HTTP 408, HTTP 429, or HTTP 5xx, up to five attempts. The default endpoint is an independent sandbox receiver with a persistent idempotency ledger. Signal and SigNoz store the delivery outcome.

To use a destination outside the sandbox, set `PULSE_ALERT_WEBHOOK_URL` to its approved HTTPS endpoint in `.env.network-pulse` and restart the checkout and alert workers through Compose. The receiver should respond with HTTP 2xx only after accepting the event. It must deduplicate the `Idempotency-Key` for at-least-once delivery. Each JSON body carries only the event and incident IDs, environment, service name, severity, event type, timestamp and a fixed summary. Checkout and model telemetry stays in local SigNoz. Requests include `X-Signal-Timestamp` and `X-Signal-Signature`, which is `sha256=` plus the HMAC-SHA256 of the timestamp, a period, and the raw request body using `PULSE_ALERT_SIGNING_KEY`. Verify the signature and timestamp before accepting an event. Pending alerts keep their original destination binding. A receiver URL change will fail those deliveries and applies to future events.

## Network collection

Open [Network operations](http://127.0.0.1:4173/#operations) for fleet and per-device reports, event and alarm investigation, topology, incident history and platform health. [Network copilot](http://127.0.0.1:4173/#copilot) uses the local Qwen server for read-only recommendations. The [V2.1 comparison and test guide](NETWORK-OPERATIONS.md) covers lab limits and verification.

The collector polls 20 fixed SNMP endpoints every 15 seconds and sends a heartbeat every five seconds. A successful poll reports reachability, interface state, uptime, raw octet counters, and input errors. The North aggregation link changes state every 27 seconds and the West firewall changes independently every other cycle. Each transition sends the same trap twice and a separate RFC 5424 UDP syslog message. Operators can start a bounded per-device maintenance window in the inventory. The collector still retains observations and updates alarm status during maintenance. New incident creation resumes on the next accepted link-down after the window. [Network inventory](http://127.0.0.1:4173/#network)

The simulator and collector share an internal Docker network with no published protocol ports. The lab uses SNMPv2c with a generated community for polling and traps. Use the [monitored device guide](LOCAL-STACK.md) for separate SNMPv3 enrolment, private ICMP checks and scheduled topology discovery. The collector checks the simulator address, protocol and fixture device identity before accepting notifications.

The collector writes accepted observations to a named-volume SQLite spool before publishing them to local Kafka. The two consumers submit polls and notifications to the P0 API. PostgreSQL deduplicates event IDs, retains original observation time, updates link alarm state, and durably queues the SigNoz export. If the API is unavailable, the collector retries from the spool. Signal displays buffered and dropped counts alongside the last successful export. UDP delivery before the collector receives a frame is best effort.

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
