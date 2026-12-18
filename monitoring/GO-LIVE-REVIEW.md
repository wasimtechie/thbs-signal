# Signal | Go-live review

18 December 2026 · Internal applications first · Field Assist and Needle 3

**Decision — Continue supervised testing with synthetic data. Hold production on-call, automated changes and promotion of the trained model.** The biggest launch risk is a missed failure. During the review Field Assist was unreachable. An operator watching Overview and Alerts would have had no clear reason to open Applications, the page that showed the problem.

The first release should answer one question reliably. **When a technician submits a visit, did it reach the supervisor, and if it failed, who is handling it?** Use that journey to judge the monitoring, agent and handover experience together.

## What can we show today?

| Audience | Recommendation | Boundary |
| --- | --- | --- |
| Internal product demo | Go | Show the local lab, simulated devices, incident replay and offline model evaluation. Label the launch video as a lab preview. |
| Field Assist team | Conditional | Run read-only alongside existing monitoring after the Field Assist checks below. Keep a named human responsible for escalation. |
| Network on-call | Hold | Prove maintenance expiry, fault routing, deduplication and recovery with the devices and collectors in scope. |
| Enterprise rollout or autonomous actions | Hold | Prove independent monitoring, permissions, data controls, rollback and reliable outcomes before expanding access. |

The [internal UI](public/app.js#L45) exposes **Applications and Agent monitoring**. The [pilot smoke test](phase1/smoke.js#L69) deliberately checks that workspace and Knowledge Base endpoints are unavailable. The local network lab, incident controls, model training and [developer ServiceNow integration](phase1/README.md#L47) should be described separately. Keep those boundaries until each capability has an approved use case and a test.

**Keep the strongest part of Signal.** Once Field Assist was running again, I could follow a 6 ms health request into a 5 ms PostgreSQL span and its HTTP 200 log. Network replay also preserves useful poll evidence. Bring that evidence into the incident the operator is already working on.

## Release blockers by scope

### 1. A monitored app can be down without an obvious alert

**Observed locally.** Applications showed “API & PostgreSQL unreachable” with zero requests and zero server errors. Overview showed synthetic checkout activity. Alerts offered a link to the telemetry backend. Signal's own health endpoint remained ready. That is useful for checking Signal itself, but an operator also needs a clear view of Field Assist and the age of its evidence. The combined probe alone cannot identify which dependency failed.

**Fix and prove — application and monitoring owners.** Put application reachability, telemetry freshness and the last successful user journey on the landing page. Distinguish idle, unavailable and unknown. Run a synthetic check from outside the application's failure domain. Separately stop the app, interrupt telemetry and leave the app idle. Expect an availability incident, a telemetry warning and a healthy idle state respectively. Show owner, first failure, last success, alert receipt and recovery evidence. Confirm recovery using fresh successful probes.

The [AWS template already includes a target availability alarm](phase1/README.md#L103). Test the recipient subscription and delivery separately. A healthy target can still fail to submit a visit.

[Health endpoint](server.js#L79) · [Overview and Alerts](public/app.js#L264) · [Field Assist status](public/p0-ui.js#L714)

### 2. A technician's incomplete visit can disappear

**Reproduced in isolation.** A delivered Needle 3 extraction with a journey ID and no server request produced zero visible journey events. The query selects recent journeys from API activity alone. In a second fixture, a failed submission returned 500, then a dashboard request returned 200 for the same journey. The UI uses the most recent event for the badge, so it can show a green 200 while the visit remains unsubmitted.

**Fix and prove — mobile and API owners.** Start the timeline from either source. Track extraction, pending submission, accepted submission and supervisor visibility as distinct steps. Show “delivery unknown” if the evidence ends. Allow for offline work and drafts. Escalate an overdue submission only when there is evidence of intent to submit. Test delayed sync, duplicate retries, out-of-order events, a failed submit followed by an unrelated success, and a successful retry. Require one visit record and evidence that the supervisor can read it.

Because [mobile reporting is best effort](phase1/README.md#L11), missing telemetry alone cannot establish that a technician lost a visit. Use an application receipt as the authoritative record and reconcile delayed observations against it.

[Journey selection](p0/field_assist.py#L144) · [Summary badge](public/p0-ui.js#L699)

### 3. A network fault can stay silent after maintenance

**Reproduced in isolation.** Four failed polls at 0, 15, 30 and 45 seconds opened an incident in the control case. With maintenance ending at 25 seconds, the failure confirmed at 15 seconds stayed suppressed through both subsequent failures. No incident was created. The code checks maintenance when the fault first opens.

**Fix and prove — network owner.** Recheck suppression on expiry and the next poll. For a continuing confirmed failure, open one incident and deliver one initial notification. Keep the original failure time. Test recovery within maintenance, overlapping windows, repeated polls and collector restart. Also detect an overdue collector independently so missing polls cannot look like a healthy fleet.

[Fault state transitions](p0/reachability.py#L31)

### 4. Detection, ownership and recovery are separate journeys

**Observed and source-reviewed.** Network operations showed 21 reachable devices, zero active alarms and two open manual incidents. An incident can legitimately outlive an alarm, but the page did not explain the remaining work. Inspecting a poll incident showed raw detection and resolution IDs. The separate Incidents screen uses scenarios. Triage requires a completed checkout probe. The reviewed alert sender handles checkout events, and the ServiceNow demo checks one synthetic Field Assist ticket. None of this demonstrates delivery for a router failure.

**Fix and prove — operations owner.** Give every case a shared link, owner, affected service, timeline and next action. Keep signal cleared, user impact verified and case closed separate. Link related traps and polls without discarding evidence. Repeat a fault while the delivery destination is unavailable. Verify one durable case, visible delivery failure, a retry, one receipt and an acknowledgement by the intended person. Test escalation when nobody acknowledges. A tested manual handover is sufficient for a supervised trial.

[Poll incident](public/operations.js#L314) · [Triage prerequisite](p0/api.py#L660) · [Alert events](p0/alert_delivery.py#L18) · [ServiceNow scope](public/p0-ui.js#L761)

### 5. The copilot can silently answer a smaller question

**Observed locally.** I asked which router had higher p95 latency over one hour, lab-router-01 or lab-router-05. The answer supplied only lab-router-01 at 13.62 ms and a 1/1 reachability count. The code selects the first matching name. An unrecognised name can also widen the scope to the fleet.

**Fix and prove — agent owner.** Resolve every requested target before running tools. Display the metric, time window, samples and evidence for each target. Calculate comparisons in code. If the data cannot support a conclusion, identify the missing evidence. Test reversed names, unknown names, one silent device and conflicting observations. Require correct scope or an explicit request for clarification.

[Copilot context](p0/network_copilot.py#L60)

### 6. A completed training job can still yield a poor model

**Observed in the saved 14 December offline evaluation.** The job succeeded. Neither model handled uncertainty reliably on this small synthetic set.

| Held-out measure | Original Needle 3 | Trained candidate |
| --- | ---: | ---: |
| Exact matches | 7/12 | 7/12 |
| Predictions on 3 cases where the model should abstain | 2 | 2 |
| Mean latency per case | 55 ms | 64 ms |

Both models predicted “passed” when the engineer could not confirm the verification result. Both predicted “completed” when the dispatcher asked for confirmation. These were offline predictions. The review found no evidence that these examples changed a live visit. The candidate's confidence is uncalibrated. Twelve examples cannot establish field accuracy.

**Decision — model owner.** Keep the candidate out of the app. Show “Training complete · No improvement · Hold” in Knowledge Base. Require human confirmation for completion and pass decisions. Add independently labelled examples of negation, questions, corrections, uncertainty and missing information. Require zero false completions or passes on the agreed safety cases, evaluate performance by field and language, calibrate confidence and test rollback before a limited rollout.

[Saved results](../launch/comparison.json) · [Test examples](public/needle-training-example.jsonl#L32) · [Comparison UI](public/p0-ui.js#L584)

### 7. Agent recommendations and recoveries need stronger evidence

**Source review.** Signal reads the latest job and latest root run separately. A denied or queued retry can appear beside an earlier run's advice and cost. The sandbox checkout recovery checks database state and a seeded order. That check alone cannot prove the affected user can complete a fresh checkout.

**Fix and prove — automation owner.** Bind every run, tool result and cost to its job. After a successful run, deny the next request and check that no earlier advice or charges appear under it. Require a new consumer-side probe after the change. If the change succeeds but the probe fails, keep the case open and follow the approved rollback or escalation plan.

[Job and run lookup](p0/api.py#L644) · [Denied runs](p0/agent_runtime.py#L229) · [Postcheck](p0/worker.py#L260)

## User experience changes in priority order

| Where I lost context | Change |
| --- | --- |
| Overview, Applications and Alerts told different parts of the outage story. | Start with affected journeys, impact, evidence age, owner and next action. Open the case directly from the alert. |
| “Live mobile calls” showed the previous day's last call. | Show last call age and collector health separately. Label real mobile, simulated, replay and offline evaluation data at the point of use. |
| Searching for a visible router returned “No matching pages or services.” Opening a Field Assist trace left the URL at the Applications page. | [Expand search](public/app.js#L565) to devices, cases, visits and traces. [Persist the selection](public/app.js#L492) and time window in a permission-checked link. Test a shift handover in a second browser. |
| Incident views used different actions and raw identifiers. | Give the operator one inbox. Replace UUIDs with readable evidence links and keep IDs available to copy. Explain why a cleared case is still open. |
| Model monitoring, training and incident triage all use success labels. | Separate runtime status, prediction quality, model release status and verified business outcome. Distinguish reference documents from training datasets. |

## The agentic feature I would build first

**A Field Assist investigator that follows one failed visit through to verified recovery.** Give the agent the visit ID, authorised scope, time window and a bounded set of read-only tools. Let it check sync, API traces, database results, collector health, recent releases and model versions in parallel.

An illustrative result for the operator would read as follows.

> **Visit pending after a failed submission.** The phone extracted an outcome. The submit request returned 500. A later dashboard request succeeded, but there is no receipt for this visit. The database cause is unconfirmed. Check the failed request's database span and look for an existing receipt before retrying.

1. **Investigate.** Show evidence for and against each explanation. Ask for one discriminating check when the cause is unclear. Stop on missing access, stale evidence or a time or cost limit.
2. **Recommend.** Draft the case and route it to the service owner. Show the proposed action, exact target, expected effect, risk and rollback. Require explicit, time-limited approval for any change.
3. **Verify.** Read back the result from the supervisor's path. If it is still missing, escalate with the evidence already collected. Keep the operator in control of closure.
4. **Learn.** Let the operator correct the diagnosis. Turn reviewed, redacted incidents into replay tests for the next agent version. Track time to first useful evidence, unsupported conclusions, missed failures, false closures, human corrections and cost per verified recovery.

Run this in shadow mode first. Compare its conclusions with human investigations on the same cases. Advance to visible suggestions only after reviewing errors. Consider narrow, reversible automation separately for each approved action.

## Evidence needed for the release decision

- **Internal Field Assist trial** — Demonstrate the outage, idle, telemetry-loss and failed-visit tests above. Have a second operator take over from a link. Verify a real receipt through the agreed internal channel. Keep existing monitoring active.
- **Before real company data** — Verify named access and denied-role tests, minimise captured inputs and outputs, check console logs, define retention and demonstrate deletion. The [pilot design](phase1/README.md#L51) shares a task between both apps and has no automated application-record purge. Test an independent alarm while both apps are unavailable.
- **Before relying on Signal for on-call** — Build from a clean revision. Repeat integration, backup, restore and upgrade rollback drills for current application and telemetry storage. Record recovery time and data loss against agreed targets. [Earlier sign-off](p0/SIGNOFF.md#L5) covered seven migrations. The tree now includes [migration 015](p0/migrations/015_monitored_devices.sql). [Source checks](../.github/workflows/p0-source.yml) alone cannot establish operational readiness.
- **Before agent write access** — Demonstrate denial, expiry, duplicate requests, cost limits, interrupted execution, failed verification, rollback and a tested stop control. Record the approving person and the exact action taken.

**Review scope.** Local browser walkthrough, selected implementation paths, saved model results and isolated PostgreSQL reproductions using the application functions. Temporary data was rolled back. No production traffic, cloud deployment, physical-device reliability, external notification delivery or full security assessment was verified in this review.
