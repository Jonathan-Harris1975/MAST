# MAST production operations

**Status:** Paid Koyeb production Worker  
**Last reviewed:** 22 September 2026

MAST is deployed as a Worker and maintains its own scheduler loop. HIVE monitors `state/mast/scheduler-state.json` in the `metasystem` R2 bucket and classifies health from heartbeat age, failure streak and operator-control state. MAST's `/livez`, `/readyz` and authenticated operational/job handlers have no public inbound route on Koyeb Worker; use them only in a local or otherwise reachable diagnostic environment.

## Routine checks

1. Confirm the Koyeb Worker deployment and its own fresh durable heartbeat are healthy. When HIVE is naturally available, its authenticated `/v1/system/repo-health?force_refresh=true` should report MAST as a healthy `background_worker` with source `r2_s3` (or `r2_public`).
2. Confirm `lastTickAt` advances and tick lag remains bounded.
3. Review failure streaks, duplicate-prevention count, recent results and the review queue.
4. Keep durable R2 state and run keys intact; they provide replay protection across restarts.
5. Use the separate R2 operator-control object for maintenance or an immediate scheduling pause.
6. Confirm AIMS-facing jobs resolve through the configured `AIMS_BASE_URL`; operators must not maintain per-job AIMS origins.
7. Confirm the automatic post-CI watcher observed the expected Koyeb source SHA, authenticated local schedule and matching fresh durable R2 heartbeat from the MAST Worker before accepting its own deployment attestation. The full ecosystem-smoke attestation remains separate; standby or unknown downstream lifecycle evidence is not GREEN / ALLOW and does not justify waking an on-demand service. Check HIVE-UI deployed-integration separately for login and handoff.

Missing `KOYEB_TOKEN`, `KOYEB_SERVICE`, the expected commit SHA, Koyeb-resident `CRON_ADMIN_TOKEN` or verified durable scheduler state fails the own deployment watcher; no automatic `main` path silently skips verification. The separate full ecosystem smoke also requires the Worker's Koyeb-resident `RMS_API_KEY` and `HIVE_ADMIN_BEARER_TOKEN`. GitHub's `Koyeb` environment supplies the service ID and control token only. Run `node --test test/deployment-workflow-contract.test.js` for the credential-free workflow contract. Container CI also scans the built `mast:ci` image and rejects fixable High/Critical OS or library vulnerabilities while retaining the readable report.

## Canonical AIMS cut-over

`AIMS_BASE_URL` is the single service origin for all AIMS jobs, managed AIMS pre-triggers and the AIMS lifecycle `/livez` probe.

For staging, migration or emergency endpoint replacement:

1. Configure the replacement origin, for example `AIMS_BASE_URL=https://replacement.example`.
2. Keep the value origin-only. A trailing slash is normalised; embedded credentials, paths, query strings and fragments are rejected.
3. Run `node --test test/aims-base-url-contract.test.js` and the full `npm test` suite before deployment.
4. Deploy without editing individual job paths.
5. Confirm the HIVE R2 heartbeat, then inspect MAST's local job registry and durable results to verify representative RSS, Outreach, audit, operation and pre-trigger jobs use the replacement origin.
6. Run `npm run ecosystem:smoke` from an appropriately configured environment, or use the GitHub **Ecosystem smoke** workflow.
7. Review HIVE operational events and MAST recent results, including the actual `suite-health-ping` result, before closing the cut-over.

Rollback is the same operation in reverse: restore the previous `AIMS_BASE_URL`, redeploy and repeat the contract/smoke validation. There is no list of per-job URLs to repair.

## Failure and retry behaviour

HTTP execution uses bounded timeouts and retries. Jobs that must not be replayed through generic HTTP retry set their own retry policy. Accepted asynchronous AIMS and HIVE operations are polled until terminal completion; `failed` and `completed-with-failures` are not treated as successful cycles. The HIVE full-estate repository refresh additionally validates the terminal payload: `repository_count=8`, `completed_count=8`, `failed_count=0`, `ok=true`, and the result set must contain exactly `HIVE`, `HIVE-UI`, `AIMS`, `AIMS-UI`, `RAMS`, `MAST`, `IRS`, and `Website`. Catch-up windows allow bounded recovery after scheduler interruption, while durable run keys prevent duplicate execution of the same governed window.

## Recovery

Pause scheduling, inspect the failed downstream contract, run one deliberately selected job, then resume only after the job result and subsequent heartbeat are healthy. For Blotato lane recovery, MAST calls the governed `/blotato/shorts/:lane/schedule` route; it does not use `/publish-now` in production.

Do not delete run keys during recovery. Full alerting, operator-control and deployment-watcher instructions are in [`OPERATIONAL_ALERTING.md`](OPERATIONAL_ALERTING.md).

## Automated content continuity backstops

MAST retains the 04:00 weekday AIMS operation and Friday podcast operation as the canonical creation triggers. Each existing AIMS operation has a daily durable receipt and bounded recovery budget. Confirmed successful tasks are reused, unfinished tasks are recovered, and the force-rerun flag is not used.

For each weekday AM window, MAST rechecks at **06:30** and **08:25** Europe/London. The Friday PM podcast window is rechecked at **10:30** and **13:00**. These are guarded reconciliations, not new content runs. Each sends at most one POST per check and inspects the terminal AIMS job, not the HTTP acknowledgement. Backstops carry the canonical operation's idempotency key while retaining distinct scheduler run keys. Speculative HTTP POST retries are disabled for all canonical and backstop operation triggers.

Blotato receives separate AM checks at **07:50 / 09:15** and PM checks at **11:50 / 14:10**. The catch-up windows leave a buffer before the earliest configured post. Friday still prepares weekend videos in its AM operation; the standalone checks do not start weekend content. Recovery takes precedence over other newly due heavy jobs but never interrupts one already running.

For AI Edge weekend delivery, the original Saturday **17:10** and Sunday **05:10** jobs have backstops at **17:25 / 17:40** and **05:25 / 05:40**. These remain before the source-of-truth **17:55 / 05:55** cut-off. AIMS's durable delivery lease treats already-confirmed sends as no-ops and holds ambiguous handoffs for reconciliation.

Ordinary scheduled jobs now treat explicit failed JSON acknowledgements as failures, even when the HTTP transport reports 200. After an observed failure, scheduler retries are spaced 5, 15, 45 and then 60 minutes apart within the original catch-up window, rather than blindly resubmitted on every 20-second tick. A previously confirmed success blocks a repeat even if the durable run key was interrupted. Provider-specific idempotency remains mandatory for any write. Immediate HTTP retries are reserved for safe read operations and explicitly opted-in endpoint contracts; ordinary POST jobs instead rely on paced, deterministic scheduled recovery. HTTP 4xx errors other than 408/429 do not trigger transport retry bursts.\n\nAIMS content windows and accepted asynchronous jobs are observed using non-blocking terminal monitors. The scheduler continues its 20-second tick and can dispatch unrelated due jobs while an operation runs for hours. Active monitors retain their per-job in-flight guard and emit terminal success/failure into durable R2 recent results. Concurrent state snapshots are saved in order; a new scheduler tick reporting a `pending` monitor is **not** evidence of successful publication.

These checks are additional recovery opportunities, not guarantees against provider outages beyond the permitted window. They do not increase Blotato render caps, issue extra KDP writes, or replay outreach campaigns. Provider-specific reconciliation and budget constraints remain authoritative.

## Read-only production Worker smoke

The Koyeb Worker smoke accepts only GET/HEAD requests. It checks MAST's exact deployed SHA and fresh R2 heartbeat, RAMS liveness/readiness plus its existing storage/admission policy, HIVE readiness/provider/governance state, and SQL/D1 read-only diagnostics. It does not wake a service, admit a remediation job, or run database write/delete probes. Missing or unhealthy dependencies fail visibly; no production recovery is inferred from runtime health alone. The deployment-phase Production Manager deferral remains limited to the existing self-referential release gate.

The default full UI smoke also avoids business-data mutation; its existing login and handoff exchanges establish only bounded authentication sessions. The old functional wake/admission/write-delete probes remain available through the explicit `node scripts/ecosystemSmoke.js --functional-probes` diagnostic option, which the existing local CI checks exercise. The Worker mode rejects that option, and production workflows do not use it. No new environment values, services, credentials or recurring jobs are needed. OIDC remains smoke-only and does not establish provider trust or federation.
