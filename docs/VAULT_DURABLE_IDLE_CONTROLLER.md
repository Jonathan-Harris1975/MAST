# Staged durable Vault idle / pause coordinator

The pure controller in `src/vault-idle-control.js` is deliberately not
imported by the scheduler. The default is disabled, and even an explicitly
enabled caller must supply every independent dependency, including
same-boot recovery and verified owner-wake adoption, before a plan may be
created. This is a source candidate, not production activation, an idle
timer based on a health check, or a claim that the live Vault can pause.

The controller uses the fixed role order crypto → transport for freeze,
local drain and physical pause, and transport → crypto for restoration.
It never operates on ordinary HIVE, RAMS, arbitrary Koyeb services or
user file data. It emits `providerPauseSafe:false` even in the completed
state because it is not an authority to initiate another provider mutation.

## Explicit adapter contract (staged companion implements transport)

All operations below are fixed role/control operations, not generic
provider or SQL paths. The adapter must use existing verified scoped
identities and preserve raw secrets/file contents out of logs and receipts.
If the independent custody control identity is not already approved,
activation is blocked; do not create or broaden credentials implicitly.

| Dependency | Required evidence / behavior |
|---|---|
| `assertOwner()` | Existing exclusive MAST instance authority; throw if ambiguous. |
| `readPlan()`, `writePlan(plan,condition)` | Fixed private durable idle-plan key, CAS (`IfNoneMatch:"*"` or exact prior ETag) and independent readback. Return only exact saved ETag. SAGE must deny arbitrary state writes. |
| `readDemand()` | Exact version 1, fresh observedAt, complete:true, opaque server-issued common 64-hex D1 owner-demand revision (atomically fenced, never inferred from expiry), activeOwnerDemand/unresolvedOwnerDemand, and idleSince computed from complete current owner request/grant evidence and terminal activity. No active/grant/unknown inference from silence, health or timestamps. |
| `readHistory()` | Exact version 1, scope `all-vault-boots-all-retained-operations`, fresh observedAt, per-domain `ingestion,claims,exports,provenance,relay` with complete:true and nonnegative unresolved/ambiguous counts. Missing evidence is not zero. Every domain must be zero before any pause. Existing five historical synthetic-window claims and missing outbound terminal/no-work receipts must be independently reconciled or explicitly proven synthetic with exact evidence; do not delete or expire them. |
| `snapshot(role)` | Fresh exact provider release + service epoch proof derived from SAGE role pin/approved manifest, private network, exact service/deployment, sole healthy deployment-filtered instance or current exact paused epoch and zero instances. Return the narrow provider object specified in source, current exact SAGE work gate, and authenticated local lifecycle receipt (null only when provider proven paused). Gate active count covers all boots/epochs/lanes, not just current boot. Provider epoch hash must bind the stable service status/version/latest/active/updated/paused metadata; use exact scoped role routes, no arbitrary provider access. |
| `newIdentity()` | Unique 32-lowercase-hex idle/control identity; never reused as a prior epoch. |
| `freezeRole(role,expected,attemptId)`, `readFreezeReceipt(role,attemptId)` | SAGE atomic exact gate CAS and immutable `vault-work-freeze/v1` receipt (role/attemptId/bootId/epochId/fromRevision/frozenRevision/kind:"freeze"/frozenAt). Gate itself includes freezeAttemptId. Current expected revision must match. Reject other owner or repeated mutation; readback may reconcile a lost response. |
| `drainLocal(role,{boot_id,intent_id})` | Existing fixed private authenticated POST /admin/lifecycle/drain. No arbitrary path or force stop. Only exact local drain readback advances. A response loss never resends the transition. |
| `claimPause(role,{attemptId,identity,gateRevision})`, `readPauseClaim(role,attemptId)` | New fixed role-bound SAGE immutable pause claim CAS, only first writer returns `{created:true,receipt}`. Exact receipt version/role/attemptId/claimId, service/deployment/instance/releaseHash/manifestDigest/providerEpochHash/boot/epoch/gateRevision/claimedAt per source. No generic provider pause route. |
| `dispatchPause(role,claim)` | Separately scoped, one-use SAGE delivery CAS immediately before the only provider POST. At that boundary independently recheck exact owner/demand, complete historical/external obligations, exact role pin/current immutable release, both all-boot drained gates and authenticated local evidence (or already-proven crypto pause when pausing transport), exclusive actor and claim. Unknown response consumes the delivery claim; never retry or widen provider access. |
| `observePause(role,claim)` | Read-only or metadata-only reconciliation of already consumed delivery, never provider POST. Independently return exact current paused epoch/no instances and immutable role release evidence, bound to old instance/epoch and exact claim, observedAt. If pause state changes or receipt missing, hold. |
| `thawRole(role,expected,next,attemptId)`, `readThawReceipt(role,attemptId)` | SAGE exact freeze-owner reopen CAS; same boot with new unique epoch equal to this local drain intent, no admitted work in any boot/epoch. Immutable `vault-work-reopen/v1` readback ties old/new boot/epoch/revisions/attempt. |
| `openLocal(role,{boot_id,intent_id})`, `verifyRuntimeEpoch(role,boot,epoch)` | Exact local controlled open after durable same-boot new-epoch readback, and independent verification that runtime uses the new durable epoch. The data plane still denies admission until local open. |
| `confirmOwnerWake(attemptId)` | Existing guarded owner wake acceptance extended to exact fresh both-role provider release + deployment/instance/boot/new durable epoch and no-data proof. Read-only, not an implicit wake. No completed pause plan reset before both new boots and role epochs are verified. |

Gate control contract is the separate SAGE custody candidate, not the
ciphertext SAGE path. Gate status must be exact `vault-durable-work/v1`
including current role, bootId, epochId, revision, gateState, active,
all role lane counts, durablyDrained, provider_pause_safe:false,
observedAt, gateUpdatedAt, lastWorkActivityAt and freezeAttemptId.
A matching frozen revision alone is not proof of idle attempt ownership.
The local role contract still deliberately reports provider_pause_safe:false.

## Controller phases and safety

- Select only after at least 5 minutes of independently proven idle/demand
  window and last activity, both role gates open/admitting with aligned
  local and durable boot/epoch, all local/all-boot lane counts zero, every
  historical/external domain complete and zero, exact current private
  immutable provider proof. A status read alone never selects idle.
- Every freeze/drain/thaw/open/pause mutation first persists a claimed
  phase. Loss of its response or process restart only permits exact readback
  and reconciliation, never a repeat of the same mutation. If a claim was
  persisted but not executed, hold rather than guess. Check fresh demand,
  ownership and historic reconciliation before dispatch, and again at the
  SAGE provider boundary.
- Freeze crypto first and wait all work to settle; drain its exact local
  boot. Freeze/drain transport only after crypto is proven stopped from
  admitting data work. Recheck both drained before physically pausing
  crypto; prove exact paused epoch/zero instances before transport pause.
  Unknown/held work or receipt blocks further provider pause.
- Before any provider claim, a changed owner-demand revision selects safe
  restoration. Transport first. If only frozen, perform exact local drain
  so the new epoch equals its drain intent. Open durable gate for the same
  boot/new epoch while local admission is closed, prove immutable reopen
  receipt, then exact local open and runtime epoch readback. If any stage
  remains uncertain or work is held, stop and preserve evidence.
- After any provider pause claim, never automatically thaw, resume, or
  dispatch a remaining pause in response to new owner demand. Report guarded
  owner-wake/reconciliation required. A partial pair pause with uncertain
  outcome is intentionally held. The separate existing owner wake controller
  must adopt the durable work gates for new boot epochs before its pair
  receipt can authorize data work; the current wake candidate is not yet
  wired to that custody adoption. A completed pair pause resets only after
  exact independent new owner wake receipt/readback. A new idle window is
  then required.

## Remaining activation blockers

The separate SAGE work gate and attempt-bound freeze/reopen receipts must
first pass real hosted checks and dedicated role activation; current Git
Vault runtime definitions must be replaced by independently accepted
private role images with verified baseline manifests. A new fixed
SAGE role pause-claim/delivery/reconciliation route, authoritative
all-retained historical/relay reconciliation, exact demand ledger,
scope-preserving adapter and durable idle-plan CAS must be deployed and independently verified before the staged disabled scheduler may be activated; source integration alone is insufficient. Owner wake permit and independent new-boot durable gate adoption remain mandatory. Wire the future
`MAST_VAULT_IDLE_ENABLED` only default-off; do not schedule or enable it
until the real no-file private wake, owner receipt and both drain/readback
acceptance pass. Keep every live provider write flag unchanged. All tests
in this candidate are isolated fixtures; provider_pause_safe false remains
the real live state, not a missing test workaround.
