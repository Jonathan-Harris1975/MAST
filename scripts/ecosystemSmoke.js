#!/usr/bin/env node

import { aimsBaseUrl, ramsBaseUrl, hiveBaseUrl } from "../src/service-origins.js";

const DEFAULT_TIMEOUT_MS = 15_000;
// HIVE bounds its exact-head refresh at 40 seconds; keep margin for the HTTP response.
const DEFAULT_PRODUCTION_MANAGER_TIMEOUT_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
let readOnlyRequests = true;
let allowSessionExchange = false;

const ACCEPTANCE_SCHEDULE_IDS = [
  ...['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(day => `operation-${day}-am`),
  'operation-friday-pm', 'newsletter-ai-edge-saturday-send',
  'newsletter-ai-edge-sunday-send', 'zernio-thursday-podcast-promo',
];

async function readAcceptanceSchedule(expectedSha) {
  const port = String(process.env.PORT || '8000');
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('MAST loopback port is invalid');
  }
  const { body } = await requestJson(new URL(`http://127.0.0.1:${port}/jobs`), {
    headers: { accept: 'application/json', ...bearer(required('CRON_ADMIN_TOKEN')) },
  });
  if (body?.ok !== true || body?.service !== 'MAST' || !Array.isArray(body.jobs)) {
    throw new Error('MAST effective schedule evidence is unavailable');
  }
  const schedules = ACCEPTANCE_SCHEDULE_IDS.map(id => {
    const matches = body.jobs.filter(job => job?.id === id);
    const schedule = matches[0]?.schedule;
    if (matches.length !== 1 || schedule?.type !== 'weekly'
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time || '')
      || typeof schedule.timezone !== 'string' || schedule.timezone.length > 64
      || !Array.isArray(schedule.days) || !schedule.days.length
      || schedule.days.some(day => !['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].includes(day))) {
      throw new Error('MAST effective schedule evidence is incomplete');
    }
    new Intl.DateTimeFormat('en-GB', { timeZone: schedule.timezone });
    return { id, schedule: { type: schedule.type, time: schedule.time,
      timezone: schedule.timezone, days: schedule.days } };
  });
  console.log(JSON.stringify({ event: 'mast.acceptance_schedule.observed',
    observed_at: new Date().toISOString(), revision: expectedSha,
    source: 'authenticated_runtime_jobs', schedules }));
}

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function configuredBaseUrl(name, fallback = '') {
  const value = String(process.env[name] || fallback).trim();
  if (!value) throw new Error(`${name} is required`);
  const url = new URL(value);
  if (url.protocol !== 'https:' && process.env.ECOSYSTEM_SMOKE_ALLOW_HTTP !== 'true') {
    throw new Error(`${name} must use https`);
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url;
}

function requestHeaders(origin, extra = {}) {
  return {
    accept: 'application/json',
    ...(process.argv[2] === '--worker' ? {} : { origin: origin.origin, 'sec-fetch-site': 'same-origin' }),
    'user-agent': 'mast-ecosystem-smoke/2.0',
    ...extra,
  };
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function cookiePair(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean);
  const pairs = values
    .flatMap((value) => String(value).split(/,(?=\s*[^;,=]+=[^;,]+)/))
    .map((value) => value.split(';', 1)[0].trim())
    .filter(Boolean);
  if (!pairs.length) throw new Error('Expected a session cookie but none was returned');
  return pairs.join('; ');
}

async function requestJson(url, options = {}, expected = [200], timeoutOverrideMs = null) {
  const method = String(options.method || 'GET').toUpperCase();
  const sessionExchange = allowSessionExchange && method === 'POST'
    && ['/api/auth/login', '/console/api/auth/handoff'].includes(url.pathname);
  if (readOnlyRequests && !['GET', 'HEAD'].includes(method) && !sessionExchange) {
    throw new Error('Read-only smoke refused a state-changing request');
  }
  const timeoutMs = Number(timeoutOverrideMs || process.env.ECOSYSTEM_SMOKE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS),
    redirect: 'manual',
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  }
  if (!expected.includes(response.status)) {
    throw new Error(`${options.method || 'GET'} request failed with HTTP ${response.status}`);
  }
  return { response, body };
}

async function waitForJson(url, options = {}, predicate = () => true, requestPolicy = {}) {
  const configuredAttempts = Number(requestPolicy.attempts || process.env.ECOSYSTEM_SMOKE_RETRY_ATTEMPTS || 12);
  const attempts = Math.max(1, Math.min(24, Number.isFinite(configuredAttempts) ? configuredAttempts : 12));
  const timeoutOverrideMs = Number(requestPolicy.timeoutMs) > 0 ? Number(requestPolicy.timeoutMs) : null;
  const delayMs = Math.max(250, Number(process.env.ECOSYSTEM_SMOKE_RETRY_DELAY_MS || DEFAULT_RETRY_DELAY_MS));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await requestJson(url, options, [200], timeoutOverrideMs);
      if (predicate(result.body)) return result;
      lastError = new Error(`Readiness predicate was false for ${url}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError || new Error(`Timed out waiting for ${url}`);
}

async function waitForWake(url, options = {}) {
  const attempts = Math.max(1, Math.min(36, Number(process.env.ECOSYSTEM_SMOKE_RETRY_ATTEMPTS || 24)));
  const delayMs = Math.max(250, Number(process.env.ECOSYSTEM_SMOKE_RETRY_DELAY_MS || DEFAULT_RETRY_DELAY_MS));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { body } = await requestJson(url, options);
    if (body?.status === 'ready' && body?.result?.ready === true) return;
    if (body?.status === 'failed' || body?.status === 'timeout') {
      throw new Error(`HIVE RAMS wake failed (${body.status})`);
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error('HIVE RAMS wake did not complete within the smoke retry window');
}


function mastHealthDiagnostics(mast) {
  const operational = mast?.operational && typeof mast.operational === 'object' ? mast.operational : {};
  const payload = operational.payload && typeof operational.payload === 'object' ? operational.payload : {};
  const recentJobs = Array.isArray(payload.recent_jobs) ? payload.recent_jobs : [];
  const failedJobs = recentJobs.filter((item) => item && typeof item === 'object' && item.ok === false);
  const boundedText = (value, limit = 180) => typeof value === 'string' ? value.slice(0, limit) : null;
  return JSON.stringify({
    category: boundedText(mast?.category, 40),
    status: boundedText(mast?.status, 40),
    operational_status: boundedText(operational.status, 40),
    detail: boundedText(operational.detail || mast?.detail),
    source: boundedText(payload.source, 40),
    lane: boundedText(payload.lane, 80),
    object_key: boundedText(payload.object_key, 160),
    last_tick_at: boundedText(payload.last_tick_at, 40),
    heartbeat_age_seconds: Number.isSafeInteger(payload.heartbeat_age_seconds) ? payload.heartbeat_age_seconds : null,
    healthy_max_age_seconds: Number.isSafeInteger(payload.healthy_max_age_seconds) ? payload.healthy_max_age_seconds : null,
    recent_failures: Number.isSafeInteger(payload.recent_failures) ? payload.recent_failures : null,
    latest_result_ok: typeof payload.latest_result_ok === 'boolean' ? payload.latest_result_ok : null,
    latest_result_finished_at: boundedText(payload.latest_result_finished_at, 40),
    recent_failed_jobs: failedJobs.slice(0, 10).map((item) => ({
      job: boundedText(item.job, 120),
      group: boundedText(item.group, 60),
      finished_at: boundedText(item.finished_at, 40),
      operation_status: boundedText(item.operation_status, 60),
    })),
    recent_failed_jobs_omitted_count: Math.max(0, failedJobs.length - 10),
  });
}

function assertOk(condition, message) {
  if (!condition) throw new Error(message);
}

function productionManagerDiagnostics(body) {
  const text = (value, limit = 240) => typeof value === 'string' ? value.slice(0, limit) : undefined;
  const failingRepositories = Array.isArray(body?.repositories)
    ? body.repositories.filter((repo) => repo && typeof repo === 'object' && repo.state !== 'GREEN')
    : [];
  const repositories = failingRepositories.slice(0, 8).map((repo) => {
    const gate = repo.gate_evidence && typeof repo.gate_evidence === 'object' ? repo.gate_evidence : {};
    const failedWorkflowEntries = gate.required_workflows && typeof gate.required_workflows === 'object'
      ? Object.entries(gate.required_workflows)
        .filter(([, result]) => result && typeof result === 'object' && result.state !== 'GREEN')
      : [];
    const workflows = Object.fromEntries(failedWorkflowEntries.slice(0, 12).map(([name, result]) => [
      String(name).slice(0, 100),
      {
        state: text(result.state, 40),
        status: text(result.status, 60),
        run_id: Number.isSafeInteger(result.run_id) ? result.run_id : undefined,
      },
    ]));
    const deployment = gate.deployment && typeof gate.deployment === 'object' ? gate.deployment : {};
    return {
      repository_id: text(repo.repository_id, 80),
      state: text(repo.state, 40),
      runtime_state: text(repo.runtime_state, 40),
      health_status: text(repo.health_status, 60),
      readiness_status: text(repo.readiness_status, 60),
      detail: text(repo.detail, 180),
      readiness: repo.readiness && typeof repo.readiness === 'object' ? {
        status: text(repo.readiness.status, 40),
        http_status: Number.isSafeInteger(repo.readiness.http_status) ? repo.readiness.http_status : undefined,
        detail: text(repo.readiness.detail, 180),
      } : undefined,
      required_workflows: workflows,
      omitted_workflow_count: Math.max(0, failedWorkflowEntries.length - 12),
      deployment: {
        state: text(deployment.state, 40),
        status: text(deployment.status, 60),
        run_id: Number.isSafeInteger(deployment.run_id) ? deployment.run_id : undefined,
      },
    };
  });
  const summary = body?.summary && typeof body.summary === 'object'
    ? Object.fromEntries(['total', 'green', 'degraded', 'blocked']
      .filter((key) => Number.isSafeInteger(body.summary[key]))
      .map((key) => [key, body.summary[key]]))
    : undefined;
  return JSON.stringify({
    state: text(body?.state, 40),
    release_decision: text(body?.release_decision, 40),
    summary,
    repositories,
    omitted_repository_count: Math.max(0, failingRepositories.length - 8),
  });
}

// A pending exact-release gate is not a failure to repair in code.
// Retry only explicitly evidenced in-progress workflows/deployments; never accept HOLD as green.
function pendingReleaseOnly(body) {
  const repos = body?.repositories;
  const summary = body?.summary;
  if (body?.state !== 'DEGRADED' || body?.release_decision !== 'HOLD'
      || !Array.isArray(repos) || repos.length === 0
      || summary?.total !== repos.length || summary?.blocked !== 0
      || !Number.isInteger(summary?.degraded) || summary.degraded < 1
      || summary.green + summary.degraded !== summary.total) return false;
  const degraded = repos.filter((repo) => repo?.state === 'DEGRADED');
  if (degraded.length !== summary.degraded
      || repos.filter((repo) => repo?.state === 'GREEN').length !== summary.green) return false;
  return degraded.every((repo) => {
    const gate = repo.gate_evidence;
    const deployment = gate?.deployment;
    const workflows = gate?.required_workflows;
    if (repo.runtime_state !== 'GREEN' || repo.health_status !== 'healthy'
      || repo.readiness_status !== 'ready' || !workflows || typeof workflows !== 'object'
      || Array.isArray(workflows)) return false;
    const pending = (result) => result?.state === 'DEGRADED' && result?.status === 'pending'
      && Number.isSafeInteger(result?.run_id) && result.run_id > 0;
    const results = Object.values(workflows);
    if (!results.every((result) => result?.state === 'GREEN' || pending(result))) return false;
    const pendingWorkflow = results.some(pending);
    // The deployment workflow may not exist yet while its required checks are running.
    // Missing deployment with no observed pending check remains a failed smoke.
    return pending(deployment) || (pendingWorkflow && (deployment?.state === 'GREEN'
      || (deployment?.state === 'DEGRADED' && deployment?.status === 'missing')));
  });
}

async function main() {
  const workerMode = process.argv[2] === '--worker';
  const skipProductionManager = workerMode && process.argv[4] === '--skip-production-manager';
  const ownDeploymentHeartbeat = workerMode && process.argv[4] === '--own-deployment-heartbeat';
  const functionalProbes = !workerMode && process.argv[2] === '--functional-probes';
  const expectedArgc = workerMode ? ((skipProductionManager || ownDeploymentHeartbeat) ? 5 : 4) : (functionalProbes ? 3 : 2);
  if (process.argv.length !== expectedArgc) {
    throw new Error('Usage: ecosystemSmoke.js [--functional-probes | --worker EXPECTED_MAST_SHA [--skip-production-manager | --own-deployment-heartbeat]]');
  }
  readOnlyRequests = !functionalProbes;
  allowSessionExchange = !workerMode;
  if (workerMode) {
    const expectedSha = process.argv[3];
    const deployedSha = String(process.env.KOYEB_GIT_SHA || '').trim();
    if (!/^[a-f0-9]{40}$/i.test(expectedSha) || deployedSha.toLowerCase() !== expectedSha.toLowerCase()) {
      throw new Error('The selected Koyeb Worker is not running the expected MAST Git SHA');
    }
    await readAcceptanceSchedule(expectedSha);
    if (ownDeploymentHeartbeat) {
      const { readOwnDeploymentHeartbeat } = await import('../src/scheduler.js');
      // Wait only for a fresh ordinary scheduler tick; do not wake either
      // downstream service or execute a scheduler job to manufacture evidence.
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const receipt = await readOwnDeploymentHeartbeat(expectedSha.toLowerCase());
          console.log('MAST_OWN_DEPLOYMENT_HEARTBEAT=' + JSON.stringify(receipt));
          return;
        } catch {
          if (attempt === 5) throw new Error('MAST exact durable scheduler heartbeat is unverified');
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      }
      throw new Error('MAST exact durable scheduler heartbeat is unverified');
    }
  }
  const aimsApiBase = process.env.AIMS_PRIVATE_MESH === 'true'
    ? new URL(aimsBaseUrl()) : configuredBaseUrl('AIMS_BASE_URL', aimsBaseUrl());
  const productionRams = ['prod', 'production'].includes(String(process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase());
  const ramsBase = !productionRams && process.env.ECOSYSTEM_SMOKE_ALLOW_HTTP === 'true' && process.env.RAMS_PRIVATE_MESH !== 'true'
    ? configuredBaseUrl('RAMS_BASE_URL', ramsBaseUrl({}))
    : new URL(ramsBaseUrl());
  const hiveApiBase = process.env.HIVE_PRIVATE_MESH === 'true'
    ? new URL(hiveBaseUrl()) : configuredBaseUrl('HIVE_BASE_URL', hiveBaseUrl());
  const hiveUiBase = workerMode ? null : configuredBaseUrl('HIVE_UI_BASE_URL');
  const configuredAimsUiBase = !workerMode && process.env.AIMS_UI_BASE_URL?.trim()
    ? configuredBaseUrl('AIMS_UI_BASE_URL')
    : null;

  const rmsApiKey = required('RMS_API_KEY');
  const hiveAdminToken = required('HIVE_ADMIN_BEARER_TOKEN');
  const hiveUiAccessKey = workerMode ? null : required('HIVE_UI_ACCESS_KEY');

  const aimsReady = await requestJson(new URL('/readyz', aimsApiBase), {
    headers: requestHeaders(aimsApiBase),
  });
  assertOk(aimsReady.body?.ok === true || aimsReady.body?.ready === true, 'AIMS readiness did not report ready');
  console.log('ok 1 - AIMS readiness');

  const workerHealth = await requestJson(new URL('/v1/system/repo-health?force_refresh=true', hiveApiBase), {
    headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
  });
  const mast = workerHealth.body?.repos?.find((repo) => repo?.repo === 'MAST');
  const heartbeat = mast?.operational?.payload;
  const tickTime = Date.parse(heartbeat?.last_tick_at || '');
  assertOk(mast?.category === 'background_worker' && mast?.status === 'healthy', `HIVE did not report a healthy MAST Worker; diagnostics=${mastHealthDiagnostics(mast)}`);
  assertOk(['r2_s3', 'r2_public'].includes(heartbeat?.source)
    && heartbeat?.object_key === 'state/mast/scheduler-state.json', 'MAST Worker health was not read from its durable R2 heartbeat');
  assertOk(Number.isFinite(tickTime) && tickTime <= Date.now() + 60_000
    && Number.isInteger(heartbeat?.heartbeat_age_seconds)
    && heartbeat.heartbeat_age_seconds <= heartbeat.healthy_max_age_seconds,
  'MAST Worker heartbeat is missing or stale');
  console.log('ok 2 - MAST Worker R2 heartbeat via HIVE');
  if (Number(heartbeat?.recent_failures || 0) > 0) {
    console.log(`note - MAST recorded ${heartbeat.recent_failures} failed job(s) in its recent history; evidence=${mastHealthDiagnostics(mast)}`);
  }

  if (functionalProbes) {
    const wake = await requestJson(new URL('/v1/services/RAMS/ensure-ready', hiveApiBase), {
      method: 'POST',
      headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
    }, [202]);
    assertOk(wake.body?.ok === true && wake.body?.repo === 'RAMS'
      && /^\/services\/RAMS\/ensure-ready\/[0-9a-f]{32}$/.test(wake.body?.poll_url || ''),
    'HIVE did not create a RAMS wake ticket');
    await waitForWake(new URL(`/v1${wake.body.poll_url}`, hiveApiBase), {
      headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
    });
    console.log('ok 3 - RAMS ready through HIVE Koyeb lifecycle');
  } else {
    // RAMS may be cold-starting on Koyeb. A one-shot 15s liveness probe
    // previously aborted the whole ecosystem test before readiness retries.
    const ramsHealth = await waitForJson(new URL('/health', ramsBase), {
      headers: requestHeaders(ramsBase, bearer(rmsApiKey)),
    }, (body) => body?.status === 'ok');
    assertOk(ramsHealth.body?.status === 'ok', 'RAMS process liveness did not report ok');
    console.log('ok 3 - RAMS read-only process liveness; lifecycle wake not requested');
  }

  const ramsReady = await waitForJson(new URL('/readyz', ramsBase), {
    headers: requestHeaders(ramsBase, bearer(rmsApiKey)),
  }, (body) => body?.status === 'ready');
  assertOk(ramsReady.body?.status === 'ready', 'RAMS readiness did not report ready');
  console.log('ok 4 - RAMS readiness');

  if (functionalProbes) {
    const idempotencyKey = `production-launch-smoke-${Date.now()}`;
    let ramsDryRun = null;
    const ramsDryRunAttempts = Math.max(1, Math.min(12, Number(process.env.ECOSYSTEM_SMOKE_RETRY_ATTEMPTS || 6)));
    const ramsDryRunDelayMs = Math.max(250, Number(process.env.ECOSYSTEM_SMOKE_RETRY_DELAY_MS || DEFAULT_RETRY_DELAY_MS));
    for (let attempt = 1; attempt <= ramsDryRunAttempts; attempt += 1) {
      const result = await requestJson(new URL('/rebuild/on-brand/run', ramsBase), {
        method: 'POST',
        headers: requestHeaders(ramsBase, {
          ...bearer(rmsApiKey),
          'content-type': 'application/json',
          'x-idempotency-key': idempotencyKey,
        }),
        body: JSON.stringify({ dry_run: true }),
      }, [202, 409]);
      if (result.response.status === 202) {
        ramsDryRun = result;
        break;
      }
      const busyMessage = String(result.body?.error || result.body?.detail || result.body?.message || '');
      if (!/pipeline already running/i.test(busyMessage)) {
        throw new Error('RAMS dry-run returned 409 with an unrecognized conflict response');
      }
      if (attempt < ramsDryRunAttempts) await new Promise((resolve) => setTimeout(resolve, ramsDryRunDelayMs));
    }
    if (!ramsDryRun) throw new Error('RAMS dry-run remained busy for the full smoke retry window');
    assertOk(ramsDryRun.body?.dryRun === true && ramsDryRun.body?.pipeline === 'on-brand', 'RAMS dry-run was not admitted as a dry run');
    console.log('ok 5 - RAMS remediation dry-run admitted');
  } else {
    const policy = await requestJson(new URL('/ops/excellence', ramsBase), {
      headers: requestHeaders(ramsBase, bearer(rmsApiKey)),
    });
    const contract = policy.body?.deploymentContract;
    const controls = policy.body?.liveWriteControls;
    assertOk(policy.body?.service === 'RAMS' && policy.body?.status === 'healthy'
      && policy.body?.auditStorage?.verified === true
      && contract?.singleWorkerMode === true && contract?.configuredInstances === 1
      && contract?.processLocalIdempotencySafe === true && contract?.maxConcurrentPipelines === 1
      && typeof controls?.dryRunDefault === 'boolean'
      && typeof controls?.liveWriteEnabled === 'boolean'
      && controls?.validateAfterEachTask === true && controls?.revertOnValidationFailure === true,
    'RAMS read-only admission policy evidence is incomplete');
    console.log('ok 5 - RAMS read-only admission/storage policy; no remediation job admitted');
  }

  const hiveReady = await requestJson(new URL('/v1/runtime/readiness', hiveApiBase), {
    headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
  });
  assertOk(hiveReady.body?.ready === true && hiveReady.body?.configuration_ready === true, 'HIVE detailed readiness is not green');
  const requiredDependencyErrors = Array.isArray(hiveReady.body?.dependency_probes)
    ? hiveReady.body.dependency_probes.filter((probe) => probe?.required !== false && probe?.status === 'error')
    : [];
  assertOk(requiredDependencyErrors.length === 0, `HIVE has ${requiredDependencyErrors.length} required dependency probe error(s)`);
  console.log('ok 6 - HIVE storage/dependency readiness');

  const providerHealth = await requestJson(new URL('/v1/providers/health', hiveApiBase), {
    headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
  });
  const providers = Array.isArray(providerHealth.body?.providers) ? providerHealth.body.providers : [];
  assertOk(Number(providerHealth.body?.provider_count || 0) > 0, 'HIVE reported no configured providers');
  assertOk(providers.every((provider) => provider?.ok === true), 'One or more HIVE providers failed their health probe');
  console.log('ok 7 - HIVE provider health');

  if (!skipProductionManager) {
    let productionManager;
    let lastProductionManagerBody = null;
    const productionManagerUrl = new URL('/v1/system/production-manager?force_refresh=true', hiveApiBase);
    const productionManagerTimeoutMs = Number(
      process.env.ECOSYSTEM_SMOKE_PRODUCTION_MANAGER_TIMEOUT_MS || DEFAULT_PRODUCTION_MANAGER_TIMEOUT_MS,
    );
    try {
      const settleDelay = Number(process.env.ECOSYSTEM_SMOKE_DEPLOYMENT_SETTLE_DELAY_MS || 30_000);
      const delayMs = Number.isFinite(settleDelay) ? Math.min(30_000, Math.max(100, settleDelay)) : 30_000;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        productionManager = await requestJson(
          productionManagerUrl,
          { headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)) },
          [200],
          productionManagerTimeoutMs,
        );
        lastProductionManagerBody = productionManager.body;
        if (lastProductionManagerBody?.state === 'GREEN' && lastProductionManagerBody?.release_decision === 'ALLOW') break;
        if (attempt === 3 || !pendingReleaseOnly(lastProductionManagerBody)) {
          throw new Error(`Readiness predicate was false for ${productionManagerUrl}`);
        }
        console.log(`note - release verification pending; bounded readiness refresh ${attempt + 1}/3`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    } catch (error) {
      const diagnostics = productionManagerDiagnostics(lastProductionManagerBody);
      throw new Error(
        `HIVE Production Manager did not certify GREEN/ALLOW: ${error?.message || error?.name || 'request failed'}; diagnostics=${diagnostics}`,
      );
    }
    assertOk(
      productionManager.body?.state === 'GREEN'
        && productionManager.body?.release_decision === 'ALLOW',
      `HIVE Production Manager did not certify GREEN/ALLOW (state=${productionManager.body?.state || 'missing'}, release_decision=${productionManager.body?.release_decision || 'missing'})`,
    );
    console.log('ok 8 - HIVE Production Manager GREEN/ALLOW');
  } else {
    console.log('skip - HIVE Production Manager check deferred until deployment workflow completes');
  }

  if (functionalProbes) {
    const dbPing = await requestJson(new URL('/v1/db/ping-write', hiveApiBase), {
      method: 'POST',
      headers: requestHeaders(hiveApiBase, {
        ...bearer(hiveAdminToken),
        'content-type': 'application/json',
      }),
      body: '{}',
    });
    assertOk(dbPing.body?.ok === true, 'HIVE SQL/D1 write-delete readiness probe failed');
    console.log('ok 10 - HIVE database write/delete readiness');
  } else {
    const database = await requestJson(new URL('/v1/db/diagnostics', hiveApiBase), {
      headers: requestHeaders(hiveApiBase, bearer(hiveAdminToken)),
    });
    assertOk(database.body?.ok === true && ['sql', 'd1'].every((name) => {
      const store = database.body?.[name];
      return store && typeof store.enabled === 'boolean'
        && (store.enabled === false || (store.ok === true && store.probe?.ok === true));
    }), 'HIVE read-only database diagnostics failed');
    console.log('ok 10 - HIVE database read-only diagnostics; write/delete probes not run');
  }

  if (!workerMode) {
    const hiveHealth = await requestJson(new URL('/health', hiveUiBase), {
      headers: requestHeaders(hiveUiBase),
    });
    assertOk(String(hiveHealth.body?.service || '').toLowerCase().includes('hive'), 'HIVE-UI health response did not identify the HIVE UI service');
    console.log('ok 11 - HIVE-UI health');

    const login = await requestJson(new URL('/api/auth/login', hiveUiBase), {
      method: 'POST',
      headers: requestHeaders(hiveUiBase, { 'content-type': 'application/json' }),
      body: JSON.stringify({ access_key: hiveUiAccessKey }),
    });
    assertOk(login.body?.authenticated === true, 'HIVE-UI login did not establish an authenticated session');
    const hiveCookie = cookiePair(login.response);
    console.log('ok 12 - HIVE-UI authenticated session');

    const session = await requestJson(new URL('/api/auth/session', hiveUiBase), {
      headers: requestHeaders(hiveUiBase, { cookie: hiveCookie }),
    });
    assertOk(session.body?.authenticated === true, 'HIVE-UI session verification failed');
    console.log('ok 13 - HIVE session verified');

    const handoff = await requestJson(new URL('/api/auth/comms-handoff?format=json', hiveUiBase), {
      headers: requestHeaders(hiveUiBase, { cookie: hiveCookie }),
    });
    const communicationsUrl = new URL(String(handoff.body?.url || ''));
    const hashParams = new URLSearchParams(communicationsUrl.hash.replace(/^#/, ''));
    const handoffToken = hashParams.get('handoff') || '';
    assertOk(Boolean(handoffToken), 'HIVE-UI communications handoff did not return a signed handoff token');
    console.log('ok 14 - HIVE-UI communications handoff issued');

    const identity = await requestJson(new URL('/api/auth/comms-identity', hiveUiBase), {
      headers: requestHeaders(hiveUiBase, { authorization: `Bearer ${handoffToken}` }),
    });
    assertOk(Boolean(identity.body?.actor && identity.body?.role), 'HIVE communications identity response is incomplete');
    console.log(`ok 15 - HIVE identity verified (${identity.body.role})`);

    const aimsUiBase = configuredAimsUiBase || new URL(communicationsUrl.origin);
    if (configuredAimsUiBase && configuredAimsUiBase.origin !== communicationsUrl.origin) {
      throw new Error(`AIMS_UI_BASE_URL (${configuredAimsUiBase.origin}) does not match the HIVE handoff origin (${communicationsUrl.origin})`);
    }

    const exchange = await requestJson(new URL('/console/api/auth/handoff', aimsUiBase), {
      method: 'POST',
      headers: requestHeaders(aimsUiBase, { authorization: `Bearer ${handoffToken}` }),
    });
    assertOk(
      exchange.body?.authenticated === true
        && exchange.body?.actor === identity.body.actor
        && exchange.body?.role === identity.body.role,
      'AIMS-UI handoff exchange did not preserve the HIVE identity',
    );
    const aimsCookie = cookiePair(exchange.response);
    console.log('ok 16 - AIMS-UI handoff exchange');

    const comms = await requestJson(new URL('/console/api/health', aimsUiBase), {
      headers: requestHeaders(aimsUiBase, { cookie: aimsCookie }),
    });
    assertOk(comms.body?.service === 'comms-hub' && comms.body?.ok === true, 'AIMS Comms Hub did not report ready through the delegated console route');
    console.log('ok 17 - AIMS Comms Hub delegated route');
  }

  console.log(workerMode ? 'MAST Worker/API smoke passed' : 'ecosystem smoke passed');
}

main().catch((error) => {
  console.error(`ecosystem smoke failed: ${error?.message || String(error)}`);
  process.exitCode = 1;
});

