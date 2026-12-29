# Guarded RAMS Eco power control

This protocol is disabled unless RAMS_POWER_DRAIN_ENABLED=true. Require
RAMS_PRIVATE_MESH=true, canonical RAMS_BASE_URL=http://rams.<app>.internal:8000,
RMS_API_KEY for ordinary authenticated readiness, a distinct RMS_POWER_API_KEY
shared only with RAMS, and the existing exact Koyeb service ID/control token.
Never put credentials or live tokens in the repository.

Scheduled/manual power actions share a conditional, separate R2 intent and exact RAMS
CAS fence. The ordinary scheduler-state snapshot is a projection, never the power
authority. The provider must confirm one healthy MAST instance before every
guarded transition, gate mutation and one-shot provider mutation. Persist intent before one provider POST, then reconcile only with
GET: provider PAUSED for standby, provider HEALTHY plus new authenticated boot
and exact drain token for wake. A lost POST is not permission to send a second.
While a drain is held, required RAMS jobs are not admitted. HIVE must set RAMS_GUARDED_WAKE_ENABLED=true after its matching release and
before guarded MAST activation. It writes a bounded private R2 wake reservation
to `<MAST_STATE_OBJECT_KEY>/rams-wake-request-v1.json`; MAST is the sole
provider wake controller. A wake arriving before pause observation waits for
provider PAUSED evidence, then resumes once. Do not pause/resume RAMS directly
from Koyeb during guarded operation. A direct external wake observed only after
PAUSED can still be reconciled; a missed PAUSED observation remains fail-closed,
not inferred from green health or a different boot alone.
Ambiguous provider action or stranded writer remains fail-closed for exact
operator reconciliation; no unattended deletion/replay. The normal audit,
publishing, and KDP schedules are unchanged.

Activation requires exact RAMS/HIVE/MAST releases, live R2 write/readback from HIVE
and exclusive provider instance discovery for MAST, and a private non-overlap
migration, actual representative RAMS workload acceptance, durable gate
readback, cold resume acceptance and no duplicate side effects. Direct-origin
DAST stays until equivalent private controls and origin denial are verified.

## Optional RAMS idle pause (default off)

`RAMS_IDLE_PAUSE_ENABLED=true` is independent of ordinary scheduled audit
power actions and only effective with the existing guarded power protocol.
Activation is separate from code merge: prove there is no pre-existing
unreconciled audit/repair/Council work before enabling; do not activate on a
rolling or unverified MAST/RAMS deployment. Never enable with a public origin.

An online RAMS candidate is checked at most once every five minutes in an
otherwise idle MAST tick. Require a current authenticated idle gate with exact
boot and transition IDs, its durable transition timestamp, verified ledger and
lifecycle timestamps, and at least 60 minutes since the latest gate activity,
ledger write, service wake, or owner wake reservation. Reject malformed wake
rows. Protect the next 90 minutes of audit/pretrigger/wake work including HIVE's
monthly Council propagation. Unknown active jobs and uncertain work hold the
pause; ordinary schedules and recovery windows are retained.

The existing CAS power-intent object gains an optional bounded activity array.
Before dispatch, relevant MAST work retains an exact job/run-key reservation;
only matching terminal-success evidence settles it. Failed, ambiguous and
HTTP-202-only work remains held; no TTL, cleanup, or blind replay. A verified
persisted exact settlement receipt can reconcile a failed settlement write.
Pre-existing power intents are preserved; no extra R2 key, service, secret or
permission. First adoption with no activity array establishes an empty durable
baseline only after positive idle eligibility, then observes another cooldown.
An owner must reconcile ambiguous or nonterminal work explicitly, not delete
the marker merely because the process appears idle.

This MAST candidate **cannot initiate an idle pause** until the private RAMS
gate advertises `idleTransitionCAS:1`. The acquire request supplies the exact
`expectedTransitionId` from the authenticated idle observation. RAMS must
compare that ID inside its existing conditional acquisition, persist the
predecessor ID on the drain, and return it as `expectedTransitionId` only
for the same verified drain token and boot. A verified conflict must return
HTTP 409 with `safe:false`, `reason:"idle-transition-changed"`, and the
same expected transition and current boot ID. Older RAMS does not advertise
this capability and cannot create a new idle fence. Missing, malformed or
mismatched proof cannot send a provider pause. Ordinary manual/monthly
acquisitions omit the new field, preserving compatibility. Never roll back
to a pre-idle MAST image while an idle-specific intent is held.

Fresh wake and schedule conditions are rechecked before the original CAS,
before gate acquisition and before provider submission. Only the same
invocation can cancel its new pre-provider fence (exact drain release when
acquired); a surviving or ambiguous fence follows the original one-shot
reconciliation. Once provider intent is persisted, a new wake waits until
provider PAUSED is observed, then resumes through the existing controller.
No provider pause POST is retried. Disable the idle flag for rollback; retain
all state and existing guarded power / normal audit controls.


### Stale idle boot after a runtime restart

`RAMS_IDLE_BOOT_RECONCILE_ENABLED=false` by default. This independent staged
controller never submits pause, resume or audit jobs and does not depend on
`RAMS_IDLE_PAUSE_ENABLED`. Only a no-due-work tick, the existing exclusive
MAST owner, authenticated private RAMS health and an exact stale idle gate may
request `reconcile-idle`. The existing dedicated power credential, original
R2 ETag, empty active-remediation prefix and exact old transition/current boot
are mandatory; work/drain, unreadable or mismatched state fail closed. The
fresh persisted idle timestamp restarts the normal 60-minute cooldown; the
same boot is never refreshed again. This is not public-origin retirement
evidence and does not activate idle provider pause.
