// Idle pause is deliberately separate from the existing guarded power protocol.
// No provider operations here: callers must use the same exclusive R2 controller.
import { wakeRequestTime } from "./rams-power-ledger.js";

export const IDLE_COOLDOWN_MS = 60 * 60_000;
export const IDLE_CHECK_INTERVAL_MS = 5 * 60_000;
export const IDLE_PROTECT_MS = 90 * 60_000;
const HEX = /^[a-f0-9]{32}$/;
const calendarTypes = new Set(["once", "weekly", "monthly", "nth-weekday-monthly", "pretrigger", "posttrigger", "interval"]);

export function jobUsesRams(job, catalogue, seen = new Set()) {
  if (!job || !job.id || seen.has(job.id)) return null;
  if (job.lifecycle?.service === "rams") return job.lifecycle.action !== "pause";
  if (job.requiredServices?.includes("rams") || job.serviceOrigin === "rams" || job.group === "audits"
    || job.id === "hive-monthly-governance-review") return true;
  if (job.schedule?.type === "pretrigger" || job.sourceJobId) {
    const source = catalogue.find(entry => entry.id === (job.schedule?.sourceJobId || job.sourceJobId));
    return jobUsesRams(source, catalogue, new Set([...seen, job.id]));
  }
  return false;
}

export function idleScheduleHold({ catalogue, activeJobIds, state, at, isDue, isSettledRecovery = () => false }) {
  if (!Array.isArray(catalogue) || !Array.isArray(activeJobIds) || !Number.isFinite(at?.getTime())
    || !state?.services?.rams || !Array.isArray(state.recentResults)) return "idle-scheduler-unverified";
  for (const id of activeJobIds) {
    const job = catalogue.find(entry => entry.id === id);
    const relevant = jobUsesRams(job, catalogue);
    if (relevant !== false) return "idle-active-or-unknown-job";
  }
  for (const job of catalogue) {
    const relevant = jobUsesRams(job, catalogue);
    if (relevant === null) return "idle-job-dependency-unverified";
    if (!relevant || job.lifecycle?.action === "pause" || job.schedule?.type === "manual") continue;
    if (!calendarTypes.has(job.schedule?.type)) return "idle-schedule-unverified";
    // Check the entire upcoming window (including catchup and pretrigger
    // windows). Cannot depend on cached next-run or consumed run keys alone.
    for (let offset = 0; offset <= IDLE_PROTECT_MS; offset += 60_000) {
      const candidate = new Date(at.getTime() + offset);
      if (!isSettledRecovery(job, candidate, state) && isDue(job, candidate, state)) return "idle-scheduled-work-protected";
    }
  }
  // Preserve known uncertain pre-existing work, including detached jobs
  // before this feature was enabled. A verified success for the same run
  // fences the earlier uncertainty; different runs cannot erase it.
  const seen = new Set();
  for (const result of state.recentResults) {
    const job = catalogue.find(entry => entry.id === result.job);
    if (!job || jobUsesRams(job, catalogue) !== true || !result.runKey || result.skipped) continue;
    const key = result.job + "\\u001f" + result.runKey;
    if (seen.has(key)) continue;
    seen.add(key);
    if (result.ok === null || result.pending === true || ["queued", "accepted", "running", "claimed"].includes(result.asyncStatus))
      return "idle-uncertain-work";
  }
  return null;
}

export function completedActivityEntry(activities, snapshot) {
  if (!Array.isArray(activities) || !Array.isArray(snapshot?.recentResults)) return null;
  return activities.find(entry => snapshot.recentResults.some(result =>
    result.job === entry.jobId && result.runKey === entry.runKey && result.ok === true
    && result.ramsIdleActivityTerminal === true
    && result.ramsIdleActivityStartedAt === entry.startedAt
    && Number.isFinite(Date.parse(result.finishedAt || ""))
    && Date.parse(result.finishedAt) >= Date.parse(entry.startedAt)
  )) || null;
}

export function idleAdmission({ gate, observation, lifecycle, wake, now, scheduleHold = null, allowBaseline = false }) {
  if (scheduleHold) return { allowed: false, reason: scheduleHold };
  if (!Number.isFinite(now) || !observation || observation.intent !== null
    || !["online"].includes(lifecycle?.state)) return { allowed: false, reason: "idle-lifecycle-unverified" };
  if (!gate || gate.state !== "idle" || gate.dependenciesReady !== true || gate.schemaVersion !== 1 || gate.idleTransitionCAS !== 1
    || !HEX.test(gate.currentBootId || "") || gate.bootId !== gate.currentBootId || !HEX.test(gate.transitionId || ""))
    return { allowed: false, reason: "idle-gate-unverified" };
  if (observation.activities === null && !allowBaseline)
    return { allowed: false, reason: "idle-activity-baseline-required" };
  if (observation.activities !== null && (!Array.isArray(observation.activities) || observation.activities.length))
    return { allowed: false, reason: "idle-durable-work-held" };
  const wakeAt = wakeRequestTime(wake, now);
  const times = [Date.parse(gate.recordedAt || ""), Date.parse(observation.writtenAt || ""),
    Date.parse(lifecycle.since || ""), Date.parse(lifecycle.lastActionAt || "")];
  if (wakeAt !== null) times.push(wakeAt);
  if (times.some(time => !Number.isFinite(time) || time > now + 5_000))
    return { allowed: false, reason: "idle-activity-time-unverified" };
  if (now - Math.max(...times) < IDLE_COOLDOWN_MS)
    return { allowed: false, reason: "idle-cooldown" };
  return { allowed: true, reason: "idle-cooldown-certified" };
}
