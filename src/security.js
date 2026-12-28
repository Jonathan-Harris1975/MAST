import { isAimsPrivateMeshOrigin } from "./service-origins.js";

export function isProductionEnvironment(value) {
  return ["production", "prod"].includes(String(value || "").trim().toLowerCase());
}

export function assertProductionSecurityConfig({ appEnv, allowPublicManualRuns, stateStatus, aimsOrigin = null, aimsPrivateMesh = false }) {
  if (!isProductionEnvironment(appEnv)) return;
  if (allowPublicManualRuns) {
    throw new Error("ALLOW_PUBLIC_MANUAL_RUNS cannot be enabled in production.");
  }
  if (!stateStatus?.ready || !stateStatus?.durable || stateStatus?.backend !== "r2") {
    throw new Error("Production MAST requires a configured, ready R2 state backend before the scheduler can start.");
  }
  if (aimsPrivateMesh && !isAimsPrivateMeshOrigin(aimsOrigin)) {
    throw new Error("AIMS_PRIVATE_MESH requires the provisioned AIMS private origin.");
  }
  if (aimsOrigin && new URL(aimsOrigin).protocol !== "https:" && !aimsPrivateMesh) {
    throw new Error("AIMS_BASE_URL must use HTTPS in production.");
  }
}
