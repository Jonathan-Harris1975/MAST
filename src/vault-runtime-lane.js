// Isolated background lane. No new scheduler job/timer, no shared production
// execution lane, and no await from runDueJobs. Distributed fencing lives at SAGE.
export const VAULT_IDLE_CADENCE_MS = 20_000;
export const VAULT_STEP_BUDGET_MS = 90_000;
const OUTCOMES=new Set(["disabled","held","waiting","progress","restored","paused","owner-wake-required"]);
const WAKE=new Set(["none","ready","blocked","processed","held"]);
export function budgetedVaultFetch(signal,fetchImpl=fetch){
 return (url,options={})=>{
  if(signal.aborted)throw Error("vault-step-budget-expired");
  return fetchImpl(url,{...options,signal:options.signal?AbortSignal.any([signal,options.signal]):signal});
 };
}
export function createVaultRuntimeLane({wake,createIdle,advanceIdle,authorizeIdle,now=Date.now,budget=()=>AbortSignal.timeout(VAULT_STEP_BUDGET_MS)}={}){
 let active=false,lastIdleAt=null,last=null;
 const status=()=>last?{active,...last}:{active,state:"not-observed",observedAt:null};
 const current=(state,mode)=>{last={state,mode,observedAt:new Date(now()).toISOString()};};
 async function run({wakeEnabled=false,idleEnabled=false,maintenance=false,schedulerEnabled=false}={}){
  if(active||maintenance||!wakeEnabled&&!idleEnabled)return;
  active=true;
  try{
   if(!idleEnabled){if(wakeEnabled)await wake();return;}
   // Selected idle mode cannot silently fall back to legacy wake even if
   // authority is missing, malformed or unavailable.
   if(!wakeEnabled){current("held","idle");return;}
   const signal=budget(),io=await createIdle(signal);
   if(io?.enabled!==true||typeof io.authorizeWake!=="function"){current("held","idle");return;}
   const outcome=await wake({idleIO:io,signal});
   if(!WAKE.has(outcome)){current("held","wake");return;}
   if(outcome==="processed"||outcome==="held"||outcome==="ready"){current(outcome,"wake");return;}
   // A blocked wake may need same-boot plan restoration. Only the idle
   // authority interprets exact durable phases, never this process-local lane.
   if(!schedulerEnabled||lastIdleAt!==null&&now()-lastIdleAt<VAULT_IDLE_CADENCE_MS){current(outcome,"wake");return;}
   lastIdleAt=now();
   await authorizeIdle();
   const guarded={...io};
   for(const method of ["writePlan","freezeRole","drainLocal","openLocal","thawRole","claimPause","dispatchPause","observePause"]){
    if(typeof io[method]!=="function")throw Error("vault-idle-method-unconfigured");
    guarded[method]=async(...args)=>{if(signal.aborted)throw Error("vault-step-budget-expired");await authorizeIdle();return io[method](...args);};
   }
   const result=await advanceIdle(guarded);
   current(OUTCOMES.has(result?.state)?result.state:"held","idle");
  }catch{current("held",idleEnabled?"idle":"wake");}
  finally{active=false;}
 }
 return {run,status};
}
