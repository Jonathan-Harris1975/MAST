# Staged owner-only Vault wake controller

Default off. This is a source-only MAST controller for the two private Eco
Vault services, not the ordinary HIVE login wake or production schedule.
Do not enable either `MAST_VAULT_WAKE_ENABLED` or
`MAST_VAULT_PRIVATE_READINESS_VERIFIED` until the separate SAGE, runtime
admission and owner UI changes have passed authenticated private acceptance.

- Requires current SAGE R2 state and runtime selection, exact independent
  MAST provider owner/instance identity, exact distinct configured Vault
  transport and crypto IDs (and exact service names), independent private
  lifecycle-only tokens for each service. Existing provider credential stays
  in MAST/SAGE provider lane, never in HIVE-UI nor the Vault data plane.
- Exact fixed active pointer and immutable per-attempt request
  `state/mast/scheduler-state.json/vault-wake-active-v1.json`,
  `.../vault-wake-v1/<32hex>/request.json`, both:
  `{version:1,service:"vault-pair",actor:"hive-owner",requestId,requestedAt,expiresAt}`.
  Maximum expiry 300s. MAST pins both ETags and verifies current pointer before
  mutation. No scheduled or unauthenticated wake. A separate asynchronous
  controller runs on existing tick only when explicitly enabled, never blocks
  ordinary publishing or creates an additional timer or cron.
- Global per-service intents `.../vault-wake-v1/intent-vault-transport.json`
  and `.../vault-wake-v1/intent-vault-crypto.json` survive attempt expiry;
  exact role, service ID, deployment ID, pause epoch, request ID, claim time
  and state bound by conditional write and readback. Uncertain provider
  submission, same pause epoch or changed deployment never replayed even with
  a new attempt. Exclusive owner and provider state checked before POST.
  SAGE separately verifies the exact request/intent and internal conditional
  delivery claim; request identity header is not forwarded to Koyeb.
- Transport must be provider-healthy and privately authenticated at exact
  native `http://hive-vault-transport.hive-vault.internal:8000/admin/lifecycle`
  before crypto resume is considered, and rechecked before that provider POST.
  No public fallback, generic HTTP opt-in, ciphertext, upload or restore
  request. Each verified service receipt is written/read back under
  `.../vault-wake-v1/<id>/receipt-vault-{transport,crypto}.json`.
  Do not accept a configured-only probe or assume Koyeb healthy is ready.
- When both provider and boot identities are verified, future exact private
  crypto POST `/admin/lifecycle/pair-readiness` is a **read-only no-data**
  authenticated challenge, body
  `{requestId,transportBootId,cryptoBootId}`; expected exact reply
  `{schema:"vault-private-readiness/v1",requestId,transportBootId,cryptoBootId,proofId,checkedAt,authenticated:true,noData:true}`.
  The proof must represent real independently authenticated crypto-to-transport
  challenge verification, not local configuration or a synthesized flag.
  MAST then independently reads the exact transport lifecycle receiver
  `GET /admin/lifecycle/pair-proof/<proofId>` using only the transport
  lifecycle credential. It requires the same exact fields, timestamps and
  boot IDs with schema `vault-private-readiness-transport/v1`. Crypto self-report
  alone cannot open admission. These two runtime proof endpoints are not shipped
  in the staged admission foundation.
  Missing/wrong/stale proof never enables ready or opens admission. The explicit
  operator proof gate remains false until the actual route is implemented and
  warm-tested (without initiating provider wakes merely to diagnose it).
- After proof, recheck provider deployment and instance plus exact boot identity,
  open only boot-closed exact admissions under the same owner request and read
  back both open states, refusing to reopen a different drain. Reverify both
  identities and proof freshness (60s maximum) before pair receipt. A ready
  receipt may be read only for the exact fresh current attempt. Pair receipt:
  `{version:1,service:"vault-pair",actor:"hive-owner",requestId,observedAt,state,reason,
  providerPauseSafe:false,transport,crypto,proof}`, where each identity is
  `{serviceId,deploymentId,instanceId,bootId}`, proof is
  `{proofId,checkedAt}` only on ready. UI/SAGE sanitizes internal identifiers.
- No pause operation, no provider pause authorization, no Vault write/release
  before accepted owner UI readiness, no manual fallback or retry of uncertain
  provider mutations. Future pause requires separate boot-bound admission closure,
  exact durable cross-service custody/claim/release/relay terminal evidence,
  exclusive actor and conditional persisted drain/intent, not this wake receipt.
