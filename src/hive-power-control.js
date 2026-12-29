// The SAGE D1 gate owns custody and one-use delivery claims. This controller
// never infers release identity from a healthy instance or a static env pin.
import { randomUUID } from "node:crypto";
import { verifiedHiveProvider, validHiveWakeRequest } from "./hive-wake-control.js";

export const HIVE_IDLE_COOLDOWN_MS = 120_000;
export const HIVE_IDLE_PROTECT_MS = 5 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;
const STATES = new Set(["observing","admitting","frozen","pause_claimed","paused","resume_claimed"]);
const keys = (body, names) => !!body && typeof body === "object" && !Array.isArray(body)
  && Object.keys(body).sort().join(",") === names.slice().sort().join(",");
const matches = (pattern,value) => typeof value === "string" && pattern.test(value);
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const zero = gate => gate.activeSessions === 0 && gate.pendingWork === 0;
const response = (state,reason,extra={}) => ({state,reason,...extra});

export function validHivePowerGate(gate) {
  if (!keys(gate,["ok","version","state","revision","bootId","deploymentId","instanceId","releaseHash",
    "drainToken","pausedAt","activeSessions","pendingWork"]) || gate.ok !== true || gate.version !== 1
    || !STATES.has(gate.state) || !Number.isSafeInteger(gate.revision) || gate.revision < 0
    || !Number.isSafeInteger(gate.activeSessions) || gate.activeSessions < 0
    || !Number.isSafeInteger(gate.pendingWork) || gate.pendingWork < 0) return false;
  if (gate.state === "observing") return [gate.bootId,gate.deploymentId,gate.instanceId,gate.releaseHash,
    gate.drainToken,gate.pausedAt].every(v=>v===null);
  if (!matches(HEX32,gate.bootId) || !matches(UUID,gate.deploymentId) || !matches(UUID,gate.instanceId)
    || !matches(HASH,gate.releaseHash)) return false;
  if (gate.state === "admitting") return gate.drainToken === null && gate.pausedAt === null;
  if (!zero(gate) || !matches(HEX32,gate.drainToken)) return false;
  return ["paused","resume_claimed"].includes(gate.state) ? iso(gate.pausedAt) : gate.pausedAt === null;
}
export function validHiveBootCustody(boot) {
  return keys(boot,["ok","version","bootId","workCustodyEnabled","paidAuthorityInactive"]) &&
    boot.ok===true && boot.version===1 && matches(HEX32,boot.bootId) &&
    boot.workCustodyEnabled===true && boot.paidAuthorityInactive===true;
}

// A genuine deployment detail or equivalent authenticated attestation is
// mandatory. The service and instance GETs alone identify a deployment ID,
// not its definition or image. Static configured expectations never substitute
// for evidence returned by an independently verified, scoped provider read.
export function verifyHiveRelease(provider, serviceId, expected, evidence) {
  const service=provider?.service;
  if (!matches(UUID,serviceId) || service?.id!==serviceId ||
    !matches(UUID,expected?.deploymentId) || !matches(HASH,expected?.releaseHash) ||
    !keys(evidence,["serviceId","deploymentId","releaseHash"]) || evidence.serviceId!==serviceId ||
    evidence.deploymentId!==expected.deploymentId || evidence.releaseHash!==expected.releaseHash ||
    service.latest_deployment_id!==expected.deploymentId) return null;
  if (service.status==="HEALTHY" && service.active_deployment_id!==expected.deploymentId) return null;
  if (service.status==="PAUSED" && service.active_deployment_id!=null &&
    service.active_deployment_id!=="" && service.active_deployment_id!==expected.deploymentId) return null;
  return { deploymentId:expected.deploymentId,releaseHash:expected.releaseHash };
}

function jobUsesHive(job,catalogue,seen=new Set()) {
  if (!job?.id || seen.has(job.id)) return null;
  if (job.requiredServices?.includes("hive") || job.serviceOrigin==="hive" ||
      job.lifecycle?.service==="hive") return true;
  if (job.schedule?.type==="pretrigger" || job.schedule?.type==="posttrigger" || job.sourceJobId) {
    const id=job.schedule?.sourceJobId || job.sourceJobId;
    return jobUsesHive(catalogue.find(j=>j.id===id),catalogue,new Set([...seen,job.id]));
  }
  return false;
}

export function hiveScheduleHold({catalogue,activeJobIds,state,at,isDue}) {
  if (!Array.isArray(catalogue) || !Array.isArray(activeJobIds) || !Array.isArray(state?.recentResults)
    || !Number.isFinite(at?.getTime()) || typeof isDue!=="function") return "hive-idle-schedule-unverified";
  for (const id of activeJobIds) if (jobUsesHive(catalogue.find(j=>j.id===id),catalogue)!==false)
    return "hive-idle-active-or-unknown-job";
  for (const job of catalogue) {
    const relevant=jobUsesHive(job,catalogue);
    if (relevant===null) return "hive-idle-dependency-unverified";
    if (!relevant || job.schedule?.type==="manual") continue;
    for (let offset=0;offset<=HIVE_IDLE_PROTECT_MS;offset+=60_000) {
      if (isDue(job,new Date(at.getTime()+offset),state)) return "hive-idle-schedule-protected";
    }
  }
  const seen=new Set();
  for (const result of state.recentResults) {
    const job=catalogue.find(j=>j.id===result.job);
    if (jobUsesHive(job,catalogue)!==true || !result.runKey || result.skipped) continue;
    const key=result.job+"\u001f"+result.runKey;
    if (seen.has(key)) continue;
    seen.add(key);
    if (result.ok===null || result.pending===true ||
      ["queued","accepted","running","claimed"].includes(result.asyncStatus)) return "hive-idle-uncertain-work";
  }
  return null;
}

// Process-local observation intentionally resets after MAST restart. The
// authority remains the D1 revision, advanced for every session/work change.
export function hiveIdleObservation(previous,gate,now,hold) {
  if (hold || !validHivePowerGate(gate) || gate.state!=="admitting" || !zero(gate)
    || !Number.isFinite(now)) return {observation:null,eligible:false};
  const identity=[gate.revision,gate.bootId,gate.deploymentId,gate.instanceId,gate.releaseHash].join(":");
  if (previous?.identity!==identity || !Number.isFinite(previous?.since) || previous.since>now)
    return {observation:{identity,since:now},eligible:false};
  return {observation:previous,eligible:now-previous.since>=HIVE_IDLE_COOLDOWN_MS};
}

function identity(gate) {
  return {revision:gate.revision,bootId:gate.bootId,deploymentId:gate.deploymentId,
    instanceId:gate.instanceId,releaseHash:gate.releaseHash};
}
function drain(gate) { return {...identity(gate),drainToken:gate.drainToken}; }
const sameIdentity=(a,b)=>a.bootId===b.bootId && a.deploymentId===b.deploymentId &&
  a.instanceId===b.instanceId && a.releaseHash===b.releaseHash;
const sameDrain=(a,b)=>sameIdentity(a,b)&&a.drainToken===b.drainToken;
const exactNext=(before,after,state,predicate)=>validHivePowerGate(after)&&after.state===state&&
  after.revision===before.revision+1&&predicate(after);
async function warmProof(io,provider,release) {
  if (verifiedHiveProvider(provider.service,provider.instances,io.serviceId).state!=="healthy") return null;
  const boot=await io.boot();
  if (!validHiveBootCustody(boot) || !await io.ready()) return null;
  return {bootId:boot.bootId,deploymentId:release.deploymentId,
    instanceId:provider.instances.instances[0].id,releaseHash:release.releaseHash};
}
async function readProvider(io) {
  const provider=await io.provider();
  const evidence=await io.releaseProof(provider);
  const release=verifyHiveRelease(provider,io.serviceId,io.expectedRelease,evidence);
  return {provider,release,observed:verifiedHiveProvider(provider.service,provider.instances,io.serviceId)};
}

// All writes are distinct CAS transitions on SAGE. A failed/ambiguous mutation
// returns unknown and is never retried in this call or reconstructed as unsent.
export async function advanceHivePower(io,{wake=false,adopt=false,pause=false,observation=null}={}) {
  try {
    await io.assertOwner();
    const gate=await io.status();
    if (!validHivePowerGate(gate)) return response("unknown","hive-power-gate-unverified",{observation:null});
    const current=await readProvider(io);
    if (!current.release) return response("unknown","hive-provider-release-proof-unavailable",{observation:null});
    const {provider,release,observed}=current;
    const now=io.now();
    if (gate.state==="observing" || gate.state==="admitting" || gate.state==="frozen") {
      const proof=await warmProof(io,provider,release);
      if (!proof) return response("unknown","hive-private-boot-unverified",{observation:null});
      if (gate.state==="observing") {
        if (!adopt || !zero(gate) || await io.hold()) return response("blocked","hive-custody-adoption-unverified",{observation:null});
        const adopted=await io.action("adopt",{revision:gate.revision,...proof});
        if (!exactNext(gate,adopted,"admitting",a=>sameIdentity(a,proof)&&zero(a)))
          return response("unknown","hive-custody-adoption-unverified",{observation:null});
        return response("healthy","hive-custody-adopted",{observation:null});
      }
      if (!sameIdentity(gate,proof)) return response("unknown","hive-boot-or-release-drift",{observation:null});
      if (gate.state==="frozen") {
        // A later invocation can prove unsent only by asking SAGE to cancel
        // the still-frozen token; no local timeout or transport failure suffices.
        const cancelled=await io.action("cancel",drain(gate));
        if (!exactNext(gate,cancelled,"admitting",a=>sameIdentity(a,gate)))
          return response("unknown","hive-freeze-cancel-unverified",{observation:null});
        return response("healthy","hive-known-unsent-freeze-cancelled",{observation:null});
      }
      const hold=wake || !pause || await io.hold();
      const idle=hiveIdleObservation(observation,gate,now,hold);
      if (!idle.eligible) return response("healthy","hive-custody-ready",{observation:idle.observation});
      const token=randomUUID().replaceAll("-","");
      const frozen=await io.action("freeze",{...identity(gate),drainToken:token});
      if (!exactNext(gate,frozen,"frozen",a=>sameIdentity(a,gate)&&a.drainToken===token&&zero(a)))
        return response("unknown","hive-freeze-unverified",{observation:null});
      // Reread provider/boot, exclusive owner, gate and every schedule/wake
      // hold after freezing. No POST if rollout or accepted demand changed.
      await io.assertOwner();
      const stable=await readProvider(io);
      const stableProof=stable.release && await warmProof(io,stable.provider,stable.release);
      const status=await io.status();
      if (!validHivePowerGate(status) || status.state!=="frozen" || status.revision!==frozen.revision ||
        !sameDrain(status,frozen)) return response("unknown","hive-frozen-readback-unverified",{observation:null});
      if (!stableProof || !sameIdentity(frozen,stableProof))
        return response("unknown","hive-frozen-provider-drift",{observation:null});
      if (await io.hold()) {
        const cancelled=await io.action("cancel",drain(frozen));
        return response(exactNext(frozen,cancelled,"admitting",a=>sameIdentity(a,gate))?"healthy":"unknown",
          "hive-frozen-before-send-held",{observation:null});
      }
      const claimed=await io.action("pause",drain(frozen));
      if (!exactNext(frozen,claimed,"pause_claimed",a=>sameDrain(a,frozen)))
        return response("unknown","hive-pause-outcome-unverified",{observation:null});
      return response("starting","hive-pause-claimed",{observation:null});
    }
    if (gate.deploymentId!==release.deploymentId || gate.releaseHash!==release.releaseHash)
      return response("unknown","hive-provider-release-drift",{observation:null});
    if (gate.state==="pause_claimed") {
      // SAGE also compares this provider epoch against its durable claim time.
      if (observed.state!=="paused" || observed.deploymentId!==gate.deploymentId ||
        !iso(observed.pausedAt) || Date.parse(observed.pausedAt)>now+5_000)
        return response("unknown","hive-pause-readback-unverified",{observation:null});
      const paused=await io.action("paused",{...drain(gate),pausedAt:observed.pausedAt});
      if (!exactNext(gate,paused,"paused",a=>sameDrain(a,gate)&&a.pausedAt===observed.pausedAt))
        return response("unknown","hive-paused-epoch-unverified",{observation:null});
      return response("paused","hive-pause-observed",{observation:null});
    }
    if (gate.state==="paused") {
      if (observed.state!=="paused" || observed.deploymentId!==gate.deploymentId || observed.pausedAt!==gate.pausedAt)
        return response("unknown","hive-paused-provider-drift",{observation:null});
      if (!wake) return response("paused","hive-awaiting-wake",{observation:null});
      await io.assertOwner();
      // The exact valid wake demand and provider epoch are reread immediately
      // before SAGE's independent one-use resume claim.
      if (!await io.wakeStillRequested()) return response("paused","hive-wake-unverified",{observation:null});
      const stable=await readProvider(io);
      const latest=await io.status();
      if (!stable.release || stable.release.releaseHash!==gate.releaseHash || stable.observed.state!=="paused" ||
        stable.observed.deploymentId!==gate.deploymentId || stable.observed.pausedAt!==gate.pausedAt ||
        !validHivePowerGate(latest)||latest.state!=="paused"||latest.revision!==gate.revision||!sameDrain(latest,gate))
        return response("unknown","hive-resume-epoch-drift",{observation:null});
      const claimed=await io.action("resume",{...drain(gate),pausedAt:gate.pausedAt});
      if (!exactNext(gate,claimed,"resume_claimed",a=>sameDrain(a,gate)&&a.pausedAt===gate.pausedAt))
        return response("unknown","hive-resume-outcome-unverified",{observation:null});
      return response("starting","hive-resume-claimed",{observation:null});
    }
    if (gate.state==="resume_claimed") {
      const proof=await warmProof(io,provider,release);
      if (!proof || proof.bootId===gate.bootId || proof.instanceId===gate.instanceId ||
        proof.deploymentId!==gate.deploymentId || proof.releaseHash!==gate.releaseHash)
        return response("starting","hive-new-boot-unverified",{observation:null});
      await io.assertOwner();
      const stable=await readProvider(io);
      const second=stable.release && await warmProof(io,stable.provider,stable.release);
      const latest=await io.status();
      if (!second || !sameIdentity(proof,second) || !validHivePowerGate(latest) ||
        latest.state!=="resume_claimed" || latest.revision!==gate.revision || !sameDrain(latest,gate))
        return response("unknown","hive-new-boot-readback-unverified",{observation:null});
      const reopened=await io.action("reopen",{...drain(gate),pausedAt:gate.pausedAt,
        newBootId:proof.bootId,newInstanceId:proof.instanceId});
      if (!exactNext(gate,reopened,"admitting",a=>sameIdentity(a,proof)))
        return response("unknown","hive-gate-reopen-unverified",{observation:null});
      return response("healthy","hive-new-boot-admission-reopened",{observation:null});
    }
    return response("unknown","hive-power-gate-unverified",{observation:null});
  } catch { return response("unknown","hive-power-transition-unverified",{observation:null}); }
}

export function unresolvedHiveWake(mailbox,receipt,now) {
  if (mailbox==null) return false;
  if (!mailbox.etag || !validHiveWakeRequest(mailbox.value,now)) {
    // Never interpret malformed records as no demand. Properly expired exact
    // records are accepted as settled only when their exact healthy receipt
    // exists; unknown/outstanding requests hold idle across restarts.
    const expires=Date.parse(mailbox.value?.expiresAt||"");
    const observed=Date.parse(receipt?.value?.observedAt||"");
    return !(mailbox.etag&&receipt?.etag&&Number.isFinite(expires)&&expires<=now&&
      validHiveWakeRequest(mailbox.value,expires-1)&&keys(receipt.value,["version","service","requestId","observedAt","state"])&&
      receipt.value.version===1&&receipt.value.service==="hive"&&receipt.value.requestId===mailbox.value.requestId&&
      receipt.value.state==="healthy"&&Number.isFinite(observed)&&observed>=Date.parse(mailbox.value.requestedAt)&&
      observed<=expires&&observed<=now+5_000);
  }
  return true;
}
