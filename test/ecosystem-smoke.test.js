import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function runSmoke(env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/ecosystemSmoke.js', ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function exerciseSmoke({ heartbeatSource = 'r2_s3', heartbeatAgeSeconds = 3, recentFailures = 0, recentJobs = [], mastStatus = 'healthy', mastOperationalDetail = '', wakeStatus = 'ready', workerMode = false, deployedSha = 'a'.repeat(40), hiveToken = 'test-hive-token', ramsBusyResponses = 0, productionState = 'GREEN', releaseDecision = 'ALLOW', productionManagerBody = null, productionManagerBodies = null, skipProductionManager = false, runtimeReadinessStatus = 200, runtimeReadinessBody = null, ramsConflictBody = null, productionManagerDelayMs = 0, smokeTimeoutMs = 3000, scheduleClock = '04:00', jobsStatus = 200 } = {}) {
  let aimsBase = '';
  let productionManagerRequests = 0;
  let mutationRequests = 0;
  let scheduleRequests = 0;

  const mast = await listen((req, res) => {
    if (req.method !== 'GET') mutationRequests += 1;
    if (req.method !== 'GET' || req.url !== '/jobs') return send(res, 404, {});
    scheduleRequests += 1;
    if (req.headers.authorization !== 'Bearer test-mast-token') return send(res, 401, {});
    const ids = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(day => `operation-${day}-am`);
    ids.push('operation-friday-pm', 'newsletter-ai-edge-saturday-send',
      'newsletter-ai-edge-sunday-send', 'zernio-thursday-podcast-promo');
    return send(res, jobsStatus, { ok: true, service: 'MAST', private: 'private-body-sentinel',
      jobs: ids.map(id => ({ id, authEnv: 'private-auth-name', targetUrl: 'private-target',
        schedule: { type: 'weekly', days: ['monday'], time: scheduleClock, timezone: 'Europe/London' } })) });
  });

  let ramsBusyRemaining = ramsBusyResponses;
  const rams = await listen((req, res) => {
    if (req.method !== 'GET') mutationRequests += 1;
    if (req.url === '/health') return send(res, 200, { status: 'ok' });
    if (req.url === '/ops/excellence') return send(res, 200, {
      service: 'RAMS', status: 'healthy', auditStorage: { verified: true },
      deploymentContract: { singleWorkerMode: true, configuredInstances: 1, processLocalIdempotencySafe: true, maxConcurrentPipelines: 1 },
      liveWriteControls: { dryRunDefault: true, liveWriteEnabled: false, validateAfterEachTask: true, revertOnValidationFailure: true },
    });
    if (req.url === '/readyz') return send(res, 200, { status: 'ready' });
    if (req.url === '/rebuild/on-brand/run') {
      if (ramsBusyRemaining > 0) {
        ramsBusyRemaining -= 1;
        return send(res, 409, ramsConflictBody || { error: 'pipeline already running' });
      }
      return send(res, 202, { runId: 'smoke-run', pipeline: 'on-brand', dryRun: true });
    }
    return send(res, 404, { error: 'not-found' });
  });

  const hive = await listen((req, res) => {
    if (req.method !== 'GET') mutationRequests += 1;
    if (req.url === '/v1/db/diagnostics') return send(res, 200, {
      ok: true, sql: { enabled: true, ok: true, probe: { ok: true } },
      d1: { enabled: true, ok: true, probe: { ok: true } },
    });
    if (req.url === '/v1/system/repo-health?force_refresh=true') {
      return send(res, 200, { repos: [{
        repo: 'MAST', category: 'background_worker', status: mastStatus,
        operational: { status: mastStatus, detail: mastOperationalDetail, payload: {
          source: heartbeatSource, object_key: 'state/mast/scheduler-state.json',
          last_tick_at: new Date(Date.now() - heartbeatAgeSeconds * 1000).toISOString(),
          heartbeat_age_seconds: heartbeatAgeSeconds, healthy_max_age_seconds: 90,
          recent_failures: recentFailures,
          recent_jobs: recentJobs,
        } },
      }] });
    }
    if (req.url === '/v1/services/RAMS/ensure-ready') {
      return send(res, 202, { ok: true, repo: 'RAMS', poll_url: '/services/RAMS/ensure-ready/0123456789abcdef0123456789abcdef' });
    }
    if (req.url === '/v1/services/RAMS/ensure-ready/0123456789abcdef0123456789abcdef') {
      return send(res, 200, { status: wakeStatus, result: { ready: wakeStatus === 'ready' }, error: 'wake failed' });
    }
    if (req.url === '/v1/runtime/readiness') {
      if (runtimeReadinessStatus !== 200) {
        return send(res, runtimeReadinessStatus, runtimeReadinessBody || { detail: 'service unavailable' });
      }
      return send(res, 200, { ready: true, configuration_ready: true, dependency_probes: [{ required: true, status: 'ok' }] });
    }
    if (req.url === '/v1/providers/health') return send(res, 200, { provider_count: 1, providers: [{ provider: 'mock', ok: true }] });
    if (req.url === '/v1/system/production-manager?force_refresh=true') {
      productionManagerRequests += 1;
      const body = (productionManagerBodies && productionManagerBodies[Math.min(productionManagerRequests - 1, productionManagerBodies.length - 1)]) || productionManagerBody || { state: productionState, release_decision: releaseDecision };
      if (productionManagerDelayMs > 0) {
        return setTimeout(() => send(res, 200, body), productionManagerDelayMs);
      }
      return send(res, 200, body);
    }
    if (req.url === '/v1/db/ping-write') return send(res, 200, { ok: true, sql: { ok: true }, d1: { ok: true } });
    if (req.url === '/health') return send(res, 200, { ok: true, service: 'HIVE UI' });
    if (req.url === '/api/auth/login') return send(res, 200, { authenticated: true }, { 'set-cookie': '__Host-hive_session=test; Path=/; HttpOnly; SameSite=Strict' });
    if (req.url === '/api/auth/session') return send(res, 200, { authenticated: true });
    if (req.url === '/api/auth/comms-handoff?format=json') return send(res, 200, { url: `${aimsBase}/console/#handoff=test-handoff-token` });
    if (req.url === '/api/auth/comms-identity') return send(res, 200, { actor: 'owner', role: 'admin' });
    return send(res, 404, { error: 'not-found' });
  });

  const aims = await listen((req, res) => {
    if (req.url === '/readyz') {
      if (workerMode && req.headers.origin) return send(res, 403, { detail: 'CORS origin not allowed' });
      return send(res, 200, { ok: true, ready: true });
    }
    if (req.url === '/console/api/auth/handoff') {
      return send(res, 200, { authenticated: true, actor: 'owner', role: 'admin' }, { 'set-cookie': '__Host-aims_session=test; Path=/; HttpOnly; SameSite=Strict' });
    }
    if (req.url === '/console/api/health') return send(res, 200, { ok: true, service: 'comms-hub' });
    return send(res, 404, { error: 'not-found' });
  });
  aimsBase = aims.base;

  try {
    const result = await runSmoke({
      ECOSYSTEM_SMOKE_ALLOW_HTTP: 'true',
      ECOSYSTEM_SMOKE_TIMEOUT_MS: String(smokeTimeoutMs),
      ECOSYSTEM_SMOKE_PRODUCTION_MANAGER_TIMEOUT_MS: String(smokeTimeoutMs),
      ECOSYSTEM_SMOKE_RETRY_ATTEMPTS: '2',
      ECOSYSTEM_SMOKE_RETRY_DELAY_MS: '10',
      ECOSYSTEM_SMOKE_DEPLOYMENT_SETTLE_DELAY_MS: '100',
      AIMS_BASE_URL: aims.base,
      RAMS_BASE_URL: rams.base,
      HIVE_BASE_URL: hive.base,
      HIVE_UI_BASE_URL: hive.base,
      AIMS_UI_BASE_URL: aims.base,
      RMS_API_KEY: 'test-rams-token',
      HIVE_ADMIN_BEARER_TOKEN: hiveToken,
      HIVE_UI_ACCESS_KEY: workerMode ? '' : 'test-ui-key',
      KOYEB_GIT_SHA: deployedSha,
      PORT: new URL(mast.base).port,
      CRON_ADMIN_TOKEN: 'test-mast-token',
    }, workerMode ? ['--worker', 'a'.repeat(40), ...(skipProductionManager ? ['--skip-production-manager'] : [])] : ['--functional-probes']);
    result.productionManagerRequests = productionManagerRequests;
    result.mutationRequests = mutationRequests;
    result.scheduleRequests = scheduleRequests;
    return result;
  } finally {
    await Promise.all([rams.close(), hive.close(), aims.close(), mast.close()]);
  }
}

test('post-deployment smoke checks the private Worker heartbeat and wakes RAMS through HIVE', async () => {
  const result = await exerciseSmoke();
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok 2 - MAST Worker R2 heartbeat via HIVE/);
  assert.match(result.stdout, /ok 3 - RAMS ready through HIVE Koyeb lifecycle/);
  assert.match(result.stdout, /ecosystem smoke passed/);
});

test('smoke redacts an unrecognised accepted RAMS 409 response body', async () => {
  const result = await exerciseSmoke({
    ramsBusyResponses: 1,
    ramsConflictBody: { detail: 'opaque-conflict-sentinel-DO_NOT_LOG' },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /RAMS dry-run returned 409 with an unrecognized conflict response/);
  assert.doesNotMatch(result.stderr, /opaque-conflict-sentinel-DO_NOT_LOG/);
});

test('smoke reports HTTP status without echoing an error response body', async () => {
  const result = await exerciseSmoke({
    runtimeReadinessStatus: 503,
    runtimeReadinessBody: { detail: 'opaque-sentinel-value-DO_NOT_LOG' },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /GET request failed with HTTP 503/);
  assert.doesNotMatch(result.stderr, /opaque-sentinel-value-DO_NOT_LOG/);
});

test('smoke rejects Koyeb status when HIVE has no R2 heartbeat', async () => {
  const result = await exerciseSmoke({ heartbeatSource: 'koyeb_api' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /health was not read from its durable R2 heartbeat/);
});

test('smoke includes bounded durable heartbeat diagnostics when HIVE reports MAST unhealthy', async () => {
  const result = await exerciseSmoke({
    mastStatus: 'down',
    mastOperationalDetail: 'MAST worker heartbeat has stopped (31320 seconds old).',
    recentFailures: 8,
    recentJobs: [{ job: 'newsletter-ai-edge-sunday-send', group: 'newsletter', ok: false,
      finished_at: '2026-12-13T05:12:00Z', operation_status: 'failed' }],
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HIVE did not report a healthy MAST Worker/);
  assert.match(result.stderr, /"status":"down"/);
  assert.match(result.stderr, /"heartbeat_age_seconds":3/);
  assert.match(result.stderr, /"recent_failures":8/);
  assert.match(result.stderr, /"recent_failed_jobs":\[\{"job":"newsletter-ai-edge-sunday-send","group":"newsletter","finished_at":"2026-12-13T05:12:00Z","operation_status":"failed"\}\]/);
  assert.doesNotMatch(result.stderr, /test-hive-token/);
});

test('smoke rejects a stale Worker heartbeat', async () => {
  const result = await exerciseSmoke({ heartbeatAgeSeconds: 600 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /heartbeat is missing or stale/);
});

test('historical job failures are reported while live Worker and API checks continue', async () => {
  const result = await exerciseSmoke({ workerMode: true, recentFailures: 2, recentJobs: [
    { job: 'newsletter-ai-edge-sunday-send', group: 'newsletter', ok: false,
      finished_at: '2026-12-13T05:12:00Z', operation_status: 'failed' },
  ] });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /MAST recorded 2 failed job\(s\) in its recent history/);
  assert.match(result.stdout, /recent_failed_jobs.*newsletter-ai-edge-sunday-send/);
});


test('smoke retries a transient RAMS pipeline-busy conflict', async () => {
  const result = await exerciseSmoke({ ramsBusyResponses: 1 });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok 5 - RAMS remediation dry-run admitted/);
});

test('smoke rejects a failed RAMS wake ticket', async () => {
  const result = await exerciseSmoke({ wakeStatus: 'failed' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HIVE RAMS wake failed/);
});

test('Koyeb Worker runs the API checks with Koyeb-resident credentials and no UI key', async () => {
  const result = await exerciseSmoke({ workerMode: true });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok 10 - HIVE database read-only diagnostics/);
  assert.equal(result.mutationRequests, 0);
  assert.doesNotMatch(result.stdout, /ok 9 - HIVE-UI/);
  assert.match(result.stdout, /MAST Worker\/API smoke passed/);
});

test('Worker records the actual authenticated schedule override without private job payloads', async () => {
  const result = await exerciseSmoke({ workerMode: true, scheduleClock: '05:45' });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const receipt = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"event":"mast.acceptance_schedule.observed"')));
  assert.equal(receipt.source, 'authenticated_runtime_jobs');
  assert.equal(receipt.revision, 'a'.repeat(40));
  assert.equal(receipt.schedules.length, 9);
  assert.ok(receipt.schedules.every(job => job.schedule.time === '05:45'));
  assert.equal(result.scheduleRequests, 1);
  assert.equal(result.mutationRequests, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /private-body-sentinel|private-auth-name|private-target|test-mast-token/);
});

test('Worker cannot claim observed schedules after an unauthorised response', async () => {
  const result = await exerciseSmoke({ workerMode: true, jobsStatus: 401 });
  assert.equal(result.code, 1);
  assert.equal(result.scheduleRequests, 1);
  assert.doesNotMatch(result.stdout, /mast.acceptance_schedule.observed/);
  assert.doesNotMatch(result.stderr, /private-body-sentinel/);
});

test('Worker smoke rejects an instance with a different or missing deployment SHA', async () => {
  for (const deployedSha of ['b'.repeat(40), '']) {
    const result = await exerciseSmoke({ workerMode: true, deployedSha });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not running the expected MAST Git SHA/);
    assert.equal(result.stdout, '');
  }
});

test('Worker smoke fails closed when its HIVE credential is absent', async () => {
  const result = await exerciseSmoke({ workerMode: true, hiveToken: '' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HIVE_ADMIN_BEARER_TOKEN is required/);
});


test('smoke fails after one forced HIVE Production Manager refresh when state is not GREEN/ALLOW', async () => {
  const result = await exerciseSmoke({ productionState: 'DEGRADED', releaseDecision: 'HOLD' });
  assert.equal(result.code, 1);
  assert.equal(result.productionManagerRequests, 1);
  assert.match(result.stderr, /Production Manager did not certify GREEN\/ALLOW/);
});

test('smoke does not repeat a timed-out HIVE Production Manager refresh', async () => {
  const result = await exerciseSmoke({ productionManagerDelayMs: 500, smokeTimeoutMs: 100 });
  assert.equal(result.code, 1);
  assert.equal(result.productionManagerRequests, 1);
  assert.match(result.stderr, /Production Manager did not certify GREEN\/ALLOW/);
  assert.match(result.stderr, /TimeoutError|timed out|aborted due to timeout/i);
});

test('Production Manager failure reports bounded per-repository gate evidence without arbitrary payload fields', async () => {
  const result = await exerciseSmoke({
    productionState: 'DEGRADED',
    releaseDecision: 'HOLD',
    productionManagerBody: {
      state: 'DEGRADED',
      release_decision: 'HOLD',
      reason: 'One or more governed repositories need verification.',
      summary: { total: 8, green: 7, degraded: 1, blocked: 0 },
      secret: 'must-not-be-printed',
      repositories: [{
        repository_id: 'RAMS',
        state: 'DEGRADED',
        runtime_state: 'GREEN',
        health_status: 'healthy',
        readiness_status: 'ready',
        readiness: { status: 'ready', http_status: 200, detail: 'Probe returned a successful response.' },
        detail: 'Liveness probe returned HTTP 404.',

        gate_evidence: {
          reason: 'Required exact-SHA workflow evidence is incomplete.',
          required_workflows: {
            CI: { state: 'GREEN', status: 'success', run_id: 10 },
            'Security and repository quality': { state: 'DEGRADED', status: 'missing', run_id: null },
          },
          deployment: { state: 'GREEN', status: 'success', run_id: 11 },
        },
      }],
    },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /repository_id\":\"RAMS/);
  assert.match(result.stderr, /Security and repository quality/);
  assert.match(result.stderr, /\"status\":\"missing/);
  assert.match(result.stderr, /"detail":"Liveness probe returned HTTP 404/);
  assert.match(result.stderr, /"readiness":\{"status":"ready","http_status":200,"detail":"Probe returned a successful response\."\}/);
  assert.doesNotMatch(result.stderr, /must-not-be-printed/);
});

test('Production Manager diagnostics cap workflow evidence and report omissions', async () => {
  const workflows = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [
    `workflow-${index}`,
    { state: 'DEGRADED', status: 'missing', run_id: index + 1 },
  ]));
  const result = await exerciseSmoke({
    productionManagerBody: {
      state: 'DEGRADED',
      release_decision: 'HOLD',
      repositories: [{
        repository_id: 'RAMS',
        state: 'DEGRADED',
        gate_evidence: { required_workflows: workflows },
      }],
    },
  });
  assert.equal(result.code, 1);
  const match = result.stderr.match(/diagnostics=(\{[^\r\n]*\})/);
  assert.ok(match, result.stderr);
  const diagnostics = JSON.parse(match[1]);
  const repo = diagnostics.repositories[0];
  assert.equal(Object.keys(repo.required_workflows).length, 12);
  assert.equal(repo.omitted_workflow_count, 88);
  assert.ok(Object.hasOwn(repo.required_workflows, 'workflow-11'));
  assert.equal(Object.hasOwn(repo.required_workflows, 'workflow-12'), false);
});



test('deployment-phase Worker smoke can defer only the self-referential Production Manager check', async () => {
  const result = await exerciseSmoke({
    workerMode: true,
    skipProductionManager: true,
    productionState: 'DEGRADED',
    releaseDecision: 'HOLD',
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Production Manager check deferred until deployment workflow completes/);
  assert.doesNotMatch(result.stdout, /monthly model governance/);
});

test('retired model qualification no longer blocks operational smoke', async () => {
  const result = await exerciseSmoke({
    workerMode: true,
    skipProductionManager: true,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /monthly model governance/);
});


function pendingDeploymentBody() {
  return {
    state: 'DEGRADED', release_decision: 'HOLD',
    summary: { total: 2, green: 1, degraded: 1, blocked: 0 },
    repositories: [
      { repository_id: 'HIVE', state: 'GREEN' },
      { repository_id: 'HIVE-UI', state: 'DEGRADED', runtime_state: 'GREEN',
        health_status: 'healthy', readiness_status: 'ready',
        gate_evidence: { required_workflows: {}, deployment: { state: 'DEGRADED', status: 'pending', run_id: 123 } } },
    ],
  };
}

test('smoke retries a pending deployment and requires a subsequent GREEN/ALLOW result', async () => {
  const result = await exerciseSmoke({ productionManagerBodies: [pendingDeploymentBody(), { state: 'GREEN', release_decision: 'ALLOW' }] });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.productionManagerRequests, 2);
  assert.match(result.stdout, /bounded readiness refresh/);
});

test('smoke keeps HOLD when deployment verification never settles', async () => {
  const result = await exerciseSmoke({ productionManagerBody: pendingDeploymentBody() });
  assert.equal(result.code, 1);
  assert.equal(result.productionManagerRequests, 3);
  assert.match(result.stderr, /Production Manager did not certify GREEN\/ALLOW/);
});

test('smoke does not retry deployment pending alongside a failed required workflow', async () => {
  const body = pendingDeploymentBody();
  body.repositories[1].gate_evidence.required_workflows.ci = { state: 'BLOCKED' };
  const result = await exerciseSmoke({ productionManagerBody: body });
  assert.equal(result.code, 1);
  assert.equal(result.productionManagerRequests, 1);
});

function pendingCiBody() {
  const body = pendingDeploymentBody();
  body.repositories[1].gate_evidence = {
    required_workflows: {
      CI: { state: 'DEGRADED', status: 'pending', run_id: 456 },
      CodeQL: { state: 'GREEN', status: 'success', run_id: 457 },
    },
    deployment: { state: 'DEGRADED', status: 'missing' },
  };
  return body;
}

test('smoke retries pending required CI before deployment exists, then requires GREEN/ALLOW', async () => {
  const result = await exerciseSmoke({ workerMode: true,
    productionManagerBodies: [pendingCiBody(), pendingDeploymentBody(), { state: 'GREEN', release_decision: 'ALLOW' }] });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.productionManagerRequests, 3);
  assert.equal(result.mutationRequests, 0);
});

test('smoke exhausts its bounded refreshes when required CI stays pending', async () => {
  const result = await exerciseSmoke({ workerMode: true, productionManagerBody: pendingCiBody() });
  assert.equal(result.code, 1);
  assert.equal(result.productionManagerRequests, 3);
});

test('smoke fails closed for missing deployment without pending CI or unidentified pending CI', async () => {
  for (const ci of [{ state: 'GREEN', status: 'success', run_id: 456 },
    { state: 'DEGRADED', status: 'pending' },
    { state: 'DEGRADED', status: 'missing' },
    { state: 'BLOCKED', status: 'failure', run_id: 456 }]) {
    const body = pendingCiBody();
    body.repositories[1].gate_evidence.required_workflows.CI = ci;
    const result = await exerciseSmoke({ workerMode: true, productionManagerBody: body });
    assert.equal(result.code, 1);
    assert.equal(result.productionManagerRequests, 1);
  }
});
