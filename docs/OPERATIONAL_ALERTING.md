# MAST professional operations and alerting

**Status:** Production Koyeb Worker
**Last reviewed:** 22 September 2026

MAST runs as a paid Koyeb Worker. It has no public inbound HTTP health contract. HIVE monitors the durable R2 heartbeat at `state/mast/scheduler-state.json`.

## Excellence controls

The scheduler state records tick lag, delayed ticks, successful and failed jobs, duplicate prevention, per-job failure streaks and a bounded review queue. Repeated failures send one central event when the configured threshold is first reached.

Operator control is stored separately at `state/mast/operator-control.json` in the `metasystem` bucket:

```json
{
  "schedulerEnabled": false,
  "maintenanceMode": true,
  "reason": "planned maintenance",
  "updatedAt": "2026-06-17T12:00:00Z"
}
```

The environment-level `SCHEDULER_ENABLED=false` remains the strongest stop. R2 operator control allows a controlled pause without redeploying. Removing the control object returns MAST to the environment default.

## Alert variables

```env
MAST_OPERATOR_CONTROL_OBJECT_KEY=state/mast/operator-control.json
MAST_FAILURE_REVIEW_THRESHOLD=3
MAST_REVIEW_QUEUE_LIMIT=50
OPS_ALERT_WEBHOOK_URL=https://<hive-api>/v1/ops/events
OPS_ALERT_WEBHOOK_TOKEN={{ secret.OPS_EVENT_INGEST_TOKEN }}
OPS_ALERT_TIMEOUT_MS=8000
```

## Deployment notifications

The Koyeb deployment-watch workflow runs after a successful MAST CI workflow on `main`. Configure the GitHub `Koyeb` environment secret `KOYEB_TOKEN`, environment variable `KOYEB_SERVICE` (the MAST service UUID), and optional environment secrets `OPS_ALERT_WEBHOOK_URL` and `OPS_ALERT_WEBHOOK_TOKEN`. The watcher polls the paid production Worker deployment and emits a redacted HIVE event on failure, unhealthy state, sustained degradation or timeout.

The existing Worker/API smoke reads the authenticated loopback `/jobs` endpoint
after confirming the deployed Git revision. Its retained `worker-api-smoke.log`
includes a `mast.acceptance_schedule.observed` receipt with the effective weekday,
Friday podcast, weekend newsletter and Thursday promotion schedules. This records
runtime overrides rather than assuming repository defaults. Only job identity and
schedule fields are emitted; credentials, URLs and job payloads are omitted. The
probe is read-only and does not execute a scheduled job.

`KOYEB_TOKEN` and `KOYEB_SERVICE` are mandatory for automatic production verification. Missing either fails the job with only the missing variable name exposed. After the exact native deployment watch passes, the own-worker smoke executes inside Koyeb, checks `KOYEB_GIT_SHA`, verifies the authenticated local schedule with the existing `CRON_ADMIN_TOKEN`, and reads the matching fresh durable MAST scheduler heartbeat through its configured R2/SAGE state path. Missing configuration, mismatched source or stale/unverified scheduler evidence fails the own deployment attestation. Its smoke log and own-deployment receipt are retained for 90 days, with ecosystem smoke and mutations explicitly not run.

The separate full ecosystem smoke retains the downstream checks and requires the Worker's Koyeb-resident `RMS_API_KEY` and `HIVE_ADMIN_BEARER_TOKEN`, never copied to GitHub. It is dispatched by the own deployment watcher only when the fresh durable HIVE and RAMS lifecycle observations are both ready. Intentional standby defers this smoke and unknown evidence leaves it unverified; only the separate successful full smoke can certify the complete downstream health/policy and GREEN / ALLOW evidence. Neither smoke wakes services or executes a MAST job. HIVE-UI's separate deployed-integration workflow covers login and handoff with its own access key. Alert delivery remains non-blocking and cannot replace or weaken those gates.

Run `node --test test/deployment-workflow-contract.test.js` for deterministic checks. On failure, correct the named Actions configuration, confirm the Koyeb service/token scope and expected SHA, then rerun the post-CI watcher; never infer deployment success from an alert or dispatch alone.

## Recovery

1. Set maintenance mode or `schedulerEnabled=false` in the R2 control object.
2. Inspect `reviewQueue`, `failureStreaks`, `recentResults` and the downstream provider evidence.
3. Do not delete run keys. They are replay protection.
4. Repair the downstream contract and run one deliberately selected job.
5. Clear maintenance mode only after its result and the next heartbeat are healthy.

### Independent SAGE receipt custody (staged, default off)

`OPS_EVENT_MAST_SAGE_ENABLED=true` selects only the fixed HTTPS SAGE operational-event endpoint; `OPS_EVENT_MAST_TOKEN` must be a dedicated MAST producer credential, not the legacy HIVE bearer. Neither setting is required when the flag is off. No live activation is implied. The existing single authoritative MAST scheduler ledger retains the exact projected event and reserves each attempt before sending. Only the exact HTTP 202 accepted/persisted receipt with matching event ID reaches delivered state. A timeout or ambiguous receipt permits at most three bounded attempts over 15 minutes; the existing tick checks one pending envelope, not the business job. A permanent rejection, exhaustion or stale record is held; no automatic historical replay. At most 100 rows are retained, with delivered rows eligible for eviction; unresolved rows are not evicted, and full unresolved capacity explicitly rejects new notification admission (primary job outcome remains unchanged). An invalid startup registry still prevents the scheduler from running; its first notification is retained but no retry tick is started until the ordinary scheduler can run. Status shows counts only, not payloads. Raw provider failures, response bodies, credentials and arbitrary URLs remain out of the SAGE projection. The original MAST failure evidence is retained independently. The SAGE edge route and scoped producer credential must be separately verified before enabling this setting.

### GitHub producer migration (default off)

Set repository variable `OPS_EVENT_GITHUB_SAGE_ENABLED=true` only after the exact independent SAGE GitHub producer identity and durable receipts have been verified. Bind the dedicated `OPS_EVENT_GITHUB_TOKEN` to the existing workflow environment; do not reuse any runtime, wake or operator token. Selected mode sends only a fixed event projection to the exact SAGE /v1/ops/events route and requires HTTP 202 with ok, accepted, persisted and the exact event ID. The producer does not retry or fall back to the direct origin on an unverified outcome. The existing legacy configuration remains untouched until separately staged cutover; HIVE does not need to be awake for accepted SAGE events. CI failure or deployment failure remains independently authoritative.
