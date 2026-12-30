// SAGE is opt-in. When selected, unknown external URLs never fall back to
// direct Internet fetch. AIMS/RAMS and selected HIVE remain on their explicit Koyeb private mesh.
import {hiveRolloutSelection} from "./hive-power-control.js";
import {aimsBaseUrl,ramsBaseUrl,hiveBaseUrl,hiveHealthUrl,hiveOpsAlertUrl,DEFAULT_HIVE_BASE_URL,isProvisionedHivePrivateOrigin} from "./service-origins.js";
const EDGE="https://sage.jonathan-harris.online";
const PREFIX="/v1/egress/mast/runtime";
const ROOT="state/mast/scheduler-state.json";
const TOKEN=/^[A-Za-z0-9_-]{43,128}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TRIGGER_HEADERS=["x-trigger-worker","x-trigger-job","x-trigger-group",
  "x-trigger-run-key","x-idempotency-key","x-operation-recovery-of",
  "x-trigger-pretrigger-stage","x-trigger-source-job","x-trigger-source-path","x-trigger-offset-minutes"];
const CLAIM=/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export function sageRuntimeEnabled(env=process.env){return env.MAST_SAGE_RUNTIME_ENABLED==="true";}
export function sageStateEnabled(env=process.env){return env.MAST_SAGE_STATE_ENABLED==="true";}
function config(env){
  if(env.MAST_SAGE_EDGE_URL!==EDGE||!TOKEN.test(env.MAST_SAGE_RUNTIME_TOKEN||"")||
    env.AIMS_PRIVATE_MESH!=="true"||env.RAMS_PRIVATE_MESH!=="true") throw Error("sage-runtime-config-unverified");
  // Validate canonical native origins before any external traffic.
  aimsBaseUrl(env);ramsBaseUrl(env);
  if(env.HIVE_PRIVATE_MESH==="true"){hiveBaseUrl(env);hiveHealthUrl(env);hiveOpsAlertUrl(env);}
  return {edge:EDGE,token:env.MAST_SAGE_RUNTIME_TOKEN};
}
function privateOrigin(target,env){
  return target.origin===aimsBaseUrl(env)||target.origin===ramsBaseUrl(env)||
    env.HIVE_PRIVATE_MESH==="true"&&target.origin===hiveBaseUrl(env);
}
function targetRoute(url,env){
  if(url.username||url.password||url.hash||url.protocol!=="https:")throw Error("sage-egress-target-denied");
  const path=url.pathname+url.search;
  if(url.origin==="https://app.koyeb.com")return "/koyeb"+path;
  if(url.origin===DEFAULT_HIVE_BASE_URL){
    if(env.HIVE_PRIVATE_MESH==="true")throw Error("private-hive-public-fallback-denied");
    return "/hive"+path;
  }
  if(url.origin==="https://hive.jonathan-harris.online"&&path==="/livez")return "/hive-ui/livez";
  throw Error("sage-egress-target-denied");
}
export function sageRuntimeConfigured(env=process.env){
  try {
    if(env.HIVE_PRIVATE_ROUTE)hiveBaseUrl(env);
    if(!sageRuntimeEnabled(env))return !sageStateEnabled(env)&&env.HIVE_PRIVATE_MESH!=="true";
    if(env.HIVE_PRIVATE_MESH==="true"&&!sageStateEnabled(env))return false;
    config(env);
    return true;
  }catch{return false;}
}
export function isSageExternal(url,env=process.env){
  if(!sageRuntimeEnabled(env))return false;
  const target=new URL(url);return !privateOrigin(target,env);
}
// Native HIVE mutations retain the same single-dispatch failure-window
// policy as SAGE egress; changing the transport must not permit replay.
export function isSingleDispatch(url,env=process.env){
  return isSageExternal(url,env)||env.HIVE_PRIVATE_MESH==="true"&&new URL(url).origin===hiveBaseUrl(env);
}
const hiveReads=new Set(["/livez","/readyz","/v1/system/production-manager?force_refresh=true",
  "/v1/runtime/readiness","/v1/system/repo-health","/v1/providers/health","/v1/system/ops-events?limit=100",
  "/v1/environment/audit","/v1/system/repo-hygiene","/v1/vectorize/diagnostics","/v1/buckets",
  "/v1/connectors","/v1/optimisation/stats"]);
const hiveWrites=new Set(["/v1/system/lifecycle-reports/weekly","/v1/monthly-review/generate",
  "/v1/repositories/refresh-all","/v1/repositories/refresh-all?missing_only=true&recover_overdue=true","/v1/ops/events"]);
function assertNativeHive(target,method,env){
  const path=target.pathname+target.search;
  const asyncRead=/^\/v1\/(?:monthly-review\/jobs|repositories\/refresh-jobs)\/[A-Za-z0-9_-]{1,128}$/.test(path);
  const boot=path==="/v1/runtime/boot-custody"&&env.HIVE_POWER_CUSTODY_ENABLED==="true"&&env.HIVE_GUARDED_WAKE_ENABLED==="true";
  if(!(method==="GET"&&(hiveReads.has(path)||asyncRead||boot)||method==="POST"&&hiveWrites.has(path)))
    throw Error("private-hive-path-denied");
}
export async function fetchThroughSage(url,options={},env=process.env,fetchImpl=fetch){
  const requested=new URL(url);
  if(env.HIVE_PRIVATE_ROUTE)hiveBaseUrl(env);
  if((env.HIVE_POWER_CUSTODY_ENABLED==="true"||hiveRolloutSelection(env)!==null)&&requested.origin==="https://app.koyeb.com"&&
    UUID.test(env.KOYEB_SERVICE_ID_HIVE||"")&&[
      "/v1/services/"+env.KOYEB_SERVICE_ID_HIVE+"/pause",
      "/v1/services/"+env.KOYEB_SERVICE_ID_HIVE+"/resume",
    ].includes(requested.pathname))throw Error("hive-power-legacy-mutation-denied");
  if(env.HIVE_PRIVATE_MESH==="true"){
    const host=hiveBaseUrl(env);
    if(requested.origin===DEFAULT_HIVE_BASE_URL)throw Error("private-hive-public-fallback-denied");
    if(isProvisionedHivePrivateOrigin(requested.origin)&&requested.origin!==host)throw Error("private-hive-unselected-origin-denied");
    if(requested.origin===host){
      if(!sageRuntimeEnabled(env)||!sageStateEnabled(env))throw Error("private-hive-sage-state-required");
      if(requested.username||requested.password||requested.hash)throw Error("private-hive-target-denied");
      const method=String(options.method||"GET").toUpperCase();
      assertNativeHive(requested,method,env);
      if(method==="GET"&&options.body!=null||method==="POST"&&options.body!=null&&typeof options.body!=="string")throw Error("private-hive-body-denied");
    }
  }else if(isProvisionedHivePrivateOrigin(requested.origin))throw Error("private-hive-not-selected");
  if(!sageRuntimeEnabled(env)){
    // A selected Vault controller must not bypass the SAGE provider policy.
    const vaultIds=[env.MAST_KOYEB_VAULT_TRANSPORT_ID,env.MAST_KOYEB_VAULT_CRYPTO_ID].filter(id=>UUID.test(id||""));
    if(requested.origin==="https://app.koyeb.com"&&vaultIds.some(id=>requested.pathname==="/v1/services/"+id||
      requested.pathname.startsWith("/v1/services/"+id+"/")||
      requested.pathname==="/v1/instances"&&requested.searchParams.get("service_id")===id))
      throw Error("vault-wake-sage-required");
    // A selected guarded HIVE migration cannot silently restore its old
    // Internet path if SAGE runtime/state configuration is removed.
    if(env.HIVE_GUARDED_WAKE_ENABLED==="true"&&requested.origin===DEFAULT_HIVE_BASE_URL)
      throw Error("guarded-hive-sage-required");
    return fetchImpl(url,options);
  }
  const target=new URL(url);
  const cfg=config(env);
  if(target.username||target.password||target.hash)throw Error("sage-egress-target-denied");
  if(privateOrigin(target,env))return fetchImpl(url,{...options,redirect:"error"});
  const route=targetRoute(target,env);
  const method=String(options.method||"GET").toUpperCase();
  if(!["GET","POST"].includes(method))throw Error("sage-egress-method-denied");
  const src=new Headers(options.headers);
  const headers=new Headers({authorization:"Bearer "+cfg.token});
  const auth=src.get("authorization");
  if(auth)headers.set("x-sage-upstream-authorization",auth);
  for(const name of TRIGGER_HEADERS){const value=src.get(name);if(value)headers.set(name,value);}
  const vaultIds=[env.MAST_KOYEB_VAULT_TRANSPORT_ID,env.MAST_KOYEB_VAULT_CRYPTO_ID].filter(id=>UUID.test(id||""));
  if(target.origin==="https://app.koyeb.com"){
    const targetId=vaultIds.find(id=>target.pathname==="/v1/services/"+id||target.pathname.startsWith("/v1/services/"+id+"/"));
    const listId=target.pathname==="/v1/instances"&&vaultIds.includes(target.searchParams.get("service_id"));
    if(targetId||listId){
      if(env.MAST_VAULT_WAKE_ENABLED!=="true")throw Error("vault-wake-not-selected");
      const isRead=method==="GET"&&targetId&&target.pathname==="/v1/services/"+targetId&&!target.search;
      const expected=new URLSearchParams([["service_id",target.searchParams.get("service_id")||""],["limit","100"],["offset","0"],
        ...["ALLOCATING","STARTING","HEALTHY","UNHEALTHY","STOPPING","SLEEPING"].map(status=>["statuses",status])]);
      const isList=method==="GET"&&listId&&target.searchParams.toString()===expected.toString();
      const isResume=method==="POST"&&targetId&&target.pathname==="/v1/services/"+targetId+"/resume"&&!target.search&&options.body==null;
      if(!isRead&&!isList&&!isResume)throw Error("vault-provider-path-denied");
      if(isResume){
        if(env.MAST_VAULT_IMMUTABLE_WAKE_ENABLED==="true")throw Error("vault-immutable-wake-required");
        const attempt=src.get("x-sage-vault-wake-request-id");
        if(!/^[0-9a-f]{32}$/.test(attempt||""))throw Error("vault-wake-request-id-required");
        headers.set("x-sage-vault-wake-request-id",attempt);
      }
    }
  }
  if(method==="GET"&&options.body!=null)throw Error("sage-egress-body-denied");
  if(method==="POST"&&options.body!==undefined&&options.body!==null){
    if(typeof options.body!=="string")throw Error("sage-egress-body-denied");
    headers.set("content-type","application/json");
  }
  // No original URL, cookies, arbitrary headers, or fallback is transmitted.
  return fetchImpl(cfg.edge+PREFIX+route,{method,headers,redirect:"error",signal:options.signal,
    ...(method==="POST"&&options.body!==undefined&&options.body!==null?{body:options.body}:{})});
}
// Exact private Vault role release control. Selected separately from legacy
// provider paths; the SAGE binding derives pinned service/deployment IDs.
export async function vaultRoleReleaseRequest(role,action,requestId,env=process.env,fetchImpl=fetch){
  if(env.MAST_VAULT_IMMUTABLE_WAKE_ENABLED!=="true"||env.MAST_VAULT_WAKE_ENABLED!=="true"||
    !sageRuntimeEnabled(env)||!sageStateEnabled(env)||!["vault-transport","vault-crypto"].includes(role)||
    !["healthy","resume","successor"].includes(action)||!/^[a-f0-9]{32}$/.test(requestId||"")||
    !/^[!-~]{32,512}$/.test(env.KOYEB_TOKEN||""))throw Error("vault-immutable-wake-unconfigured");
  const cfg=config(env);
  return fetchImpl(cfg.edge+PREFIX+"/vault-role-release/"+role+"/"+action,{
    method:action==="healthy"?"GET":"POST",redirect:"error",signal:AbortSignal.timeout(60000),
    headers:{authorization:"Bearer "+cfg.token,"x-sage-upstream-authorization":"Bearer "+env.KOYEB_TOKEN,
      "x-sage-vault-wake-request-id":requestId},
  });
}
// Exact additional guarded control surface on the existing authenticated
// SAGE edge. No arbitrary URL, new token, provider callback or fallback.
export async function hivePowerControlRequest(action,body=null,env=process.env,fetchImpl=fetch){
  if(env.HIVE_POWER_CUSTODY_ENABLED!=="true"||env.HIVE_GUARDED_WAKE_ENABLED!=="true"||
    env.HIVE_PRIVATE_MESH!=="true"||!sageRuntimeEnabled(env)||!sageStateConfigured(env))
    throw Error("hive-power-sage-required");
  const rolloutActions=new Set(["prepare-rollout","commit-rollout","cancel-rollout","rebind-rollout"]);
  const automatic=["auto-resume-proof","auto-resume-rebind"].includes(action);
  const actions=new Set(["status","release","adopt","freeze","cancel","pause","paused","resume","reopen",...rolloutActions,"auto-resume-proof","auto-resume-rebind"]);
  if(automatic&&(env.HIVE_POWER_AUTO_RESUME_REBIND_ENABLED!=="true"||
    env.HIVE_POWER_RELEASE_PROOF_ENABLED!=="true"||hiveRolloutSelection(env)!==null))
    throw Error("hive-immutable-resume-not-selected");
  const rollout=rolloutActions.has(action);
  if(rollout&&(env.HIVE_POWER_ROLLOUT_ENABLED!=="true"||env.HIVE_POWER_RELEASE_PROOF_ENABLED!=="true"||
    !/^[0-9a-f]{32}$/.test(env.HIVE_POWER_ROLLOUT_ID||"")||env.HIVE_POWER_ROLLOUT_PHASE!==action.split("-")[0]||
    body?.drainToken!==env.HIVE_POWER_ROLLOUT_ID))throw Error("hive-rollout-owner-intent-unverified");
  const readOnly=action==="status"||action==="release"||action==="auto-resume-proof";
  if(hiveRolloutSelection(env)!==null
    &&!readOnly&&!rollout)throw Error("hive-rollout-regular-power-denied");
  if(action==="release"&&env.HIVE_POWER_RELEASE_PROOF_ENABLED!=="true")
    throw Error("hive-power-release-proof-not-selected");
  if(!actions.has(action)||readOnly&&body!==null||
    !readOnly&&(!body||typeof body!=="object"||Array.isArray(body)))
    throw Error("hive-power-control-request-denied");
  const cfg=config(env), method=readOnly?"GET":"POST";
  const headers=new Headers({authorization:"Bearer "+cfg.token});
  if(method==="POST")headers.set("content-type","application/json");
  if(action==="pause"||action==="resume"||action==="release"||rollout||automatic){
    const token=String(env.KOYEB_TOKEN||"");
    if(!token.trim()||/^\{\{\s*secret\./i.test(token))throw Error("hive-power-provider-token-unverified");
    headers.set("x-sage-upstream-authorization","Bearer "+token);
  }
  const payload=method==="POST"?JSON.stringify(body):null;
  if(payload&&Buffer.byteLength(payload)>4096)throw Error("hive-power-control-body-limit");
  const result=await fetchImpl(cfg.edge+PREFIX+"/hive-power/"+action,{method,headers,redirect:"error",
    signal:AbortSignal.timeout(automatic?40000:30000),...(payload===null?{}:{body:payload})});
  if(result.status!==200)throw Error("hive-power-control-outcome-unverified");
  const text=await result.text();
  if(Buffer.byteLength(text)>4096)throw Error("hive-power-control-response-limit");
  return JSON.parse(text);
}
function stateRoute(bucket,key,method,env){
  if(bucket!=="metasystem")throw Error("sage-state-bucket-denied");
  const fixed={
    [ROOT]:"/state/scheduler",
    "state/mast/operator-control.json":"/state/operator",
    [ROOT+"/rams-power-intent-v1.json"]:"/state/intent",
    [ROOT+"/rams-wake-request-v1.json"]:"/state/wake",
    [ROOT+"/hive-wake-request-v1.json"]:"/state/hive-wake",
    [ROOT+"/hive-wake-receipt-v1.json"]:"/state/hive-wake-receipt",
    [ROOT+"/hive-wake-intent-v1.json"]:"/state/hive-wake-intent",
  };
  if(Object.hasOwn(fixed,key)&&!(method==="PUT"&&["/state/wake","/state/hive-wake"].includes(fixed[key])))return fixed[key];
  if(env.MAST_VAULT_WAKE_ENABLED==="true"){
    if(method==="GET"&&key===ROOT+"/vault-wake-active-v1.json")return "/state/vault-wake-active";
    const prefix=ROOT+"/vault-wake-v1/";
    if(key.startsWith(prefix)){
      const suffix=key.slice(prefix.length);
      const intent=/^intent-(vault-transport|vault-crypto)\.json$/.exec(suffix);
      if(intent&&["GET","PUT"].includes(method))return "/state/vault-wake-intent/"+intent[1];
      const attempt=/^([0-9a-f]{32})\/(request|receipt|receipt-vault-transport|receipt-vault-crypto)\.json$/.exec(suffix);
      if(attempt&&(["GET","PUT"].includes(method))&&!(method==="PUT"&&attempt[2]==="request")){
        const lane=attempt[2].startsWith("receipt-vault-")?"service-receipt/"+attempt[2].slice(8):attempt[2];
        return "/state/vault-wake/"+attempt[1]+"/"+lane;
      }
    }
  }
  const base=ROOT+"/power-actions/"+env.KOYEB_SERVICE_ID_RAMS+"/";
  if(method==="PUT"&&UUID.test(env.KOYEB_SERVICE_ID_RAMS||"")&&key.startsWith(base)){
    const m=/^(pause|resume)-([0-9a-f-]+)\.json$/.exec(key.slice(base.length));
    if(m&&CLAIM.test(m[2]))return "/state/claim/"+m[1]+"/"+m[2];
  }
  throw Error("sage-state-key-denied");
}
export function sageStateConfigured(env=process.env){
  try{
    config(env);
    return sageRuntimeEnabled(env)&&sageStateEnabled(env)&&
      (env.R2_BUCKET_META_SYSTEM||env.R2_META_SYSTEM_BUCKET||env.R2_BUCKET_METASYSTEM)==="metasystem"&&
      (!env.MAST_STATE_OBJECT_KEY||env.MAST_STATE_OBJECT_KEY===ROOT)&&
      (!env.MAST_OPERATOR_CONTROL_OBJECT_KEY||env.MAST_OPERATOR_CONTROL_OBJECT_KEY==="state/mast/operator-control.json");
  }catch{return false;}
}
function stateError(name,status){
  const e=new Error(name);e.name=name;if(status)e.$metadata={httpStatusCode:status};return e;
}
export function createSageStateClient(env=process.env,fetchImpl=fetch){
  if(!sageStateConfigured(env))throw Error("sage-state-config-unverified");
  const cfg=config(env);
  return {async send(command){
    const name=command?.constructor?.name;
    const method=name==="GetObjectCommand"?"GET":name==="PutObjectCommand"?"PUT":null;
    if(!method)throw Error("sage-state-operation-denied");
    const i=command.input;const route=stateRoute(i.Bucket,i.Key,method,env);
    if(method==="PUT"&&(["/state/hive-wake-receipt","/state/hive-wake-intent"].includes(route)||route.startsWith("/state/vault-wake"))&&
      !((!!i.IfMatch)!==(i.IfNoneMatch==="*")))throw Error("sage-hive-wake-condition-required");
    const headers=new Headers({authorization:"Bearer "+cfg.token});
    if(i.IfMatch)headers.set("if-match",i.IfMatch);
    if(i.IfNoneMatch)headers.set("if-none-match",i.IfNoneMatch);
    if(method==="PUT"&&typeof i.Body!=="string")throw Error("sage-state-body-denied");
    const result=await fetchImpl(cfg.edge+PREFIX+route,{method,headers,redirect:"error",
      signal:AbortSignal.timeout(30000),...(method==="PUT"?{body:i.Body}:{})});
    const marker=result.headers.get("x-sage-state-result");
    if(result.status===404&&marker==="missing")throw stateError("NoSuchKey",404);
    if(result.status===412&&marker==="precondition")throw stateError("PreconditionFailed",412);
    // Unknown 404 must NOT become a fresh empty scheduler or power ledger.
    // Unknown write outcomes are surfaced; existing power fencing reconciles.
    if(result.status!==200||marker!==(method==="GET"?"read":"written"))throw stateError("SageStateOutcomeUnverified");
    const ETag=result.headers.get("etag");
    if(!/^"[0-9a-f]{32}(?:-\d+)?"$/i.test(ETag||""))throw stateError("SageStateEtagUnverified");
    if(method==="PUT")return {ETag};
    const raw=await result.text();
    if(Buffer.byteLength(raw)>1_048_576)throw stateError("SageStateBodyLimit");
    return {ETag,Body:{async transformToString(){return raw;}}};
  }};
}
