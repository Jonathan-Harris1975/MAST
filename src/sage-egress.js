// SAGE is opt-in. When selected, unknown external URLs never fall back to
// direct Internet fetch. AIMS/RAMS remain on their explicit Koyeb private mesh.
import {aimsBaseUrl,ramsBaseUrl} from "./service-origins.js";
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
  return {edge:EDGE,token:env.MAST_SAGE_RUNTIME_TOKEN};
}
function privateOrigin(target,env){
  return target.origin===aimsBaseUrl(env)||target.origin===ramsBaseUrl(env);
}
function targetRoute(url,env){
  if(url.username||url.password||url.hash||url.protocol!=="https:")throw Error("sage-egress-target-denied");
  const path=url.pathname+url.search;
  if(url.origin==="https://app.koyeb.com")return "/koyeb"+path;
  if(url.origin==="https://liable-loreen-jonathanharris-57884580.koyeb.app")return "/hive"+path;
  if(url.origin==="https://hive.jonathan-harris.online"&&path==="/livez")return "/hive-ui/livez";
  throw Error("sage-egress-target-denied");
}
export function sageRuntimeConfigured(env=process.env){try{if(!sageRuntimeEnabled(env))return !sageStateEnabled(env);config(env);return true;}catch{return false;}}
export function isSageExternal(url,env=process.env){
  if(!sageRuntimeEnabled(env))return false;
  const target=new URL(url);return !privateOrigin(target,env);
}
export async function fetchThroughSage(url,options={},env=process.env,fetchImpl=fetch){
  if(!sageRuntimeEnabled(env)){
    // A selected guarded HIVE migration cannot silently restore its old
    // Internet path if SAGE runtime/state configuration is removed.
    if(env.HIVE_GUARDED_WAKE_ENABLED==="true"&&new URL(url).origin==="https://liable-loreen-jonathanharris-57884580.koyeb.app")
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
  if(method==="GET"&&options.body!=null)throw Error("sage-egress-body-denied");
  if(method==="POST"&&options.body!==undefined&&options.body!==null){
    if(typeof options.body!=="string")throw Error("sage-egress-body-denied");
    headers.set("content-type","application/json");
  }
  // No original URL, cookies, arbitrary headers, or fallback is transmitted.
  return fetchImpl(cfg.edge+PREFIX+route,{method,headers,redirect:"error",signal:options.signal,
    ...(method==="POST"&&options.body!==undefined&&options.body!==null?{body:options.body}:{})});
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
    if(method==="PUT"&&["/state/hive-wake-receipt","/state/hive-wake-intent"].includes(route)&&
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
