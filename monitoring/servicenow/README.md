# ServiceNow developer sandbox for Signal

Use [ServiceNow in Signal](http://127.0.0.1:4173/#servicenow) to check the state and priority of **one synthetic Field Assist incident**. This integration targets personal developer instances only. No customer telemetry, report text, email addresses, tokens, traces or logs go into the ticket. No background job sends real alerts, assigns people, resolves tickets or changes IAM access.

## Run locally

Install the pinned dependencies with `npm ci` and follow [Phase 1](../phase1/README.md) to start Field Assist and local telemetry. Create a private, gitignored `.env.servicenow.local` file in the Signal root. Replace the developer number with your personal instance.

```dotenv
SERVICENOW_INSTANCE=dev123456
SERVICENOW_ALLOW_TEST_WRITE=0
```

Restart `npm run monitoring:phase1` after changing the configuration. The tab is hidden when there is no developer instance and in AWS internal mode. Keep the local dashboard on loopback. An invalid instance name fails closed.

1. Open the [Developer Portal](https://developer.servicenow.com/dev.do) and select **Your instance**. Wake the sandbox if necessary.
2. In Signal choose **ServiceNow**. For a one-off test enter the instance username and instance password in the local form. The portal's web login is separate. Keep credentials out of chat, source control and tool calls. The form submits to the loopback server, which authenticates one operation over HTTPS. Signal does not save the password. Prefer a scoped integration account.
3. Choose **Check status**. The connector selects only `sys_id,number,correlation_id,state,priority` from the [ServiceNow Table API](https://www.servicenow.com/docs/r/api-reference/rest-api-explorer/c_RESTAPI.html). A successful read changes the source to Signal MCP. A receipt labelled REST API Explorer was recorded from a signed-in developer API response. A stored receipt alone does not indicate an active connection.
4. For a separately approved write test on an empty instance, set `SERVICENOW_ALLOW_TEST_WRITE=1` and restart. Review the fixed preview and choose **Create test incident**. Return the setting to zero and restart after testing. The button is hidden once a receipt exists. Signal preserves the ticket as evidence.

The server writes only the validated record identifiers, state, priority, source and timestamp to `.signal-servicenow/<instance>.json`. Refresh is manual. After an authentication failure the previous receipt stays visible. HTTP 401 calls for an instance credential, and HTTP 403 requires the correct incident table and field ACLs. A disabled or hibernating instance may need to be woken in the portal.

## MCP hosts

The dashboard uses the official SDK with a linked in-memory client and server per request. The same server is available over [stdio](https://ts.sdk.modelcontextprotocol.io/server) for a trusted local MCP host. Launch Node directly from the project root to keep stdout reserved for JSON-RPC.

```sh
node --env-file-if-exists=.env.servicenow.local monitoring/servicenow/stdio.js
```

Inject a short-lived scoped `SERVICENOW_TOKEN` or an instance `SERVICENOW_USERNAME` and `SERVICENOW_PASSWORD` via a trusted secret manager into the host process. Do not put secret values in command arguments or host JSON. Access tokens require separate ServiceNow provisioning and renewal. If these variables are supplied to the dashboard process, local users of the dashboard can exercise the configured tools. Use only on a trusted workstation.

| Tool | Behaviour |
| --- | --- |
| `signal_get_test_incident` | Takes an empty object. Checks the fixed correlation ID and reconciles a single match. |
| `signal_ensure_test_incident` | Requires the write flag, authentication and `{"confirm":true}`. Reads first, creates only if absent, then reads back and verifies the record ID. |

The test key is `signal-field-assist-sandbox-v1`. An exclusive local marker serializes creates on the same filesystem. If the result is ambiguous the connector retains the marker and only reconciles by reading. Investigate the correlation ID, ACLs and pending request on the instance before manually clearing a stale marker. Separate hosts would need a server-side uniqueness constraint for stronger guarantees. The operational telemetry backend remains local.

## Verification

Run `npm run monitoring:servicenow:test` for SDK negotiation, simulated Table API responses, read-only enforcement, duplicate prevention, reconciliation, misconfiguration and credential handling. The tests use temporary directories and do not contact a real instance. Run `npm run monitoring:p0:verify-source` for source checks. Test against a live developer sandbox separately using the dashboard.
