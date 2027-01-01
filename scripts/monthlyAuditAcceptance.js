// Runs from trusted MAST workflow code inside the existing MAST runtime.
// Transported as a standalone module. Keep strict source-origin validation in parity
// with the scheduler; no implicit fallback from an explicitly selected mesh.
export function acceptanceAimsOrigin(env = process.env) {
  const raw = String(env.AIMS_BASE_URL || 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app').trim().replace(/\/+$/, '');
  const url = new URL(raw);
  if (url.origin !== raw || url.username || url.password) throw new Error('Invalid AIMS acceptance origin');
  const production = ['production','prod'].includes(String(env.APP_ENV || env.NODE_ENV || '').trim().toLowerCase());
  if (production && env.AIMS_PRIVATE_MESH === 'true' && (!env.AIMS_BASE_URL || raw !== 'http://aims.zeroth-kara.internal:3000')) {
    throw new Error('Production AIMS acceptance requires the exact provisioned private origin');
  }
  if (production && env.AIMS_PRIVATE_MESH !== 'true' && (env.AIMS_PRIVATE_MESH !== 'false' || !env.AIMS_BASE_URL || raw !== 'https://zeroth-kara-jonathanharris-3296ed37.koyeb.app')) {
    throw new Error('Production AIMS acceptance requires explicit private selection or exact authorised rollback');
  }
  if (env.AIMS_PRIVATE_MESH === 'true') {
    if (!env.AIMS_BASE_URL || !/^http:\/\/aims\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.internal:3000$/.test(raw)) {
      throw new Error('AIMS_PRIVATE_MESH requires the provisioned AIMS internal service on port 3000');
    }
  } else if (url.protocol !== 'https:') throw new Error('AIMS acceptance requires HTTPS');
  return url.origin;
}
const TYPES = {
  website: { route: '/audits/monthly/website', status: '/audits/website/jobs/' },
  content: { route: '/audits/monthly/aims', status: '/audits/content-master/jobs/' },
};

export async function auditAcceptance(kind, identity, {
  env = process.env, fetchImpl = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
  deadlineMs = 90 * 60 * 1000, log = console.log, singlePass = false, canonicalSessionId = null,
} = {}) {
  if (!TYPES[kind] || !/^[a-f0-9]{40}$/.test(identity || '')) throw new Error('Exact audit acceptance identity required');
  const origin = acceptanceAimsOrigin(env);
  const token = String(env.AIMS_API_KEY || '').trim();
  if (!token) throw new Error('MAST runtime AIMS_API_KEY is not configured');
  if (canonicalSessionId !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(canonicalSessionId)) throw new Error('Invalid canonical audit session ID');
  let sessionId = canonicalSessionId || `${kind === 'website' ? 'AUD-WEBSITE-' : ''}acceptance-${identity.slice(0, 16)}-${kind}`;
  const target = TYPES[kind];
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
    'x-idempotency-key': sessionId, 'user-agent': 'MAST-monthly-audit-acceptance/1.0' };
  const request = async (path, options = {}) => {
    const response = await fetchImpl(origin + path, { ...options, headers,
      redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (response.status === 404 && !options.method) return null;
    if (![200, 202].includes(response.status)) throw new Error(`${kind} acceptance API returned HTTP ${response.status}`);
    return response.json();
  };
  log(JSON.stringify({ event: 'audit-acceptance-planned', kind, sessionId }));
  let current = await request(target.status + sessionId);
  if (!current) {
    if (canonicalSessionId) throw new Error(`${kind} canonical parent is missing; refusing to restart its source job`);
    const accepted = await request(target.route, { method: 'POST', body: JSON.stringify({ force: true, sessionId,
      requestedBy: 'MAST authorised monthly audit production acceptance' }) });
    const acceptedId = accepted?.sessionId || accepted?.job?.sessionId;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(acceptedId || '')) throw new Error(`${kind} acceptance omitted its canonical session ID`);
    sessionId = acceptedId;
  }
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    current = await request(target.status + sessionId);
    const job = current?.job || current;
    if (!job) throw new Error(`${kind} audit parent was not persisted`);
    const status = job.status;
    log(JSON.stringify({ event: 'audit-acceptance-progress', kind, sessionId, status, phase: job.phase || null }));
    if (status === 'completed') {
      const handoff = job.ramsDispatch || job.result?.ramsDispatch;
      if (handoff?.status !== 'completed' || handoff?.completion?.status !== 'completed') {
        throw new Error(`${kind} parent completed without verified RAMS completion evidence`);
      }
      return { kind, sessionId, status, runId: handoff.runId, reportJsonUrl: job.finalReportJsonUrl || job.result?.reportJsonUrl };
    }
    if (status === 'failed') {
      const phaseNames = ['digital-growth','seo-aeo-geo','mobile-ux','council-and-final-report',
        'controlled-audit-failure','awaiting-remediation','remediation-blocked','final-report-set-failed'];
      const states = ['queued','accepted','running','completed','failed'];
      const sourceStages = Object.fromEntries(['digitalGrowth','seoAeoGeo','mobileUx'].filter(name => job.stages?.[name])
        .map(name => [name,states.includes(job.stages[name].status)?job.stages[name].status:'unknown']));
      throw Object.assign(new Error(`${kind} audit failed; inspect persisted job ${sessionId}`), {
        acceptanceObservation:{sessionId,phase:phaseNames.includes(job.phase)?job.phase:null,sourceStages},
      });
    }
    if (!['queued', 'accepted', 'running'].includes(status)) throw new Error(`${kind} audit status is invalid`);
    if (singlePass) return {kind,sessionId,status,phase:job.phase || null};
    await pause(30000);
  }
  throw new Error(`${kind} acceptance remains unverified after its bounded observation window; job ${sessionId} is retained`);
}

// Standalone runner is transported as a single module; keep this validator
// in parity with src/service-origins.js (covered by contract tests).

// RAMS may use Koyeb's encrypted service mesh only on an explicitly selected
// internal RAMS origin. Never relax the general HTTPS requirement.
export const DEFAULT_RAMS_BASE_URL = "https://static-helaina-jonathanharris-6df5d241.koyeb.app";

export function ramsBaseUrl(env = process.env) {
  const raw = String(env.RAMS_BASE_URL || DEFAULT_RAMS_BASE_URL).trim().replace(/\/+$/, "");
  const mesh = env.RAMS_PRIVATE_MESH === "true";
  const production = ["production", "prod"].includes(String(env.APP_ENV || env.NODE_ENV || "").trim().toLowerCase());
  if (production && mesh && (!env.RAMS_BASE_URL || raw !== "http://rams.static-helaina.internal:8000")) {
    throw new Error("Production RAMS_PRIVATE_MESH requires the exact provisioned private origin");
  }
  if (production && !mesh && (env.RAMS_PRIVATE_MESH !== "false" || !env.RAMS_BASE_URL || raw !== DEFAULT_RAMS_BASE_URL)) {
    throw new Error("Production RAMS requires explicit private selection or exact authorised rollback");
  }
  if (mesh && !env.RAMS_BASE_URL) throw new Error("RAMS_PRIVATE_MESH requires RAMS_BASE_URL");
  let url;
  try { url = new URL(raw); } catch { throw new Error("RAMS_BASE_URL must be an absolute service origin"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      raw !== url.origin) throw new Error("RAMS_BASE_URL must be a canonical service origin");
  if (mesh) {
    if (!/^http:\/\/rams\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.internal:8000$/.test(raw))
      throw new Error("RAMS_PRIVATE_MESH requires the provisioned RAMS internal service on port 8000");
  } else if (url.protocol !== "https:") {
    throw new Error("RAMS_BASE_URL must use HTTPS unless the RAMS private mesh is explicitly selected");
  }
  return url.origin;
}

export function ramsUrl(path, env = process.env) {
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(path) || path.startsWith("//"))
    throw new Error("RAMS paths must be fixed root-relative paths");
  return ramsBaseUrl(env) + path;
}

export async function ensureRamsReady({ env = process.env, fetchImpl = fetch,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)), deadlineMs = 180000 } = {}) {
  const readyUrl = ramsUrl('/readyz', env);
  const ramsToken = String(env.RMS_API_KEY || env.RAMS_API_KEY || '').trim();
  if (!ramsToken) throw new Error('MAST runtime RMS_API_KEY is not configured');
  const ready = async () => {
    let response;
    try {
      response = await fetchImpl(readyUrl, { headers: { authorization: `Bearer ${ramsToken}` },
        redirect: 'error', signal: AbortSignal.timeout(15000) });
    } catch { return false; }
    if ([401,403].includes(response.status)) throw new Error('RAMS readiness authentication was rejected');
    return response.ok && (await response.json()).status === 'ready';
  };
  if (await ready()) return;
  if (env.RAMS_POWER_DRAIN_ENABLED === "true") throw new Error("RAMS guarded power readiness requires MAST lifecycle reconciliation; no direct resume");
  const serviceId = String(env.KOYEB_SERVICE_ID_RAMS || '').trim();
  const token = String(env.KOYEB_TOKEN || '').trim();
  if (!/^[a-f0-9-]{36}$/.test(serviceId) || !token) throw new Error('RAMS resume configuration is unavailable');
  const response = await fetchImpl(`https://app.koyeb.com/v1/services/${serviceId}/resume`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}', redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (![200, 202, 204, 409].includes(response.status)) throw new Error(`RAMS resume returned HTTP ${response.status}`);
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await pause(5000);
  }
  throw new Error('RAMS readiness could not be established within the bounded resume window');
}

if (process.env.AUDIT_ACCEPTANCE_REMOTE === '1') {
  const kind = process.env.AUDIT_ACCEPTANCE_KIND || 'both';
  const kinds = kind === 'both' ? ['website', 'content'] : [kind];
  if (kinds.some(value => !TYPES[value])) throw new Error('Unsupported audit acceptance selection');
  await ensureRamsReady();
  let failures = 0;
  for (const selected of kinds) {
    const singlePass = process.env.AUDIT_ACCEPTANCE_SINGLE_PASS === '1';
    try {
      const result=await auditAcceptance(selected, process.env.AUDIT_ACCEPTANCE_ID,{singlePass,canonicalSessionId:process.env.AUDIT_ACCEPTANCE_SESSION_ID || null});
      console.log((singlePass?'AUDIT_ACCEPTANCE_RESULT=':'')+JSON.stringify(result));
    } catch (error) {
      failures++;
      if(singlePass) console.log('AUDIT_ACCEPTANCE_RESULT='+JSON.stringify({kind:selected,status:'failed',error:error.message,...error.acceptanceObservation}));
      else console.error(error.message);
    }
  }
  if (failures) process.exitCode = 1;
}
