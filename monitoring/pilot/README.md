# BT monitoring pilot runbook

[Signal](../../README.md#bt-monitoring-pilot) supports a synthetic preview and a live connection to a [local SigNoz instance](../local/README.md). The starting point for the pilot is P0 commit `defc4c1` and its [28 passing sign-off checks](../p0/SIGNOFF.md). The first BT milestone is a dedicated non-production SigNoz installation with synthetic telemetry and a test notification. The next milestone is the controlled P1 integration of approved devices, applications, identity, and ServiceNow. BT must approve the identity and audit design before any shared pilot access. Signal access in BT also needs its own approved identity integration and private route.

## Access and approvals from BT

| BT owner | Access or decision needed | When |
| --- | --- | --- |
| Pilot sponsor and change owner | Name the BT technical, security, data, and operations owners. Confirm the non-production scope, deployment window, success criteria, and who accepts the evidence. | Before deployment |
| Platform engineering | Confirm the hosting environment, Kubernetes version, dedicated namespace, storage class and quota, registry mirror, backup location, and approved change process. Provide time-limited access through BT’s access channel. Have a BT platform administrator own the installation or approval of CRDs and cluster-level RBAC. | Before deployment |
| Network and PKI | Provide the approved access path and private DNS/routes for the UI and OTLP gateway. Approve firewall source and destination rules, issue the synthetic emitter’s mTLS client identity, and share CA and secret references through the approved channel. | Before synthetic ingestion |
| Architecture, security and licensing | Review the upstream SigNoz edition, Helm chart dependencies, proposed images and digests for the target platform, and license inventory. Confirm the required controls for telemetry and the applicable supplier AI review before enabling the model-backed workflow with BT data. | Before enabling the corresponding component |
| Identity and audit | Confirm the IdP, protocol, groups, test users, audit events and retention requirements. Approve the viewer, operator, approver and admin mappings and a dedicated read-only Signal query service account. Confirm whether the approved design requires native SigNoz SAML/OIDC or application audit logs. | Before shared access |
| Network estate owner | Supply a fixed allowlist of devices and management addresses, vendor/OS and MIB coverage, polling limits, collector source addresses, and sample trap/syslog formats. Provision scoped read-only SNMPv3 credentials and separately approve any diagnostics. | Before real collection |
| Application and data owners | Nominate an agreed on-premises application and a cloud workload. Approve how they are instrumented, the permitted fields and attribute allowlist, redaction, traffic and volume caps, residency, retention, backup and supplier access. | Before real telemetry |
| ITSM and operations | Provide the ServiceNow sandbox URL, scoped integration identity, incident/change mappings, idempotency field and permitted records. Approve a test alert destination and recipients, test window, parallel-run plan and recovery/notification targets. | Before ticket or notification tests |

BT can return non-secret answers, named owners and approval references in this checklist. Provision keys, passwords, client certificates and OAuth credentials through BT’s approved secret manager. The first handoff can use synthetic data, test recipients, and read-only access to the approved scope. Any write against a real device or application requires a separate approved runbook and change. BT publishes supplier and AI policy guidance. [BT supplier policies](https://www.bt.com/about/selling-to-bt/our-policies)

SigNoz documents native SAML/OIDC and application audit logs for licensed self-hosted Enterprise. If BT requires either, confirm the edition and licensing decision or a BT-approved alternative before deploying a shared instance. [SSO availability](https://signoz.io/docs/manage/administrator-guide/sso/overview/) · [Audit log availability](https://signoz.io/docs/audit-logs/overview/)

## Offline deployment evidence

The preflight verifies the upstream chart archive against its pinned SHA-256, renders with a blank Kubernetes configuration, and lists images, services, storage, cluster-level resources and secret references. It rejects unexpected external services or host network exposure in the base overlay. It prints secret names and keys without printing their values. Use the report during BT’s platform review. [Official Helm release](https://github.com/SigNoz/charts/releases/tag/signoz-1.0.1)

```sh
helm pull signoz --repo https://charts.signoz.io --version 1.0.1
npm run monitoring:pilot:preflight -- --chart ./signoz-1.0.1.tgz
# Repeat with --kube-version and --namespace after BT confirms the target.
```

The offline render on 11 December 2026 produced 53 resources and eight tagged images. Four rendered Services used ClusterIP. The chart rendered four Altinity CRDs and two ClusterRoles with bindings, including the collector role and the CRD installation hook. It also rendered an operator Secret. BT’s platform team should review these resources and decide who performs the cluster-level steps. The environment overlay still needs its approved storage class, namespace, private gateway, network policies and certificate settings. [Rendered inventory](preflight-inventory.json)

The chart’s hook jobs use `kubectl` v1.36.3. Check it against the target API server versions during platform review. Kubernetes supports `kubectl` within one minor version of the API server. [Kubernetes version skew policy](https://kubernetes.io/releases/version-skew-policy/#kubectl)

## Deploy to the approved Kubernetes environment

1. Have BT provision the dedicated namespace and review the image inventory, cluster-scoped resources, storage, private UI route and OTLP gateway. Provision `bt-pilot-postgres` and `bt-pilot-clickhouse` in the release namespace via the approved secret manager, each with a unique `password` key. Use a URL-safe random value for ClickHouse credentials.
2. After review, use the verified chart archive and the approved site values. The site overlay supplies BT’s storage, routing and other site controls. Review the combined rendering before applying. Use the explicitly approved context and namespace.

```sh
helm upgrade --install signoz "${BT_PILOT_CHART:?Set the verified local chart archive}" \
  --kube-context "${BT_PILOT_KUBE_CONTEXT:?Set the approved BT context}" \
  --namespace "${BT_PILOT_NAMESPACE:?Set the BT-provisioned namespace}" --wait --timeout 15m \
  -f monitoring/pilot/signoz-values.yaml -f "${BT_PILOT_SITE_VALUES:?Set the approved site overlay}"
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

For P1 acceptance, verify approved source coverage, measure alert latency and recoverability, reconcile a ServiceNow outage without duplicate tickets, and test access controls and telemetry redaction. Use the [P0 sign-off record](../p0/SIGNOFF.md) as the baseline for the local scenarios and record BT-specific evidence separately.
