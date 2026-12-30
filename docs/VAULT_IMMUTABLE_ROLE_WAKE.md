# Immutable Vault wake (staged)

The existing owner-requested wake controller can select the role-specific
SAGE immutable-release mode only after independently accepted private
transport and crypto image deployments. Until then keep
`MAST_VAULT_IMMUTABLE_WAKE_ENABLED=false`. No public provider path is added.

Once the separately approved SAGE role pin/registry acceptance passes,
configure `MAST_VAULT_TRANSPORT_MANIFEST_DIGEST` and
`MAST_VAULT_CRYPTO_MANIFEST_DIGEST` to its two verified distinct immutable
manifest digests, then coordinate the same disabled-by-default mode flag on
both SAGE Workers and MAST. Existing scoped credentials remain unchanged.
Partial selection fails closed. Old direct resume path cannot be used when
selected. Existing v1 conditional intent and immutable delivery are retained.

A changed deployment ID is accepted only after the restricted SAGE
successor receipt binds exact role, service, request, old and current
deployment, provider instance, manifest digest and release hash. Transport
must be proven and privately configured before crypto. Unknown provider
resume never triggers another provider POST; expired claims hold.
A successful provider proof is not a private boot/pair proof or permission
to process data; the existing no-data pair and open readbacks remain
mandatory. Automatic pause is not added and `providerPauseSafe` remains false.
