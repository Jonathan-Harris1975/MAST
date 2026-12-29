# HIVE private wake mailbox (staged off)

The existing scheduler timetable is unchanged. Only after SAGE transport,
Koyeb ownership and backend readiness acceptance, enable
HIVE_GUARDED_WAKE_ENABLED=true with MAST_SAGE_RUNTIME_ENABLED and
MAST_SAGE_STATE_ENABLED already configured. In maintenance mode no mailbox
wake is admitted. HIVE remains an operator workstation; no production
dispatch goes through it.

The SAGE Edge writer conditionally replaces the fixed R2 object
state/mast/scheduler-state.json/hive-wake-request-v1.json with an exact
version:1, service:"hive", requestId (32 lowercase hex), requestedAt and
expiresAt (UTC, at most 120 seconds). An already unexpired request is reused.
MAST reads the request; it cannot write the mailbox. It conditionally writes
separate hive-wake-intent-v1.json and hive-wake-receipt-v1.json objects only.
The intent records the exact service ID, request ID, deployment ID, provider
paused_at epoch, claimedAt and phase ("resume_claimed" or "resume_observed").
Each mutation is preceded by the exclusive healthy MAST owner check, CAS
claim and exact readback. The HIVE provider must confirm the same PAUSED epoch
and no active instance immediately before a single bodyless resume POST.
Timeout, malformed/failed response or lost receipt does not release the claim.
Only a verified sole healthy active HIVE deployment can settle a claim.
Another pause epoch may be resumed only once the previous claim is settled.

The receipt reports only provider evidence (starting, healthy, blocked,
unknown) and matching request ID; actual authenticated HIVE /readyz is
required for the scheduler lifecycle to become online. The existing due
HIVE governance jobs also use this guarded path, without moving their schedule.
Legacy HIVE manual pause is held while this flag is selected: safe automatic
pause requires a separate workload/session drain fence.

Koyeb native Sleeping traffic wake is not proven over private mesh; it may
not be treated as a paused service or sent a blind resume. Before removing
the old public origin, test private wake/cold readiness for an actual
standby instance, warm repeated login, exact deployment, service restart,
duplicate/lost response recovery, and application/API security coverage.
Do not enable this flag until that acceptance; rollback through the
governed configuration only. No live provider calls are made by unit tests.

### Co-resident private HIVE transport

HIVE UI remains external via SAGE; MAST is already co-resident in the encrypted
Koyeb native mesh. For internal MAST→HIVE calls, avoid the external SAGE→Mesh
hairpin when its beta transport is unreliable.

Select the native route only after verifying the current, authenticated application
readiness from the serving MAST instance:

- `HIVE_PRIVATE_MESH=true`
- `HIVE_BASE_URL=http://hive.liable-loreen.internal:8000`
- `HIVE_HEALTH_URL=http://hive.liable-loreen.internal:8000/livez`
- `OPS_ALERT_WEBHOOK_URL=http://hive.liable-loreen.internal:8000/v1/ops/events`

Keep SAGE runtime and durable state enabled. The native HIVE route admits only existing
governance paths, exact asynchronous polls, and the existing operational event endpoint;
all HIVE POSTs retain the single-dispatch/hold-on-uncertainty contract. Exact authenticated
readiness and unauthenticated 401 must pass; no external HIVE fallback in selected mode.
Provider actions and R2 remain through SAGE; no production goes through HIVE. Preserve
the existing public HIVE UI and origin until independent UI/edge and security testing is
complete. This enables neither automatic HIVE pause nor the incomplete durable drain.
Rollback all four configuration entries together if the native verification fails.
