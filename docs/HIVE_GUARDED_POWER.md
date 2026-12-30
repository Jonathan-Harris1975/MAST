# Integrated private HIVE power custody (source stage, off)

This controller is **not live-enabled**. It does not authorize public route
removal, automated pause, or a real cold acceptance test. HIVE remains an
operator workstation; AIMS, MAST and SAGE remain continuously available and
no production dispatch is routed through HIVE. Existing schedules, RAMS and
Vault control remain unchanged.

## Contract and prerequisites

Select only after coordinated exact HIVE, HIVE-UI and SAGE deployment, actual
prior-cookie/work inventory reconciliation, independently verified paid-authority
inactivity, operational alert custody, and read-only provider configuration proof:

- `HIVE_POWER_CUSTODY_ENABLED=true` and existing `HIVE_GUARDED_WAKE_ENABLED=true`,
  native HIVE private mesh, SAGE runtime/state and the exact existing MAST owner.
  All new flags default off. Do not switch if any prerequisite is absent.
- `HIVE_POWER_IDLE_PAUSE_ENABLED=true` separately opts into the automatic idle
  freeze and pause cycle. Missing, false or malformed means no new idle freeze,
  even after the cooldown. Keep this off during warm adoption, guarded rollouts
  and until explicit cold-power acceptance; existing one-shot reconciliation
  and deliberate rollout gates are unchanged. Do not enable provider writes
  merely to observe adoption.
- `HIVE_POWER_ADOPTION_VERIFIED=true` is an explicit governed initialization
  authorization, not proof that missing data means idle. Adoption only occurs
  from SAGE's existing observing gate, with zero admitted work/sessions and no
  pending owner command, valid or unresolved wake or due/upcoming HIVE schedule.
- `HIVE_POWER_APPROVED_DEPLOYMENT_ID` and `HIVE_POWER_APPROVED_RELEASE_HASH`
  are explicit expected immutable release pins. **They are not themselves
  provider evidence**. The current Koyeb service/instance reads expose service,
  deployment and instance identities/status, not the immutable deployment
  definition, source revision or image proof. The [Koyeb Service
  reference](https://www.koyeb.com/docs/reference/services) documents immutable
  deployments and that resume uses the latest deployment configuration; the
  [generated provider API types](https://github.com/koyeb/koyeb-api-client-go/tree/main/api/v1/koyeb)
  place definition/metadata on the Deployment object. MAST's current
  existing provider reads alone cannot establish the release. A separately
  owner-approved fixed read-only SAGE release proof route obtains only the
  exact currently verified HIVE deployment, hashes the immutable definition and
  image locally within SAGE, and returns only `{serviceId,deploymentId,releaseHash}`.
  The SAGE binding additionally pins the same nonsecret approved deployment
  ID and owner-reviewed `HIVE_POWER_APPROVED_GIT_SHA` (exact 40 hex) for fixed
  Git source `Jonathan-Harris1975/HIVE`; it independently verifies service ID,
  deployment ID, provisioning source SHA and built/resolved SHA256 image digest.
  Select `HIVE_POWER_RELEASE_PROOF_ENABLED=true` in MAST and both SAGE edge and
  binding only after the route's exact scope and response are independently accepted. Default disabled or any
  unavailable/denied/mismatched proof holds all integrated power actions.
  Neither raw deployment definition, environment secrets nor arbitrary
  deployment IDs are exposed to MAST. No additional provider credential.

No new Koyeb service, Cloudflare Worker, D1 binding, database, public route or
secret is introduced. MAST calls fixed
`https://sage.jonathan-harris.online/v1/egress/mast/runtime/hive-power/{status|release|adopt|freeze|cancel|pause|paused|resume|reopen}`
with the existing runtime identity. Only the exact read-only release proof and guarded pause/resume send
the existing upstream provider credential to SAGE. Release/status are GET
with no body or query. All other provider control
is denied for HIVE when selected. MAST reads the exact authenticated HIVE
`/v1/runtime/boot-custody` over the native private route and fresh readiness;
no public fallback, broad API or per-session provider credential.

## Idle, one-shot delivery and cold restart

SAGE owns the durable transactional gate and one-use delivery claims. MAST
requires the exact gate revision to stay unchanged and both inventories zero
for at least 120 seconds; any custody change, restart, nonempty inventory,
unknown result or wake resets the observation. The short consecutive interval
allows the existing 300-second periodic operations reconciliation to complete;
it is not the data safety boundary. The atomic freeze is the boundary.
All active/pending HIVE scheduler lanes, unresolved work, due or upcoming
five-minute HIVE schedules and operator commands independently protect work.
A read error or missing operator control is not permission to freeze. Idle
observation does not block other production schedules.

After successful freeze, reread exclusive owner, exact boot and release,
provider active/latest deployment IDs and gate revision, all schedule/wake
holds; only then submit the single guarded pause. A changed deployment keeps
the fence held. Cancel is allowed only from an exact frozen, proven-unsent
gate with unchanged warm boot/release; no cancellation after a claimed pause.
SAGE verifies actual PAUSED epoch against durable claim time before recording
it. Never equate native Sleeping with PAUSED. A valid wake racing the freeze
remains pending until admission reopens; if detected before send, cancellation
uses the exact original token. No replay on timeout, failed/ambiguous response
or worker restart.

Resume is admitted only from recorded PAUSED with fresh exact request (owner
or scheduled), same provider PAUSED epoch, no active instance and verified
release. The one-use claim is retained even on uncertain provider response.
Reopen needs a different instance and boot ID, sole healthy active/latest
approved deployment, exact same verified immutable definition/image hash,
authenticated private readiness and an independent repeat identity readback.
If Koyeb creates a different deployment ID on resume, keep held until a
separately proved equivalent immutable configuration can be adjudicated;
never infer equivalence. The healthy wake receipt is emitted only after
successful gate reopen (or ordinary verified admitting state).

## Acceptance and rollback

Local fixtures exercise active work/session races, complete adoption, exact
cooldown, due/unknown work, drift, known-unsent cancel, one-use pause and resume,
unknown outcomes/restarts, exact provider paused epoch, and authenticated
new boot/instance before reopen. They prove contracts, not actual cold wake.
Required production acceptance: verify all exact deployed revisions and
read-only release proof, prior inventory and always-online alert custody;
observe actual warm owner login/logout and empty gate; controlled ordinary
idle pause of HIVE alone, provider PAUSED and compute evidence; one genuine
cold wake, authenticated private UI and new boot/reopened gate; ordinary
scheduled governance work; equivalent private-origin security coverage. Only
then remove direct public routes and validate old origin denial plus fresh
private authentication. A generic application error is not route removal.

Rollback before any provider claim uses only the known-unsent cancellation
with exact frozen revision/token. After a claim never erase it, disable the
gate or fall back to the legacy public/provider path; reconcile exact actual
provider/boot and release first. New flags remain false in committed config.

## Explicit governed release or route rollout (source stage, off)

A verified admitting boot cannot be replaced by ordinary pause/resume or an
in-place reset. The owner must explicitly select the matching nonsecret
`HIVE_POWER_ROLLOUT_ID` (32 lower-hex, unique) and
`HIVE_POWER_ROLLOUT_ENABLED=true` in MAST and SAGE, with the exact MAST
`HIVE_POWER_ROLLOUT_PHASE` below. All new settings default off/empty. Do not
clear the token or disable the authoritative gate during a rollout. SAGE
retains the immutable used/cancelled/completed rollout history and denies
ordinary HIVE legacy provider writes while the durable rollout gate remains,
independently of flags.

1. **Prepare** (`prepare`): keep old owner-approved release pins. MAST
   independently verifies exact old active/latest deployment, release hash,
   sole healthy instance, authenticated private boot/readiness and exclusive
   MAST owner. Confirm zero D1 work/session inventory, no unresolved mailbox,
   active/upcoming HIVE job or owner command/wake. Recheck all observations
   before fixed `prepare-rollout` CAS, which records `rollout_frozen` and the
   exact owner token. No provider mutation or deployment is initiated.
2. **Commit** (`commit`): separate explicit owner step. Same old boot/release,
   token, exact gate revision and all no-work/no-wake checks are verified again
   before fixed `commit-rollout` CAS. Only exact `rollout_committed` readback
   permits the owner to perform the separately authorized external release,
   configuration or route deployment. MAST itself never calls a provider
   deployment API. A lost response is held and reobserved, never replayed.
3. **Cancel** (`cancel`): only before commit, while still the exact unchanged
   old warm boot/release with the matching frozen token. `cancel-rollout`
   reopens known-unsent custody in the existing gate. No cancellation after
   commit or on changed/unknown provider identity.
4. **Rebind** (`rebind`): after the explicit external deployment, configure
   independently verified new MAST deployment ID/release hash and SAGE
   provider-approved deployment ID/Git SHA. MAST verifies sole healthy
   actual NEW active/latest deployment ID, new hash, new instance and new
   boot (all differ from old), authenticated private readiness, exact owner
   token and same committed gate, then repeats independent identity proof
   before fixed `rebind-rollout` CAS. Retained login requests may wait during
   the fence and do not prevent exact new-release reopening. Normal admission
   is healthy only on the exact new admitting identity readback.

All rollout operations use existing authenticated fixed SAGE runtime paths
and the existing upstream provider bearer solely for SAGE's owner-approved
read-only release verification. No new API credential, deployment endpoint,
public route, D1 binding, provider write or added recurring cost is introduced.
While rollout is selected, MAST refuses ordinary automatic pause or legacy
resume even if configuration is malformed. A retained rollout state without
its matching explicit phase/token is held, not reset or opened. Clear the
explicit rollout selection only after independently verified cancellation or
completed rebind; actual production acceptance must prove original route
denial (not generic app error), fresh authenticated native/private calls and
the next ordinary governance window, with equivalent internal security
coverage. Local fixtures never perform external rollout or power operations.

### Immutable registry resume (default off)

Only after an owner-approved digest-pinned private HIVE image rollout and
verified provider resolved-digest proof, SAGE and MAST may separately enable
`HIVE_POWER_AUTO_RESUME_REBIND_ENABLED=true`. The existing static owner pins
anchor the initial release. A consumed resume claim can acquire a new Koyeb
deployment ID without changing the image or runtime definition. MAST follows
only the independently verified durable SAGE gate. It verifies the sole
provider instance, new authenticated private boot and readiness twice,
rechecks the exact gate and exclusive ownership, then asks SAGE to rebind
the same one-use claim. No new provider dispatch is sent. A mismatched,
unknown or malformed proof holds rather than replaying a power request.
Explicit owner rollout remains static and excludes automatic rebind.
