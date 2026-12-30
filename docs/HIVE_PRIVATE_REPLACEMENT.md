# HIVE private service handover

The original private service remains the default. Only a guarded, explicitly
selected replacement can use the second fixed internal origin. A hostname
change alone is not sufficient. Neither of the fixed private origins may be
called if it is not selected; the old public origin is never a fallback.

Before choosing the replacement, complete the SAGE owner-approved prepare
and commit against the original identity, prove the old service stopped,
and verify the exact new private deployment and boot. Set the following
together on MAST in the guarded rebind configuration:

- `HIVE_PRIVATE_MESH=true`, `HIVE_PRIVATE_ROUTE=replacement`.
- `HIVE_PRIVATE_REPLACEMENT_SERVICE_ID` and `KOYEB_SERVICE_ID_HIVE`: the same
  exact provisioned replacement service UUID.
- `HIVE_BASE_URL=http://hive-private.liable-loreen.internal:8000`.
- `HIVE_HEALTH_URL=http://hive-private.liable-loreen.internal:8000/livez`.
- `OPS_ALERT_WEBHOOK_URL=http://hive-private.liable-loreen.internal:8000/v1/ops/events`.
- Keep guarded wake, power custody and SAGE state/runtime enabled and use the
  independently verified replacement release pins. Preserve the ordinary
  scheduler and all other service settings.

This is only origin selection, not provider write or admission authority.
The existing release proof, scoped SAGE actions and exact boot rebind remain
mandatory. If rollback is required, select original and its exact original
private URLs and service ID, verify the retired replacement and restored
original deployment using the guarded rollback procedure, and remove the
replacement pin. Do not use a public fallback.
