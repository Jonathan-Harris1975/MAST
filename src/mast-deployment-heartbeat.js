// Deployment acceptance is scoped to MAST's own durable scheduler, never
// an inferred health result from another independently powered service.
const SHA = /^[a-f0-9]{40}$/;
const HEALTH_MAX_AGE_MS = 90_000;
const FUTURE_TOLERANCE_MS = 5_000;

function serviceEligibility(service) {
  if (!service || service.lastError !== null) return "unverified";
  if (service.state === "standby") return "standby";
  return ["online", "busy"].includes(service.state) ? "ready" : "unverified";
}

export function verifyOwnDeploymentHeartbeat(snapshot, expectedSha, deployedSha, now = Date.now()) {
  if (!SHA.test(expectedSha || "") || deployedSha !== expectedSha) {
    throw new Error("mast-runtime-revision-unverified");
  }
  // scheduler.runDueJobs records resolveDeployedRevision(KOYEB_GIT_SHA)
  // alongside lastTickAt on each ordinary tick before persistence to R2.
  // hydrateState preserves an existing v1 ledger's version; both v1 and v2
  // carry these exact heartbeat fields. Never rewrite the durable ledger
  // solely to make an acceptance check pass.
  if (!snapshot || snapshot.revision !== expectedSha || ![1, 2].includes(snapshot.version)) {
    throw new Error("mast-durable-revision-unverified");
  }
  const tick = Date.parse(snapshot.lastTickAt || "");
  if (!Number.isFinite(now) || !Number.isFinite(tick) ||
      now - tick > HEALTH_MAX_AGE_MS || tick - now > FUTURE_TOLERANCE_MS ||
      !Number.isSafeInteger(snapshot.metrics?.ticks) || snapshot.metrics.ticks < 1) {
    throw new Error("mast-durable-heartbeat-unverified");
  }
  if (snapshot.operator?.schedulerEnabled !== true || snapshot.operator?.maintenanceMode !== false) {
    throw new Error("mast-scheduler-not-operational");
  }
  const hive = serviceEligibility(snapshot.services?.hive);
  const rams = serviceEligibility(snapshot.services?.rams);
  // Never count standby/unknown as a complete ecosystem smoke or admission.
  // Only a separate full smoke may certify downstream health and policy.
  const ecosystemSmokeEligibility = [hive, rams].includes("unverified") ? "unverified" :
    [hive, rams].includes("standby") ? "deferred-standby" : "ready";
  return {
    schema: "mast-own-deployment-heartbeat/v1",
    revision: expectedSha,
    source: "durable-r2",
    lastTickAt: new Date(tick).toISOString(),
    heartbeatAgeSeconds: Math.max(0, Math.floor((now - tick) / 1000)),
    scheduler: "operational",
    ecosystemSmokeEligibility,
    downstream: {hive, rams},
  };
}
