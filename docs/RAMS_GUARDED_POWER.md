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
