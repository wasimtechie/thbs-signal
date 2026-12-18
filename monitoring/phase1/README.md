# Phase 1 • Field Assist in Signal

Use this build for **internal, synthetic visits**. Start in [Applications → Field Assist](http://127.0.0.1:4173/#applications) and expand the newest visit. Each event opens its own trace. [Agent monitoring](http://127.0.0.1:4173/#agents) lists individual mobile calls. The [Field Assist dashboard](http://127.0.0.1:3000/login) uses its own login.

[Local reliability checks and drill results](RELIABILITY.md) cover failed submissions, delivery, operator acknowledgement and verified recovery. Use [Alerts](http://127.0.0.1:4173/#alerts) for Field Assist and polling incidents in the local lab.

## What to look for

- A Needle 3 extraction on the phone can generate separate outcome and service-test calls. Signal shows their durations, outcomes, proposal counts and confidence when available. The phone authenticates to Field Assist, which relays metadata with a server-only credential.
- A random report ID is hashed with the same prefix on mobile and server. Signal groups traces by the first 128 bits of this hash. This groups retries and later supervisor reads without assigning unrelated actions to an artificial parent span. Mobile timestamps reflect receipt, so network delay can change the displayed order.
- API responses include `X-Signal-Trace-Id`. Open a submission for its HTTP result, up to 32 measured Prisma or client delivery operations and the correlated log. Timings include the Prisma client. SQL, arguments, query strings, names, tokens and visit text are excluded from the observation schema. Optional external client delivery stays disabled unless configured separately.
- The overview shows 15 minutes of traffic and p95 latency, including 4xx responses in HTTP errors. Successful retries count as requests. Distinct visit keys count once. The page lists 30 requests and up to eight recent visits active within 24 hours. The independent health check (15 seconds in the local reliability lab and 30 seconds in the restricted pilot) exercises PostgreSQL and stays out of these totals. Check the export queue when a trace is pending.
- Field Assist sends API observations after responding, with one retry. Mobile reporting is best effort. Once accepted, observations and queued telemetry commit together. The exporter retries failed batches, so individual signals can be delivered more than once. The dashboard is unsuitable as a billing or audit ledger.

## Local verification

Use Node 22+, Docker and the existing sibling `field-assist` checkout. Set `FIELD_ASSIST_ROOT` to its absolute path if needed. For first setup follow the [local telemetry guide](../local/README.md), [operations database instructions](../p0/README.md) and the Field Assist README for PostgreSQL, migrations, synthetic accounts, Flutter and bundled model assets. Keep the existing development databases. Never run demo seeds against company databases.

From the Signal root, start or update the existing local API and worker. The compose command assumes the existing database, checkout and local collector are running.

```sh
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml up --build -d --wait --no-deps api worker alert-worker
npm run monitoring:phase1
```

In a second terminal run `npm run monitoring:field-assist`. It starts Next.js on loopback port 3000 and derives a restricted receiver token from local configuration. Both apps keep their own data stores. The web dashboard listens on 4173, the local operations API on 4180. The existing P0 dashboard and checkout demo remain available locally.

For a new test, use a dedicated **iOS simulator** with the Field Assist iOS toolchain installed. The test installs a test build in place of the regular simulator app. Choose a simulator that has no unsynced user data. Provide `FLUTTER_BIN` if the toolchain is outside the sibling checkout.

```sh
xcrun simctl list devices booted
npm run monitoring:phase1:visit -- "$SIMULATOR_UUID"
```

This creates a temporary mobile login from the local seeded account, runs native Needle inference on synthetic text, submits the same visit twice, verifies one receipt, signs out and opens the record as a supervisor. It also deliberately sends an unauthenticated request. Expect HTTP 401 and a matching error log. The verification checks linked spans, redaction and three local metric series. To recheck the latest test visit without reinstalling the simulator app, run `npm run monitoring:phase1:check`. It creates another supervisor read and controlled 401.

Restore the normal local mobile build from the Field Assist checkout. The following uses the authenticated relay. For the separate opt-in loopback inspector with synthetic call text, follow the [local Needle instructions](../p0/README.md) instead.

```sh
cd apps/mobile
../../.local/toolchain/flutter/bin/flutter run --debug --no-resident -d "$SIMULATOR_UUID" \
  --dart-define-from-file=../../.local/mobile-demo-config.json \
  --dart-define=API_BASE_URL=http://127.0.0.1:3000/api/v1/ \
  --dart-define=ALLOW_INSECURE_LOCAL=true --dart-define=FIELD_ASSIST_SIGNAL_RELAY=true
```

## ServiceNow developer sandbox

The [ServiceNow connector](../servicenow/README.md) uses MCP to check one synthetic Field Assist incident. It runs on local Signal and is excluded from the AWS pilot. Use [ServiceNow in Signal](http://127.0.0.1:4173/#servicenow) to refresh the incident with developer credentials.

## AWS preparation • eu-north-1

These are reviewable templates. Running the local checks below makes **no AWS changes**. The deployment uses private subnets, two HTTPS hostnames on an internal Application Load Balancer, a single ARM64 Fargate task, and a single-AZ PostgreSQL instance with two separate databases. Field Assist keeps native browser and mobile authentication. Signal provides read-only access behind corporate OIDC. The API listens only on the [task's shared loopback interface](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html). The dashboard and Field Assist accept traffic from the load balancer on 4173 and 3000. TLS terminates at the load balancer. This pilot shares a failure domain. An outage of one essential container can restart both apps.

### Decisions for the infrastructure team

| Decision | Required input |
| --- | --- |
| Account and cost | Confirm internal project, owner, budget, Stockholm region, tagging policy and deployment role. No customer workloads. |
| Networking | Select a VPC, two private subnets in different zones, a client security group for the approved VPN or corporate proxy, and a migration runner group. Confirm the phone can route and resolve both names. Existing EKS subnets require their owner's approval. Review outbound access at the network boundary. The security groups use default outbound rules. |
| Names and identity | Two internal DNS names, an ACM certificate valid for both, an OIDC confidential client restricted to the approved viewer group and a named Field Assist administrator. Register `https://<SignalHost>/oauth2/idpresponse`. Verify IdP reachability and [ALB OIDC requirements](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-authenticate-users.html). No Cognito pool is required for this option. |
| Telemetry | Provide private HTTPS query and authenticated OTLP/HTTP gateway base URLs, trusted certificates and scoped keys. Use a dedicated isolated telemetry workspace. No public collector or laptop tunnel. The local stack stays local. These templates do not provision a cloud telemetry backend. |
| Data and operations | Agree the test dataset, allowed model distribution, log and receipt retention, on-call owner, SNS recipients, restore objectives and end date. Application records have no automatic purge in this build. Container console logs are separate from the allowlisted telemetry stream and require review before real data. |

The read-only Stockholm check on 17 December 2026 showed two VPCs, private subnets labelled for another EKS project, no visible RDS instances or ACM certificates and denied access to list Cognito user pools. No existing project network was selected.

### Validate and build locally

Run in the Signal repository. Build with Docker BuildKit. The two database clients include the pinned [Stockholm RDS trust bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html). Review certificate rotation and update both checksums together.

```sh
npm run monitoring:p0:verify-source
cfn-lint -r eu-north-1 -t monitoring/phase1/foundation.yaml monitoring/phase1/pilot.yaml
docker build --platform linux/arm64 -t signal-web:phase1 -f monitoring/phase1/Dockerfile .
docker build --platform linux/arm64 -t signal-api:phase1 --target aws monitoring/p0
docker build --platform linux/arm64 -t field-assist:phase1 -f ../field-assist/Dockerfile.pilot ../field-assist
docker pull postgres:17.11-alpine
npm run monitoring:phase1:smoke
```

The smoke test creates an isolated Docker network namespace with no external network, temporary PostgreSQL, both apps and random test credentials. It checks health, receipt persistence, pending export, authentication, rejection of raw mobile details, and isolation from P0 routes. It removes only its own containers and anonymous volumes. External delivery, AWS identity, private DNS, certificate validation and SNS are separate staging checks.

### Rollout after approval

1. Review [foundation.yaml](foundation.yaml) in a non-production account. Select a supported PostgreSQL 17 minor version with `db.t4g.medium` and `rds-ca-ecc384-g1` offered in Stockholm. Use the approved VPC and migration runner group. Prepare a CloudFormation change set, review replacements and charges, then execute only with approval. The stack creates three immutable ECR repositories, the dedicated task group and encrypted private RDS with seven-day backups. Do not reuse its master user in either service.
2. Use the approved runner to create separate restricted owners and databases `field` and `pulse`. Revoke public database access and grant each account access only to its own database. Run `npm run db:migrate` in the Field Assist checkout with the Field URL and trust bundle available on the runner. Alternatively build its `build` target as an isolated migration image. Provision a fresh test organisation, administrator and engineer through the approved onboarding process. The Signal API applies its numbered migrations on startup. Give its account DDL access only to its dedicated schema. Confirm both clients reject the wrong certificate and hostname.
3. Create four Secrets Manager JSON secrets. Supply **ARNs only** to the stack. The execution role reads the three application secrets at startup. CloudFormation resolves the OIDC secret separately. Use the regional default secret encryption key or add the narrowly scoped KMS permissions required by your own key. Follow [ECS secret injection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html). Roll new tasks after rotation and refresh the OIDC listener configuration when its secret changes.

| Parameter | JSON fields |
| --- | --- |
| `SignalSecret` | `databaseUrl` using the RDS hostname and `?sslmode=verify-full&sslrootcert=/etc/rds.pem`, random `viewerKey`, read-only `queryKey`, gateway `ingestToken` |
| `FieldSecret` | `databaseUrl` using the RDS hostname and [Prisma 6 TLS settings](https://www.prisma.io/docs/orm/v6/overview/databases/postgresql) `?sslmode=require&sslaccept=strict&sslcert=/etc/rds.pem`, plus `privateJwk` as a serialized ES256 private JWK string |
| `RelaySecret` | `token` containing a dedicated random server-to-server credential, distinct from the viewer key |
| `OidcSecret` | `clientSecret` from the restricted OIDC application |

4. Verify access to ECR, S3 image layers, Secrets Manager, CloudWatch Logs, DNS, the IdP and private telemetry gateways. Scan the three images, record provenance and publish approved builds to the matching repositories with unique tags. Use the **remote ECR digest URIs** for `WebImage`, `ApiImage` and `FieldImage`. Do not copy development configuration into images.
5. Review [pilot.yaml](pilot.yaml) with the same network, the foundation's `TaskGroup`, approved identity settings, entitlement key ID, secret ARNs and base URLs. The exporter appends `/v1/traces`, `/v1/logs` and `/v1/metrics`. The viewer appends `/api/v5/query_range`. Review the IAM execution role. For example, use an access-controlled parameters file with CloudFormation parameter keys and values, excluding secrets.

```sh
aws cloudformation deploy --region eu-north-1 --stack-name internal-field-pilot \
  --template-file monitoring/phase1/pilot.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides file://pilot-parameters.json --no-execute-changeset
```

6. After approval and execution, add private DNS aliases for both names using the stack outputs. Connect the SNS topic to an approved destination, confirm subscriptions and test failure and recovery. Three consecutive unhealthy or missing target minutes trigger an availability alarm. SNS sends no email until a subscription is confirmed. The template keeps console logs for 14 days.
7. Distribute the Flutter build separately through the internal mobile channel. Use `API_BASE_URL=https://<FieldHost>/api/v1/`, `FIELD_ASSIST_SIGNAL_RELAY=true`, matching `ENTITLEMENT_KEY_ID` and the public verification JWK in `ENTITLEMENT_PUBLIC_JWK`. Exclude local HTTP, demo credentials, capture flags, private keys and direct receiver tokens. The Field Assist image contains the asset manifest only. Verify approved bundled model assets or mount matching checked assets read-only at `/app/.local/model-assets` before enabling downloads. Never distribute a seeded demo snapshot to company users.
8. From an approved device, repeat the visit and supervisor check manually with synthetic data. Validate SSO allow and deny, mobile authentication, data minimisation, trace export, queue drain, alert delivery, login and recovery. Test telemetry failure independently of application health. Record sign-off before broadening access.

### Recovery

Keep previous ECR digests, task revision and a pre-migration snapshot. A failed ECS rollout uses the deployment circuit breaker. Reapply the last known good template and digests for application regressions after checking schema compatibility. For incompatible changes, pause writes, restore to a separate private RDS instance, validate both databases, update the secret URLs and restart tasks. Reconcile queued records before resuming. Test restoration in isolation. At teardown, remove private aliases and subscriptions, retire the service before its foundation, and inventory retained repositories, secrets and snapshots for ongoing charges and approved deletion.
