# Signal and Field Assist

Start with the [internal Phase 1 runbook](monitoring/phase1/README.md) to follow an iOS visit from Needle 3 through the API and PostgreSQL to supervisor review, test the deployment images and review the private AWS templates.

[Local reliability drills and results](monitoring/phase1/RELIABILITY.md) cover failed visits, signed alerts, acknowledgement and supervisor verification.

## Network Pulse P0

The Network Pulse demo connects Signal to 20 simulated devices and a private checkout application. Collector incidents link to live SigNoz evidence, measured triage actions, and approval-controlled sandbox recovery. [Network Pulse local runbook](monitoring/p0/README.md)

## BT monitoring pilot

Run the local Signal dashboard with Node.js 22 or later.

```sh
npm run monitoring
```

Open [Signal](http://127.0.0.1:4173). Use the environment and time controls to explore synthetic request rate, error rate, and latency. In **Alerts**, click **Simulate failure**, open the new alert, and inspect its trace and correlated log. The simulated alert stays in the current browser session until the page is reloaded. The dashboard runs on loopback and requires no credentials. Set `MONITORING_PORT` to use a different port.

Follow the [local SigNoz setup](monitoring/local/README.md) to run Signal with live OpenTelemetry metrics, traces, and logs from the synthetic checkout service. The [BT pilot runbook](monitoring/pilot/README.md) covers the separate Helm deployment and the upstream dashboard and alert configuration.

# Product lookup agent with Langfuse

This Node.js demo uses OpenAI to call a product lookup tool and answer questions about a two-item synthetic catalog. Langfuse records one agent trace per run, with child observations for both model calls and the tool execution.

## Run the agent

1. Use Node.js 22 or later. Run `npm ci` and copy `.env.example` to `.env`.
2. Create a Langfuse project and add its public and secret API keys to `.env`. Match `LANGFUSE_BASE_URL` to the project region or your self-hosted Langfuse v4 instance.
3. Set `OPENAI_API_KEY` in `.env`. The default model is `gpt-4.1-mini`. You can set `OPENAI_MODEL` to another model that supports Chat Completions function calling.

```bash
npm start
npm start -- "Look up SKU UNKNOWN-999."
```

Open the project's **Observations** view in Langfuse and find the run using the trace ID printed by the agent. The expected trace contains:

| Observation | What to inspect |
| --- | --- |
| `product-lookup-agent` | The question, final answer, and lookup outcome |
| First generation | The model's tool request, latency, and provider-reported token usage |
| `lookup_product` | The arguments and lookup result. The unknown SKU run records an `ERROR` here and the agent reports it in its answer. |
| Second generation | The final model response, latency, and provider-reported token usage |

Provider API failures are recorded on the failed generation and end the run. Langfuse estimates USD cost from the reported token usage and its pricing definition for the returned model. If you use a model with custom pricing, [configure a model definition](https://langfuse.com/docs/observability/features/token-and-cost-tracking).

The demo sends prompts, responses, and tool payloads to your Langfuse project. Use synthetic inputs. Keep credentials in `.env` or your environment.

## Run the sample evaluation

The [sample dataset](evaluation/product-lookup.json) contains six cases for both prices, both stock states, a lowercase SKU, and an unknown SKU. Each case specifies the expected answer and tool result. The questions ask for short, specific answer formats so the scores are reproducible.

1. Set the Langfuse and OpenAI keys in `.env` as described above, and run `npm ci` if you haven't installed the evaluation client yet.
2. Run `npm run evaluate`. The runner creates `product-lookup-eval-v1` in **Datasets**, adds its missing sample cases, and runs the same agent used by `npm start`. A full sample run normally makes 12 model calls.
3. Follow the experiment link printed in the terminal, or open **Experiments** in the same Langfuse project and select the latest **Product lookup** run. Open a row to inspect its answer, expected output, scores, and trace.

Each score is `1` for a match or `0` for a mismatch. `answer_match` ignores case, spacing, and trailing sentence punctuation. `lookup_match` checks the tool payload, including the expected error for the unknown SKU. The evaluators run locally without a judge model.

Rerun `npm run evaluate` after changing the agent prompt or `OPENAI_MODEL` to compare a new experiment against the same hosted dataset. Existing sample cases are identified by stable IDs, so reruns preserve edits to those cases in Langfuse.
