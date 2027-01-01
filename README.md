<!-- Trusted branch-controller replay of the validated MAST smoke decoupling change. -->
# MAST

MAST is the master automation scheduler for the Jonathan Harris ecosystem. It runs on Node.js 22, evaluates governed schedules in the `Europe/London` time zone, triggers AIMS and HIVE operations over HTTP, controls RAMS wake/standby windows through Koyeb, and persists scheduler state in Cloudflare R2.

Guest Article Outreach (Monday/Wednesday/Friday 09:00) and Book Feature Outreach assessment (Tuesday/Thursday 09:00) are registered separately in Europe/London and both default to manual. Only after the relevant AIMS migrations and endpoints are deployed, controlled live-test acceptance is complete, and an operator explicitly approves activation, set `MAST_GUEST_ARTICLE_OUTREACH_ENABLED=true` or `MAST_BOOK_FEATURE_ASSESSMENT_ENABLED=true` as appropriate. The Book Feature assessment job verifies a terminal result and zero outbound messages; scheduler activation does not authorise prospect delivery. While the normal schedules are manual, a separate 09:05 controlled-acceptance schedule is available without enabling either normal job (disable it with `MAST_CONTROLLED_OUTREACH_ACCEPTANCE_ENABLED=false`). It can assess a test only when AIMS verifies the approved single inbox, one-per-run/day caps, and no existing test item. These jobs never authorise a pilot or send to prospects.

## Architecture

MAST has four main runtime responsibilities:

1. **Schedule evaluation.** `src/jobs.js` defines the governed job registry and `src/scheduler.js` decides when each job is due, prevents duplicate execution and applies bounded catch-up windows.
2. **HTTP execution.** Scheduled and manual jobs call downstream services with the configured authentication token, timeout/retry policy and response contract. Accepted asynchronous AIMS work is polled until it reaches a terminal state.
3. **Durable state and observability.** Production heartbeat, run keys, recent results, failure streaks, review state and operator control are stored in the configured Cloudflare R2 metasystem bucket. Structured logs and HIVE operational events provide failure evidence without exposing credentials.
4. **Service lifecycle control.** AIMS and HIVE remain online continuously. RAMS is resumed for bounded audit/remediation windows and can return to standby after terminal completion.

The production container is built from `Dockerfile`, runs as a non-root user on Node.js 22.23.2 and exposes the MAST HTTP API on port 8000. `/livez` is the container liveness endpoint and `/readyz` reports scheduler/configuration readiness.

## Canonical AIMS service origin

`AIMS_BASE_URL` is the **single canonical AIMS service origin**. Every AIMS-facing job, managed pre-trigger and AIMS lifecycle health probe derives its URL from that value. Do not edit individual job URLs during staging, hostname migration or emergency cut-over.

Examples:

```env
AIMS_BASE_URL=https://replacement.example
```

A trailing slash is accepted and normalised. The value must be an absolute `http` or `https` origin with no embedded credentials, path, query string or fragment. Production endpoint overrides must use HTTPS. Invalid origin values fail during configuration/job construction rather than producing a partially migrated scheduler.

AIMS paths remain defined per job, for example `/ops/run/monday-am`, `/outreach/batch/next`, `/audits/monthly/website` and `/livez`. Path construction is root-relative and cannot switch the request to a different origin.

## Production scheduling model

### Weekday AIMS schedule

The current architecture has **six consolidated operation triggers**:

- Monday-Friday AM at **10:00 Europe/London**
- Friday podcast-only operation at **07:00 Europe/London**

`MAST_PODCAST_OPERATION_TIME` controls the Friday podcast start (default `07:00`). It gives the standard-tier podcast enough runway to complete by the preferred 14:00 target while preserving Friday's fresh news and weather inputs. It replaces `MAST_FRIDAY_PM_OPERATION_TIME`; the `friday-pm` operation ID and weekly Friday cadence are unchanged.

 AIMS owns sequencing inside each content window. An explicit terminal, non-retryable failed AIMS response consumes that schedule window while retaining the failure result; MAST does not replay it on every tick. Retryable and unclassified failures retain normal recovery, and the next scheduled day has a separate run key. Individual RSS, Zernio, Blotato, blog and weekday newsletter routes remain manual recovery controls. Friday also prepares both AI Edge weekend editions. MAST delivers the prepared Saturday debate at 17:10 and Sunday reflection at 05:10 Europe/London, with 30-minute recovery and no weekend generation. See [weekend newsletter scheduling](docs/NEWSLETTER_WEEKEND_SCHEDULE.md). Guest Article Outreach is registered for **09:00 Europe/London on Monday, Wednesday and Friday** and Book Feature assessment for **09:00 Tuesday and Thursday**. Both remain manual by default; the explicit enable switches described above are required after controlled live-test acceptance. The Book Feature job checks terminal completion and zero dispatched messages. Neither campaign runs at weekends. The five Blotato recovery controls use `/blotato/shorts/:lane/schedule`; production recovery does not call the disabled immediate-publish route. MAST also schedules **07:50 and 09:15 weekday AM backstops** and **11:50 and 14:10 weekday lane-specific PM backstops** through the existing idempotent scheduled routes. These backstops inspect terminal Blotato job status, consume a failed attempt rather than repeatedly charging, and delegate paid-video reconciliation to AIMS. Existing manual controls remain available.

#### Friday preparation and weekend delivery

AIMS generates the weekend social and video assets during Friday's operation; MAST owns bounded weekday recovery, not a separate weekend generation pipeline. Prepared newsletters are delivered at the defined weekend delivery times without regenerating content. Keep weekend maintenance separate from routine production generation. Schedule registry `src/jobs.js`, scheduler state `src/scheduler.js` and the [weekend newsletter contract](docs/NEWSLETTER_WEEKEND_SCHEDULE.md) are authoritative; do not add competing triggers or replay paid renders after an ambiguous response.

### Audit schedule

- **Every Monday at 12:00:** trigger the KDP public audit; at 12:15, refresh the signed-in KDP setup metadata snapshot. Tuesday through Thursday at 12:00, trigger or resume KDP research. AIMS enforces its London time window, audit freshness, search quota, and batch cursor. MAST reports incomplete results as failures.

- **First Friday:** resume RAMS at 19:00 and run the website audit at 19:30, after the 12:30 podcast and its early recovery.
- **Second Friday:** resume RAMS at 19:00 and run the AIMS/content governance audit at 19:30, after the 12:30 podcast and its early recovery.

### Daily cache maintenance

MAST purges the configured Cloudflare cache every day at **02:00 Europe/London**.

### one.com mailbox maintenance

Every **Monday at 12:00 Europe/London**, MAST calls AIMS to permanently empty the server-advertised Trash and Junk/Spam folders for `info@`, `admin@` and `newsletter@jonathan-harris.online`. The job does not retry at the HTTP layer; the scheduler can retry failures within the three-hour catch-up window. It accepts success only when AIMS reports all three governed accounts complete. The retired monthly scheduling overrides are ignored.

At **04:00 Europe/London on day 1**, MAST starts the complete Comms Hub housekeeping cycle. Its strict response policy requires retention health, database janitor, quarantine review, private-storage reconciliation, telemetry/audit archive, backup restore/rotation and Info-mail archive stages to be present and successful. `MAST_COMMS_HOUSEKEEPING_TIME` and `MAST_COMMS_HOUSEKEEPING_CATCH_UP_MINUTES` control this window. The exact confirmation body and the AIMS D1 window ledger prevent an accidental duplicate mutating run.

Every **Saturday at 08:00 Europe/London**, MAST requests the separate quarantine review. That job reports unresolved items and raises AIMS operator notifications; it does not request their deletion. Configure the window with `MAST_COMMS_QUARANTINE_REVIEW_TIME` and `MAST_COMMS_QUARANTINE_REVIEW_CATCH_UP_MINUTES`.

Every **Monday at 08:00 Europe/London**, MAST runs `comms-hub-weekly-quarantine-tidy` against
AIMS `POST /comms-hub/maintenance/quarantine-tidy` with `dryRun:false`. The native scheduler owns
its durable run window, health/preflight/warmup checks, two bounded transport retries, result history
and failure alerts. A twelve-hour catch-up window permits one run after downtime. The response
must confirm successful applied cleanup, rather than a preview. This is an ecosystem job with no
ChatGPT schedule or LLM call. Configure its window with `MAST_COMMS_QUARANTINE_TIDY_TIME` and
`MAST_COMMS_QUARANTINE_TIDY_CATCH_UP_MINUTES`; the defaults require no new environment settings.
AIMS retains unresolved, running and uncertain work, records each closure, and only purges eligible
terminal history after its configured retention (180 days in production). The Saturday review and
monthly housekeeping remain separate jobs.


AIMS owns downstream councils and RAMS hand-off. MAST waits for terminal completion and does not separately schedule individual RAMS remediation pipelines.

### HIVE monthly governance ownership

MAST owns the first-day monthly governance schedule and starts
`POST /v1/monthly-review/generate`. HIVE atomically claims the reporting
period in D1, returns HTTP 202 immediately, then generates and archives the monthly operations and cost report in a background task. MAST polls
`GET /v1/monthly-review/jobs/{period}` until the D1 job is completed or failed.
The POST is configured with zero retries; an ambiguous timeout must be reconciled
before any retry because report writes may already have occurred. This keeps
scheduling in MAST and uses the existing always-on HIVE service, without a second
scheduled worker.

### HIVE governance

The monthly website (first Friday) and AIMS Content Master (second Friday) schedules have four same-month recovery windows, 1, 3, 8 and 13 days later at 21:30 Europe/London, each closing after two hours. Recovery has its own authenticated AIMS route, stable slot key, and pre-POST durable intent; a possibly accepted POST is never replayed within the same slot. AIMS remains authoritative for deduplication, active-session reuse and bounded retry of the failed stage. Deploy the AIMS monthly recovery routes before this scheduler release. RAMS wakes at 21:00 only for an unsettled audit; it is not paused until a verified completion has settled and fresh readiness confirms idle. A completed Council report must contain all three report formats and source evidence, and the linked RAMS run must be terminal before later slots are suppressed. Missing verified completion after the final slot and overnight polling allowance emits a critical operational alert with a stable per-audit/month identity, at most three delivery attempts and a persisted delivery outcome. The alert does not start an audit or carry any prior-month mutations into the new month.

### Optional Website Discovery provider evidence

These additional jobs are absent from the registry by default. Each flag enables only its named lane. All slots use UTC (including during BST) and a 30-minute opening window; there is no late replay, backstop, or forced/manual dispatch. They do not modify the ordinary Council report schedule.

| MAST flag (default off) | Provider | UTC slot |
| --- | --- | --- |
| `MAST_WEBSITE_DISCOVERY_SEO_RECURRING_ENABLED` | SEO Metrics API | Tuesday 20:15 |
| `MAST_WEBSITE_DISCOVERY_SERPAPI_RECURRING_ENABLED` | SerpApi | Tuesday 21:15 |
| `MAST_WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_ENABLED` | OpenPageRank | Wednesday 20:15 |
| `MAST_WEBSITE_DISCOVERY_GOOGLE_INDEX_INSPECTION_RECURRING_ENABLED` | Search Console URL Inspection | Wednesday 21:15 |
| `MAST_WEBSITE_DISCOVERY_CLOUDFLARE_CRAWLER_RECURRING_ENABLED` | Verified Cloudflare Bot Management evidence | Thursday 20:15 |
| `MAST_WEBSITE_DISCOVERY_CLOUDFLARE_SELF_IDENTIFIED_RECURRING_ENABLED` | Cloudflare user-agent observations (not verified bot identity) | Monday 21:15 |
| `MAST_WEBSITE_DISCOVERY_CLORO_RECURRING_ENABLED` | Cloro | Thursday 21:15 |
| `MAST_WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED` | CrawlGraph owned-domain Common Crawl snapshot | Friday 09:40 |

MAST sends an exact provider and UTC date to `POST /ops/website-discovery/provider-recurring` at the configured HTTPS AIMS origin. It uses the existing `AIMS_API_KEY` bearer and the independent `MAST_WEBSITE_DISCOVERY_SCHEDULER_TOKEN` (32–256 visible ASCII characters, no spaces; configured as `WEBSITE_DISCOVERY_MAST_TOKEN` on AIMS). Set neither credentials nor flags merely because code was deployed. Enable a lane only after verifying its exact AIMS deployment, approved scope/provider access, read permission where required, and free allowance or applicable zero-cost entitlement. AIMS alone validates the private owner grant, provider eligibility and remaining budget; MAST sends no grant or vendor credentials.

CrawlGraph's 09:40–10:10 UTC opening leaves time before the ordinary first-Friday Council. It is an offered slot, not a weekly provider fetch. AIMS requires an independently approved pinned release and fresh free-cycle evidence; it never looks for the latest release or resamples a previously attempted scheduled release.

MAST durably consumes a slot before its one POST, never follows redirects and never retries a timeout, non-200 response or invalid receipt. AIMS is the cross-instance deduplication authority for the provider/UTC date. A valid `no_work` or `duplicate` receipt means the scheduler slot settled, not that a fresh observation was collected. Follow separate actions for verified provider data, coverage and the Council’s own report.

MAST runs seven-day HIVE readiness/repository/provider checks plus weekly and monthly governance jobs. HIVE remains online continuously and scheduled HIVE jobs are readiness-gated before execution. Daily governance also verifies HIVE's authoritative `/v1/system/production-manager?force_refresh=true` state is `GREEN / ALLOW`. Retired `/v1/skills/*` routes are intentionally not scheduled. After the second-Friday AIMS audit completes, MAST triggers HIVE's asynchronous `/v1/repositories/refresh-all` workflow and polls `/v1/repositories/refresh-jobs/{job_id}` to terminal completion. A refresh is accepted as successful only when HIVE reports the exact governed catalogue (`HIVE`, `HIVE-UI`, `AIMS`, `AIMS-UI`, `RAMS`, `MAST`, `IRS`, `Website`), all eight results are complete, and none failed. Duplicate scheduler execution cannot start a second in-process refresh for the same job, and the monthly window is consumed after a terminal/transport failure so the expensive full-estate POST is not replayed every tick.

## Configuration

Use `.env.example` as the configuration reference and store secret values in the deployment secret manager, not in the repository.

| Area | Key variables | Purpose |
| --- | --- | --- |
| AIMS | `AIMS_BASE_URL`, `AIMS_API_KEY`, `AIMS_PRETRIGGER_CHECKS_ENABLED` | Canonical AIMS routing, authentication and pre-trigger checks. |
| RAMS/HIVE | `RMS_API_KEY`, `HIVE_BASE_URL`, `HIVE_HEALTH_URL`, `HIVE_ADMIN_BEARER_TOKEN` | Downstream service calls and readiness. |
| Scheduler | `SCHEDULER_ENABLED`, `SCHEDULER_TICK_SECONDS`, `MAST_*_TIME`, `MAST_*_CATCH_UP_MINUTES` | Scheduler cadence and governed operation windows. |
| State | `MAST_STATE_BACKEND`, `R2_*`, `MAST_STATE_OBJECT_KEY`, `MAST_OPERATOR_CONTROL_OBJECT_KEY` | Durable scheduler state and operator control. |
| Koyeb | `KOYEB_TOKEN`, `KOYEB_SERVICE_ID_*`, `KOYEB_POWER_MANAGEMENT_ENABLED` | RAMS lifecycle control and operator recovery. |
| Operations | `OPS_ALERT_WEBHOOK_URL`, `OPS_ALERT_WEBHOOK_TOKEN` | Central HIVE operational event delivery. |

Production uses `MAST_STATE_BACKEND=r2`. Local/ephemeral state is intended for tests or deliberate development operation only.

## Development and validation

Clean install and repository validation:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run secret:scan
npm run perf:gate
npm audit --omit=dev --audit-level=high
```

`npm test` includes the AIMS base-URL contract. That test constructs the full job registry with `AIMS_BASE_URL=https://replacement.example` and verifies every AIMS job follows the replacement origin, including RSS, Outreach, GET/POST controls, audits and managed pre-triggers. It also guards executable scheduler code against reintroducing the historical production AIMS origin.

Docker validation mirrors CI:

```bash
docker build -t mast:ci .
docker run --rm mast:ci node -e "const major=Number(process.versions.node.split('.')[0]); if (major !== 22) process.exit(1);"
```

The CI workflow additionally boots the image with local state, checks `/health`, then scans the actual `mast:ci` image for fixable High/Critical OS and library vulnerabilities. The pinned Trivy gate ignores vulnerabilities for which no upstream fix exists and retains its table report for 90 days; fixable High/Critical findings fail CI. A matching local scan is `trivy image --ignore-unfixed --vuln-type os,library --severity HIGH,CRITICAL --exit-code 1 mast:ci`.

Repository-defined release gates are `.github/workflows/ci.yml`, `.github/workflows/staging-gate.yml`, `.github/workflows/ecosystem-smoke.yml`, `.github/workflows/codeql.yml` and the Koyeb deployment watcher. `npm test` includes deterministic contracts for the watcher, mandatory smoke ordering and image scan.

## Deployment and operations

MAST is deployed as a Koyeb Worker. Normal scheduling does not depend on an external caller: the process evaluates its own registry and writes durable state to R2. Its HTTP handlers are available inside the process for local diagnostics, but the Worker has no public inbound HTTP route. HIVE reads the R2 heartbeat to monitor production health.

For an AIMS hostname migration or emergency cut-over:

1. Set the new origin in `AIMS_BASE_URL`; do not alter individual job paths.
2. Run `npm test` (or at minimum `node --test test/aims-base-url-contract.test.js`) against the proposed origin value.
3. Deploy MAST with the new environment value.
4. Confirm the current repository and ecosystem smoke evidence for all eight governed repositories. HIVE `/v1/system/repo-health` is an operational health view, not a substitute for exact GitHub branch and deployment evidence.
5. Run the governed ecosystem smoke and confirm AIMS readiness, the Worker heartbeat and downstream paths.
6. Review the actual `suite-health-ping` result in MAST's durable state and HIVE operational events before considering the cut-over complete; the external smoke does not trigger a Worker job.

The production MAST deployment watcher executes `scripts/ecosystemSmoke.js --worker <MAST_SHA> --own-deployment-heartbeat` inside the deployed Koyeb Worker after the exact native deployment watch. It verifies `KOYEB_GIT_SHA`, the authenticated loopback effective schedule and MAST's own fresh durable `metasystem/state/mast/scheduler-state.json` revision/heartbeat and operational scheduler. This acceptance does not depend on HIVE or RAMS being awake. The retained deployment attestation explicitly marks ecosystem smoke and mutation probes `not_run`, with release decision `unverified`.

The separate full ecosystem-smoke workflow verifies AIMS readiness, MAST's fresh R2 heartbeat via HIVE, RAMS read-only liveness/readiness and admission/storage policy, HIVE dependency/provider readiness, SQL/D1 read-only diagnostics and HIVE Production Manager `GREEN / ALLOW`. It is automatically dispatched after a successful MAST deployment watch only when the fresh durable HIVE and RAMS lifecycle observations are both ready. Intentional standby defers it; unknown lifecycle evidence leaves it unverified. Neither case is a successful full ecosystem smoke. Complete the full smoke once the on-demand services are naturally healthy; do not wake them to obtain a deployment receipt. The full smoke reports failed jobs from the durable history for operations review and does not wake RAMS, admit remediation work, write/delete database probes, execute a MAST job, or validate website application features. Existing functional wake/admission/write-delete diagnostics require the explicit non-Worker `--functional-probes` option and remain exercised by the existing local CI checks. The separate HIVE-UI deployed-integration workflow tests authenticated login, session, HIVE proxy and AIMS-UI handoff using the HIVE-UI repository's own key. AIMS's Koyeb deployment watcher can dispatch the central full ecosystem smoke separately; that dispatch is not evidence that downstream services are awake or that the smoke passed.

The automatic production workflow uses the GitHub `Koyeb` environment: set `KOYEB_TOKEN` as an environment secret and `KOYEB_SERVICE` as the MAST service UUID environment variable for exact-SHA deployment verification and Koyeb CLI execution. The own-worker smoke requires the existing Koyeb-resident `CRON_ADMIN_TOKEN` and configured durable R2/SAGE state read path. Keep `RMS_API_KEY` and `HIVE_ADMIN_BEARER_TOKEN` in MAST's Koyeb Worker environment for the separate full smoke; GitHub Actions never receives their values. HIVE must monitor MAST from `state/mast/scheduler-state.json` in R2 (`MAST_MONITOR_MODE=r2`), and neither read-only smoke invokes HIVE's Koyeb RAMS wake control. The full remote smoke uses governed production URL defaults; set `AIMS_BASE_URL`, `RAMS_BASE_URL` and `HIVE_BASE_URL` on the Koyeb Worker when overriding them. Missing required configuration or a mismatched Worker SHA fails closed. The own deployment attestation, full ecosystem-smoke attestation, and HIVE-UI's authenticated deployed-integration attestation have distinct scopes.

## Network and security model

MAST uses authenticated public HTTPS endpoints for AIMS, RAMS and HIVE in production. Service-to-service HIVE calls use the direct HIVE backend; the HIVE-UI origin remains operator-facing. NetBird and Hookdeck are not part of the production architecture. Downstream credentials remain in Koyeb Secrets, public manual execution is disabled by default, and operational status responses do not expose credentials or full downstream request details.

Restrict ingress at the hosting/CDN layer wherever a service does not need general public access, keep service tokens independently scoped and rotated, and retain HIVE operational alerting so failed or unauthorised scheduling attempts remain observable.

See `.env.example`, `docs/OPERATIONS.md`, `docs/POWER_MANAGEMENT.md`, `docs/OPERATIONAL_ALERTING.md` and `SECURITY.md`.

KDP optimisation reconciliation runs at 13:05, 14:05, 15:20 and 17:05 on weekdays,
plus 12:05 on Friday only, Europe/London, through AIMS `/kdp/research/updates/run`. AIMS enforces the separate
Tuesday–Thursday submission window and five-minute minimum delay. Later daily
checks verify publication without permitting out-of-window submissions. Deploy
the companion AIMS update route before this schedule change.

The **live print production worker** runs Monday–Thursday at 16:10 Europe/London,
with a 40-minute scheduler catch-up allowance, ending at 16:50. It uses the existing authenticated
AIMS KDP browser, private PDF/cover generation, D1 state, and per-format creation/
first-submission quotas. The UTC-week ceiling is **two creations and two first
submissions per print format**, with a maximum of three books checked per
production run. KDP may apply
a lower account ceiling; an observed denial stops the batch and fails MAST.
Friday remains reserved for the new-book service.
The acceptance contract requires `result.schemaVersion: 1`, `result.ok: true`,
`result.capacity.weeklyLimitPerFormat` of 1 or 2,
`result.maxBooksPerRun: 3`, `result.quotaUsageAfter.weeklyLimitPerFormat: 2`
and `result.externalWeeklyLimitDetected: false`. MAST cannot guarantee an earlier asynchronous
KDP worker has finished purely from scheduled times. Before enabling live print
publication, AIMS must enforce cross-workflow exclusion and print-specific
durable state, QA, title identity and quota gates. KDP print failures consume their own weekday publishing window rather than blindly repeating a KDP submission. Late KDP price and verification checks remain catch-up eligible until 19:00 when the shared KDP browser lane is occupied. Friday remains free of
existing-catalogue print jobs.


Published paperback and hardback prices are independently reconciled by AIMS at
**15:40 and 17:10 Europe/London, Monday–Thursday**, using
POST /kdp/audit/pricing/print/run with dryRun=false. This supplements, rather
than replaces, the existing 14:35, 16:35 and 17:35 Kindle royalty-floor runs.
AIMS reads signed-in KDP print prices and the print PDF's final page count,
maintains at least £4.50 UK/$6 US estimated Amazon-direct royalties, applies a
10% retail headroom with .99 rounding, and blocks prices over sensible format
ceilings. Updates are restricted to independently verified live print editions.
The price maintenance R2 ledger records intent before KDP Publish, avoids blind
retries and allows up to five days for KDP's retail price propagation.
MAST requires a production result with schemaVersion=1 and ok=true. An empty
live print catalogue is a successful no-op, not proof any print book has been
published. Friday remains reserved for new books, and no retries occur after
an ambiguous remote publish.

## Ecosystem integration and evidence

The eight governed repositories are [HIVE](https://github.com/Jonathan-Harris1975/HIVE), [HIVE-UI](https://github.com/Jonathan-Harris1975/HIVE-UI), [AIMS](https://github.com/Jonathan-Harris1975/AIMS), [AIMS-UI](https://github.com/Jonathan-Harris1975/AIMS-UI), [MAST](https://github.com/Jonathan-Harris1975/MAST), [RAMS](https://github.com/Jonathan-Harris1975/RAMS), [IRS](https://github.com/Jonathan-Harris1975/IRS) and the [public website](https://github.com/Jonathan-Harris1975/jonathan-harris-website). MAST owns schedules; AIMS owns content and communications execution; HIVE and HIVE-UI provide governed intelligence and operator visibility; RAMS performs bounded remediation; IRS and the website own public delivery boundaries. Keep this README aligned with changes to those contracts. A merged change, a healthy HTTP process and verified live functional acceptance are separate evidence; preserve exact-SHA CI and deployment receipts and never report unverified provider delivery as success.


### Comms Hub intelligence reflection

MAST invokes AIMS `POST /comms-hub/maintenance/run` once each Monday at 06:00 Europe/London. This reuses AIMS's existing leased housekeeping run and weekly idempotency key; MAST adds no second reflection scheduler. The response policy checks that every daily stage completed and validates the reflection outcome for the previous closed UTC ISO week. Generated and reused reports must include the retained report ID; the durable MAST result records the outcome explicitly. AIMS deliberately skips report storage while intelligence ledger capture is disabled. Set `MAST_COMMS_HUB_REFLECTION_REQUIRE_REPORT=true` only for an authorised controlled test to make a disabled ledger a reported acceptance failure. Its default is false; it does not enable AIMS capture or alter approvals, retries or scheduling. Enable capture before the first daily housekeeping execution, and independently confirm exactly one retained report in D1; a completed daily window is not reopened by this validation.

### RAMS private-network cutover

The existing public HTTPS origin remains the default until the migration is accepted. To select the Koyeb native encrypted service mesh explicitly, set `RAMS_PRIVATE_MESH=true` and `RAMS_BASE_URL` to the provisioned `http://rams.<app>.internal:8000` origin. The scheduler, manual RAMS tools, ecosystem smoke, and transported monthly readiness runner use that canonical origin. `RAMS_HEALTH_URL`, if present, must agree with its `/livez` path. Other public HTTP origins are not admitted. Keep the production defaults and public DAST target unchanged until all callers, health/readiness, cold starts, durable audit receipts, equivalent private security checks and rollback have passed. No public fallback occurs after private selection.

### SAGE private AIMS dispatch

MAST remains an always-online Koyeb Worker with no public inbound ports. `AIMS_PRIVATE_MESH=true` selects a verified `http://aims.<app>.internal:3000` native encrypted Koyeb mesh origin; keep the flag off until the actual serving Worker authenticates health/readiness on that address. All AIMS jobs, pre-triggers, query/status reads, audit acceptance, and the existing weekday 02:00 Europe/London cache purge use this canonical origin without following redirects. The purge remains a single authenticated POST `/cloudflare/purge` with `purge_everything: true` and the existing semantic receipt checks; AIMS remains the only owner of its Cloudflare purge token. No second direct purge operation or new schedule is introduced.

Do not route R2/S3 state, Koyeb provider ownership/power, external operational alerts, or sleeping HIVE's operator health through a new edge until their independent network and credential paths pass acceptance. Private interservice calls are not evidence of universal SAGE egress enforcement. Keep exact guarded RAMS power control, all existing schedules and security checks unchanged. Rollback requires restoring the previous explicit HTTPS AIMS origin and disabling the private flag together, after durable state and the single scheduler owner are verified.

### SAGE controlled egress (disabled until acceptance)
With both private native AIMS/RAMS origins selected, `MAST_SAGE_RUNTIME_ENABLED=true`
routes the Koyeb provider and HIVE operational calls through the dedicated
authenticated SAGE Edge operation contract. Reject unknown external destinations,
redirects and unverified provider-write outcomes; no direct fallback. The
existing weekday website purge remains an AIMS-owned private request.

`MAST_SAGE_STATE_ENABLED=true` separately selects SAGE's narrow R2 state adapter
for the existing metasystem keys and conditional power claims. It requires the
runtime route, fixed state key configuration and successful actual CAS acceptance
before activation. Never enable it simply because CI is green. Existing native
R2 mode remains for explicit rollback, not an automatic failover. Test on
isolated synthetic keys and keep the single-scheduler and RAMS power fences.
