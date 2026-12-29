// Restart-safe private RAMS power protocol. All provider mutations are one-shot
// and preceded by a durable intent. Unknown POST outcomes are reconciled only by GET.
import { randomUUID } from "node:crypto";

const pending = reason => ({ ok: false, pending: true, reason });
const done = state => ({ ok: true, pending: false, state });

export async function advanceRamsPower(action, intent, io) {
  if (!["pause", "resume", "observe-resume"].includes(action)) throw new Error("invalid RAMS power action");
  const provider = await io.provider();
  const status = provider.status;
  if (action === "pause" || (action === "resume" && intent?.phase === "fencing")) {
    if (intent?.phase === "resume_sent") return pending("resume-in-progress");
    if (status === "PAUSED") {
      if (intent?.phase === "pause_sent") await io.persist({ ...intent, phase: "paused" });
      return done("standby");
    }
    if (intent?.phase === "pause_sent" || intent?.phase === "paused") return pending("pause-outcome-unverified");
    if (status !== "HEALTHY") return pending("provider-not-healthy");
    const current = await io.gate();
    if (!current.dependenciesReady || (current.state === "idle" && !(await io.ready())))
      return pending("authenticated-readiness-unverified");
    const newFence = !intent;
    if (!intent) {
      if (current.state !== "idle") return pending("power-gate-not-idle");
      // Idle policy is checked after authenticated ready/gate and immediately
      // before the existing CAS fence. Explicit scheduled/manual pause is unchanged.
      if (io.beforeFence && (current.idleTransitionCAS !== 1 || !/^[a-f0-9]{32}$/.test(current.transitionId || "")))
        return pending("idle-transition-cas-unverified");
      if (io.beforeFence && !await io.beforeFence(current)) return pending("idle-admission-changed");
      intent = { phase: "fencing", token: randomUUID().replaceAll("-", ""), bootId: current.currentBootId,
        ...(io.beforeFence ? { idleExpectedTransitionId: current.transitionId } : {}) };
      await io.persist(intent);
    }
    if (intent.phase === "fencing" && current.currentBootId !== intent.bootId && current.state === "idle") {
      // Fencing is the pre-POST phase; the distinct authenticated idle boot
      // cannot accept a stale acquire bound to the previous boot. The separate
      // ledger CAS and exclusive MAST owner check make abandonment atomic.
      await io.persist(null);
      return action === "resume" ? done("online") : pending("pre-pause-reboot-reconciled");
    }
    if (intent.phase !== "fencing" || current.currentBootId !== intent.bootId)
      return pending("fence-boot-or-intent-changed");
    if (current.state !== "idle" && !(current.state === "drain" && current.token === intent.token))
      return pending("foreign-work-or-drain-held");
    // Only this exact invocation knows it has not attempted gate acquisition.
    // Reconcile a surviving/uncertain fence through the normal protocol instead.
    if (newFence && io.beforeAcquire && !await io.beforeAcquire(intent)) {
      await io.persist(null);
      return pending("idle-fence-cancelled-before-acquisition");
    }
    if (intent.idleExpectedTransitionId && current.idleTransitionCAS !== 1)
      return pending("idle-transition-cas-unverified");
    const acquired = await io.change("acquire", intent.token, intent.bootId, intent.idleExpectedTransitionId);
    if (newFence && intent.idleExpectedTransitionId && acquired?.safe === false
       && acquired.reason === "idle-transition-changed" && acquired.currentBootId === intent.bootId
       && acquired.expectedTransitionId === intent.idleExpectedTransitionId) {
      // Atomic expected transition conflict explicitly refused this new
      // acquire. No old, ambiguous acquisition is ever cancelled here.
      await io.persist(null);
      return pending("idle-transition-changed");
    }
    if (!acquired?.safe || acquired.token !== intent.token || acquired.currentBootId !== intent.bootId
      || (intent.idleExpectedTransitionId && acquired.expectedTransitionId !== intent.idleExpectedTransitionId)) {
      // Keep the exact admission token. An overlapping observer must never
      // clear a fence while the original acquisition may still complete.
      return pending("durable-idle-not-certified");
    }
    if (newFence && io.beforeSend && !await io.beforeSend(intent)) {
      const released = await io.change("release", intent.token, intent.bootId);
      if (released?.released !== true || released.currentBootId !== intent.bootId)
        return pending("idle-fence-release-unverified");
      await io.persist(null);
      return pending("idle-fence-cancelled-before-provider");
    }
    intent = { ...intent, phase: "pause_sent" };
    await io.persist(intent);
    await io.send("pause", intent); // one POST, even on 5xx or lost response
    return pending("pause-awaiting-provider");
  }

  // Resume is driven by the control plane, not a cached online state or liveness.
  if (status === "PAUSED") {
    if (action === "observe-resume") return done("standby");
    if (intent?.phase === "resume_sent") return pending("resume-outcome-unverified");
    const observedDeployment = provider.latest_deployment_id || provider.active_deployment_id || "";
    if (!intent?.token && !/^[a-f0-9-]{36}$/.test(observedDeployment))
      return pending("paused-deployment-identity-unverified");
    const next = { ...intent, phase: "resume_sent", observedDeployment };
    await io.persist(next);
    await io.send("resume", next);
    return pending("resume-awaiting-provider");
  }
  if (status !== "HEALTHY") return pending("resume-awaiting-provider");
  if (intent?.phase === "pause_sent") return pending("prior-pause-not-settled");
  const current = await io.gate();
  if (!current.dependenciesReady) return pending("authenticated-readiness-unverified");
  if (current.state === "drain") {
    if (!intent?.token || current.token !== intent.token || current.bootId !== intent.bootId)
      return pending("foreign-or-unknown-drain");
    // A pause request was sent only after the drain committed; release on a
    // verified new boot after provider resume. A pending fence completes the
    // pause protocol before wake; cancellation may race an in-flight admission.
    const cold = ["resume_sent", "paused"].includes(intent.phase) && current.currentBootId !== intent.bootId;
    if (!cold) return pending("cold-boot-not-verified");
    const released = await io.change("release", intent.token, current.currentBootId);
    if (released?.released !== true || released.currentBootId !== current.currentBootId)
      return pending("drain-release-unverified");
  } else if (current.state !== "idle") {
    if (!intent && current.state === "work" && current.bootId === current.currentBootId && await io.ready()) return done("busy");
    return pending("durable-work-held");
  }
  if (!(await io.ready())) return pending("authenticated-readiness-unverified");
  if (intent) await io.persist(null);
  return done("online");
}
