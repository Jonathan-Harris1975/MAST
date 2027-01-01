import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { dirname } from "node:path";
import { setTimeout as abortableSleep } from "node:timers/promises";
import { jobs, LOCAL_TIME_ZONE, SERVICE_NAME, USER_AGENT, koyebServiceUrl, WEBSITE_170_ONE_OFF_ID, WEBSITE_170_ONE_OFF_DATE } from "./jobs.js";
import { aimsUrl, ramsUrl, hiveUrl, hiveHealthUrl, isAimsPrivateMeshOrigin } from "./service-origins.js";
import {fetchThroughSage,isSingleDispatch,sageStateEnabled,sageStateConfigured,createSageStateClient,hivePowerControlRequest} from "./sage-egress.js";
import { publishingRecoverySignal } from "./publishing-recovery-signal.js";
import { sendOperationalEvent as sendLegacyOperationalEvent } from "./alerts.js";
import { createOpsEventCustody, sageOpsEventsEnabled } from "./ops-event-custody.js";
import { evaluateResponsePolicy } from "./response-policy.js";
import { advanceRamsPower } from "./rams-power-control.js";
import { createPowerLedger, soleHealthyInstance, freshWakeRequest, wakeRequestTime } from "./rams-power-ledger.js";
import { reconcileStaleIdleBoot, idleAdmission, idleScheduleHold, jobUsesRams, completedActivityEntry, IDLE_CHECK_INTERVAL_MS, IDLE_COOLDOWN_MS } from "./rams-idle-control.js";
import { advanceHiveWake, validHiveWakeRequest } from "./hive-wake-control.js";
import { advanceHivePower, hiveScheduleHold, unresolvedHiveWake, hiveRolloutSelection, hiveIdlePauseEnabled } from "./hive-power-control.js";
import { advanceVaultWake, validVaultWakeReceipt } from "./vault-wake-control.js";
import { createVaultWakeIO, vaultWakeEnabled } from "./vault-wake-io.js";
import { advanceVaultIdle } from "./vault-idle-control.js";
import { createVaultIdleIO, vaultIdleEnabled } from "./vault-idle-io.js";
import { createVaultRuntimeLane, budgetedVaultFetch } from "./vault-runtime-lane.js";
import { verifyOwnDeploymentHeartbeat } from "./mast-deployment-heartbeat.js";

const MAILBOX_CLEANUP_JOB = "onecom-mailbox-cleanup";
const CLEANUP_ACCOUNTS = ["info", "admin", "newsletter"];
const CLEANUP_FAILURE_CODES = new Set([
  "email_cleanup_account_unconfigured", "email_cleanup_account_failed",
  "email_cleanup_special_use_folders_unresolved", "email_cleanup_special_use_folders_overlap", "onecom_imap_failed",
]);
const CLEANUP_FAILURE_STAGES = new Set([
  "configuration", "mailbox_cleanup", "mailbox_operation", "tls_connect", "greeting",
  "login", "list", "select", "uid_search", "uid_store", "expunge", "logout",
]);

// --- Service lifecycle model -------------------------------------------------------
//
// MAST is the durable source of truth for AIMS/RAMS lifecycle intent, because Koyeb
// "pause" fully suspends the instance: once paused, the service cannot respond to any
// probe (self-reported state included), so only the actor that paused it - MAST - can
// distinguish an intentional Standby from a genuine Offline/crash. HIVE consults this
// ledger (via GET /services) instead of guessing from a failed health probe alone.
//
// Valid states: starting | online | busy | standby | offline | maintenance.
export const LIFECYCLE_STATES = ["starting", "online", "busy", "standby", "offline", "maintenance"];
export const MANAGED_SERVICES = ["aims", "rams", "hive"];

const DEFAULT_SERVICE_LIFECYCLE = () => ({
  state: "offline",
  since: null,
  reason: "no-data",
  lastAction: null,
  lastActionAt: null,
  lastError: null,
});

const SERVICE_LIFECYCLE_CONFIG = {
  aims: {
    serviceIdEnv: "KOYEB_SERVICE_ID_AIMS",
    healthPath: "/livez",
  },
  rams: {
    serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
    healthUrlEnv: "RAMS_HEALTH_URL",
    healthPath: "/livez",
  },
  hive: {
    serviceIdEnv: "KOYEB_SERVICE_ID_HIVE",
    healthPath: "/livez",
  },
};

const DEFAULT_STATE = {
  version: 2,
  revision: null,
  startedAt: null,
  lastTickAt: null,
  lastRunKeys: {},
  completedMonthlyAudits: {},
  monthlyAuditNotices: {},
  intervalLastRunAt: {},
  recentResults: [],
  failureStreaks: {},
  reviewQueue: [],
  operator: { schedulerEnabled: true, maintenanceMode: false, reason: null, updatedAt: null },
  metrics: { ticks: 0, delayedTicks: 0, duplicatePreventions: 0, jobsSucceeded: 0, jobsFailed: 0, lastTickLagMs: 0 },
  services: { aims: DEFAULT_SERVICE_LIFECYCLE(), rams: DEFAULT_SERVICE_LIFECYCLE(), hive: DEFAULT_SERVICE_LIFECYCLE() },
  ramsPowerIntent: null,
};

export function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function booleanEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(String(raw).trim().toLowerCase());
}

function cleanEnv(name) {
  const value = String(process.env[name] || "").trim();
  return /^\{\{\s*secret\.[^}]+\}\}$/i.test(value) ? "" : value;
}

export function resolveDeployedRevision(value = cleanEnv("KOYEB_GIT_SHA")) {
  const revision = String(value || "").trim();
  return /^[0-9a-f]{40}$/i.test(revision) ? revision.toLowerCase() : null;
}

const requestedStateBackend = String(process.env.MAST_STATE_BACKEND || "auto").trim().toLowerCase();
const r2StateConfig = {
  endpoint: cleanEnv("R2_ENDPOINT_URL") || cleanEnv("R2_ENDPOINT"),
  accessKeyId: cleanEnv("R2_ACCESS_KEY_ID"),
  secretAccessKey: cleanEnv("R2_SECRET_ACCESS_KEY"),
  bucket:
    cleanEnv("R2_BUCKET_META_SYSTEM") ||
    cleanEnv("R2_META_SYSTEM_BUCKET") ||
    cleanEnv("R2_BUCKET_METASYSTEM"),
  key: cleanEnv("MAST_STATE_OBJECT_KEY") || "state/mast/scheduler-state.json",
  operatorKey: cleanEnv("MAST_OPERATOR_CONTROL_OBJECT_KEY") || "state/mast/operator-control.json",
  region: cleanEnv("R2_REGION") || "auto",
};
const r2StateConfigured = sageStateEnabled() ? sageStateConfigured() : Boolean(
  r2StateConfig.endpoint &&
    r2StateConfig.accessKeyId &&
    r2StateConfig.secretAccessKey &&
    r2StateConfig.bucket
);
const resolvedStateBackend = requestedStateBackend === "r2"
  ? "r2"
  : requestedStateBackend === "local"
    ? "local"
    : r2StateConfigured
      ? "r2"
      : "local";
let r2StateClient = null;

export const CONFIG = {
  requestTimeoutMs: numberEnv("REQUEST_TIMEOUT_MS", 60_000),
  requestRetries: numberEnv("REQUEST_RETRIES", 2),
  requestRetryBaseMs: numberEnv("REQUEST_RETRY_BASE_MS", 2_500),
  r2MaxAttempts: numberEnv("R2_MAX_ATTEMPTS", 2),
  r2ConnectionTimeoutMs: numberEnv("R2_CONNECTION_TIMEOUT_MS", 5_000),
  r2RequestTimeoutMs: numberEnv("R2_REQUEST_TIMEOUT_MS", 15_000),
  r2SocketTimeoutMs: numberEnv("R2_SOCKET_TIMEOUT_MS", 15_000),
  serviceHealthProbeTimeoutMs: numberEnv("SERVICE_HEALTH_PROBE_TIMEOUT_MS", 15_000),
  betweenJobsMs: numberEnv("BETWEEN_JOBS_MS", 1_500),
  stateFile: process.env.STATE_FILE || "/tmp/mast-state.json",
  stateBackend: resolvedStateBackend,
  stateObjectKey: r2StateConfig.key,
  recentResultLimit: numberEnv("RECENT_RESULT_LIMIT", 80),
  operatorControlObjectKey: r2StateConfig.operatorKey,
  failureReviewThreshold: numberEnv("MAST_FAILURE_REVIEW_THRESHOLD", 3),
  reviewQueueLimit: numberEnv("MAST_REVIEW_QUEUE_LIMIT", 50),
  expectedTickSeconds: numberEnv("SCHEDULER_TICK_SECONDS", 20),
  aimsOperationPollIntervalMs: numberEnv("MAST_AIMS_OPERATION_POLL_INTERVAL_MS", 15_000),
  aimsOperationTimeoutMs: numberEnv("MAST_AIMS_OPERATION_TIMEOUT_MS", 8 * 60 * 60 * 1000),
};

function stateClient() {
  if (r2StateClient) return r2StateClient;
  if (sageStateEnabled()) { r2StateClient = createSageStateClient(); return r2StateClient; }
  r2StateClient = new S3Client({
    endpoint: r2StateConfig.endpoint,
    region: r2StateConfig.region,
    credentials: {
      accessKeyId: r2StateConfig.accessKeyId,
      secretAccessKey: r2StateConfig.secretAccessKey,
    },
    forcePathStyle: true,
    maxAttempts: CONFIG.r2MaxAttempts,
    requestHandler: {
      connectionTimeout: CONFIG.r2ConnectionTimeoutMs,
      requestTimeout: CONFIG.r2RequestTimeoutMs,
      socketTimeout: CONFIG.r2SocketTimeoutMs,
      throwOnRequestTimeout: true,
    },
  });
  return r2StateClient;
}

export function stateBackendStatus() {
  const production = ["production", "prod"].includes(String(process.env.APP_ENV || process.env.NODE_ENV || "").toLowerCase());
  const ephemeralAllowed = booleanEnv("ALLOW_EPHEMERAL_STATE", false);
  const validBackend = ["auto", "r2", "local"].includes(requestedStateBackend);
  const durableBackendReady = resolvedStateBackend === "r2"
    ? r2StateConfigured && (!production || (loaded && !stateLoadError))
    : true;
  const ready = validBackend
    && !(requestedStateBackend === "r2" && !r2StateConfigured)
    && durableBackendReady
    && (!production || resolvedStateBackend === "r2");
  return {
    ready,
    backend: resolvedStateBackend,
    requestedBackend: requestedStateBackend,
    durable: resolvedStateBackend === "r2",
    r2Configured: r2StateConfigured,
    stateLoaded: loaded,
    stateReadable: !stateLoadError,
    stateLoadError: stateLoadError ? stateLoadError.name : null,
    ephemeralAllowed,
  };
}

let state = { ...DEFAULT_STATE, startedAt: new Date().toISOString() };
let loaded = false;
let stateLoadError = null;
const runningJobs = new Set();
// Different MAST job IDs may target the same expensive production pipeline.
// Hold a lane until the remote operation/async poll has truly settled.
const activeExecutionLanes = new Map();
// Reserve a lane immediately when a detached monitor is dispatched, before
// its first asynchronous state load. This closes the same-tick launch race.
const pendingExecutionLanes = new Map();
const settledOperationProbes = new Map();
const SETTLED_OPERATION_PROBE_MS = 60_000;

const localPartFormatters = new Map();

function localPartFormatter(timezone) {
  let formatter = localPartFormatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    localPartFormatters.set(timezone, formatter);
  }
  return formatter;
}

export function localParts(at, timezone = LOCAL_TIME_ZONE) {
  const parts = Object.fromEntries(
    localPartFormatter(timezone)
      .formatToParts(at)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );

  return {
    timezone,
    weekday: String(parts.weekday || "").toLowerCase(),
    date: `${parts.year}-${parts.month}-${parts.day}`,
    dayOfMonth: Number(parts.day),
    month: Number(parts.month),
    time: `${parts.hour}:${parts.minute}`,
  };
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

export function redactUrl(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.length > 10
      ? `${parsed.pathname.slice(0, 10)}…${parsed.pathname.slice(-4)}`
      : parsed.pathname;
    return `${parsed.origin}${path}`;
  } catch {
    return "<invalid-url>";
  }
}

function sourceJobForPretrigger(job) {
  const sourceId = job?.schedule?.sourceJobId || job?.sourceJobId;
  if (!sourceId) return null;
  return jobs.find((item) => item.id === sourceId && item.id !== job.id) || null;
}

function pretriggerSourceTime(job, at) {
  const offsetMinutes = Number(job?.schedule?.offsetMinutes || job?.pretriggerOffsetMinutes);
  if (!Number.isFinite(offsetMinutes) || offsetMinutes <= 0) return null;
  return new Date(at.getTime() + offsetMinutes * 60_000);
}


function latestSuccessfulSourceResult(job, currentState = state) {
  const sourceJobId = job?.schedule?.sourceJobId || job?.sourceJobId;
  if (!sourceJobId) return null;
  // rememberResult() stores recentResults newest-first. Select the first
  // successful source result so post-trigger jobs are tied to the latest
  // completed source run rather than an older retained history entry.
  return (currentState.recentResults || [])
    .find((result) => (result?.job === sourceJobId || result?.jobId === sourceJobId) && result?.ok === true && result?.finishedAt);
}

function posttriggerDueAt(job, currentState = state) {
  const result = latestSuccessfulSourceResult(job, currentState);
  if (!result) return null;
  const delayMinutes = Number(job?.schedule?.delayMinutes || 0);
  if (!Number.isFinite(delayMinutes) || delayMinutes < 0) return null;
  const finishedAt = Date.parse(result.finishedAt);
  if (!Number.isFinite(finishedAt)) return null;
  return new Date(finishedAt + delayMinutes * 60_000);
}

export function buildRunKey(job, at, currentState = state) {
  const schedule = job.schedule || {};
  if (schedule.type === "interval") {
    const everyMs = Number(schedule.everyMinutes) * 60_000;
    return `${job.id}:${Math.floor(at.getTime() / everyMs)}`;
  }

  if (schedule.type === "posttrigger") {
    const result = latestSuccessfulSourceResult(job, currentState);
    return `${job.id}:source-${schedule.sourceJobId}:${result?.finishedAt || "pending"}`;
  }

  if (schedule.type === "pretrigger") {
    const sourceJob = sourceJobForPretrigger(job);
    const sourceAt = pretriggerSourceTime(job, at);
    const sourceKey = sourceJob && sourceAt
      ? buildRunKey(sourceJob, sourceAt, currentState)
      : `${schedule.sourceJobId || job.sourceJobId || "unknown"}:${at.toISOString()}`;
    return `${job.id}:offset-${schedule.offsetMinutes}:${sourceKey}`;
  }

  const parts = localParts(at, schedule.timezone || LOCAL_TIME_ZONE);
  const scheduledTime = ["weekly", "monthly", "nth-weekday-monthly", "once"].includes(schedule.type)
    ? schedule.time
    : parts.time;
  return `${job.id}:${parts.timezone}:${parts.date}:${scheduledTime}`;
}

function minuteOfDay(value = "") {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function timeIsDue(parts, schedule) {
  const nowMinute = minuteOfDay(parts.time);
  const scheduledMinute = minuteOfDay(schedule.time);
  if (nowMinute === null || scheduledMinute === null) return false;
  const catchUpMinutes = Math.max(0, Number(schedule.catchUpMinutes || 0));
  const elapsed = nowMinute - scheduledMinute;
  return elapsed >= 0 && elapsed < Math.max(catchUpMinutes, 1);
}

function nthWeekdayOccurrence(dayOfMonth) {
  return Math.ceil(Number(dayOfMonth) / 7);
}

function matchesMonthlyWeekday(dateString, schedule) {
  const weekday = String(schedule.weekday || "").toLowerCase();
  const occurrence = Number(schedule.occurrence);
  const offsets = Array.isArray(schedule.offsetDays) ? schedule.offsetDays : [0];
  return offsets.some((days) => {
    const anchor = addCalendarDays(dateString, -days);
    if (!anchor || anchor.slice(0, 7) !== dateString.slice(0, 7)) return false;
    const date = parseCalendarDate(anchor);
    return WEEKDAY_NAMES[date.getUTCDay()] === weekday
      && nthWeekdayOccurrence(date.getUTCDate()) === occurrence;
  });
}

function localAuditMonth(job, at) {
  return localParts(at, job.schedule?.timezone || LOCAL_TIME_ZONE).date.slice(0, 7);
}

function monthlyRecoverySettled(job, at, currentState) {
  const actualJob = job.managedPretrigger ? sourceJobForPretrigger(job) : job;
  if (!actualJob || (!actualJob.monthlyAuditRecovery && !actualJob.monthlyAuditRecoveryWake)) return false;
  return currentState.completedMonthlyAudits?.[actualJob.monthlyAuditKind]?.month === localAuditMonth(actualJob, at);
}

export function monthlyAuditNoticeDue(job, at, currentState) {
  if (!job?.monthlyAuditRecovery || monthlyRecoverySettled(job, at, currentState)) return null;
  const parts = localParts(at, job.schedule.timezone || LOCAL_TIME_ZONE);
  const month = parts.date.slice(0, 7);
  const first = parseCalendarDate(`${month}-01`);
  const weekday = WEEKDAY_NAMES.indexOf(job.schedule.weekday);
  if (!first || weekday < 0) return null;
  const anchor = ((weekday - first.getUTCDay() + 7) % 7) + (job.schedule.occurrence - 1) * 7;
  const lastSlot = (job.schedule.offsetDays || [])
    .map((days) => addCalendarDays(`${month}-01`, anchor + days))
    .filter((date) => date?.slice(0, 7) === month).sort().at(-1);
  const deadline = lastSlot && addCalendarDays(lastSlot, 1);
  // Give final-slot status polling the overnight window. This emits a
  // notification only, never another audit admission.
  if (!deadline || deadline.slice(0, 7) !== month
      || parts.date < deadline || (parts.date === deadline && parts.time < "12:00")) return null;
  const prior = currentState.monthlyAuditNotices?.[job.monthlyAuditKind];
  const attempts = prior?.month === month ? prior.attempts : 0;
  if (prior?.month === month && (prior.outcome === "delivered" || !Number.isSafeInteger(attempts) || attempts >= 3)) return null;
  if (attempts > 0) {
    const nextAt = Date.parse(prior.lastAttemptAt) + (attempts === 1 ? 30 : 120) * 60_000;
    if (!Number.isFinite(nextAt) || at.getTime() < nextAt) return null;
  }
  return { month, attempts, lastSlot };
}

export function isTimedJobDue(job, at = new Date(), currentState = state) {
  const schedule = job.schedule || {};
  if (!schedule || schedule.type === "interval" || schedule.type === "manual") return false;

  if (schedule.type === "posttrigger") {
    const dueAt = posttriggerDueAt(job, currentState);
    if (!dueAt) return false;
    return at.getTime() >= dueAt.getTime();
  }

  if (schedule.type === "pretrigger") {
    const sourceJob = sourceJobForPretrigger(job);
    const sourceAt = pretriggerSourceTime(job, at);
    return Boolean(sourceJob && sourceAt && isTimedJobDue(sourceJob, sourceAt, currentState));
  }

  const parts = localParts(at, schedule.timezone || LOCAL_TIME_ZONE);

  if (schedule.type === "once") {
    return parts.date === String(schedule.date || "")
      && timeIsDue(parts, schedule);
  }

  if (schedule.type === "weekly") {
    return Array.isArray(schedule.days)
      && schedule.days.includes(parts.weekday)
      && timeIsDue(parts, schedule);
  }

  if (schedule.type === "monthly") {
    return parts.dayOfMonth === Number(schedule.dayOfMonth)
      && timeIsDue(parts, schedule);
  }

  if (schedule.type === "nth-weekday-monthly") {
    return matchesMonthlyWeekday(parts.date, schedule) && timeIsDue(parts, schedule);
  }

  return false;
}

export function isIntervalJobDue(job, at = new Date(), currentState = state) {
  const schedule = job.schedule || {};
  if (schedule.type !== "interval") return false;

  const everyMs = Number(schedule.everyMinutes) * 60_000;
  if (!Number.isFinite(everyMs) || everyMs <= 0) return false;

  const lastRunAt = currentState.intervalLastRunAt?.[job.id];
  if (!lastRunAt) return true;

  const last = Date.parse(lastRunAt);
  return !Number.isFinite(last) || at.getTime() - last >= everyMs;
}

export function requiredServiceStates(job, currentState = state) {
  const required = Array.isArray(job?.requiredServices) ? job.requiredServices : [];
  return required.map((service) => ({
    service,
    state: currentState?.services?.[service]?.state || "missing",
    reason: currentState?.services?.[service]?.reason || null,
    lastError: currentState?.services?.[service]?.lastError || null,
  }));
}

export function requiredServicesReady(job, currentState = state) {
  const services = requiredServiceStates(job, currentState);
  return services.length === 0 || services.every(({ service, state: serviceState }) =>
    ["online", "busy"].includes(serviceState) && !(service === "rams" && ramsPowerEnabled() && currentState.ramsPowerIntent));
}

function settledOperationFailure(job, runKey, currentState = state) {
  if (job.group !== "operations") return null;
  for (const result of currentState.recentResults || []) {
    if (result.job !== job.id || result.runKey !== runKey) continue;
    // A later transport error keeps its earlier settled failure context. A
    // confirmed success is a barrier: never reopen a successfully delivered run.
    if (result.ok === true) return null;
    if (result.ok === false && ["failed", "completed-with-failures"].includes(result.operationStatus)) return result;
  }
  return null;
}

export function failedWindowRetryEligible(job, runKey, at = new Date(), currentState = state) {
  // A definite success must not be replayed if a prior process crashed just
  // before updating lastRunKeys. Only failed attempts may be rechecked.
  const attempts = (currentState.recentResults || [])
    .filter((result) => result.job === job.id && result.runKey === runKey && result.skipped !== true);
  if (attempts.some((result) => result.ok === true)) return false;
  const latest = attempts[0];
  if (!latest || latest.ok !== false) return true;
  const lastFinished = Date.parse(latest.finishedAt || "");
  if (!Number.isFinite(lastFinished)) return false; // missing time: do not busy-loop blindly
  // Space retries across the catch-up window instead of resubmitting every
  // 20-second tick. This is independent of the per-request HTTP retry budget.
  const minutes = [5, 15, 45, 60][Math.min(attempts.length - 1, 3)];
  const providerDeadline = Date.parse(latest.retryNotBefore || "");
  return at.getTime() >= Math.max(lastFinished + minutes * 60_000,
    Number.isFinite(providerDeadline) ? providerDeadline : 0);
}

// A one-off admission must not consume or replace either monthly audit's receipt.
export function oneOffAuditAdmissionReason(job, at, currentState) {
  if (!job.oneOffAuditRole) return null;
  if (job.oneOffAuditRole === "pause") {
    return at < new Date("2026-12-14T04:00:00Z") && isTimedJobDue(job, at, currentState)
      ? null : "outside-one-off-audit-pause-window";
  }
  if (!isTimedJobDue(job, at, currentState)) return "outside-one-off-audit-window";
  const month = WEBSITE_170_ONE_OFF_DATE.slice(0, 7);
  if (!["website", "content"].every(kind => {
    const receipt = currentState.completedMonthlyAudits?.[kind];
    return receipt?.month === month && Boolean(receipt.sessionId && receipt.ramsRunId);
  })) return "monthly-audits-not-verified-complete";
  return null;
}

function holdRamsForOneOffAudit(at, currentState) {
  if (at < new Date("2026-12-13T07:30:00Z") || at >= new Date("2026-12-14T04:00:00Z")) return false;
  const active = activeExecutionLanes.get("aims-heavy") === WEBSITE_170_ONE_OFF_ID
    || pendingExecutionLanes.get("aims-heavy") === WEBSITE_170_ONE_OFF_ID;
  if (active) return true;
  const audit = jobs.find(candidate => candidate.id === WEBSITE_170_ONE_OFF_ID);
  const wake = jobs.find(candidate => candidate.oneOffAuditRole === "wake");
  if ((wake && !oneOffAuditAdmissionReason(wake, at, currentState))
      || (audit && !oneOffAuditAdmissionReason(audit, at, currentState))) return true;
  const admitted = currentState.lastRunKeys?.[WEBSITE_170_ONE_OFF_ID];
  return Boolean(admitted && !currentState.recentResults?.some(result =>
    result.job === WEBSITE_170_ONE_OFF_ID && result.runKey === admitted && result.ok === true));
}

export function jobScheduleDue(job, at = new Date(), currentState = state) {
  if (oneOffAuditAdmissionReason(job, at, currentState)) return false;
  if (monthlyRecoverySettled(job, at, currentState)) return false;
  if (job.schedule?.type === "interval") {
    return isIntervalJobDue(job, at, currentState);
  }

  const runKey = buildRunKey(job, at, currentState);
  const recovery = settledOperationFailure(job, runKey, currentState);
  // A recorded failure may recover later on the same calendar day, even after
  // the normal catch-up window. Keep retries paced; AIMS remains the final
  // duplicate-prevention boundary for operation recovery.
  if (recovery && isTimedJobDue({ ...job, schedule: { ...job.schedule, catchUpMinutes: 24 * 60 } }, at, currentState)) {
    return failedWindowRetryEligible(job, runKey, at, currentState);
  }
  if (!isTimedJobDue(job, at, currentState)) return false;
  if (currentState.lastRunKeys?.[job.id] === runKey) return false;
  return failedWindowRetryEligible(job, runKey, at, currentState);
}

export function dueJobsAt(at = new Date(), currentState = state) {
  return jobs.filter((job) => jobScheduleDue(job, at, currentState) && requiredServicesReady(job, currentState));
}

export function buildPayload(job, at = new Date()) {
  if (job.method !== "POST") return undefined;

  const body = job.body && typeof job.body === "object" && !Array.isArray(job.body)
    ? cloneJson(job.body)
    : {};

  if (job.addLocalDateAsWeekStartDate) {
    body.weekStartDate = localParts(at, job.schedule?.timezone || LOCAL_TIME_ZONE).date;
  }
  if (job.monthlyAuditRecovery) body.auditMonth = localAuditMonth(job, at);
  if (job.localDateField) {
    body[job.localDateField] = localParts(at, job.schedule?.timezone || LOCAL_TIME_ZONE).date;
  }

  return body;
}

export function publicJob(job, at = new Date()) {
  return {
    id: job.id,
    group: job.group,
    description: job.description,
    method: job.method,
    schedule: job.schedule,
    targetPath: job.targetPath,
    targetUrl: job.targetUrl,
    urlEnv: job.urlEnv,
    configuredUrl: Boolean(job.url),
    urlPreview: redactUrl(job.url),
    authRequired: Boolean(job.authEnv),
    authEnv: job.authEnv || null,
    bodyTemplate: job.method === "POST" ? buildPayload(job, at) : undefined,
    nextRunAt: null,
    nextRunNote: "Computed by the scheduler at execution time; omitted from status responses to keep diagnostics bounded.",
    managedPretrigger: Boolean(job.managedPretrigger),
    pretriggerStage: job.pretriggerStage || null,
    pretriggerOffsetMinutes: job.pretriggerOffsetMinutes || null,
    sourceJobId: job.sourceJobId || null,
    sourceTargetPath: job.sourceTargetPath || null,
  };
}

function hydrateState(existing) {
  return {
    ...DEFAULT_STATE,
    ...existing,
    lastRunKeys: existing?.lastRunKeys || {},
    completedMonthlyAudits: existing?.completedMonthlyAudits || {},
    monthlyAuditNotices: existing?.monthlyAuditNotices || {},
    opsEventCustody: Array.isArray(existing?.opsEventCustody) ? existing.opsEventCustody : [],
    intervalLastRunAt: existing?.intervalLastRunAt || {},
    recentResults: Array.isArray(existing?.recentResults) ? existing.recentResults : [],
    failureStreaks: existing?.failureStreaks || {},
    reviewQueue: Array.isArray(existing?.reviewQueue) ? existing.reviewQueue : [],
    operator: { ...DEFAULT_STATE.operator, ...(existing?.operator || {}) },
    metrics: { ...DEFAULT_STATE.metrics, ...(existing?.metrics || {}) },
    services: {
      aims: { ...DEFAULT_SERVICE_LIFECYCLE(), ...(existing?.services?.aims || {}) },
      rams: { ...DEFAULT_SERVICE_LIFECYCLE(), ...(existing?.services?.rams || {}) },
      hive: { ...DEFAULT_SERVICE_LIFECYCLE(), ...(existing?.services?.hive || {}) },
    },
    startedAt: existing?.startedAt || new Date().toISOString(),
  };
}

async function readR2Json(key) {
  if (!r2StateConfigured) throw new Error("MAST R2 state backend is not fully configured");
  try {
    const response = await stateClient().send(new GetObjectCommand({
      Bucket: r2StateConfig.bucket,
      Key: key,
    }));
    const raw = await response.Body.transformToString();
    return JSON.parse(raw);
  } catch (error) {
    if (error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

async function readR2State() {
  return readR2Json(r2StateConfig.key);
}

// This deliberately reads the persisted object afresh (not hydrated local
// state) and never invokes runDueJobs, saveState, or service lifecycle actions.
export async function readOwnDeploymentHeartbeat(expectedSha) {
  if (CONFIG.stateBackend !== "r2" || !r2StateConfigured ||
      r2StateConfig.bucket !== "metasystem" || r2StateConfig.key !== "state/mast/scheduler-state.json") {
    throw new Error("mast-durable-heartbeat-backend-unverified");
  }
  const deployedSha = resolveDeployedRevision();
  if (deployedSha !== expectedSha) throw new Error("mast-runtime-revision-unverified");
  return verifyOwnDeploymentHeartbeat(await readR2State(), expectedSha, deployedSha);
}

export async function loadOperatorControl() {
  const envEnabled = booleanEnv("SCHEDULER_ENABLED", true);
  const fallback = { schedulerEnabled: envEnabled, maintenanceMode: false, reason: null, updatedAt: null, commands: [], commandResults: [] };
  if (CONFIG.stateBackend !== "r2") return fallback;
  const control = await readR2Json(CONFIG.operatorControlObjectKey);
  if (!control || typeof control !== "object" || Array.isArray(control)) return fallback;
  return {
    schedulerEnabled: envEnabled && control.schedulerEnabled !== false,
    maintenanceMode: control.maintenanceMode === true,
    reason: typeof control.reason === "string" ? control.reason.slice(0, 240) : null,
    updatedAt: typeof control.updatedAt === "string" ? control.updatedAt : null,
    commands: Array.isArray(control.commands) ? control.commands.filter((item) => item && typeof item === "object").slice(-50) : [],
    commandResults: Array.isArray(control.commandResults) ? control.commandResults.filter((item) => item && typeof item === "object").slice(-50) : [],
  };
}

async function saveOperatorControl(control) {
  if (CONFIG.stateBackend !== "r2") return;
  if (!r2StateConfigured) throw new Error("MAST R2 state backend is not fully configured");
  const payload = {
    schedulerEnabled: control.schedulerEnabled !== false,
    maintenanceMode: control.maintenanceMode === true,
    reason: typeof control.reason === "string" ? control.reason.slice(0, 240) : null,
    updatedAt: new Date().toISOString(),
    commands: Array.isArray(control.commands) ? control.commands.slice(-50) : [],
    commandResults: Array.isArray(control.commandResults) ? control.commandResults.slice(-50) : [],
  };
  await stateClient().send(new PutObjectCommand({
    Bucket: r2StateConfig.bucket,
    Key: CONFIG.operatorControlObjectKey,
    Body: JSON.stringify(payload, null, 2),
    ContentType: "application/json",
    CacheControl: "no-store",
  }));
}

async function processOperatorCommands(control) {
  const commands = Array.isArray(control.commands) ? control.commands : [];
  if (!commands.length) return { processed: 0, results: [] };
  if (control.maintenanceMode) return { processed: 0, results: [], deferred: commands.length };

  const results = [];
  for (const command of commands) {
    const id = String(command?.id || "").trim();
    const type = String(command?.type || "").trim().toLowerCase();
    const service = String(command?.service || "").trim().toLowerCase();
    let result;
    if (type === "service.resume" && MANAGED_SERVICES.includes(service)) {
      result = await requestServiceResume(service, { reason: String(command?.reason || "hive-worker-command") });
    } else if (type === "service.pause" && MANAGED_SERVICES.includes(service)) {
      result = await requestServicePause(service, { reason: String(command?.reason || "operator-worker-command") });
    } else {
      result = { ok: false, error: "unsupported-command", service, type };
    }
    results.push({
      id: id || null,
      type,
      service,
      source: String(command?.source || "operator").slice(0, 80),
      requestedAt: command?.requestedAt || null,
      processedAt: new Date().toISOString(),
      ok: result?.ok === true,
      error: result?.error || null,
    });
  }

  control.commands = [];
  control.commandResults = [...(control.commandResults || []), ...results].slice(-50);
  await saveOperatorControl(control);
  return { processed: results.length, results };
}

export async function loadState() {
  if (loaded) return state;

  try {
    if (CONFIG.stateBackend === "r2") {
      if (!r2StateConfigured) throw new Error("MAST R2 state backend is not fully configured");
      const existing = await readR2State();
      // A genuine 404 is the only safe empty-ledger case. readR2Json converts
      // NoSuchKey/404 to null; every transport/auth/parse failure is thrown.
      state = hydrateState(existing || {});
    } else {
      try {
        state = hydrateState(JSON.parse(await readFile(CONFIG.stateFile, "utf8")) || {});
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        console.warn(JSON.stringify({ service: SERVICE_NAME, event: "state-file-missing", backend: CONFIG.stateBackend }));
        state = hydrateState({});
      }
    }
    stateLoadError = null;
    loaded = true;
    return state;
  } catch (error) {
    stateLoadError = { name: error?.name || "Error", at: new Date().toISOString() };
    loaded = false;
    console.error(JSON.stringify({ service: SERVICE_NAME, event: "state-load-failed", backend: CONFIG.stateBackend, errorName: stateLoadError.name }));
    throw error;
  }
}

let stateSaveQueue = Promise.resolve();

export async function saveState() {
  // Multiple long-running status monitors may finish while the scheduler
  // continues ticking. Write their immutable snapshots in order so an older
  // R2 PUT cannot silently overwrite the newer run result and heartbeat.
  const body = JSON.stringify(state, null, 2);
  const writeSnapshot = async () => {
    if (CONFIG.stateBackend === "r2") {
      if (!r2StateConfigured) throw new Error("MAST R2 state backend is not fully configured");
      await stateClient().send(new PutObjectCommand({
        Bucket: r2StateConfig.bucket,
        Key: r2StateConfig.key,
        Body: body,
        ContentType: "application/json",
        CacheControl: "no-store",
      }));
      return;
    }
    await mkdir(dirname(CONFIG.stateFile), { recursive: true });
    await writeFile(CONFIG.stateFile, body);
  };
  const committed = stateSaveQueue.then(writeSnapshot, writeSnapshot);
  // A failed write is still surfaced to its caller, but must not permanently
  // poison the queue and stop later safe durability attempts.
  stateSaveQueue = committed.catch(() => {});
  return committed;
}

const opsEventCustody = createOpsEventCustody({
  getRows: () => state.opsEventCustody || [],
  setRows: rows => { state.opsEventCustody = rows; },
  save: saveState,
});
export async function sendOperationalEvent(event) {
  if (!sageOpsEventsEnabled()) return sendLegacyOperationalEvent(event);
  try {
    await loadState();
    return await opsEventCustody.send(event, process.env.APP_ENV || process.env.NODE_ENV || "production");
  } catch { return { ok: false, reason: "custody-unavailable" }; }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Service lifecycle ledger -------------------------------------------------------

export function getServiceLifecycle(serviceKey) {
  const key = String(serviceKey || "").toLowerCase();
  if (!MANAGED_SERVICES.includes(key)) return null;
  return { service: key, ...(state.services?.[key] || DEFAULT_SERVICE_LIFECYCLE()) };
}

export function getAllServiceLifecycles() {
  return Object.fromEntries(MANAGED_SERVICES.map((key) => [key, getServiceLifecycle(key)]));
}

export function setServiceLifecycle(serviceKey, value, { reason = null, lastAction = null, lastError = null } = {}) {
  const key = String(serviceKey || "").toLowerCase();
  if (!MANAGED_SERVICES.includes(key)) throw new Error(`Unknown managed service: ${serviceKey}`);
  if (!LIFECYCLE_STATES.includes(value)) throw new Error(`Invalid lifecycle state: ${value}`);
  state.services = state.services || {};
  const previous = state.services[key] || DEFAULT_SERVICE_LIFECYCLE();
  const changed = previous.state !== value;
  state.services[key] = {
    ...previous,
    state: value,
    since: changed ? new Date().toISOString() : previous.since || new Date().toISOString(),
    reason: reason || previous.reason,
    lastAction: lastAction || previous.lastAction,
    lastActionAt: lastAction ? new Date().toISOString() : previous.lastActionAt,
    lastError: lastError !== null ? lastError : (value === "online" ? null : previous.lastError),
  };
  console.log(JSON.stringify({
    service: SERVICE_NAME, event: "service-lifecycle-transition",
    managedService: key, from: previous.state, to: value, reason: reason || previous.reason,
  }));
  return getServiceLifecycle(key);
}

export function serviceHealthUrl(serviceKey) {
  const config = SERVICE_LIFECYCLE_CONFIG[serviceKey];
  if (!config) return "";
  if (serviceKey === "aims") return aimsUrl(config.healthPath);
  if (serviceKey === "rams") {
    const target = ramsUrl(config.healthPath);
    const override = String(process.env.RAMS_HEALTH_URL || "").trim();
    if (process.env.RAMS_PRIVATE_MESH === "true" || process.env.RAMS_BASE_URL) {
      if (override && override !== target) throw new Error("RAMS_HEALTH_URL conflicts with canonical RAMS_BASE_URL");
      return target;
    }
    return override || target;
  }
  if (serviceKey === "hive") return hiveHealthUrl();
  const configured = String(process.env[config.healthUrlEnv] || "").trim();
  return configured || config.healthUrlFallback;
}

function hiveWakeEnabled() {
  return process.env.HIVE_GUARDED_WAKE_ENABLED === "true";
}

const HIVE_WAKE_ROOT = "state/mast/scheduler-state.json";
const HIVE_WAKE_KEYS = {
  request: HIVE_WAKE_ROOT + "/hive-wake-request-v1.json",
  receipt: HIVE_WAKE_ROOT + "/hive-wake-receipt-v1.json",
  intent: HIVE_WAKE_ROOT + "/hive-wake-intent-v1.json",
};
let hiveWakeActive = false;
let hiveReadyObservedAt = 0;
let hiveIdleObservationState = null;
let hivePowerLastPollAt = 0;
function hivePowerSelected(){return process.env.HIVE_POWER_CUSTODY_ENABLED==="true"||hiveRolloutSelection()!==null;}

async function hiveWakeIO() {
  if (!sageStateEnabled() || !sageStateConfigured() || CONFIG.stateBackend !== "r2" ||
      r2StateConfig.key !== HIVE_WAKE_ROOT) throw Error("hive-wake-requires-sage-durable-state");
  const token=envSecret("KOYEB_TOKEN"), serviceId=cleanEnv("KOYEB_SERVICE_ID_HIVE");
  const ownerId=cleanEnv("KOYEB_SERVICE_ID"), ownerInstance=cleanEnv("KOYEB_INSTANCE_ID");
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if(!token||!uuid.test(serviceId)||!uuid.test(ownerId)||!uuid.test(ownerInstance)||ownerId===serviceId)throw Error("hive-wake-identities-unverified");
  const read=async key=>{
    try{
      const record=await stateClient().send(new GetObjectCommand({Bucket:r2StateConfig.bucket,Key:key}));
      if(!record.ETag)throw Error("hive-wake-etag-unverified");
      const raw=await record.Body.transformToString();
      if(Buffer.byteLength(raw)>4096)throw Error("hive-wake-record-too-large");
      return {etag:record.ETag,value:JSON.parse(raw)};
    }catch(error){
      if(error?.name==="NoSuchKey"||error?.$metadata?.httpStatusCode===404)return null;
      throw error;
    }
  };
  const api=(url,method="GET")=>fetchWithTimeout(url,{method,redirect:"error",
    headers:{authorization:"Bearer "+token,"user-agent":USER_AGENT},
    signal:AbortSignal.timeout(10000)},10000);
  const instances=async id=>{
    const url=new URL("https://app.koyeb.com/v1/instances");
    url.searchParams.set("service_id",id);url.searchParams.set("limit","100");url.searchParams.set("offset","0");
    for(const status of ["ALLOCATING","STARTING","HEALTHY","UNHEALTHY","STOPPING","SLEEPING"])url.searchParams.append("statuses",status);
    const response=await api(url.href);
    if(!response.ok)throw Error("hive-wake-provider-instances-unverified");
    return response.json();
  };
  const assertOwner=async()=>{
    if(!soleHealthyInstance(await instances(ownerId),ownerId,ownerInstance))throw Error("hive-wake-owner-not-exclusive");
  };
  const write=async(key,value,condition)=>{
    await assertOwner();
    const saved=await stateClient().send(new PutObjectCommand({Bucket:r2StateConfig.bucket,Key:key,
      Body:JSON.stringify(value),ContentType:"application/json",CacheControl:"no-store",...condition}));
    if(!saved?.ETag)throw Error("hive-wake-conditional-write-unverified");
    const readback=await read(key);
    if(!readback||readback.etag!==saved.ETag||JSON.stringify(readback.value)!==JSON.stringify(value))
      throw Error("hive-wake-write-readback-unverified");
  };
  const providerUrl="https://app.koyeb.com/v1/services/"+serviceId;
  return {
    serviceId, assertOwner,
    readRequest:()=>read(HIVE_WAKE_KEYS.request),
    readReceipt:()=>read(HIVE_WAKE_KEYS.receipt),
    readIntent:()=>read(HIVE_WAKE_KEYS.intent),
    writeIntent:(value,condition)=>write(HIVE_WAKE_KEYS.intent,value,condition),
    writeReceipt:(value,condition)=>write(HIVE_WAKE_KEYS.receipt,value,condition),
    async provider(){
      const response=await api(providerUrl);
      if(!response.ok)throw Error("hive-wake-provider-service-unverified");
      const data=await response.json();
      return {service:data.service,instances:await instances(serviceId)};
    },
    async resume(){const response=await api(providerUrl+"/resume","POST");return response.ok;},
  };
}

// Guarded HIVE cold custody is deliberately distinct from the legacy mailbox
// provider mutation. The fixed SAGE release proof is the sole supplementary
// read: independently verifies deployment definition/image, never transmits
// raw provider data and cannot query an arbitrary deployment ID.
async function hivePowerIO(io,{scheduled=false,operator=false,mailbox}={}){
  if(process.env.HIVE_POWER_CUSTODY_ENABLED!=="true"||!hiveWakeEnabled()||process.env.HIVE_PRIVATE_MESH!=="true")
    throw Error("hive-power-configuration-unverified");
  const bearer=envSecret("HIVE_ADMIN_BEARER_TOKEN");
  if(!bearer)throw Error("hive-power-boot-auth-unverified");
  const hold=async()=>{
    // Do not turn a missing or malformed operator document into an idle grant.
    const document=await readR2Json(CONFIG.operatorControlObjectKey);
    if(!document||document.schedulerEnabled!==true||document.maintenanceMode!==false||
      !Array.isArray(document.commands)||document.commands.length||!booleanEnv("SCHEDULER_ENABLED",true))
      return "hive-idle-operator-unverified";
    const before=await io.readRequest(), receipt=before?await io.readReceipt():null;
    if(unresolvedHiveWake(before,receipt,Date.now()))return "hive-idle-wake-pending";
    return hiveScheduleHold({catalogue:jobs,activeJobIds:[...new Set([...runningJobs,
      ...activeExecutionLanes.values(),...pendingExecutionLanes.values()])],state,at:new Date(),isDue:jobScheduleDue});
  };
  return {
    ...io, now:()=>Date.now(),hold,
    autoResume:process.env.HIVE_POWER_AUTO_RESUME_REBIND_ENABLED==="true",
    async autoResumeProof(){
      try{return await hivePowerControlRequest("auto-resume-proof");}catch{return null;}
    },
    expectedRelease:{deploymentId:cleanEnv("HIVE_POWER_APPROVED_DEPLOYMENT_ID"),
      releaseHash:cleanEnv("HIVE_POWER_APPROVED_RELEASE_HASH")},
    // SAGE reads and hashes the exact currently verified deployment only.
    // Disabled, malformed, denied or unavailable proof never grants power.
    async releaseProof(){
      if(process.env.HIVE_POWER_RELEASE_PROOF_ENABLED!=="true")return null;
      try{return await hivePowerControlRequest("release");}catch{return null;}
    },
    status:()=>hivePowerControlRequest("status"),
    action:(action,body)=>hivePowerControlRequest(action,body),
    async boot(){
      const reply=await fetchWithTimeout(hiveUrl("/v1/runtime/boot-custody"),{
        method:"GET",headers:{authorization:"Bearer "+bearer,"user-agent":USER_AGENT},redirect:"error",
      },CONFIG.serviceHealthProbeTimeoutMs);
      if(reply.status!==200)throw Error("hive-power-boot-unverified");
      const text=await reply.text();
      if(Buffer.byteLength(text)>4096)throw Error("hive-power-boot-response-limit");
      return JSON.parse(text);
    },
    async ready(){return (await pingServiceHealth("hive")).ok===true;},
    async wakeStillRequested(){
      const control=await loadOperatorControl();
      if(control.maintenanceMode)return false;
      if(mailbox&&validHiveWakeRequest(mailbox.value)){
        const latest=await io.readRequest();
        if(latest?.etag===mailbox.etag&&validHiveWakeRequest(latest.value))return true;
      }
      if(operator)return true; // explicitly authorized, live command in this invocation
      return scheduled&&control.schedulerEnabled&&jobs.some(job=>
        job.requiredServices?.includes("hive")&&jobScheduleDue(job,new Date(),state));
    },
  };
}

async function processGuardedHiveWake({scheduled=false,operator=false}={}) {
  if(hiveWakeActive)return {state:"unknown",reason:"wake-in-progress"};
  hiveWakeActive=true;
  try{
    const io=await hiveWakeIO();
    const mailbox=await io.readRequest();
    const valid=validHiveWakeRequest(mailbox?.value);
    if(!valid&&!scheduled&&!operator&&!hivePowerSelected())return null;
    if(hivePowerSelected()&&!valid&&!scheduled&&!operator&&Date.now()-hivePowerLastPollAt<20_000)return null;
    if(hivePowerSelected()){hivePowerLastPollAt=Date.now();hiveReadyObservedAt=0;}
    const now=Date.now();
    const request=valid?mailbox.value:{version:1,service:"hive",requestId:randomUUID().replaceAll("-",""),
      requestedAt:new Date(now).toISOString(),expiresAt:new Date(now+120000).toISOString()};
    const previous=valid?await io.readReceipt():null;
    // An already handled mailbox is not a reason to keep waking a service.
    if(!hivePowerSelected()&&!scheduled&&!operator&&previous?.value?.requestId===request.requestId&&previous.value.state==="healthy")return null;
    let result;
    if(hivePowerSelected()){
      const power=await hivePowerIO(io,{scheduled,operator,mailbox:valid?mailbox:null});
      result=await advanceHivePower(power,{wake:valid||scheduled||operator,
        adopt:process.env.HIVE_POWER_ADOPTION_VERIFIED==="true",pause:hiveIdlePauseEnabled(),observation:hiveIdleObservationState,
        rollout:hiveRolloutSelection()});
      hiveIdleObservationState=result.observation??null;
    }else result=await advanceHiveWake(request,io);
    if(valid&&(!hivePowerSelected()||previous?.value?.requestId!==request.requestId||previous?.value?.state!=="healthy")){
      const latest=await io.readRequest();
      if(latest?.etag===mailbox.etag&&validHiveWakeRequest(latest.value)){
        await io.writeReceipt({version:1,service:"hive",requestId:request.requestId,
          observedAt:new Date().toISOString(),state:result.state==="paused"?"unknown":result.state},
          previous?{IfMatch:previous.etag}:{IfNoneMatch:"*"});
      }
    }
    if(result.state==="healthy"){
      // Provider health is not application readiness, and only SAGE-routed
      // HIVE readiness may label the guarded lifecycle online.
      const probe=hivePowerSelected()?{ok:true}:await pingServiceHealth("hive");
      hiveReadyObservedAt=probe.ok?Date.now():0;
      setServiceLifecycle("hive",probe.ok?"online":"starting",{reason:probe.ok?"guarded-hive-ready":"guarded-hive-readiness-unverified"});
    }else{
      hiveReadyObservedAt=0;
      setServiceLifecycle("hive",result.state==="paused"&&hivePowerSelected()?"standby":"starting",{reason:result.reason||"guarded-hive-awaiting-provider"});
    }
    await saveState();
    return result;
  }catch{
    hiveReadyObservedAt=0;
    setServiceLifecycle("hive","starting",{reason:"guarded-hive-wake-unverified"});
    return {state:"unknown",reason:"guarded-hive-wake-unverified"};
  }finally{hiveWakeActive=false;}
}

// Explicit owner mailbox only, never a scheduled/ordinary HIVE login wake.
// Run independently of publishing work; a slow provider observation cannot
// hold the main tick. Durable conditional claims survive any process exit.
async function processGuardedVaultWake({idleIO,signal}={}){
  try{
    if(CONFIG.stateBackend!=="r2"||!sageStateConfigured())return "held";
    const selected=idleIO?.enabled===true;
    const limited=selected?budgetedVaultFetch(signal):null;
    const io=createVaultWakeIO({
      client:selected?createSageStateClient(process.env,limited):stateClient(),
      bucket:r2StateConfig.bucket,stateKey:r2StateConfig.key,
      providerFetch:selected?(url,opts,timeout)=>fetchWithTimeout(url,{...opts,signal:opts.signal?AbortSignal.any([opts.signal,signal]):signal},timeout):fetchWithTimeout,
      ...(selected?{privateFetch:limited,roleFetch:limited,adoptBoot:idleIO.adoptBoot,verifyAdoptedBoot:idleIO.verifyAdoptedBoot,
        authorizeMutation:async(request,action)=>{
        if(signal.aborted)return false;
        const current=await readR2Json(CONFIG.operatorControlObjectKey);
        if(!current||current.maintenanceMode!==false)return false;
        return idleIO.authorizeWake(request,action);
      }}:{})
    });
    const request=await io.readRequest();
    if(!request)return "none";
    const previous=await io.readReceipt(request);
    if(previous?.value.state==="ready"&&validVaultWakeReceipt(previous.value,request))return "ready";
    if(selected){
      try{if(!await idleIO.authorizeWake(request,"start"))return "blocked";}
      catch{return "blocked";}
    }
    let result;
    try{result=await advanceVaultWake(request,io);}
    catch{result={version:1,service:"vault-pair",actor:"hive-owner",requestId:request.requestId,
      observedAt:new Date().toISOString(),state:"unknown",reason:"vault-controller-unverified",providerPauseSafe:false,
      transport:null,crypto:null,proof:null};}
    await io.writeReceipt(request,result,previous);
    return "processed";
  }catch{/* Exact receipt or durable claim remains authoritative; no automatic replay. */return "held";}
}

// Idle and owner wake share ONE independent bounded background lane. The
// scheduled jobs and their existing RAMS/HIVE state machines never await it.
// Each run checks the exact operator document before idle mutations; a missing
// document is not a grant. SAGE must independently fence owner demand and
// provider delivery across process restarts, and adopt new-boot work gates.
const vaultRuntimeLane=createVaultRuntimeLane({
  wake:processGuardedVaultWake,
  createIdle:signal=>{
    if(CONFIG.stateBackend!=="r2"||!sageStateConfigured())throw Error("vault-idle-state-unconfigured");
    const limited=budgetedVaultFetch(signal);
    return createVaultIdleIO({bucket:r2StateConfig.bucket,stateKey:r2StateConfig.key,
      stateFetch:limited,providerFetch:limited,privateFetch:limited,custodyFetch:limited,idleFetch:limited});
  },
  advanceIdle:advanceVaultIdle,
  authorizeIdle:async()=>{
    const control=await readR2Json(CONFIG.operatorControlObjectKey);
    if(!control||control.schedulerEnabled!==true||control.maintenanceMode!==false||
       !Array.isArray(control.commands)||control.commands.length||!booleanEnv("SCHEDULER_ENABLED",true))
      throw Error("vault-idle-operator-unverified");
  }
});

function ramsPowerEnabled() {
  return process.env.RAMS_POWER_DRAIN_ENABLED === "true";
}
function ramsIdlePauseEnabled() {
  return ramsPowerEnabled() && process.env.RAMS_IDLE_PAUSE_ENABLED === "true";
}

async function ramsPowerIO() {
  // Do not send power credentials to a public or redirected origin.
  if (process.env.RAMS_PRIVATE_MESH !== "true") throw new Error("guarded-power-requires-private-mesh");
  if (CONFIG.stateBackend !== "r2" || !r2StateConfigured) throw new Error("guarded-power-requires-durable-state");
  const ordinary = envSecret("RMS_API_KEY");
  const power = envSecret("RMS_POWER_API_KEY");
  const providerToken = envSecret("KOYEB_TOKEN");
  const serviceId = String(process.env.KOYEB_SERVICE_ID_RAMS || "");
  if (!ordinary || !power || power.length < 32 || power === ordinary || !providerToken || !/^[0-9a-f-]{36}$/.test(serviceId))
    throw new Error("guarded-power-credentials-unavailable");
  const providerUrl = `https://app.koyeb.com/v1/services/${serviceId}`;
  const api = (url, token, method = "GET", body) => fetchWithTimeout(url, {
    method, headers: { authorization: `Bearer ${token}`, "user-agent": USER_AGENT,
      ...(body ? { "content-type": "application/json" } : {}) },
    redirect: "error", ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  }, 15_000);
  const gateUrl = ramsUrl("/admin/lifecycle/power-gate");
  const ownService = cleanEnv("KOYEB_SERVICE_ID");
  const ownInstance = cleanEnv("KOYEB_INSTANCE_ID");
  const intentKey = `${r2StateConfig.key}/rams-power-intent-v1.json`;
  const wakeKey = `${r2StateConfig.key}/rams-wake-request-v1.json`;
  const assertOwner = async () => {
    const url = new URL("https://app.koyeb.com/v1/instances");
    url.searchParams.set("service_id", ownService);
    url.searchParams.set("limit", "100");
    url.searchParams.set("offset", "0");
    // ERROR denotes failure to start, not a running instance. The live API
    // retains many historical ERROR rows, so never include them in the live list.
    for (const status of ["ALLOCATING", "STARTING", "HEALTHY", "UNHEALTHY", "STOPPING", "SLEEPING"])
      url.searchParams.append("statuses", status);
    const response = await api(url.href, providerToken);
    if (!response.ok || !soleHealthyInstance(await response.json(), ownService, ownInstance))
      throw new Error("RAMS-power-owner-not-exclusive");
  };
  const ledger = createPowerLedger({
    legacyIntent: () => state.ramsPowerIntent,
    async read() {
      try {
        const response = await stateClient().send(new GetObjectCommand({ Bucket: r2StateConfig.bucket, Key: intentKey }));
        return { etag: response.ETag, value: JSON.parse(await response.Body.transformToString()) };
      } catch (error) {
        if (error?.name !== "NoSuchKey" && error?.$metadata?.httpStatusCode !== 404) throw error;
        return null;
      }
    },
    async write(value, condition) {
      await assertOwner();
      return stateClient().send(new PutObjectCommand({ Bucket: r2StateConfig.bucket, Key: intentKey,
        Body: JSON.stringify(value), ContentType: "application/json", CacheControl: "no-store", ...condition }));
    },
  });
  return {
    assertOwner,
    readIntent: ledger.readIntent,
    observation: ledger.observation,
    baselineActivities: ledger.baselineActivities,
    reserveActivity: ledger.reserveActivity,
    settleActivity: ledger.settleActivity,
    async readWake() { return readR2Json(wakeKey); },
    async wakeRequested() {
      const request = await readR2Json(wakeKey);
      return freshWakeRequest(request);
    },
    async provider() {
      const response = await api(providerUrl, providerToken);
      const parsed = response.ok ? await response.json() : null;
      if (parsed?.service?.id !== serviceId || typeof parsed.service.status !== "string")
        throw new Error("RAMS-provider-state-unverified");
      return parsed.service;
    },
    async ready() {
      const response = await api(ramsUrl("/readyz"), ordinary);
      const data = response.ok ? await response.json() : null;
      return data?.status === "ready" && data.admission?.shuttingDown === false;
    },
    async gate() {
      const response = await api(gateUrl, power);
      const data = response.ok ? await response.json() : null;
      if (!["idle", "work", "drain"].includes(data?.state) || !/^[a-f0-9]{32}$/.test(data?.currentBootId || ""))
        throw new Error("RAMS-power-gate-unverified");
      return data;
    },
    async change(action, token, bootId, expectedTransitionId) {
      await assertOwner();
      const response = await api(gateUrl, power, "POST", { action, token, bootId,
        ...(expectedTransitionId ? { expectedTransitionId } : {}) });
      // An explicit safety conflict is not an unknown mutation. Other errors
      // preserve the exact intent and fence for reconciliation.
      if (response.status === 409) {
        if (!expectedTransitionId) return { safe: false };
        const body = await response.json().catch(() => null);
        return body?.safe === false && body.reason === "idle-transition-changed"
          && body.currentBootId === bootId && body.expectedTransitionId === expectedTransitionId
          ? body : { safe: false };
      }
      if (!response.ok) throw new Error("RAMS-power-gate-write-unverified");
      return response.json();
    },
    async send(action, intent) {
      await assertOwner();
      // Rolling MAST processes may share the same persisted phase. Only one
      // explicit R2 create-once winner can make the provider request.
      const identity = intent.token || intent.observedDeployment;
      if (!/^(?:[a-f0-9]{32}|[a-f0-9-]{36})$/.test(identity || ""))
        throw new Error("RAMS-power-action-identity-unverified");
      try {
        await stateClient().send(new PutObjectCommand({
          Bucket: r2StateConfig.bucket,
          Key: `${r2StateConfig.key}/power-actions/${serviceId}/${action}-${identity}.json`,
          Body: JSON.stringify({ serviceId, action, identity, at: new Date().toISOString() }),
          ContentType: "application/json", IfNoneMatch: "*", CacheControl: "no-store",
        }));
      } catch (error) {
        if (error?.$metadata?.httpStatusCode === 412 || error?.name === "PreconditionFailed") return;
        throw new Error("RAMS-provider-action-claim-unverified");
      }
      await assertOwner();
      const response = await api(`${providerUrl}/${action}`, providerToken, "POST", {});
      if (!response.ok) throw new Error("RAMS-provider-write-unverified");
    },
    async persist(intent) {
      await ledger.persist(intent);
      state.ramsPowerIntent = intent;
      // Gate acquisition and provider power calls are never sent until this
      // transition has been persisted; failed writes remain fail-closed.
      if (intent) setServiceLifecycle("rams", "starting", { reason: `power-${intent.phase}` });
      await saveState();
    },
  };
}

// Local active/pending lanes plus exact catalogued schedule and retained
// receipts are supplementary; the independent conditional power ledger is
// the durable authority across process restarts.
function ramsScheduleHold(at = new Date()) {
  const activeJobIds = [...new Set([...runningJobs, ...activeExecutionLanes.values(), ...pendingExecutionLanes.values()])];
  return idleScheduleHold({ catalogue: jobs, activeJobIds, state, at,
    isDue: (job, candidate, snapshot) => job.schedule?.type === "interval"
      ? isIntervalJobDue(job, candidate, snapshot) : isTimedJobDue(job, candidate, snapshot),
    isSettledRecovery: monthlyRecoverySettled });
}
async function idleControlHold() {
  const current = await loadOperatorControl();
  if (!current.schedulerEnabled || current.maintenanceMode) return "idle-operator-paused";
  if (current.commands?.length)
    return "idle-operator-command-pending";
  return ramsScheduleHold();
}
async function idleWakeAndScheduleClear(io) {
  try {
    if (await idleControlHold()) return false;
    const now = Date.now();
    const wakeAt = wakeRequestTime(await io.readWake(), now);
    return wakeAt === null || Number.isFinite(wakeAt) && now - wakeAt >= IDLE_COOLDOWN_MS;
  } catch { return false; } // No permission to submit on an unreadable wake/control row.
}
async function reserveRamsActivity(job, runKey) {
  if (!ramsIdlePauseEnabled() || jobUsesRams(job, jobs) !== true || job.lifecycle) return null;
  const io = await ramsPowerIO();
  await io.assertOwner();
  await io.readIntent();
  return io.reserveActivity(job.id, runKey);
}
async function settleRamsActivity(entry) {
  if (!entry) return;
  const io = await ramsPowerIO();
  await io.assertOwner();
  await io.readIntent();
  await io.settleActivity(entry);
}
function ramsIdleBootReconcileEnabled() {
  return ramsPowerEnabled() && process.env.RAMS_IDLE_BOOT_RECONCILE_ENABLED === "true";
}
let lastBootReconcileCheckAt = 0;
async function maybeReconcileRamsBoot() {
  if (!ramsIdleBootReconcileEnabled() || state.ramsPowerIntent || getServiceLifecycle("rams")?.state !== "online"
      || Date.now() - lastBootReconcileCheckAt < IDLE_CHECK_INTERVAL_MS || ramsScheduleHold()) return false;
  if (ramsPowerActionActive) return true;
  lastBootReconcileCheckAt = Date.now();
  ramsPowerActionActive = true;
  try {
    const io = await ramsPowerIO();
    await io.assertOwner();
    if (await io.readIntent() || await idleControlHold()) return true;
    const observation = io.observation();
    if (observation.activities?.length) return true;
    if ((await io.provider()).status !== "HEALTHY" || !await io.ready()) return true;
    const gate = await io.gate();
    // A matching current boot needs no refresh; never reset an already
    // established cooldown. An unknown/non-idle gate cannot be reconciled.
    if (gate.state === "idle" && gate.bootId === gate.currentBootId) return false;
    await reconcileStaleIdleBoot({ gate, observation, lifecycle: getServiceLifecycle("rams"),
      wake: await io.readWake(), now: Date.now(), scheduleHold: await idleControlHold(),
      io: { gate: io.gate, change: io.change, clear: async () => {
        if (await io.readIntent()) return false;
        const latest = io.observation();
        return (latest.activities === null || Array.isArray(latest.activities) && !latest.activities.length)
          && await idleWakeAndScheduleClear(io);
      } } });
    // Never attempt a provider pause in the same tick as reconciliation.
    return true;
  } catch { return true; }
  finally { ramsPowerActionActive = false; }
}
let lastIdleCheckAt = 0;
async function maybePauseIdleRams() {
  if (!ramsIdlePauseEnabled() || state.ramsPowerIntent || getServiceLifecycle("rams")?.state !== "online"
    || Date.now() - lastIdleCheckAt < IDLE_CHECK_INTERVAL_MS || ramsScheduleHold()) return;
  lastIdleCheckAt = Date.now();
  await guardedRamsPower("pause", { idle: true });
}

let ramsPowerActionActive = false;
let lastRamsStandbyObservation = 0;
async function guardedRamsPower(action, { idle = false } = {}) {
  if (ramsPowerActionActive) return { ok: false, pending: true, reason: "power-action-in-progress" };
  ramsPowerActionActive = true;
  try {
    const io = await ramsPowerIO();
    await io.assertOwner();
    state.ramsPowerIntent = await io.readIntent();
    // HIVE only requests wake through the private ledger. Never submit a new
    // pause against a recent operator wake; finish an already-started fence.
    if (action === "pause" && !state.ramsPowerIntent && await io.wakeRequested())
      return { ok: false, pending: true, reason: "operator-wake-reserved", service: "rams" };
    if (idle && !state.ramsPowerIntent && io.observation().activities?.length) {
      // Crash or CAS failure after a terminal result cannot strand idle
      // forever. Only the exact persisted success receipt can settle one
      // matching reservation, and settlement itself restarts cooldown.
      const entry = completedActivityEntry(io.observation().activities, await readR2State());
      if (entry) await io.settleActivity(entry);
      return { ok: false, pending: true, reason: "rams-durable-work-held-or-reconciled", service: "rams" };
    }
    if (action === "pause" && !state.ramsPowerIntent && ramsIdlePauseEnabled()
        && io.observation().activities?.length)
      return { ok: false, pending: true, reason: "rams-durable-work-held", service: "rams" };
    if (idle) {
      if (!ramsIdlePauseEnabled() || state.ramsPowerIntent || await idleControlHold())
        return { ok: false, pending: true, reason: "idle-admission-held", service: "rams" };
      // The guarded controller performs provider identity/readiness and gate
      // verification first. Refresh the exact existing conditional ledger and
      // check wake last, immediately before its CAS.
      let certifiedTransition = null;
      io.beforeFence = async gate => {
        const hold = await idleControlHold();
        if (await io.readIntent()) return false;
        const observation = io.observation();
        const result = idleAdmission({ gate, observation, lifecycle: getServiceLifecycle("rams"),
          wake: await io.readWake(), now: Date.now(), scheduleHold: hold, allowBaseline: true });
        if (!result.allowed) return false;
        if (observation.activities === null) {
          // First adoption never pauses: establish a durable baseline and wait
          // another full cooldown. Existing historical work is not invented.
          await io.baselineActivities();
          return false;
        }
        certifiedTransition = { transitionId: gate.transitionId, bootId: gate.currentBootId, recordedAt: gate.recordedAt };
        return true;
      };
      io.beforeAcquire = async () => {
        try {
          const current = await io.gate();
          if (current.state !== "idle" || current.dependenciesReady !== true || current.idleTransitionCAS !== 1
             || current.currentBootId !== certifiedTransition?.bootId
             || current.transitionId !== certifiedTransition.transitionId
             || current.recordedAt !== certifiedTransition.recordedAt) return false;
          return idleWakeAndScheduleClear(io);
        } catch { return false; }
      };
      io.beforeSend = () => idleWakeAndScheduleClear(io);
    }
    const result = await advanceRamsPower(action, state.ramsPowerIntent, io);
    if (result.ok) {
      if (action === "observe-resume" && result.state === "standby") return { ...result, service: "rams" };
      setServiceLifecycle("rams", result.state, { reason: "guarded-power-confirmed", lastAction: action });
      await saveState();
    } else if (idle && !state.ramsPowerIntent && ["idle-fence-cancelled-before-acquisition", "idle-fence-cancelled-before-provider", "idle-transition-changed"].includes(result.reason)) {
      // A cancelled new fence must not strand a healthy service in the
      // display's "starting" state. Only actual fresh readiness may restore it.
      if (await io.ready() && (await io.gate()).state === "idle") {
        setServiceLifecycle("rams", "online", { reason: result.reason });
        await saveState();
      }
    } else if (state.ramsPowerIntent) {
      setServiceLifecycle("rams", "starting", { reason: result.reason });
      await saveState();
    }
    return { ...result, service: "rams", ...getServiceLifecycle("rams") };
  } catch {
    // No mutation retry after uncertainty. Later ticks only reconcile the
    // durable phase against the provider and authenticated gate.
    return { ok: false, pending: true, reason: "guarded-power-outcome-unverified", service: "rams" };
  } finally { ramsPowerActionActive = false; }
}

async function pingServiceHealth(serviceKey) {
  if (serviceKey === "rams" && ramsPowerEnabled()) {
    try {
      const io = await ramsPowerIO();
      state.ramsPowerIntent = await io.readIntent();
      if (state.ramsPowerIntent) return { ok: false, reason: "power-intent-held" };
      const ready = await io.ready();
      const gate = ready ? await io.gate() : null;
      return { ok: ready && (gate?.state === "idle" || (gate?.state === "work" && gate.bootId === gate.currentBootId)), httpStatus: ready ? 200 : 503 };
    } catch { return { ok: false, reason: "authenticated-ready-gate-unverified" }; }
  }
  if (serviceKey === "hive" && hiveWakeEnabled()) {
    const bearer=envSecret("HIVE_ADMIN_BEARER_TOKEN");
    if(!bearer||!sageStateConfigured())return {ok:false,reason:"guarded-hive-readiness-config-unverified"};
    try{
      const response=await fetchWithTimeout(hiveUrl("/readyz"),{
        method:"GET",headers:{authorization:"Bearer "+bearer,"user-agent":USER_AGENT},redirect:"error",
      },CONFIG.serviceHealthProbeTimeoutMs);
      return {ok:response.status===200,httpStatus:response.status};
    }catch{return {ok:false,reason:"guarded-hive-readiness-unverified"};}
  }
  const url = serviceHealthUrl(serviceKey);
  if (!url) return { ok: false, reason: "health-url-not-configured" };
  try {
    const privateProbe = serviceKey === "rams" || (serviceKey === "aims" && process.env.AIMS_PRIVATE_MESH === "true") || (serviceKey === "hive" && process.env.HIVE_PRIVATE_MESH === "true");
    const response = await fetchWithTimeout(url, {
      method: "GET", headers: { "user-agent": USER_AGENT }, ...(privateProbe ? { redirect: "error" } : {}),
    }, CONFIG.serviceHealthProbeTimeoutMs);
    return { ok: response.ok, httpStatus: response.status };
  } catch (error) {
    return { ok: false, reason: error?.name || "fetch-error" };
  }
}


export async function ramsPauseReadiness(fetchImpl = fetchWithTimeout) {
  if (ramsPowerEnabled()) {
    try {
      const io = await ramsPowerIO();
      const ready = await io.ready();
      const gate = ready ? await io.gate() : null;
      return { safe: ready && gate?.state === "idle", reason: "authenticated-idle-unverified" };
    } catch { return { safe: false, reason: "authenticated-idle-unverified" }; }
  }
  const url = serviceHealthUrl("rams");
  if (!url) return { safe: false, reason: "rams-health-unconfigured" };
  try {
    const response = await fetchImpl(url, { method: "GET", headers: { "user-agent": USER_AGENT }, redirect: "error" }, CONFIG.serviceHealthProbeTimeoutMs);
    if (!response.ok) return { safe: false, reason: "rams-health-unavailable" };
    const payload = await response.json();
    const state = payload?.lifecycle?.state;
    if (payload?.status !== "ok" || !["online", "standby", "busy"].includes(state)) {
      return { safe: false, reason: "rams-work-state-unverified" };
    }
    if (state === "busy" || Object.values(payload.pipelines || {}).some(value => value === "running")) {
      return { safe: false, reason: "rams-remediation-active" };
    }
    return { safe: true };
  } catch { return { safe: false, reason: "rams-work-state-unavailable" }; }
}


async function reconcileDueJobServiceReadiness(at = new Date()) {
  const blocked = jobs.filter((job) => jobScheduleDue(job, at, state) && !requiredServicesReady(job, state));
  if (!blocked.length) return { changed: false, blocked: [] };

  const required = [...new Set(blocked.flatMap((job) => job.requiredServices || []))];
  const probes = {};
  let changed = false;

  for (const serviceKey of required) {
    if(serviceKey==="hive"&&hiveWakeEnabled())continue;
    const before = getServiceLifecycle(serviceKey);
    const probe = await pingServiceHealth(serviceKey);
    probes[serviceKey] = probe;
    if (probe.ok && !["online", "busy"].includes(before?.state)) {
      setServiceLifecycle(serviceKey, "online", {
        reason: "scheduled-readiness-reprobe-succeeded",
        lastError: null,
      });
      changed = true;
    }
  }

  const stillBlocked = blocked.filter((job) => !requiredServicesReady(job, state));
  for (const job of stillBlocked) {
    console.warn(JSON.stringify({
      service: SERVICE_NAME,
      event: "job-blocked-required-services",
      job: job.id,
      group: job.group,
      scheduledFor: at.toISOString(),
      runKey: buildRunKey(job, at),
      requiredServices: requiredServiceStates(job, state),
      probes: Object.fromEntries((job.requiredServices || []).map((serviceKey) => [serviceKey, probes[serviceKey] || null])),
    }));
  }

  if (changed) await saveState();
  return { changed, blocked: stillBlocked.map((job) => job.id), probes };
}

// Fire-and-forget background poll after a resume action. Bounded attempts so a
// permanently-broken deployment cannot leave a poll loop running forever; on
// exhaustion the ledger records "offline" with a clear reason so HIVE/MAST/operator
// can retry deliberately rather than silently believing the service is "starting".
async function pollServiceUntilOnline(serviceKey, {
  maxAttempts = numberEnv("SERVICE_RESUME_POLL_MAX_ATTEMPTS", 180),
  intervalMs = numberEnv("SERVICE_RESUME_POLL_INTERVAL_MS", 5_000),
} = {}) {
  const expectedTransition = getServiceLifecycle(serviceKey).lastActionAt;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await sleep(intervalMs);
    await loadState();
    const current = getServiceLifecycle(serviceKey);
    if (!current || current.state !== "starting" || current.lastActionAt !== expectedTransition) return; // superseded (paused again, manual override, etc.)
    const probe = await pingServiceHealth(serviceKey);
    if (probe.ok && getServiceLifecycle(serviceKey).state === "starting" &&
        getServiceLifecycle(serviceKey).lastActionAt === expectedTransition) {
      setServiceLifecycle(serviceKey, "online", { reason: "resume-poll-succeeded" });
      await saveState();
      return;
    }
  }
  await loadState();
  const stillStarting = getServiceLifecycle(serviceKey);
  if (stillStarting && stillStarting.state === "starting" && stillStarting.lastActionAt === expectedTransition) {
    setServiceLifecycle(serviceKey, "offline", {
      reason: "resume-poll-timed-out",
      lastError: `Service did not become healthy within ${maxAttempts} attempts.`,
    });
    await saveState();
  }
}

export async function requestServiceResume(serviceKey, { reason = "on-demand-request" } = {}) {
  const key = String(serviceKey || "").toLowerCase();
  if (!MANAGED_SERVICES.includes(key)) {
    return { ok: false, error: "unknown-service", service: serviceKey };
  }
  await loadState();
  if (key === "rams" && ramsPowerEnabled()) return guardedRamsPower("resume");
  if (key === "hive" && hivePowerSelected() && !hiveWakeEnabled()) return {ok:false,pending:true,service:key,reason:"hive-power-configuration-unverified"};
  if (key === "hive" && hiveWakeEnabled()) {
    if (state.operator.maintenanceMode) return {ok:false,pending:true,service:key,reason:"maintenance-mode"};
    const result=await processGuardedHiveWake({operator:true});
    return {ok:result?.state==="healthy"&&getServiceLifecycle("hive")?.state==="online",pending:true,service:key,...result};
  }
  const current = getServiceLifecycle(key);
  if (["online", "busy", "starting"].includes(current.state)) {
    return { ok: true, service: key, idempotent: true, ...current };
  }

  const config = SERVICE_LIFECYCLE_CONFIG[key];
  const url = koyebServiceUrl(config.serviceIdEnv, "resume");
  const token = envSecret("KOYEB_TOKEN");
  if (!token) {
    return { ok: false, error: "missing-koyeb-token", service: key };
  }

  try {
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "user-agent": USER_AGENT },
    }, CONFIG);
    if (!response.ok) {
      const errorState = setServiceLifecycle(key, "offline", {
        reason: `koyeb-resume-http-${response.status}`,
        lastAction: "resume",
        lastError: `Koyeb resume call returned HTTP ${response.status}.`,
      });
      await saveState();
      return { ok: false, error: `koyeb-resume-http-${response.status}`, ...errorState };
    }
  } catch (error) {
    const errorState = setServiceLifecycle(key, "offline", {
      reason: "koyeb-resume-request-failed",
      lastAction: "resume",
      lastError: error?.message || "Koyeb resume request failed.",
    });
    await saveState();
    return { ok: false, error: "koyeb-resume-request-failed", ...errorState };
  }

  const started = setServiceLifecycle(key, "starting", { reason, lastAction: "resume" });
  await saveState();

  // Do not await: the HTTP caller (HIVE) polls the target's own health endpoint and/or
  // this ledger for progress; this background loop is a resilience backstop that keeps
  // the ledger accurate even if nobody polls.
  pollServiceUntilOnline(key).catch((error) => {
    console.error(JSON.stringify({ service: SERVICE_NAME, event: "service-resume-poll-error", managedService: key, errorName: error?.name || "Error" }));
  });

  return { ok: true, service: key, idempotent: false, ...started };
}

export async function requestServicePause(serviceKey, { reason = "on-demand-request" } = {}) {
  const key = String(serviceKey || "").toLowerCase();
  if (!MANAGED_SERVICES.includes(key)) {
    return { ok: false, error: "unknown-service", service: serviceKey };
  }
  await loadState();
  if (key === "rams" && ramsPowerEnabled()) return guardedRamsPower("pause");
  if (key === "hive" && (hiveWakeEnabled() || hivePowerSelected())) return {ok:false,pending:true,service:key,reason:"hive-session-drain-unverified"};
  const current = getServiceLifecycle(key);
  if (current.state === "busy") {
    return { ok: false, error: "service-busy", ...current };
  }
  if (current.state === "standby") {
    return { ok: true, service: key, idempotent: true, ...current };
  }

  const config = SERVICE_LIFECYCLE_CONFIG[key];
  const url = koyebServiceUrl(config.serviceIdEnv, "pause");
  const token = envSecret("KOYEB_TOKEN");
  if (!token) {
    return { ok: false, error: "missing-koyeb-token", service: key };
  }

  try {
    const response = await fetchWithRetry(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "user-agent": USER_AGENT },
    }, CONFIG);
    if (!response.ok) {
      const errorState = setServiceLifecycle(key, "offline", {
        reason: `koyeb-pause-http-${response.status}`,
        lastAction: "pause",
        lastError: `Koyeb pause call returned HTTP ${response.status}.`,
      });
      await saveState();
      return { ok: false, error: `koyeb-pause-http-${response.status}`, ...errorState };
    }
  } catch (error) {
    const errorState = setServiceLifecycle(key, "offline", {
      reason: "koyeb-pause-request-failed",
      lastAction: "pause",
      lastError: error?.message || "Koyeb pause request failed.",
    });
    await saveState();
    return { ok: false, error: "koyeb-pause-request-failed", ...errorState };
  }

  const paused = setServiceLifecycle(key, "standby", { reason, lastAction: "pause" });
  await saveState();
  return { ok: true, service: key, idempotent: false, ...paused };
}

function kdpTerminalOutcome(result) {
  if (result.group !== "kdp") return null;
  const receipt = result.asyncJob?.result;
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return null;
  // Preserve business evidence separately from transport/worker completion.
  // Do not retain free-form remote error text, per-title data, or credentials.
  const outcome = {};
  for (const key of ["ok", "kdpWritesPerformed", "safeToRetryWithoutKdpReconciliation", "complete",
    "publicPurchaseAvailabilityVerified"]) {
    if (typeof receipt[key] === "boolean") outcome[key] = receipt[key];
  }
  for (const key of ["status", "failureStage"]) {
    if (typeof receipt[key] === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(receipt[key])) {
      outcome[key] = receipt[key];
    }
  }
  for (const key of ["total", "count", "publishedPrintEditions", "examined", "blocked",
    "belowFloorAtSnapshot", "unverifiedPlanAtSnapshot", "submitted", "completed", "confirmedSignedIn", "pending",
    "expectedEditions", "remainingToSubmit", "booksConsidered", "processed", "technicalFailures", "listingUpdates", "quotaDeferred", "metadataRetriesPending", "metadataRetryExhausted"]) {
    if (Number.isSafeInteger(receipt[key]) && receipt[key] >= 0) outcome[key] = receipt[key];
  }
  if (receipt.reportRef?.bucket === "kdp" && typeof receipt.reportRef?.key === "string" &&
      /^print\/production\/reports\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/.test(receipt.reportRef.key)) {
    outcome.reportRef = { bucket: "kdp", key: receipt.reportRef.key };
  }
  if ((outcome.publishedPrintEditions === 0 && outcome.examined === 0 && outcome.kdpWritesPerformed === false) ||
      (outcome.status === "processed" && Array.isArray(receipt.results) && receipt.results.length === 0)) {
    outcome.noWork = true;
  }
  if (outcome.status === "quota_deferred" && outcome.ok === true && outcome.kdpWritesPerformed === false && outcome.quotaDeferred > 0 && outcome.submitted === 0) outcome.noWork = true;
  return Object.keys(outcome).length ? outcome : null;
}

function socialTerminalFailure(result = {}) {
  if (result.ok || !/^(?:blotato|zernio)/.test(result.group || "")) return null;
  const job = result.asyncJob || {};
  const error = [job.error?.code, job.result?.errorCode, job.result?.reason, job.phase]
    .find((value) => typeof value === "string" && /^[a-z0-9_-]{2,100}$/i.test(value));
  return error || null;
}

function mailboxCleanupOutcome(responseText) {
  let receipt;
  try { receipt = JSON.parse(responseText); } catch { return null; }
  if (receipt?.provider !== "one.com" || receipt.permanent !== true
    || receipt.accountsTotal !== CLEANUP_ACCOUNTS.length
    || !Array.isArray(receipt.accounts) || receipt.accounts.length !== CLEANUP_ACCOUNTS.length) return null;

  const accounts = [];
  for (const accountKey of CLEANUP_ACCOUNTS) {
    const account = receipt.accounts.find((entry) => entry?.accountKey === accountKey);
    if (!account || typeof account.ok !== "boolean") return null;
    if (account.ok) {
      const folders = account.folders;
      if (!Array.isArray(folders) || folders.length !== 2) return null;
      const counts = ["trash", "spam"].map((role) => folders.find((folder) => folder?.role === role)?.deletedMessages);
      if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)
        || account.deletedMessages !== counts[0] + counts[1]) return null;
      accounts.push({ accountKey, ok: true, trashDeleted: counts[0], spamDeleted: counts[1] });
      continue;
    }
    const code = CLEANUP_FAILURE_CODES.has(account.failure?.code) ? account.failure.code : "email_cleanup_account_failed";
    const stage = CLEANUP_FAILURE_STAGES.has(account.failure?.stage) ? account.failure.stage : "mailbox_cleanup";
    accounts.push({ accountKey, ok: false, code, stage, retryable: code === "onecom_imap_failed" && account.failure?.retryable === true });
  }

  const failed = accounts.filter((account) => !account.ok);
  if (receipt.accountsSucceeded !== accounts.length - failed.length || receipt.ok !== (failed.length === 0)) return null;
  return { permanent: true, accounts, retryable: failed.length > 0 && failed.every((account) => account.retryable) };
}

function mailboxCleanupFailure(result) {
  if (result.job !== MAILBOX_CLEANUP_JOB || result.ok || result.status !== 200) return null;
  if (!result.mailboxCleanupOutcome) return "onecom-cleanup-receipt-invalid";
  const failures = result.mailboxCleanupOutcome.accounts.filter((account) => !account.ok);
  return failures.length ? failures.map(({ accountKey, code, stage }) => `${accountKey}: ${code} (${stage})`).join("; ") : null;
}

/**
 * Produces a summary object for logging and state persistence.
 * @param {object} result - The raw job result from runJob.
 * @returns {object} Summary with:
 *   - ok: true (success), false (transport/async/response-policy failure), or null (planned observation handoff; downstream outcome unverified).
 *   - skipped: true when the job was intentionally not executed (idempotency, lane busy, etc.).
 *   - pending: true only when ok === null (observation handoff in progress).
 */
export function resultSummary(result) {
  return {
    job: result.job,
    group: result.group,
    ok: result.ok,
    pending: result.ok === null,
    skipped: Boolean(result.skipped),
    reason: result.reason || null,
    status: result.status || null,
    retryNotBefore: result.retryNotBefore || null,
    trigger: result.trigger,
    runKey: result.runKey,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    durationMs: result.durationMs,
    targetPath: result.targetPath,
    errorMessage: result.errorMessage || mailboxCleanupFailure(result) || socialTerminalFailure(result) || null,
    managedPretrigger: Boolean(result.managedPretrigger),
    pretriggerStage: result.pretriggerStage || null,
    sourceJobId: result.sourceJobId || null,
    operationStatus: result.operationJob?.status || result.operationFailure?.status || null,
    operationFailures: Number(result.operationJob?.failures ?? result.operationFailure?.failures ?? 0),
    operationTerminal: result.operationJob?.terminal === true,
    operationRetryable: result.operationJob?.retryable ?? null,
    providerReportedFailure: Boolean(result.providerReportedFailure),
    asyncStatus: result.asyncJob?.status || result.asyncFailure?.status || null,
    asyncId: result.asyncJob?.asyncId || result.asyncFailure?.asyncId || null,
    asyncPolicyFailures: result.asyncFailure?.responsePolicy?.failures || [],
    ...(result.ramsIdleActivityTerminal === true ? {
      ramsIdleActivityTerminal: true, ramsIdleActivityStartedAt: result.ramsIdleActivityStartedAt,
    } : {}),
    ...(result.job === MAILBOX_CLEANUP_JOB ? { mailboxCleanupOutcome: result.mailboxCleanupOutcome || null } : {}),
    ...(result.housekeepingReceipt ? { housekeepingReceipt: result.housekeepingReceipt } : {}),
    ...(result.job === "comms-hub-weekly-intelligence-reflection" ? {
      reflectionOutcome: result.responsePolicy?.observations?.find((entry) => entry.type === "weeklyIntelligenceReflection") || null,
    } : {}),
    ...(socialTerminalFailure(result) ? { socialFailureCode: socialTerminalFailure(result) } : {}),
    ...(result.group === "blotato-recovery" ? {
      asyncPhase: result.asyncJob?.phase || result.asyncFailure?.phase || null,
    } : {}),
    ...(result.group === "kdp" ? { kdpOutcome: kdpTerminalOutcome(result) } : {}),
    ...(result.asyncJob?.auditOutcome ? { auditOutcome: result.asyncJob.auditOutcome } : {}),
  };
}

function failureReviewThresholdForJob(jobOrResult) {
  const jobId = typeof jobOrResult === "string" ? jobOrResult : (jobOrResult?.id || jobOrResult?.job);
  const job = jobs.find((item) => item.id === jobId);
  if (!job) return CONFIG.failureReviewThreshold;
  // A failed final social backstop is actionable on the first occurrence.
  // Waiting for a multi-day streak would hide an already-at-risk slot.
  if ((job.group === "blotato-recovery" && job.id.includes("late-backstop"))
    || job.id === "zernio-thursday-podcast-promo-backstop" || job.group === "zernio-newsletter") return 1;
  if (job.group === "audits" || ["monthly", "nth-weekday-monthly"].includes(job.schedule?.type)) return 1;
  return CONFIG.failureReviewThreshold;
}

function rememberResult(result) {
  const summary = resultSummary(result);
  state.recentResults = [summary, ...(state.recentResults || [])].slice(0, CONFIG.recentResultLimit);
  if (result.job === MAILBOX_CLEANUP_JOB && result.trigger === "scheduled-tick" && !result.skipped) {
    state.mailboxCleanupLastScheduledRun = summary;
    if (result.ok) state.reviewQueue = (state.reviewQueue || []).filter((item) => item.job !== result.job);
  }
  state.metrics = { ...DEFAULT_STATE.metrics, ...(state.metrics || {}) };
  state.failureStreaks = state.failureStreaks || {};
  if (result.ok) {
    state.metrics.jobsSucceeded += 1;
    state.failureStreaks[result.job] = 0;
    return;
  }
  if (result.skipped && result.reason === "already-ran-for-this-schedule-window") {
    state.metrics.duplicatePreventions += 1;
    return;
  }
  if (result.skipped) return;
  state.metrics.jobsFailed += 1;
  const streak = Number(state.failureStreaks[result.job] || 0) + 1;
  state.failureStreaks[result.job] = streak;
  if (streak >= failureReviewThresholdForJob(result)) {
    const review = {
      id: `${result.job}:${result.runKey}`,
      job: result.job,
      group: result.group,
      failureStreak: streak,
      runKey: result.runKey,
      errorMessage: summary.errorMessage || `HTTP ${result.status || "failure"}`,
      lastFailedAt: result.finishedAt,
      status: "open",
    };
    state.reviewQueue = [review, ...(state.reviewQueue || []).filter((item) => item.job !== result.job)]
      .slice(0, CONFIG.reviewQueueLimit);
  }
}


function looksLikeSecretPlaceholder(value) {
  return /^\{\{\s*secret\.[^}]+\}\}$/i.test(String(value || "").trim());
}

function envSecret(name) {
  if (!name) return null;
  const value = process.env[name];
  if (!value || !value.trim() || looksLikeSecretPlaceholder(value)) return null;
  return value.trim();
}

export function buildRequestHeaders(job, runKey) {
  let idempotencyKey = runKey;
  if (job.operationRecoveryOf) {
    const sourceJob = jobs.find((candidate) => candidate.id === job.operationRecoveryOf);
    const date = runKey.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!sourceJob || !date) {
      throw new Error(`Invalid operation recovery identity for job ${job.id}`);
    }
    idempotencyKey = `${sourceJob.id}:${sourceJob.schedule.timezone || LOCAL_TIME_ZONE}:${date}:${sourceJob.schedule.time}`;
  }
  const headers = {
    "user-agent": USER_AGENT,
    "x-trigger-worker": SERVICE_NAME,
    "x-trigger-job": job.id,
    "x-trigger-group": job.group,
    "x-trigger-run-key": runKey,
    "x-idempotency-key": idempotencyKey,
  };

  if (job.operationRecoveryOf) headers["x-operation-recovery-of"] = idempotencyKey;

  if (job.managedPretrigger) {
    headers["x-trigger-pretrigger-stage"] = job.pretriggerStage || "";
    headers["x-trigger-source-job"] = job.sourceJobId || "";
    headers["x-trigger-source-path"] = job.sourceTargetPath || "";
    headers["x-trigger-offset-minutes"] = String(job.pretriggerOffsetMinutes || "");
  }

  if (job.authEnv) {
    const token = envSecret(job.authEnv);
    if (!token) {
      throw new Error(`Missing ${job.authEnv}; cannot authorise job ${job.id}`);
    }
    headers.authorization = `Bearer ${token}`;
  }

  if (job.websiteDiscoveryRecurring) {
    const token = envSecret("MAST_WEBSITE_DISCOVERY_SCHEDULER_TOKEN");
    if (!/^[!-~]{32,256}$/.test(token || "") || !headers.authorization) {
      throw new Error("Website Discovery scheduler credentials are not configured.");
    }
    headers["x-aims-website-scheduler-token"] = token;
  }

  return headers;
}

function websiteDiscoveryDispatchBlocked(job, at, now, trigger, force) {
  if (!job.websiteDiscoveryRecurring) return null;
  if (force || !["scheduled", "scheduled-tick", "startup-tick"].includes(trigger)) return "scheduled-only";
  if (!booleanEnv(job.websiteDiscoveryEnableEnv, false)) return "website-discovery-recurring-disabled";
  if (at.toISOString().slice(0, 10) !== now.toISOString().slice(0, 10)
    || !isTimedJobDue(job, at) || !isTimedJobDue(job, now)) return "outside-website-discovery-slot";
  return null;
}

function websiteDiscoveryTransportReady(job) {
  const target = new URL(job.url);
  if ((target.protocol !== "https:" && !(process.env.AIMS_PRIVATE_MESH === "true" && isAimsPrivateMeshOrigin(target.origin))) || target.href !== aimsUrl("/ops/website-discovery/provider-recurring")) {
    throw new Error("Website Discovery scheduler requires the fixed HTTPS or explicitly selected private AIMS endpoint.");
  }
  if (!stateBackendStatus().ready) throw new Error("Website Discovery scheduler state is unavailable.");
}

async function readWebsiteDiscoveryResponse(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return output + decoder.decode();
      total += value.byteLength;
      if (total > 4_096) {
        await reader.cancel().catch(() => {});
        throw new Error("Website Discovery scheduler response exceeded its receipt limit.");
      }
      output += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    return await fetchThroughSage(url, { ...options, signal });
  } finally {
    clearTimeout(timer);
  }
}

export function retryNotBefore(response, now = Date.now()) {
  if (response.status !== 429) return null;
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return null;
  const deadline = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  if (!Number.isFinite(deadline) || deadline <= now || deadline > 8.64e15) return null;
  return new Date(deadline).toISOString();
}

export async function fetchWithRetry(url, options, config) {
  let lastError;

  const maxRetries = isSingleDispatch(url) && String(options.method || "GET").toUpperCase() === "POST" ? 0 : config.requestRetries;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      const response = await fetchWithTimeout(url, options, config.requestTimeoutMs);
      if (response.ok || ![408, 500, 502, 503, 504].includes(response.status)
          || attempt === maxRetries) return response;
      lastError = new Error(`HTTP ${response.status} ${response.statusText}`);
    } catch (error) {
      lastError = error;
      if (attempt === maxRetries) throw error;
    }

    const retryDelay = config.requestRetryBaseMs * Math.max(1, attempt + 1);
    if (options.signal) await abortableSleep(retryDelay, undefined, { signal: options.signal });
    else await sleep(retryDelay);
  }

  throw lastError || new Error("Request failed before response was created");
}

// Monthly housekeeping is a one-shot mutating request. A lost response can
// follow a successful durable commit. Reconcile only the exact fresh monthly
// receipt, through the existing authenticated read-only AIMS status route.
async function reconcileMonthlyHousekeeping(job, runKey, startedAt, headers, originalHttpStatus) {
  const match = /^comms-hub-monthly-housekeeping:Europe\/London:(\d{4}-\d{2})-\d{2}:\d{2}:\d{2}$/.exec(runKey);
  if (!match) return null;
  const windowKey = `monthly:${match[1]}`;
  const url = new URL("/comms-hub/maintenance/status", job.url);
  // AIMS can durably finish after the original 60-second response timeout
  // (the POST window moved 12s -> 60s). Allow a bounded additional minute for
  // the *read-only* exact-window receipt by deriving the budget from the job's
  // total deadline (startedAt) instead of a fresh absolute timer, and cap the
  // loop by wall-clock elapsed so a fast failure cannot burn unbounded time.
  // The one-shot mutation and every terminal validation below are preserved.
  const readbackDeadline = startedAt.getTime() + CONFIG.requestTimeoutMs + 60_000;
  const maxAttempts = 12;
  const signal = AbortSignal.timeout(Math.max(0, readbackDeadline - Date.now()));
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (Date.now() >= readbackDeadline) break;
      const response = await fetchWithRetry(url, { method: "GET", headers, redirect: "error", signal },
        { ...CONFIG, requestRetries: 0, requestTimeoutMs: 5_000 });
      if (!response.ok) return null;
      const data = await response.json();
      if (data?.ok !== true || data.service !== "comms-hub" || data.status?.enabled !== true ||
          data.status.retentionPolicyHealthy !== true || !Array.isArray(data.status.runs)) return null;
      const matches = data.status.runs.filter(run => run?.window_key === windowKey);
      if (matches.length > 1) return null;
      const run = matches[0];
      if (run && run.status !== "running") {
        const started = Date.parse(run.started_at), completed = Date.parse(run.completed_at);
        if (run.status !== "complete" || run.dry_run !== false || run.run_type !== "monthly" ||
            typeof run.id !== "string" || !run.id.startsWith("hkr_") ||
            !Number.isFinite(started) || !Number.isFinite(completed) ||
            started < startedAt.getTime() || completed < started || completed > Date.now() ||
            !Array.isArray(run.stages)) return null;
        const payload = { ok: true, permanent: true, runType: "monthly", stages: run.stages.map(stage =>
          ({ name: stage?.name, ok: stage?.ok })) };
        const responseText = JSON.stringify(payload);
        if (!evaluateResponsePolicy(job.responsePolicy, responseText, { at: startedAt }).ok) return null;
        return { response, responseText, receipt: { source: "durable-status-readback", originalHttpStatus,
          runId: run.id, windowKey, startedAt: run.started_at, completedAt: run.completed_at } };
      }
      if (attempt + 1 < maxAttempts) await abortableSleep(5_000, undefined, { signal });
    }
  } catch {
    // The original uncertain outcome remains a failure; never dispatch again.
  }
  return null;
}

export function responseReportsFailure(responseText = "") {
  // A 2xx transport status is not evidence of a completed provider operation.
  // Preserve successful deliberate no-ops (already dispatched) but fail on an
  // explicit negative acknowledgement, even when a route returned HTTP 200.
  let payload;
  try { payload = JSON.parse(responseText); } catch { return false; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const status = String(payload.status || payload.job?.status || "").trim().toLowerCase();
  return payload.ok === false
    || payload.failed === true
    || payload.partialFailure === true
    || payload.quarantined === true
    || payload.result?.ok === false
    || ["failed", "completed-with-failures", "partial-failure"].includes(status);
}

function valueAtPath(value, path = "") {
  return String(path || "").split(".").filter(Boolean).reduce((current, key) => current?.[key], value);
}

// Audit success means a complete Council report set AND terminal RAMS execution,
// not a successful publication, fallback, or a dispatch acknowledgement.
export function monthlyAuditOutcome(kind, current) {
  const result = kind === "website" ? current : current?.result;
  const website = kind === "website";
  const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
  const reports = website
    ? [result?.finalReportPdfUrl, result?.finalReportHtmlUrl, result?.finalReportJsonUrl]
    : [result?.reportUrl, result?.reportHtmlUrl, result?.reportJsonUrl];
  const runId = result?.ramsDispatch?.runId;
  const ramsRunId = typeof runId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(runId) ? runId : null;
  return {
    reportSetComplete: reports.every(nonempty),
    synthesisComplete: /^complete$/i.test(result?.synthesisState ?? ""),
    sourceEvidenceComplete: website ? result?.sourceStageHealth?.ok === true : result?.sourceRefresh?.freshnessLocked === true,
    ramsComplete: result?.ramsDispatch?.status === "completed" && Boolean(ramsRunId)
      && result.ramsDispatch.completion?.status === "completed"
      && result.ramsDispatch.completion.runId === ramsRunId
      && result.ramsDispatch.completion.pipeline === kind,
    ramsRunId,
  };
}

export function asyncObservationBudget(job, at = new Date(), maximumMs = CONFIG.aimsOperationTimeoutMs) {
  const config = job.asyncStatus || {};
  let bounded = Number.isSafeInteger(config.pollTimeoutMs) && config.pollTimeoutMs > 0;
  let timeoutMs = bounded ? Math.min(config.pollTimeoutMs, maximumMs) : maximumMs;
  if (config.pollUntilLocalTime !== undefined) {
    const cutoff = minuteOfDay(config.pollUntilLocalTime);
    if (cutoff === null) throw new Error(`${job.id} has an invalid async observation cutoff`);
    const timezone = job.schedule?.timezone || LOCAL_TIME_ZONE;
    const parts = localParts(at, timezone);
    const instants = resolveLocalScheduledInstants(parts.date, config.pollUntilLocalTime, timezone);
    const nowMs = at.getTime();
    const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
    const cutoffInstant = instants.find((instant) => instant >= minuteStart);
    const remainingMs = cutoffInstant === undefined ? 0 : cutoffInstant - nowMs;
    timeoutMs = Math.min(timeoutMs, Math.max(0, remainingMs));
    bounded = true;
  }
  return { bounded, timeoutMs: Math.floor(timeoutMs) };
}

async function waitForConfiguredAsyncStatus(job, responseText) {
  const config = job.asyncStatus;
  if (!config) return null;

  let payload;
  try {
    payload = JSON.parse(responseText);
  } catch {
    throw new Error(`${job.id} async response was not valid JSON`);
  }

  const asyncId = valueAtPath(payload, config.responseIdField || "sessionId");
  if (!asyncId) throw new Error(`${job.id} async response omitted ${config.responseIdField || "sessionId"}`);
  if (job.oneOffAuditKind && asyncId !== job.body?.sessionId) throw new Error(`${job.id} returned an unexpected audit session`);

  const statusPath = String(config.statusPath || "").replace("{id}", encodeURIComponent(String(asyncId)));
  if (!statusPath) throw new Error(`${job.id} async status path is not configured`);
  const statusUrl = new URL(statusPath, job.url).toString();
  if (job.serviceOrigin === "aims" && process.env.AIMS_PRIVATE_MESH === "true" && new URL(statusUrl).origin !== new URL(job.url).origin) {
    throw new Error("AIMS private async status path escaped its canonical origin");
  }
  if (job.serviceOrigin === "hive" && process.env.HIVE_PRIVATE_MESH === "true" && new URL(statusUrl).origin !== new URL(job.url).origin) {
    throw new Error("HIVE private async status path escaped its canonical origin");
  }
  const successStatuses = new Set(config.successStatuses || ["completed"]);
  const failureStatuses = new Set(config.failureStatuses || ["failed"]);
  const pendingStatuses = new Set(config.pendingStatuses || ["queued", "accepted", "running"]);
  const started = new Date();
  const { bounded, timeoutMs } = asyncObservationBudget(job, started);
  const deadline = started.getTime() + timeoutMs;
  // Keep the same signal alive through GET headers, body and retry sleeps.
  // A stalled status response must not extend a bounded observation window.
  const pollSignal = bounded ? AbortSignal.timeout(timeoutMs) : null;
  let lastObserved = null;
  try {
    while (Date.now() < deadline) {
      const response = await fetchWithRetry(statusUrl, {
        method: "GET",
        headers: buildRequestHeaders(job, `poll:${asyncId}`),
        redirect: job.serviceOrigin === "aims" && process.env.AIMS_PRIVATE_MESH === "true" ? "error" : "follow",
        ...(pollSignal ? { signal: pollSignal } : {}),
      }, CONFIG);
      const text = await response.text();
      if (!response.ok) throw new Error(`${job.id} async status returned HTTP ${response.status}: ${text.slice(0, 300)}`);
      const statusPayload = JSON.parse(text);
      const currentStatus = valueAtPath(statusPayload, config.statusField || "status");
      if (!currentStatus) throw new Error(`${job.id} async status response omitted ${config.statusField || "status"}`);
      const current = statusPayload?.job || statusPayload;
      lastObserved = { status: currentStatus, phase: current.phase || null };
      if (successStatuses.has(currentStatus) || failureStatuses.has(currentStatus)) {
        let terminalResponsePolicy = evaluateResponsePolicy(config.terminalResponsePolicy, text);
        if (job.monthlyAuditKind || job.oneOffAuditKind) {
          const auditOutcome = monthlyAuditOutcome(job.monthlyAuditKind || job.oneOffAuditKind, current);
          const incomplete = Object.entries(auditOutcome)
            .filter(([key, value]) => key !== "ramsRunId" && value !== true)
            .map(([key]) => ({ message: `Missing verified monthly audit evidence: ${key}` }));
          if (incomplete.length) {
            terminalResponsePolicy = { ok: false, checked: true, failures: [...(terminalResponsePolicy.failures || []), ...incomplete] };
          }
          // Persist and log an allowlisted receipt, never raw report references.
          return { status: currentStatus, asyncId, statusUrl, auditOutcome, terminalResponsePolicy };
        }
        return { ...current, status: currentStatus, asyncId, statusUrl, terminalResponsePolicy };
      }
      if (!pendingStatuses.has(currentStatus)) throw new Error(`Unexpected ${job.id} async status: ${currentStatus}`);
      if (pollSignal) await abortableSleep(CONFIG.aimsOperationPollIntervalMs, undefined, { signal: pollSignal });
      else await sleep(CONFIG.aimsOperationPollIntervalMs);
    }
  } catch (error) {
    if (!pollSignal?.aborted) throw error;
  }

  if (bounded) {
    throw Object.assign(new Error(`${job.id} stopped observing async job ${asyncId} after ${timeoutMs}ms; upstream outcome unverified`), {
      code: "async-observation-timeout",
      asyncId,
      lastObserved,
    });
  }
  throw new Error(`${job.id} async job ${asyncId} exceeded ${timeoutMs}ms timeout`);
}

async function waitForAimsOperation(job, responseText) {
  if (!["operations", "operations-backstop"].includes(job.group)) return null;
  let payload;
  try {
    payload = JSON.parse(responseText);
  } catch {
    throw new Error("AIMS operation response was not valid JSON");
  }
  const operation = payload?.job;
  if (!operation?.id) {
    throw new Error("AIMS operation response omitted job.id");
  }
  // AIMS explicitly settles exhausted/disabled recovery windows. Preserve that
  // decision instead of polling and replaying the failed POST on every tick.
  if (payload.terminal === true && payload.retryable === false &&
      ["completed", "completed-with-failures", "failed"].includes(operation.status)) {
    return { ...operation, terminal: true, retryable: false };
  }
  const statusUrl = new URL(`/ops/jobs/${encodeURIComponent(operation.id)}`, job.url).toString();
  const deadline = Date.now() + CONFIG.aimsOperationTimeoutMs;
  while (Date.now() < deadline) {
    const response = await fetchWithRetry(statusUrl, {
      method: "GET", headers: buildRequestHeaders(job, `poll:${operation.id}`),
      redirect: process.env.AIMS_PRIVATE_MESH === "true" ? "error" : "follow",
    }, CONFIG);
    const text = await response.text();
    if (!response.ok) throw new Error(`AIMS operation status returned HTTP ${response.status}: ${text.slice(0, 300)}`);
    const statusPayload = JSON.parse(text);
    const current = statusPayload?.job;
    if (!current?.status) throw new Error("AIMS operation status response omitted job.status");
    if (["completed", "completed-with-failures", "failed"].includes(current.status)) {
      // A terminal receipt without an explicit retryability field is settled,
      // not permission for MAST to submit the same operation again. AIMS can
      // still advertise a later deployment-scoped recovery through
      // recoveryAvailable; the probe below remains the only path that reopens it.
      const retryable = current.retryable === true || current.recoveryAvailable === true;
      return { ...current, terminal: true, retryable };
    }
    if (!["accepted", "running"].includes(current.status)) throw new Error(`Unexpected AIMS operation status: ${current.status}`);
    await sleep(CONFIG.aimsOperationPollIntervalMs);
  }
  throw new Error(`AIMS operation ${operation.id} exceeded ${CONFIG.aimsOperationTimeoutMs}ms timeout`);
}

async function emitJobFailureAlert(job, result) {
  const threshold = failureReviewThresholdForJob(job);
  const streak = Number(state.failureStreaks?.[job.id] || 0);
  const monthlyOrAudit = job.group === "audits" || ["monthly", "nth-weekday-monthly"].includes(job.schedule?.type);
  try {
    const delivery = await sendOperationalEvent(publishingRecoverySignal(job, result) || {
      event_id: `mast:${job.id}:${result.runKey || "unknown"}:failed`,
      ...(sageOpsEventsEnabled() ? { occurred_at: result.finishedAt } : {}),
      severity: monthlyOrAudit ? "critical" : "error",
      event_type: "scheduled_job_failure",
      title: `MAST job ${job.id} failed`,
      summary: result.errorMessage
        || mailboxCleanupFailure(result)
        || socialTerminalFailure(result)
        || result.responsePolicy?.failures?.[0]?.message
        || result.asyncFailure?.error
        || result.operationFailure?.status
        || `HTTP ${result.status || "failure"}`,
      release_id: process.env.APP_VERSION || null,
      details: {
        job: job.id,
        group: job.group,
        runKey: result.runKey || null,
        failureStreak: streak,
        reviewThreshold: threshold,
        inReviewQueue: streak >= threshold,
        status: result.status || null,
        operationFailure: result.operationFailure || null,
        asyncFailure: result.asyncFailure || null,
        responsePolicy: result.responsePolicy || null,
        ...(result.mailboxCleanupOutcome ? { mailboxCleanupOutcome: result.mailboxCleanupOutcome } : {}),
      },
    });
    if (!delivery?.ok) {
      throw new Error(`Operational alert was not accepted${delivery?.status ? ` (HTTP ${delivery.status})` : `: ${delivery?.reason || delivery?.error || "unknown delivery failure"}`}`);
    }
  } catch (alertError) {
    console.error(JSON.stringify({
      service: SERVICE_NAME,
      event: "operational-alert-delivery-failed",
      job: job.id,
      runKey: result.runKey || null,
      errorName: alertError?.name || "Error",
      errorMessage: alertError?.message || String(alertError),
    }));
  }
}

async function canRecoverSettledOperation(job, runKey) {
  const previous = settledOperationFailure(job, runKey);
  if (!previous) return false;
  const now = Date.now();
  const last = settledOperationProbes.get(job.id) || Date.parse(previous.finishedAt || "") || 0;
  if (now - last < SETTLED_OPERATION_PROBE_MS) return false;
  settledOperationProbes.set(job.id, now);
  const day = runKey.match(/:(\d{4}-\d{2}-\d{2}):/)?.[1];
  const window = String(job.targetPath || "").match(/^\/ops\/run\/([a-z-]+)$/)?.[1];
  if (!day || !window) return false;
  const operationId = `${day}:${window}`;
  const url = new URL(`/ops/jobs/${encodeURIComponent(operationId)}`, job.url).toString();
  try {
    const response = await fetchWithRetry(url, {
      method: "GET", headers: buildRequestHeaders(job, `recovery-probe:${operationId}`),
      ...(process.env.AIMS_PRIVATE_MESH === "true" ? { redirect: "error" } : {}),
    },
      { ...CONFIG, requestRetries: 0 });
    if (!response.ok) return false;
    const payload = await response.json();
    const available = payload?.job?.id === operationId && payload.job.recoveryAvailable === true;
    if (available) console.log(JSON.stringify({ service: SERVICE_NAME, event: "operation-deployment-recovery-available", job: job.id, operationId }));
    return available;
  } catch (error) {
    console.warn(JSON.stringify({ service: SERVICE_NAME, event: "operation-recovery-probe-failed", job: job.id, errorName: error.name }));
    return false;
  }
}

export async function runJob(job, { at = new Date(), trigger = "scheduled", force = false } = {}) {
  await loadState();

  const startedAt = new Date();
  const runKey = buildRunKey(job, at);
  const websiteDiscoveryBlock = websiteDiscoveryDispatchBlocked(job, at, startedAt, trigger, force);
  if (websiteDiscoveryBlock) return {
    job: job.id, group: job.group, ok: false, skipped: true, reason: websiteDiscoveryBlock, runKey, trigger,
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0, targetPath: job.targetPath,
  };
  // A held occurrence is an explicit, durable no-op, not successful KDP
  // publication or a failure to retry. Even forced dispatch cannot bypass it.
  if (job.ownerHold === "kdp-kindle-acceptance-hold") {
    const result = { job: job.id, group: job.group, ok: null, skipped: true,
      reason: job.ownerHold, runKey, trigger, startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(), durationMs: 0, targetPath: job.targetPath };
    if (state.lastRunKeys?.[job.id] !== runKey) {
      state.lastRunKeys[job.id] = runKey;
      rememberResult(result);
      await saveState();
      console.log(JSON.stringify({ service: SERVICE_NAME, event: "job-held", ...result }));
    }
    return result;
  }
  const oneOffBlock = oneOffAuditAdmissionReason(job, at, state);
  if (oneOffBlock) return { job: job.id, group: job.group, ok: false, skipped: true, reason: oneOffBlock, runKey, trigger,
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0, targetPath: job.targetPath };
  const recoveryNotDue = (job.monthlyAuditRecovery || job.monthlyAuditRecoveryWake)
    && !isTimedJobDue(job, at);
  if (recoveryNotDue || monthlyRecoverySettled(job, at, state)) {
    return {
      job: job.id, group: job.group, ok: true, skipped: true,
      reason: recoveryNotDue ? "outside-audit-recovery-window" : "monthly-audit-already-complete",
      runKey, trigger, startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(), durationMs: 0, targetPath: job.targetPath,
    };
  }

  if ((!force || job.monthlyAuditRecovery || job.oneOffAuditRole) && job.schedule?.type !== "interval" && state.lastRunKeys?.[job.id] === runKey
      && !await canRecoverSettledOperation(job, runKey)) {
    return {
      job: job.id,
      group: job.group,
      ok: true,
      skipped: true,
      reason: "already-ran-for-this-schedule-window",
      runKey,
      trigger,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      targetPath: job.targetPath,
    };
  }

  if (runningJobs.has(job.id)) {
    return {
      job: job.id,
      group: job.group,
      ok: false,
      skipped: true,
      reason: "job-already-running",
      runKey,
      trigger,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      targetPath: job.targetPath,
    };
  }

  const laneOwner = job.executionLane
    ? activeExecutionLanes.get(job.executionLane) || pendingExecutionLanes.get(job.executionLane)
    : null;
  if (laneOwner && laneOwner !== job.id) {
    return {
      job: job.id, group: job.group, ok: null, skipped: true, pending: true,
      reason: "execution-lane-busy", busyLane: job.executionLane,
      activeJob: laneOwner,
      runKey, trigger, startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(), durationMs: 0, targetPath: job.targetPath,
    };
  }

  if ((hiveWakeEnabled() || hivePowerSelected()) && job.requiredServices?.includes("hive")) {
    const control=await loadOperatorControl();
    if(!control.maintenanceMode && (force || Date.now()-hiveReadyObservedAt>20_000))
      await processGuardedHiveWake({scheduled:!force,operator:force});
    if(control.maintenanceMode||(hivePowerSelected()&&hiveWakeActive)||!hiveReadyObservedAt||Date.now()-hiveReadyObservedAt>20_000||
       getServiceLifecycle("hive")?.state!=="online"){
      return {job:job.id,group:job.group,ok:false,pending:true,skipped:true,
        reason:"guarded-hive-readiness-unverified",runKey,trigger,startedAt:startedAt.toISOString(),
        finishedAt:new Date().toISOString(),durationMs:Date.now()-startedAt.getTime(),targetPath:job.targetPath};
    }
  }

  if (job.lifecycle?.service === "rams" && ramsPowerEnabled()) {
    const action = job.lifecycle.action;
    if (action === "pause" && job.oneOffAuditRole !== "pause" && holdRamsForOneOffAudit(at, state))
      return { job: job.id, group: job.group, ok: true, skipped: true, reason: "one-off-website-audit-reserved", runKey, trigger };
    const outcome = await guardedRamsPower(action);
    const result = { job: job.id, group: job.group, ok: outcome.ok, pending: outcome.pending === true,
      skipped: outcome.pending === true, reason: outcome.reason || "guarded-power-confirmed",
      runKey, trigger, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt.getTime(), targetPath: job.targetPath };
    if (outcome.ok) {
      state.lastRunKeys[job.id] = runKey;
      rememberResult(result);
      await saveState();
    }
    return result;
  }

  // Resume is idempotent. Probe the target before calling Koyeb so an already-running
  // service cannot turn a harmless wake request into a failed schedule window.
  if (job.lifecycle?.action === "resume") {
    const probe = await pingServiceHealth(job.lifecycle.service);
    if (probe.ok) {
      const finishedAt = new Date();
      setServiceLifecycle(job.lifecycle.service, "online", {
        reason: `scheduled-resume-already-online:${trigger}`,
        lastAction: "resume",
      });
      if (job.schedule?.type === "interval") state.intervalLastRunAt[job.id] = finishedAt.toISOString();
      else state.lastRunKeys[job.id] = runKey;
      const result = {
        job: job.id,
        group: job.group,
        ok: true,
        skipped: true,
        reason: "service-already-online",
        runKey,
        trigger,
        status: probe.httpStatus || 200,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        targetPath: job.targetPath,
      };
      rememberResult(result);
      await saveState();
      console.log(JSON.stringify({ service: SERVICE_NAME, event: "job-finished", ...result }));
      return result;
    }
  }

  // A service mid-request should never be paused out from under it: skip this run and
  // let the next scheduled pause (or an operator) retry once it is no longer busy.
  if (job.lifecycle?.action === "pause" && job.lifecycle.service === "rams") {
    if (job.oneOffAuditRole !== "pause" && holdRamsForOneOffAudit(at, state)) {
      return { job: job.id, group: job.group, ok: true, skipped: true, reason: "one-off-website-audit-reserved",
        runKey, trigger, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0 };
    }
    const gate = await ramsPauseReadiness();
    if (!gate.safe) return { job: job.id, group: job.group, ok: true, skipped: true,
      reason: gate.reason, runKey, trigger, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0 };
    setServiceLifecycle("rams", "online", { reason: "fresh-remediation-idle-probe" });
  }
  if (job.lifecycle?.action === "pause") {
    const current = getServiceLifecycle(job.lifecycle.service);
    if (current?.state === "busy") {
      return {
        job: job.id,
        group: job.group,
        ok: true,
        skipped: true,
        reason: "service-busy-pause-deferred",
        runKey,
        trigger,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        targetPath: job.targetPath,
      };
    }
  }

  // Resolve configuration before reserving a lane. Header validation may throw
  // (for example, when credentials are absent) and must not leak a reservation.
  const payload = buildPayload(job, at);
  // The Website Discovery job records a redacted, one-shot configuration failure
  // through the usual result path (missing credentials must not cause a tick loop).
  const headers = job.websiteDiscoveryRecurring ? null : buildRequestHeaders(job, runKey);
  runningJobs.add(job.id);
  if (job.executionLane) activeExecutionLanes.set(job.executionLane, job.id);

  const body = payload === undefined ? undefined : JSON.stringify(payload);
  if (headers && body !== undefined) {
    headers["content-type"] = "application/json; charset=utf-8";
  }

  const logBase = {
    service: SERVICE_NAME,
    job: job.id,
    group: job.group,
    trigger,
    method: job.method,
    targetPath: job.targetPath,
    targetUrl: job.targetUrl,
    runKey,
    scheduledFor: at.toISOString(),
    urlPreview: redactUrl(job.url),
    managedPretrigger: Boolean(job.managedPretrigger),
    pretriggerStage: job.pretriggerStage || null,
    pretriggerOffsetMinutes: job.pretriggerOffsetMinutes || null,
    sourceJobId: job.sourceJobId || null,
    sourceTargetPath: job.sourceTargetPath || null,
  };

  console.log(JSON.stringify({ ...logBase, event: "job-started", payload: payload || null }));

  let activity = null;
  let activityTerminal = false;
  try {
    // Record intent before an expensive audit admission. A crash at the
    // request boundary may miss this slot but cannot replay it; later slots
    // reconcile the same month through AIMS's durable canonical session.
    if (job.oneOffAuditKind) {
      const gate = await ramsPauseReadiness();
      if (!gate.safe) return { job: job.id, group: job.group, ok: null, skipped: true, pending: true,
        reason: gate.reason, runKey, trigger, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0 };
    }
    try {
      activity = await reserveRamsActivity(job, runKey);
    } catch {
      // No uncertain dispatch when a new idle pause could concurrently fence
      // this service. Leave the original schedule eligible without replay.
      return { job: job.id, group: job.group, ok: null, skipped: true, pending: true,
        reason: "rams-activity-reservation-unverified", runKey, trigger,
        startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), durationMs: 0 };
    }
    if (job.websiteDiscoveryRecurring || ((job.monthlyAuditKind || job.oneOffAuditKind) && job.asyncStatus)) {
      state.lastRunKeys[job.id] = runKey;
      await saveState();
    }
    let requestHeaders = headers;
    if (job.serviceOrigin === "aims" && process.env.AIMS_PRIVATE_MESH === "true" &&
        new URL(job.url).origin !== new URL(aimsUrl("/livez")).origin) {
      throw new Error("AIMS private request escaped its canonical origin");
    }
    if (job.websiteDiscoveryRecurring) {
      websiteDiscoveryTransportReady(job);
      const expired = websiteDiscoveryDispatchBlocked(job, at, new Date(), trigger, force);
      if (expired) throw new Error("Website Discovery scheduler window closed before dispatch.");
      requestHeaders = { ...buildRequestHeaders(job, runKey), "content-type": "application/json; charset=utf-8" };
    }
    // Never blindly resend a POST whose transport response is uncertain:
    // provider writes may already have happened. GET probes remain retryable,
    // and bounded scheduled rechecks use the original deterministic run key.
    const requestConfig = {
      ...CONFIG,
      requestRetries: Number.isInteger(job.requestRetries) && job.requestRetries >= 0
        ? job.requestRetries : (job.method === "POST" ? 0 : CONFIG.requestRetries),
    };
    // An early handoff also needs a bounded admission body: HTTP response
    // headers can arrive even if the acknowledgement never finishes.
    const admissionBudget = job.asyncStatus?.boundAdmissionToCutoff ? asyncObservationBudget(job, new Date()) : null;
    const admissionSignal = admissionBudget ? AbortSignal.timeout(admissionBudget.timeoutMs) : null;
    const monthlyHousekeeping = job.id === "comms-hub-monthly-housekeeping";
    const requestSignal = job.websiteDiscoveryRecurring ? AbortSignal.timeout(30_000) : monthlyHousekeeping
      ? AbortSignal.timeout(CONFIG.requestTimeoutMs) : admissionSignal;
    const admissionDeadline = Object.assign(
      new Error(`${job.id} stopped awaiting admission at observer handoff; upstream outcome unverified`),
      { code: "async-admission-unverified" },
    );
    if (admissionBudget?.timeoutMs === 0) throw admissionDeadline;
    let response, responseText, housekeepingReceipt;
    try {
      response = await fetchWithRetry(job.url, {
        method: job.method,
        headers: requestHeaders,
        body,
        redirect: job.websiteDiscoveryRecurring || job.serviceOrigin === "rams" || (job.serviceOrigin === "aims" && process.env.AIMS_PRIVATE_MESH === "true") ? "error" : "follow",
        ...(requestSignal ? { signal: requestSignal } : {}),
      }, requestConfig);
      responseText = job.websiteDiscoveryRecurring ? await readWebsiteDiscoveryResponse(response) : await response.text();
    } catch (error) {
      if (admissionSignal?.aborted) throw admissionDeadline;
      if (!monthlyHousekeeping) throw error;
      const verified = await reconcileMonthlyHousekeeping(job, runKey, startedAt, requestHeaders, response?.status ?? null);
      if (!verified) throw error;
      ({ response, responseText, receipt: housekeepingReceipt } = verified);
    }
    const httpOk = job.websiteDiscoveryRecurring ? response.status === 200 : response.ok;
    const operationJob = httpOk ? await waitForAimsOperation(job, responseText) : null;
    const asyncJob = httpOk ? await waitForConfiguredAsyncStatus(job, responseText) : null;
    const operationOk = !operationJob || (operationJob.status === "completed" && Number(operationJob.failures || 0) === 0);
    const asyncOk = !asyncJob || (
      (job.asyncStatus?.successStatuses || ["completed"]).includes(asyncJob.status)
      && asyncJob.terminalResponsePolicy?.ok !== false
    );
    let responsePolicy = httpOk && operationOk && asyncOk
      ? evaluateResponsePolicy(job.responsePolicy, responseText, { at: job.websiteDiscoveryRecurring ? at : startedAt })
      : { ok: true, checked: false, failures: [] };
    const cleanupJob = job.id === MAILBOX_CLEANUP_JOB;
    const cleanupOutcome = cleanupJob && httpOk ? mailboxCleanupOutcome(responseText) : null;
    if (cleanupJob) {
      responsePolicy = { ...responsePolicy, failures: responsePolicy.failures.map(({ type, message }) => ({ type, message })) };
    }
    const providerReportedFailure = httpOk && responseReportsFailure(responseText);
    const cleanupSucceeded = !cleanupJob || (cleanupOutcome && cleanupOutcome.accounts.every((account) => account.ok));
    const jobOk = Boolean(httpOk && operationOk && asyncOk && responsePolicy.ok && !providerReportedFailure && cleanupSucceeded);
    // Let the normal scheduler backoff retry only a complete receipt with explicitly retryable IMAP failures.
    const terminalSemanticFailure = httpOk && operationOk && asyncOk && (!responsePolicy.ok || !cleanupSucceeded)
      && cleanupOutcome?.retryable !== true;
    const finishedAt = new Date();

    const result = {
      ...logBase,
      event: jobOk ? "job-finished" : "job-failed",
      ok: jobOk,
      status: response.status,
      statusText: job.websiteDiscoveryRecurring ? null : response.statusText,
      retryNotBefore: job.websiteDiscoveryRecurring ? null : retryNotBefore(response, finishedAt.getTime()),
      responsePreview: (cleanupJob || job.monthlyAuditKind || job.oneOffAuditKind || job.websiteDiscoveryRecurring) ? null : responseText.slice(0, 700),
      operationJob,
      operationFailure: operationJob && !operationOk ? {
        status: operationJob.status,
        failures: Number(operationJob.failures || 0),
        results: operationJob.results || [],
      } : null,
      asyncJob,
      asyncFailure: asyncJob && !asyncOk ? {
        status: asyncJob.status,
        asyncId: asyncJob.asyncId || null,
        error: asyncJob.error
          || asyncJob.terminalResponsePolicy?.failures?.[0]?.message
          || null,
        responsePolicy: asyncJob.terminalResponsePolicy || null,
      } : null,
      responsePolicy,
      providerReportedFailure,
      ...(housekeepingReceipt ? { housekeepingReceipt } : {}),
      ...(cleanupJob ? { mailboxCleanupOutcome: cleanupOutcome } : {}),
      payload: payload || null,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };

    if (jobOk && job.monthlyAuditKind && asyncJob?.auditOutcome) {
      const month = localAuditMonth(job, at);
      const existing = state.completedMonthlyAudits[job.monthlyAuditKind];
      if (!existing?.month || existing.month <= month) {
        state.completedMonthlyAudits = {
          ...state.completedMonthlyAudits,
          [job.monthlyAuditKind]: { month, sessionId: asyncJob.asyncId,
            ramsRunId: asyncJob.auditOutcome.ramsRunId, completedAt: finishedAt.toISOString() },
        };
      }
    }

    const terminalOperationFailure = response.ok && !operationOk &&
      operationJob?.terminal === true && operationJob?.retryable === false;
    const terminalAsyncFailure = response.ok && !asyncOk && asyncJob?.retryable === false;
    // The durable AIMS research worker has already exhausted or deferred
    // metadata recovery for this tick. Do not replay known dependency
    // blockers throughout this slot; the next weekday is independent.
    const blockedResearchWindow = job.id === "kdp-weekly-research" && !jobOk &&
      asyncJob?.result?.status === "optimisation_blocked" &&
      asyncJob?.result?.technicalFailures === 0;
    const singleDispatchWrite = job.method === "POST" && isSingleDispatch(job.url);
    const consumeFailureWindow = ((job.consumeFailureWindow || singleDispatchWrite) && !jobOk)
      || terminalOperationFailure || terminalAsyncFailure || blockedResearchWindow;
    if (jobOk || terminalSemanticFailure || consumeFailureWindow) {
      // A semantic health failure is a completed diagnostic observation, not a transport
      // failure. Selected governance jobs also consume their window after a returned
      // HTTP/async failure: these POSTs are expensive and not server-idempotent, so
      // hammering them every 20 seconds throughout a monthly catch-up window is worse
      // than emitting one critical alert and relying on the later Monthly Review
      // fallback/operator retry.
      if (job.schedule?.type === "interval") {
        state.intervalLastRunAt[job.id] = finishedAt.toISOString();
      } else {
        state.lastRunKeys[job.id] = runKey;
      }

      if (jobOk && job.lifecycle?.action === "pause") {
        setServiceLifecycle(job.lifecycle.service, "standby", { reason: `scheduled-pause:${trigger}`, lastAction: "pause" });
      } else if (jobOk && job.lifecycle?.action === "resume") {
        setServiceLifecycle(job.lifecycle.service, "starting", { reason: `scheduled-resume:${trigger}`, lastAction: "resume" });
      }
    } else if (job.lifecycle) {
      setServiceLifecycle(job.lifecycle.service, "offline", {
        reason: `scheduled-${job.lifecycle.action}-http-${response.status}`,
        lastAction: job.lifecycle.action,
        lastError: `Koyeb ${job.lifecycle.action} call returned HTTP ${response.status}.`,
      });
    }

    // A RAMS rebuild POST returns 202, not a terminal receipt. Preserve its
    // reservation rather than treating HTTP acceptance as completed work.
    const activitySettled = Boolean(activity && jobOk && (job.method === "GET" ||
      (job.asyncStatus && asyncJob && (job.asyncStatus.successStatuses || ["completed"]).includes(asyncJob.status))));
    if (activitySettled) {
      result.ramsIdleActivityTerminal = true;
      result.ramsIdleActivityStartedAt = activity.startedAt;
    }
    rememberResult(result);
    await saveState();
    activityTerminal = activitySettled;
    if (!jobOk) await emitJobFailureAlert(job, result);
    console.log(JSON.stringify(result));

    if (jobOk && job.lifecycle?.action === "resume") {
      pollServiceUntilOnline(job.lifecycle.service).catch((pollError) => {
        console.error(JSON.stringify({ service: SERVICE_NAME, event: "service-resume-poll-error", managedService: job.lifecycle.service, errorName: pollError?.name || "Error" }));
      });
    }

    return result;
  } catch (error) {
    const finishedAt = new Date();
    const plannedHandoff = job.asyncStatus?.boundAdmissionToCutoff
      && ["async-admission-unverified", "async-observation-timeout"].includes(error?.code);
    const result = {
      ...logBase,
      event: plannedHandoff ? "job-observation-handoff" : "job-failed",
      ok: plannedHandoff ? null : false,
      ...(plannedHandoff ? { skipped: true, pending: true } : {}),
      errorName: error?.name || "Error",
      errorMessage: job.websiteDiscoveryRecurring
        ? "Website Discovery scheduler dispatch or receipt could not be verified."
        : error?.message || String(error),
      ...(error?.code === "async-admission-unverified" ? { reason: error.code } : {}),
      ...(error?.code === "async-observation-timeout" ? {
        reason: error.code,
        asyncFailure: {
          status: error.lastObserved?.status || "unverified",
          phase: error.lastObserved?.phase || null,
          asyncId: error.asyncId,
        },
      } : {}),
      payload: payload || null,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };

    // A timeout, malformed response or missing async sessionId can occur AFTER
    // the downstream POST has already been accepted. Honour the job's one-shot
    // failure-window policy on this exception path as well as returned HTTP
    // failures; never replay a potentially mutating KDP publish blindly.
    if (job.consumeFailureWindow || (job.method === "POST" && isSingleDispatch(job.url))) {
      if (job.schedule?.type === "interval") {
        state.intervalLastRunAt[job.id] = finishedAt.toISOString();
      } else {
        state.lastRunKeys[job.id] = runKey;
      }
    }

    if (job.lifecycle) {
      setServiceLifecycle(job.lifecycle.service, "offline", {
        reason: `scheduled-${job.lifecycle.action}-request-failed`,
        lastAction: job.lifecycle.action,
        lastError: error?.message || `Koyeb ${job.lifecycle.action} request failed.`,
      });
    }

    rememberResult(result);
    await saveState();
    if (!plannedHandoff) await emitJobFailureAlert(job, result);
    console.log(JSON.stringify(result));
    return result;
  } finally {
    if (activityTerminal && activity) {
      try { await settleRamsActivity(activity); }
      catch { console.warn(JSON.stringify({ service: SERVICE_NAME, event: "rams-activity-settlement-unverified", job: job.id })); }
    }
    runningJobs.delete(job.id);
    if (job.executionLane && activeExecutionLanes.get(job.executionLane) === job.id) {
      activeExecutionLanes.delete(job.executionLane);
    }
  }
}

export function dueJobPriority(job) {
  if (job?.lifecycle?.action === "resume") return 0;
  if (job?.lifecycle?.action === "pause") return 2;
  // Give deadline-bound content first access to a free lane when several
  // jobs become due together. Never interrupt or bypass an active lane owner.
  if (job?.group === "operations") return 0.25;
  if (["operations-backstop", "blotato-recovery"].includes(job?.group)) return 0.5;
  return 1;
}

export async function reconcileMonthlyAuditNotices(at, sendEvent = sendOperationalEvent) {
  for (const job of jobs) {
    const due = monthlyAuditNoticeDue(job, at, state);
    if (!due) continue;
    const auditKind = job.monthlyAuditKind;
    if (jobs.some((candidate) => candidate.monthlyAuditKind === auditKind
        && (runningJobs.has(candidate.id) || pendingExecutionLanes.get(candidate.executionLane) === candidate.id))) continue;
    const { month, attempts, lastSlot } = due;
    const prior = state.monthlyAuditNotices[auditKind];
    const eventId = `mast:monthly-audit-unverified:${auditKind}:${month}`;
    const marker = { month, eventId, attempts: attempts + 1, lastAttemptAt: at.toISOString(), outcome: "attempting" };
    state.monthlyAuditNotices = { ...state.monthlyAuditNotices, [auditKind]: marker };
    try {
      // Reserve a bounded attempt before notifying; retry the same event
      // identity when delivery was uncertain, without ever retrying paid work.
      await saveState();
    } catch (error) {
      state.monthlyAuditNotices = { ...state.monthlyAuditNotices, [auditKind]: prior };
      console.warn(JSON.stringify({ service: SERVICE_NAME, event: "monthly-audit-notice-state-failed", auditKind, month, errorName: error?.name }));
      continue;
    }
    let delivery;
    try {
      delivery = await sendEvent({
        event_id: eventId, severity: "critical", event_type: "monthly_audit_recovery_unverified",
        title: `Monthly ${auditKind} audit still unverified`,
        summary: "No verified Council and RAMS completion after the scheduled recovery slots. Check AIMS and RAMS before any manual recovery.",
        details: { auditKind, month, lastSlot },
      });
    } catch {
      delivery = { ok: false };
    }
    state.monthlyAuditNotices = {
      ...state.monthlyAuditNotices,
      [auditKind]: { ...marker, outcome: delivery?.ok === true ? "delivered" : "delivery_failed",
        providerStatus: Number.isInteger(delivery?.status) ? delivery.status : null },
    };
    try {
      await saveState();
    } catch (error) {
      console.warn(JSON.stringify({ service: SERVICE_NAME, event: "monthly-audit-notice-receipt-save-failed", auditKind, month, errorName: error?.name }));
    }
  }
}

export async function runDueJobs({ at = new Date(), trigger = "scheduled-tick" } = {}) {
  await loadState();
  const previousTick = Date.parse(state.lastTickAt || "");
  const nowMs = Date.now();
  const expectedMs = CONFIG.expectedTickSeconds * 1000;
  const lagMs = Number.isFinite(previousTick) ? Math.max(0, nowMs - previousTick - expectedMs) : 0;
  state.metrics = { ...DEFAULT_STATE.metrics, ...(state.metrics || {}) };
  state.metrics.ticks += 1;
  state.metrics.lastTickLagMs = lagMs;
  if (lagMs > expectedMs) state.metrics.delayedTicks += 1;
  state.lastTickAt = new Date(nowMs).toISOString();
  // Koyeb injects the exact source commit for the running Worker. Keep it next
  // to the durable heartbeat so observers can bind a schedule result to the
  // deployed release instead of inferring from repository main.
  state.revision = resolveDeployedRevision();
  state.operator = await loadOperatorControl();
  // Retry one previously retained delivery on the existing tick without
  // holding production work or creating a new scheduled job.
  if (sageOpsEventsEnabled() && !state.operator.maintenanceMode) {
    void opsEventCustody.retryOne().catch(() => {});
  }

  // Refresh the guarded ledger independently of older whole-snapshot writers.
  // Inability to establish provider ownership may block RAMS power actions,
  // never other production schedules.
  if (ramsPowerEnabled()) {
    try {
      const io = await ramsPowerIO();
      state.ramsPowerIntent = await io.readIntent();
      if (!state.operator.maintenanceMode && await io.wakeRequested()) await guardedRamsPower("resume");
    } catch {
      setServiceLifecycle("rams", "starting", { reason: "guarded-ledger-unverified" });
    }
  }

  if (hiveWakeEnabled() && !state.operator.maintenanceMode) {
    const scheduled=state.operator.schedulerEnabled && jobs.some(job =>
      job.requiredServices?.includes("hive") && jobScheduleDue(job,at,state));
    // Idle observation is independent of the production scheduler. A slow
    // HIVE-only custody lookup must not hold other services' work windows.
    if(hivePowerSelected()&&!scheduled)void processGuardedHiveWake({scheduled});
    else await processGuardedHiveWake({scheduled});
  }

  if (vaultWakeEnabled() || vaultIdleEnabled()) void vaultRuntimeLane.run({
    wakeEnabled:vaultWakeEnabled(),idleEnabled:vaultIdleEnabled(),maintenance:state.operator.maintenanceMode,
    schedulerEnabled:state.operator.schedulerEnabled,
  });

  // The R2 operator-control object is reserved for MAST's own maintenance/scheduler
  // commands. HIVE performs user-requested AIMS/RAMS wake actions directly through
  // Koyeb, so repository wake-up is not coupled to the Worker tick. Operator commands are allowed
  // while the scheduled timetable is paused, but maintenance mode deliberately
  // defers them.
  const operatorCommands = await processOperatorCommands(state.operator);

  if (!state.operator.schedulerEnabled || state.operator.maintenanceMode) {
    await saveState();
    return {
      ok: true,
      skipped: true,
      reason: state.operator.maintenanceMode ? "maintenance-mode" : "scheduler-paused",
      trigger,
      tickAt: at.toISOString(),
      ran: 0,
      results: [],
      operatorCommands,
    };
  }

  await reconcileMonthlyAuditNotices(at);
  if (ramsPowerEnabled() && ["fencing", "pause_sent", "resume_sent"].includes(state.ramsPowerIntent?.phase))
    await guardedRamsPower(state.ramsPowerIntent.phase === "resume_sent" ? "resume" : "pause");
  // An owner may resume through Koyeb/HIVE. Observe, never trigger a paused
  // service here, and release only the retained token at a verified new boot.
  if (ramsPowerEnabled() && state.ramsPowerIntent?.phase === "paused" &&
      Date.now() - lastRamsStandbyObservation >= 30_000) {
    lastRamsStandbyObservation = Date.now();
    await guardedRamsPower("observe-resume");
  }
  await reconcileDueJobServiceReadiness(at);

  const due = dueJobsAt(at, state)
    .sort((left, right) => dueJobPriority(left) - dueJobPriority(right));
  const results = [];

  if (!due.length) {
    if (!await maybeReconcileRamsBoot()) await maybePauseIdleRams();
    await saveState();
    return {
      ok: true,
      trigger,
      tickAt: at.toISOString(),
      ran: 0,
      results,
      operatorCommands,
    };
  }

  console.log(JSON.stringify({
    service: SERVICE_NAME,
    event: "due-jobs-found",
    trigger,
    tickAt: at.toISOString(),
    jobs: due.map((job) => job.id),
  }));

  for (const [index, job] of due.entries()) {
    // The initial control read above is authoritative for the first job.
    // Refresh it between jobs so an operator pause stops the rest of this batch.
    if (index > 0) {
      try {
        state.operator = await loadOperatorControl();
      } catch (error) {
        console.error(JSON.stringify({
          service: SERVICE_NAME,
          event: "operator-control-read-failed",
          errorName: error?.name || "Error",
          completedJobs: results.length,
        }));
        await saveState();
        return {
          ok: results.every((result) => result.ok || result.skipped || result.pending),
          skipped: results.length === 0,
          partial: results.length > 0,
          reason: "operator-control-read-failed",
          trigger,
          tickAt: at.toISOString(),
          ran: results.length,
          deferred: due.slice(index).map((deferredJob) => deferredJob.id),
          results,
          operatorCommands,
        };
      }
    }
    if (!state.operator.schedulerEnabled || state.operator.maintenanceMode) {
      const reason = state.operator.maintenanceMode ? "maintenance-mode" : "scheduler-paused";
      await saveState();
      return {
        ok: results.every((result) => result.ok || result.skipped || result.pending),
        skipped: results.length === 0,
        partial: results.length > 0,
        reason,
        trigger,
        tickAt: at.toISOString(),
        ran: results.length,
        deferred: due.slice(index).map((deferredJob) => deferredJob.id),
        results,
        operatorCommands,
      };
    }
    if (job.nonBlocking === true) {
      const occupiedLane = job.executionLane
        ? activeExecutionLanes.get(job.executionLane) || pendingExecutionLanes.get(job.executionLane)
        : null;
      if (occupiedLane && occupiedLane !== job.id) {
        results.push({ job: job.id, group: job.group, ok: null,
          skipped: true, pending: true, settled: false,
          reason: "execution-lane-busy", busyLane: job.executionLane,
          activeJob: occupiedLane, targetPath: job.targetPath });
        await saveState();
        continue;
      }
      if (runningJobs.has(job.id)) {
        results.push({ job: job.id, group: job.group, ok: null,
          skipped: true, pending: true, settled: false,
          reason: "job-already-running", targetPath: job.targetPath });
        await saveState();
        continue;
      }
      // AIMS operations and durable child jobs can take hours. Keep observing
      // them in this process, but release the single worker scheduling loop
      // immediately so other content windows and recovery jobs can still fire.
      // runJob retains the in-flight guard, terminal verification, alerts and
      // result persistence. On restart, AIMS's durable operation ID/lease is
      // the authority; we never force a second provider write.
      if (job.executionLane) pendingExecutionLanes.set(job.executionLane, job.id);
      const monitor = runJob(job, { at, trigger });
      monitor.then((completed) => {
        if (job.executionLane && pendingExecutionLanes.get(job.executionLane) === job.id) {
          pendingExecutionLanes.delete(job.executionLane);
        }
        console.log(JSON.stringify({ service: SERVICE_NAME,
          event: "detached-job-settled", job: job.id, ok: completed.ok,
          skipped: completed.skipped || false }));
      }).catch(async (error) => {
        if (job.executionLane && pendingExecutionLanes.get(job.executionLane) === job.id) {
          pendingExecutionLanes.delete(job.executionLane);
        }
        const failure = {
          job: job.id, group: job.group, ok: false, runKey: buildRunKey(job, at),
          trigger, errorMessage: error?.message || String(error),
          finishedAt: new Date().toISOString(), targetPath: job.targetPath,
        };
        rememberResult(failure);
        try { await saveState(); } catch (persistError) {
          console.error(JSON.stringify({ service: SERVICE_NAME, event: "detached-job-state-save-failed",
            job: job.id, errorName: persistError?.name || "Error" }));
        }
        await emitJobFailureAlert(job, failure);
      });
      results.push({ job: job.id, group: job.group, ok: null,
        pending: true, settled: false, runKey: buildRunKey(job, at),
        targetPath: job.targetPath, reason: "terminal-monitor-running" });
      // The tick's result means only that a background monitor was started.
      // It is never evidence that publication or remote work succeeded.
      await saveState();
      continue;
    }

    const result = await runJob(job, { at, trigger });
    if (result.skipped) {
      // runJob's idempotency and in-flight guards return before saving state. Persist
      // this scheduler tick so durable heartbeat readers do not mistake a safe skip
      // for a stopped worker.
      await saveState();
    }
    results.push(resultSummary(result));
    if (CONFIG.betweenJobsMs > 0) await sleep(CONFIG.betweenJobsMs);
  }

  return {
    ok: results.every((result) => result.ok || result.skipped || result.pending),
    trigger,
    tickAt: at.toISOString(),
    ran: results.length,
    results,
  };
}

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NEXT_RUN_HORIZON_MS = 70 * 24 * 60 * 60_000;

function minuteCursorAfter(from) {
  return Math.ceil((from.getTime() + 60_000) / 60_000) * 60_000;
}

function parseCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return null;
  const canonical = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
  return canonical === value ? date : null;
}

function calendarDateString(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function addCalendarDays(dateString, days) {
  const date = parseCalendarDate(dateString);
  if (!date) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return calendarDateString(date);
}

function calendarDateMatchesSchedule(dateString, schedule) {
  const date = parseCalendarDate(dateString);
  if (!date) return false;
  const weekday = WEEKDAY_NAMES[date.getUTCDay()];
  const dayOfMonth = date.getUTCDate();

  if (schedule.type === "once") return dateString === String(schedule.date || "");
  if (schedule.type === "weekly") return Array.isArray(schedule.days) && schedule.days.includes(weekday);
  if (schedule.type === "monthly") return dayOfMonth === Number(schedule.dayOfMonth);
  if (schedule.type === "nth-weekday-monthly") {
    return matchesMonthlyWeekday(dateString, schedule);
  }
  return false;
}

function resolveLocalScheduledInstants(dateString, time, timezone) {
  const date = parseCalendarDate(dateString);
  const scheduledMinute = minuteOfDay(time);
  if (!date || scheduledMinute === null) return [];

  const hour = Math.floor(scheduledMinute / 60);
  const minute = scheduledMinute % 60;
  const naiveUtc = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour, minute);
  const start = naiveUtc - 18 * 60 * 60_000;
  const end = naiveUtc + 18 * 60 * 60_000;
  const matches = [];

  // Modern IANA timezone offsets are quarter-hour aligned. Search only matching
  // wall-clock minute candidates rather than every minute of the 70-day horizon.
  for (let instant = start; instant <= end; instant += 15 * 60_000) {
    const parts = localParts(new Date(instant), timezone);
    if (parts.date === dateString && parts.time === time) matches.push(instant);
  }

  return matches;
}

function nextCalendarRunForJob(job, from) {
  const schedule = job.schedule || {};
  const timezone = schedule.timezone || LOCAL_TIME_ZONE;
  const cursorMs = minuteCursorAfter(from);
  const horizonMs = cursorMs + NEXT_RUN_HORIZON_MS;
  const startDate = localParts(new Date(cursorMs), timezone).date;

  for (let dayOffset = 0; dayOffset <= 70; dayOffset += 1) {
    const dateString = addCalendarDays(startDate, dayOffset);
    if (!dateString || !calendarDateMatchesSchedule(dateString, schedule)) continue;

    for (const scheduledMs of resolveLocalScheduledInstants(dateString, schedule.time, timezone)) {
      const candidateMs = Math.max(cursorMs, scheduledMs);
      if (candidateMs > horizonMs) continue;
      const candidate = new Date(candidateMs);
      if (isTimedJobDue(job, candidate)) return candidate.toISOString();
    }
  }

  return null;
}

export function nextRunForJob(job, from = new Date()) {
  const schedule = job.schedule || {};

  if (schedule.type === "interval") {
    const lastRunAt = state.intervalLastRunAt?.[job.id];
    if (!lastRunAt) return "as soon as scheduler starts";
    const nextMs = Date.parse(lastRunAt) + Number(schedule.everyMinutes) * 60_000;
    return Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : "as soon as scheduler starts";
  }

  if (schedule.type === "manual") return null;

  if (["once", "weekly", "monthly", "nth-weekday-monthly"].includes(schedule.type)) {
    return nextCalendarRunForJob(job, from);
  }

  if (schedule.type === "posttrigger") {
    const dueAt = posttriggerDueAt(job, state);
    if (!dueAt) return null;
    const candidateMs = Math.max(minuteCursorAfter(from), Math.ceil(dueAt.getTime() / 60_000) * 60_000);
    return new Date(candidateMs).toISOString();
  }

  if (schedule.type === "pretrigger") {
    const sourceJob = sourceJobForPretrigger(job);
    const offsetMinutes = Number(schedule.offsetMinutes || job.pretriggerOffsetMinutes);
    if (!sourceJob || !Number.isFinite(offsetMinutes) || offsetMinutes <= 0) return null;
    const offsetMs = offsetMinutes * 60_000;
    const sourceNext = nextRunForJob(sourceJob, new Date(from.getTime() + offsetMs));
    const sourceNextMs = Date.parse(sourceNext);
    return Number.isFinite(sourceNextMs) ? new Date(sourceNextMs - offsetMs).toISOString() : null;
  }

  return null;
}

export async function getStatus() {
  await loadState();
  const now = new Date();

  return {
    ok: true,
    service: SERVICE_NAME,
    nowUtc: now.toISOString(),
    localNow: localParts(now, LOCAL_TIME_ZONE),
    schedulerEnabled: booleanEnv("SCHEDULER_ENABLED", true),
    config: {
      tickSeconds: numberEnv("SCHEDULER_TICK_SECONDS", 20),
      requestTimeoutMs: CONFIG.requestTimeoutMs,
      requestRetries: CONFIG.requestRetries,
      betweenJobsMs: CONFIG.betweenJobsMs,
      stateBackend: CONFIG.stateBackend,
      stateObjectKey: CONFIG.stateBackend === "r2" ? CONFIG.stateObjectKey : null,
      stateFile: CONFIG.stateBackend === "local" ? CONFIG.stateFile : null,
      pretriggerChecksEnabled: booleanEnv("AIMS_PRETRIGGER_CHECKS_ENABLED", true),
      vaultIdleEnabled: vaultIdleEnabled(),
    },
    jobCount: jobs.length,
    pretriggerJobCount: jobs.filter((job) => job.managedPretrigger).length,
    runningJobs: [...runningJobs],
    activeExecutionLanes: Object.fromEntries(activeExecutionLanes),
    ...(vaultIdleEnabled()?{vaultIdleObservation:vaultRuntimeLane.status()}:{}),
    pendingExecutionLanes: Object.fromEntries(pendingExecutionLanes),
    state: {
      startedAt: state.startedAt,
      lastTickAt: state.lastTickAt,
      lastRunKeys: state.lastRunKeys,
      completedMonthlyAudits: state.completedMonthlyAudits,
      monthlyAuditNotices: state.monthlyAuditNotices,
      opsEventCustody: {
        enabled: sageOpsEventsEnabled(),
        pending: (state.opsEventCustody || []).filter(row => row.outcome === "pending").length,
        held: (state.opsEventCustody || []).filter(row => row.outcome === "held").length,
        delivered: (state.opsEventCustody || []).filter(row => row.outcome === "delivered").length,
      },
      intervalLastRunAt: state.intervalLastRunAt,
      recentResults: state.recentResults,
      failureStreaks: state.failureStreaks,
      reviewQueue: state.reviewQueue,
      operator: state.operator,
      metrics: state.metrics,
    },
    jobs: jobs.map((job) => publicJob(job, now)),
  };
}

export function findJob(id) {
  return jobs.find((job) => job.id === id);
}

