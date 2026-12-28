# Guarded RAMS Eco power control

This protocol is disabled unless RAMS_POWER_DRAIN_ENABLED=true. Require
RAMS_PRIVATE_MESH=true, canonical RAMS_BASE_URL=http://rams.<app>.internal:8000,
RMS_API_KEY for ordinary authenticated readiness, a distinct RMS_POWER_API_KEY
shared only with RAMS, and the existing exact Koyeb service ID/control token.
Never put credentials or live tokens in the repository.

Scheduled/manual power actions share one durable MAST intent and exact RAMS
CAS fence. Persist intent before one provider POST, then reconcile only with
GET: provider PAUSED for standby, provider HEALTHY plus new authenticated boot
and exact drain token for wake. A lost POST is not permission to send a second.
While a drain is held, required RAMS jobs are not admitted. HIVE's authorized
external wake can be observed and reconciled without a second resume.
Ambiguous provider action or stranded writer remains fail-closed for exact
operator reconciliation; no unattended deletion/replay. The normal audit,
publishing, and KDP schedules are unchanged.

Activation requires exact RAMS/HIVE/MAST releases and a private non-overlap
migration, actual representative RAMS workload acceptance, durable gate
readback, cold resume acceptance and no duplicate side effects. Direct-origin
DAST stays until equivalent private controls and origin denial are verified.
