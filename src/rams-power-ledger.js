// The scheduler snapshot is only a display projection. Power admission is
// read from this separate, conditional ledger before each guarded transition.
const PHASES = new Set(["fencing", "pause_sent", "paused", "resume_sent"]);
const HEX = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9-]{36}$/;
export function validPowerIntent(intent) {
  if (intent === null) return true;
  if (!intent || !PHASES.has(intent.phase)) return false;
  if (!intent.token && intent.phase === "resume_sent") return UUID.test(intent.observedDeployment || "");
  return HEX.test(intent.token || "") && HEX.test(intent.bootId || "");
}

export function parsePowerLedger(value) {
  if (value?.version !== 1 || !validPowerIntent(value.intent)) throw new Error("invalid-RAMS-power-ledger");
  return value.intent;
}

// Fail closed if a rolling deployment has two live (including stopping)
// instances or if the provider's response is incomplete or mismatched.
export function soleHealthyInstance(reply, serviceId, instanceId) {
  if (!UUID.test(serviceId || "") || !UUID.test(instanceId || "") || !Array.isArray(reply?.instances)) return false;
  if (!Number.isInteger(reply.count) || reply.count !== reply.instances.length || reply.offset !== 0) return false;
  const allowed = new Set(["ALLOCATING", "STARTING", "HEALTHY", "UNHEALTHY", "STOPPING", "SLEEPING", "ERROR", "STOPPED"]);
  if (!reply.instances.every((item) => item.service_id === serviceId && UUID.test(item.id || "") && allowed.has(item.status))) return false;
  const live = reply.instances.filter(item => item.status !== "STOPPED");
  return live.length === 1 && live[0].id === instanceId && live[0].status === "HEALTHY";
}

export function freshWakeRequest(request, now = Date.now()) {
  if (request?.version !== 1 || request.service !== "rams" || !HEX.test(request.requestId || "")) return false;
  const requested = Date.parse(request.requestedAt || "");
  return Number.isFinite(requested) && requested <= now + 5_000 && requested > now - 180_000;
}

// Callers must refresh before every transition. The immutable version and ETag
// are independent of an overlapping scheduler's whole-state snapshot.
export function createPowerLedger({ read, write, legacyIntent }) {
  let etag;
  let loaded = false;
  return {
    async readIntent() {
      const record = await read();
      if (record === null) {
        if (legacyIntent()) throw new Error("RAMS-existing-intent-not-migrated");
        etag = null;
        loaded = true;
        return null;
      }
      if (!record.etag) throw new Error("RAMS-power-ledger-etag-unverified");
      const intent = parsePowerLedger(record.value);
      etag = record.etag;
      loaded = true;
      return intent;
    },
    async persist(intent) {
      if (!loaded || !validPowerIntent(intent)) throw new Error("RAMS-power-ledger-invalid-transition");
      const saved = await write({ version: 1, intent, writtenAt: new Date().toISOString() },
        etag === null ? { IfNoneMatch: "*" } : { IfMatch: etag });
      if (!saved?.ETag) throw new Error("RAMS-power-ledger-write-unverified");
      etag = saved.ETag;
    },
  };
}
