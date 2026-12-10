# Run Signal with local SigNoz

The local stack uses SigNoz Community Edition v0.153.0, its OpenTelemetry collector, ClickHouse, and PostgreSQL. Docker publishes the SigNoz UI on [localhost:8080](http://127.0.0.1:8080) and OTLP/HTTP on `127.0.0.1:4318`. The stack has its own Compose project and named data volumes.

From the repository root, install [Foundry v0.5.0](https://github.com/SigNoz/foundry/releases/tag/v0.5.0) and start Docker Desktop. Generate the local configuration once. Keep this file for future starts so PostgreSQL can reopen its existing volume with the same password.

```sh
if [ ! -e .env.signoz-local ]; then
  (umask 077
   printf 'SIGNOZ_LOCAL_ADMIN_EMAIL=admin@signal.local\n'
   printf 'SIGNOZ_LOCAL_ADMIN_PASSWORD=Signal!%s\n' "$(openssl rand -hex 20)"
   printf 'SIGNOZ_LOCAL_POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 24)"
   printf 'SIGNOZ_URL=http://127.0.0.1:8080\nOTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318\n'
  ) > .env.signoz-local
fi
(cd monitoring/local && foundryctl forge -f casting.yaml)
docker compose --env-file .env.signoz-local -f monitoring/local/pours/deployment/compose.yaml up -d
```

Once SigNoz's `/api/v1/health` endpoint is ready, provision the viewer service account and start Signal. Stop any existing demo dashboard on port 4173 first.

```sh
node monitoring/local/connect.js
npm run monitoring:live
```

Start the test stream in a second terminal. It sends healthy batches and occasional failure batches every 15 seconds. Signal refreshes every 10 seconds while the window is active and no detail dialog is open. Metrics are aggregated in SigNoz, so they can first appear after the current minute bucket closes.

```sh
npm run monitoring:stream
```

Open [Signal](http://127.0.0.1:4173). **Overview** and **Metrics** read the three synthetic checkout gauges. **Logs** shows INFO and ERROR entries. Open a trace ID from an ERROR row to inspect its matching span and correlated logs. To send a single failure on demand, run `node --env-file=.env.signoz-local monitoring/pilot/emit.js --failure`.

The native SigNoz UI uses the local admin email and password in `.env.signoz-local`. Signal uses the stored viewer service account key on the server. To stop the stream and dashboard, press Ctrl+C in their terminals. To stop the Compose stack while retaining stored telemetry, run:

```sh
docker compose --env-file .env.signoz-local -f monitoring/local/pours/deployment/compose.yaml stop
```
