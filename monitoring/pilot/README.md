# BT monitoring pilot runbook

[Signal](../../README.md#bt-monitoring-pilot) supports a synthetic preview and a live connection to a [local SigNoz instance](../local/README.md). For the BT environment, upstream SigNoz Community Edition ingests, stores, queries, and alerts on OpenTelemetry data. Use SigNoz’s native UI for the pilot alert drill.

## Deploy to the approved Kubernetes environment

1. Confirm the dedicated cluster or namespace, storage class, private UI route, and OTLP gateway. Provision `bt-pilot-postgres` and `bt-pilot-clickhouse` in the release namespace via the approved secret manager, each with a unique `password` key. Use a URL-safe random value for ClickHouse credentials. The values file uses internal services and disables upstream usage reporting. Add site-specific storage, network policies, and certificate settings through the approved environment configuration.
2. Render the pinned upstream chart and confirm the image inventory, service exposure, storage classes, and available capacity. Install only against the approved context once the review is complete.

```sh
helm repo add signoz https://charts.signoz.io
helm repo update signoz
helm template signoz signoz/signoz --version 1.0.1 --namespace bt-monitoring \
  -f monitoring/pilot/signoz-values.yaml
helm upgrade --install signoz signoz/signoz --version 1.0.1 \
  --namespace bt-monitoring --create-namespace --wait --timeout 15m \
  -f monitoring/pilot/signoz-values.yaml
```

3. Keep the UI on a private route. For ingestion, use a private gateway that validates client certificates and forwards OTLP to the collector. Restrict collector ingress to that gateway and enforce the approved egress destinations. For incoming telemetry, apply a resource and signal attribute allowlist and remove sensitive values, including log bodies that can contain customer text, before forwarding to storage. The supplied emitter generates fixed strings, test route names, status codes, durations, and random identifiers without reading application data.
4. In SigNoz, import [checkout-dashboard.json](checkout-dashboard.json). Configure the agreed **test** destination and a notification routing policy matching `team=bt-pilot` and `service=bt-pilot-checkout`. Confirm its behavior using an approved recipient before creating the rule. [Import a dashboard](https://signoz.io/docs/dashboards/import-dashboard/) · [SigNoz alerts](https://signoz.io/docs/alerts/)
5. Create the pilot metric rule from [checkout-alert.json](checkout-alert.json) using the SigNoz v2 rules API from an approved workstation. Keep credentials in your secret store and verify whether the rule exists before sending the create request. The JSON uses a 5-minute rolling window and fires if any sample exceeds 5% error rate. [Alert rules API schema](https://signoz.io/docs/alerts-management/migrate-alert-rules-schema-v1-to-v2alpha1/)

```sh
curl --fail-with-body -X POST "${SIGNOZ_URL%/}/api/v2/rules" \
  -H "SIGNOZ-API-KEY: ${SIGNOZ_API_KEY:?Set the pilot service account API key}" \
  -H 'Content-Type: application/json' \
  --data-binary @monitoring/pilot/checkout-alert.json
```

## Run the telemetry and alert drill

In the project root, set `OTEL_EXPORTER_OTLP_ENDPOINT` to the base URL of the approved HTTPS OTLP/HTTP gateway. Set `BT_PILOT_OTLP_CLIENT_CERT` and `BT_PILOT_OTLP_CLIENT_KEY` to PEM file paths. Set `BT_PILOT_OTLP_CA` when the gateway uses a private CA. For a workstation-only collector smoke test, the emitter also accepts a loopback port-forward.

```sh
npm run monitoring:emit
npm run monitoring:emit -- --failure
```

The first command sends a healthy batch. The second sends 20 synthetic request traces with five failures, three gauge samples, and an error log correlated to the printed trace ID. In SigNoz, verify the three dashboard panels and confirm that the rule reached the approved test destination within the agreed time. In Traces, search for the printed ID and confirm the error span. In Logs, filter on the same trace ID. Capture the alert, trace, and log timestamps and retain the results with the pilot sign-off.

## Recover the pilot

- Before changing versions, save the current Helm values, chart version, dashboard and alert definitions, and backup identifiers. Verify a PostgreSQL backup and a ClickHouse backup against the agreed retention and recovery targets.
- On failed change, pause synthetic ingest and review migration jobs, pod status, and volume health. Roll back the Helm release to the recorded revision only after confirming storage schema compatibility. If the schema has changed incompatibly, restore both stores from the verified backups into the compatible stack before switching the private routes.
- Check the SigNoz API and UI, rerun the synthetic drill, and record evidence that requests, logs, traces, and the alert destination work. Agree on a parallel run and acceptance criteria with BT before using the pilot for on-call.

## Dependencies and production decisions

The overlay pins the SigNoz server, SigNoz OpenTelemetry Collector, ClickHouse, ClickHouse Keeper, and PostgreSQL images. The pinned upstream chart supplies additional images and chart dependencies, including the ClickHouse operator. Record the complete rendered inventory and approved image digests before deployment. Include upstream license notices and third-party dependencies in the proposal and deployment inventory. [SigNoz license at v0.153.0](https://github.com/SigNoz/signoz/blob/v0.153.0/LICENSE) · [Official Helm release](https://github.com/SigNoz/charts/releases/tag/signoz-1.0.1)

Confirm identity, application audit, backup location, retention, and supplier access policies with BT. Assess the separately licensed Enterprise features if native SSO or application audit logs are required. [SigNoz SSO](https://signoz.io/docs/manage/administrator-guide/sso/overview/) · [SigNoz audit logs](https://signoz.io/docs/audit-logs/overview/)
