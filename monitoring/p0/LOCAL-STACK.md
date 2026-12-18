# Signal local streaming and device checks

Open [Platform health](http://127.0.0.1:4173/#operations?tab=platform), [Device access](http://127.0.0.1:4173/#access) or [Prometheus targets](http://127.0.0.1:9090/targets). Use the [local startup instructions](README.md) for a fresh install. Run `npm run monitoring:p0:init` on an existing checkout to add missing local credentials without replacing existing values.

## Try the simulator

1. Choose **Device access**. The viewer can see the last simulator discovery. Choose **Operator** under **Local session** and use `PULSE_OPERATOR_PASSWORD` from the checkout's ignored `.env.network-pulse`. Leave credentials out of chat.
2. Select **lab-access-01** and **Discover via SNMPv3**. The separate lab appliance reports two interfaces, a CDP neighbour and an LLDP neighbour. These are simulated relationships. This appliance is separate from the 20-device SNMPv2c polling fleet.
3. Select one of the eight read-only commands such as **show ip interface brief** and choose **Run check**. The gateway verifies the server's SSH host key and uses its dedicated Ed25519 client key. The appliance supplies simulated outputs over a real SSH connection. No shell, interactive terminal or forwarding request is offered. Clear the output or leave this page after inspection.
4. Check **Recent device checks** for action, role, time and outcome. The database retains successful discovery summaries and check metadata. The SSH text is returned to the current page only. The gateway caps the response at 16 KiB and excludes some sensitive lines. Treat all diagnostic output as internal. The shared demo roles identify a role and do not provide per-person audit attribution.

## Follow a device through an outage

1. In [Device access](http://127.0.0.1:4173/#access), sign in as Operator and select the appliance. **Start monitoring** verifies SNMPv3, saves the identity and enrols only the selected gateway entry. **Save policy** rechecks discovery. **Pause monitoring** stops future checks and preserves prior records. A poll already in flight may still arrive. Pausing does not resolve an open incident.
2. Choose the confirmation and recovery counts from 1 through 10 and set Major or Critical severity. The policy in force at the first miss stays attached to that outage. With the default two misses and two replies, one miss is pending, two confirm the incident, the next reply starts recovery and the second resolves it. A failure during recovery reopens the same alarm. Scheduled checks run every 15 seconds. A gateway outage leaves a gap. A missing SNMP response can open a **poll loss** incident even when ICMP succeeds.
3. Open [Performance](http://127.0.0.1:4173/#operations?tab=performance&device=lab-access-01). ICMP and the encrypted SNMP request are measured separately. Counter deltas require two usable IF-MIB samples. An unavailable counter stays blank. [History](http://127.0.0.1:4173/#operations?tab=history&device=lab-access-01) supports local dates, source and exact device ID. The end is exclusive, each search spans at most 31 days and page exports contain up to 50 rows.
4. Open [Incident history](http://127.0.0.1:4173/#operations?tab=incidents&device=lab-access-01) and select **Inspect**. Each line links a state change to its observation ID. Mean recovery time covers confirmed poll incidents cleared in the reporting window. Older records without the new resolution evidence are excluded. Link traps keep their existing workflow.
5. [Topology](http://127.0.0.1:4173/#operations?tab=topology) shows directional dependencies and the table of observed connections. CDP and LLDP refresh at the next poll after five minutes. Reports retain first and last sighting, local and remote port identifiers and stale or unmatched links. A neighbour alone does not establish causality. A managed upstream dependency requires an explicit upstream ID with a current matching neighbour in the same environment. Unmapped neighbours are never enrolled automatically.
6. [Standby](http://127.0.0.1:4181/) serves a read-only lab summary directly from PostgreSQL even when the main API is stopped. It excludes physical inventory and refreshes every 15 seconds. It shares the same database and Docker host. It provides a fallback view while PostgreSQL and Docker remain available.

The lab has one enrolled test appliance after the fleet test in addition to the original 20 simulated endpoints. Only operators can see enrolled physical equipment. The inventory fixture page and the original collector totals continue to describe the 20 simulated endpoints. The operator report includes enrolled targets in Network operations. Keep private deployments disabled until the credentials, network scope and data handling requirements have been reviewed.

## Local services and data path

- The collector buffers network observations in the existing SQLite spool. The Kafka producer uses device IDs as keys, two partitions per topic and all-replica acknowledgement. `signal.polls` carries polls and `signal.events` carries validated traps and syslog. Collector heartbeats go directly to the API so a broker outage remains visible. The producer counters reset on collector restart.
- `signal-ingest-v1` posts batches to the authenticated ingestion API, then commits offsets after the API acknowledges accepted and duplicate IDs. Separate consumers handle polls and notifications in one group. The ingestion transaction stores the Kafka coordinates, fault state and telemetry outbox together. A conflicting identity or payload rejects the batch. Delivery can repeat. The original observation ID prevents a second application of a replayed event. Kafka ordering is per partition. Ordering between the two topics is independent.
- This is a single KRaft broker with one replica and a Docker volume. Retention is configured for 24 hours or 128 MiB per partition, with 16 MiB segments. The collector spool holds 2,048 observations. A sustained outage can exceed both limits. A rejected batch blocks progress until corrected. Check spool depth, dropped observations, consumer membership and lag together. Never reset offsets solely to hide lag.
- The local UDP simulator sends link up and down traps, cold and warm starts, authentication failures and syslog. A trap outside the known categories is labelled unclassified. Signal stores only approved message text, source fields and Kafka coordinates. External trap and syslog senders remain disabled. Physical device monitoring uses scheduled SNMPv3 and ICMP requests.
- Prometheus scrapes Signal, PostgreSQL, Kafka, node exporter and itself every 10 seconds, with local retention targets of three days or 512 MB. Node metrics describe the Docker Linux environment. Prometheus does not have access to the host root filesystem or Docker socket. Signal's metrics token is separate from the viewer credential. The infrastructure panel groups CPU, memory and disk samples by instance. One node exporter is configured in this lab. The database exporter uses a dedicated `pg_monitor` role.
- Prometheus on `127.0.0.1:9090` and standby on `127.0.0.1:4181` are unauthenticated on this machine. Kafka, protocol listeners, the gateway and the exporters have no published ports. The private development networks use plaintext broker and database transport. Keep this stack on a trusted local workstation. No cloud deployment, shared-access service or production failover is configured.

## Enrolling an actual device later

Physical connections are disabled in the default Compose configuration. The hardware override grants the gateway outbound routing and mounts the ignored `.pulse-hardware` directory read-only. Use only approved devices. The gateway accepts up to 64 unique private IPv4 addresses in the inventory. There is no address input, subnet sweep or automatic follow-up to discovered neighbours. Discovery is operator-initiated and reads system identity, uptime, interface count and up to 16 CDP and 16 LLDP neighbour names per device. Discovery alone does not start monitoring. Enrolment binds the gateway ID, address, SNMP port, user and interface index. Use a new ID if these change.

Prepare `.pulse-hardware/inventory.json` in the project root. Replace the example address, accounts and public key with verified values. Each file reference is a simple filename in that directory. Use unique IDs for different equipment so prior discovery evidence stays associated with the correct asset.

```json
[
  {
    "id": "office-switch-01",
    "address": "10.20.30.40",
    "snmp_port": 161,
    "interface_index": 1,
    "user": "signal-observer",
    "auth_file": "switch01.auth",
    "priv_file": "switch01.priv",
    "ssh": {
      "username": "signal-observer",
      "port": 22,
      "host_key": "ssh-ed25519 REPLACE_WITH_VERIFIED_PUBLIC_HOST_KEY",
      "key_file": "switch01.ed25519"
    }
  }
]
```

Choose the IF-MIB index to monitor in `interface_index`. Optionally set `upstream` to the ID of another approved device in the same inventory. Allow ICMP echo and read access to the selected IF-MIB high-capacity counters. Never include credentials in the JSON file.

Use separate SNMPv3 authPriv passphrases for SHA-256 authentication and AES-128 privacy. Omit the `ssh` object for discovery alone. For SSH, provision a dedicated read-only account with device-side command restrictions, a dedicated noninteractive Ed25519 client key, and a verified full public host key obtained independently. Limit file access to the owner and the gateway runtime. The hardware must accept noninteractive SSH exec requests for the supported Cisco-style show commands. Unsupported commands fail without a shell fallback. The [command map](device_policy.py) is fixed in source.

From the project root, after provisioning the credentials and confirming routing, enable the gateway for the approved list with the following command. This profile is optional and is not part of the running demo.

```sh
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml -f monitoring/p0/compose.hardware.yaml up -d --no-deps device-gateway
```

Select the device and run discovery in Signal. Choose **Start monitoring** if continuous checks are approved. Pause enrolled devices before removing them. To remove physical routing and the inventory mount, recreate the gateway from the base configuration.

```sh
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml up -d --no-deps --force-recreate device-gateway
```

## Verification and troubleshooting

```sh
npm run monitoring:p0:stack-check
npm run monitoring:p0:fleet-check
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml exec -T api python -m unittest -v test_fleet test_operations
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml run --rm --no-deps -T stream-consumer python test_broker_replay.py
npm run monitoring:p0:network-check
npm run monitoring:p0:operations-check
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml exec -T device-gateway python -m unittest -v test_device_access
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml ps
docker compose --env-file .env.network-pulse -f monitoring/p0/compose.yaml logs --tail 25 stream-consumer network-collector
```

Run the integration suite with the simulator profile. The fleet check enrols lab-access-01, sets the two-poll critical policy and pauses only the simulated appliance until an outage opens. It restores that appliance and verifies the timeline after recovery. The replay drill uses a separate consumer group with an existing lab event. It performs real simulator checks and records their audit metadata. If discovery fails, confirm inventory and SNMPv3 credentials locally. If the SSH identity changes, verify the replacement public host key independently. Never accept a replacement automatically. Do not delete volumes during a routine restart.
