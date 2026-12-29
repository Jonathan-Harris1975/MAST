// The scheduler snapshot is only a display projection. Power admission is
// read from this separate, conditional ledger before each guarded transition.
const PHASES = new Set(["fencing", "pause_sent", "paused", "resume_sent"]);
const HEX = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9-]{36}$/;
export function validPowerIntent(intent) {
  if (intent === null) return true;
  if (!intent || !PHASES.has(intent.phase)) return false;
  if (!intent.token && intent.phase === "resume_sent") return UUID.test(intent.observedDeployment || "");
  return HEX.test(intent.token || "") && HEX.test(intent.bootId || "")
    && (!Object.hasOwn(intent, "idleExpectedTransitionId") || HEX.test(intent.idleExpectedTransitionId || ""));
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

export function wakeRequestTime(request, now = Date.now()) {
  if (request === null) return null;
  if (request?.version !== 1 || request.service !== "rams" || !HEX.test(request.requestId || "")) return NaN;
  const requested = Date.parse(request.requestedAt || "");
  return Number.isFinite(requested) && requested <= now + 5_000 ? requested : NaN;
}
export function freshWakeRequest(request, now = Date.now()) {
  const requested = wakeRequestTime(request, now);
  return Number.isFinite(requested) && requested > now - 180_000;
}

const activityKey = /^[a-z0-9][a-z0-9-]{0,127}$/;
const runKeyPattern = /^[A-Za-z0-9][A-Za-z0-9:._/+-]{0,255}$/;
const MAX_ACTIVITY = 32;
function validActivity(a) {
  return a && Object.keys(a).length === 3 && activityKey.test(a.jobId || "")
    && runKeyPattern.test(a.runKey || "") && Number.isFinite(Date.parse(a.startedAt || ""));
}
function activityRows(value) {
  if (!Object.hasOwn(value, "activities")) return null;
  const rows = value.activities;
  if (!Array.isArray(rows) || rows.length > MAX_ACTIVITY || !rows.every(validActivity)
    || new Set(rows.map(a => a.jobId + "\u001f" + a.runKey)).size !== rows.length)
    throw new Error("invalid-RAMS-activity-ledger");
  return rows;
}

// Callers must refresh before every transition. The immutable version and ETag
// are independent of an overlapping scheduler's whole-state snapshot.
export function createPowerLedger({ read, write, legacyIntent }) {
  let etag, currentIntent, activities, writtenAt;
  let loaded = false;
  const commit = async (intent, nextActivities) => {
    if (!loaded || !validPowerIntent(intent)) throw new Error("RAMS-power-ledger-invalid-transition");
    const when = new Date().toISOString();
    const value = { version: 1, intent, writtenAt: when,
      ...(nextActivities !== null ? { activities: nextActivities } : {}) };
    const saved = await write(value, etag === null ? { IfNoneMatch: "*" } : { IfMatch: etag });
    if (!saved?.ETag) throw new Error("RAMS-power-ledger-write-unverified");
    etag = saved.ETag;
    currentIntent = intent;
    activities = nextActivities;
    writtenAt = when;
  };
  return {
    async readIntent() {
      const record = await read();
      if (record === null) {
        if (legacyIntent()) throw new Error("RAMS-existing-intent-not-migrated");
        etag = null; currentIntent = null; activities = null; writtenAt = null; loaded = true;
        return null;
      }
      if (!record.etag) throw new Error("RAMS-power-ledger-etag-unverified");
      const intent = parsePowerLedger(record.value);
      activities = activityRows(record.value);
      writtenAt = record.value.writtenAt || null;
      currentIntent = intent;
      etag = record.etag;
      loaded = true;
      return intent;
    },
    observation() {
      if (!loaded) throw new Error("RAMS-power-ledger-not-read");
      return { intent: currentIntent, activities: activities === null ? null : activities.map(a => ({ ...a })), writtenAt };
    },
    async persist(intent) { await commit(intent, activities); },
    async baselineActivities() {
      if (!loaded || currentIntent !== null || activities !== null) return false;
      await commit(null, []);
      return true;
    },
    async reserveActivity(jobId, runKey) {
      if (!loaded) throw new Error("RAMS-power-ledger-not-read");
      // A newly admitted work reservation cannot overwrite or race a
      // pre-provider drain. Existing paused/resuming work is not awakened.
      if (["fencing", "pause_sent"].includes(currentIntent?.phase)) throw new Error("RAMS-power-intent-held");
      const entry = { jobId, runKey, startedAt: new Date().toISOString() };
      if (!validActivity(entry)) throw new Error("invalid-RAMS-activity");
      const existing = (activities || []).find(a => a.jobId === jobId && a.runKey === runKey);
      if (existing) return { ...existing }; // original admission policy remains authoritative
      if ((activities || []).length >= MAX_ACTIVITY) throw new Error("RAMS-activity-limit");
      // Preserve any existing power intent; the original job admission and RAMS's
      // durable drain gate remain authoritative. Nothing here resumes RAMS.
      await commit(currentIntent, [...(activities || []), entry]);
      return entry;
    },
    async settleActivity(entry) {
      if (!loaded || !validActivity(entry) || activities === null) throw new Error("invalid-RAMS-activity-settlement");
      const index = activities.findIndex(a => a.jobId === entry.jobId && a.runKey === entry.runKey && a.startedAt === entry.startedAt);
      if (index < 0) return false;
      await commit(currentIntent, activities.filter((_, i) => i !== index));
      return true;
    },
  };
}
