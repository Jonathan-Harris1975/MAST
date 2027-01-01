import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { aimsBaseUrl, aimsUrl } from "../src/service-origins.js";

const HISTORICAL_AIMS_ORIGIN = "https://zeroth-kara-jonathanharris-3296ed37.koyeb.app";

function restoreEnv(name, previous) {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

test("AIMS origin helper normalises trailing slashes and rejects non-origin values", () => {
  const previous = process.env.AIMS_BASE_URL;
  try {
    process.env.AIMS_BASE_URL = "https://replacement.example///";
    assert.equal(aimsBaseUrl(), "https://replacement.example");
    assert.equal(aimsUrl("/rss/rewrite"), "https://replacement.example/rss/rewrite");

    for (const invalid of [
      "ftp://replacement.example",
      "https://user:pass@replacement.example",
      "https://replacement.example/base",
      "https://replacement.example?tenant=one",
      "https://replacement.example#fragment",
    ]) {
      process.env.AIMS_BASE_URL = invalid;
      assert.throws(() => aimsBaseUrl(), /AIMS_BASE_URL/);
    }

    process.env.AIMS_BASE_URL = "https://replacement.example";
    assert.throws(() => aimsUrl("//other.example/path"), /root-relative/);
    assert.throws(() => aimsUrl("https://other.example/path"), /root-relative/);
  } finally {
    restoreEnv("AIMS_BASE_URL", previous);
  }
});

test("every AIMS job follows AIMS_BASE_URL when job definitions are constructed", async () => {
  const previous = process.env.AIMS_BASE_URL;
  try {
    process.env.AIMS_BASE_URL = "https://replacement.example///";
    const { jobs } = await import("../src/jobs.js?aims-base-url-contract");
    const aimsJobs = jobs.filter((job) => job.serviceOrigin === "aims");

    assert.ok(aimsJobs.length > 20, "expected all AIMS job families to be marked with the canonical origin");
    assert.ok(aimsJobs.some((job) => job.id === "rss-rewrite" && job.method === "POST"));
    assert.ok(aimsJobs.some((job) => job.id === "outreach-weekday-am" && job.method === "POST"));
    assert.ok(aimsJobs.some((job) => job.id === "suite-health-ping" && job.method === "GET"));
    assert.ok(aimsJobs.some((job) => job.id === "website-audit-pipeline" && job.method === "POST"));
    assert.ok(aimsJobs.some((job) => job.id.startsWith("pretrigger-") && job.method === "GET"));

    for (const job of aimsJobs) {
      assert.equal(new URL(job.url).origin, "https://replacement.example", `${job.id} url origin`);
      assert.equal(new URL(job.targetUrl).origin, "https://replacement.example", `${job.id} target origin`);
      assert.equal("urlEnv" in job, false, `${job.id} should not carry a per-job URL override`);
      assert.equal(job.url.includes(HISTORICAL_AIMS_ORIGIN), false, `${job.id} must not use historical origin`);
    }

    for (const job of jobs.filter((item) => item.authEnv === "AIMS_API_KEY")) {
      assert.equal(job.serviceOrigin, "aims", `${job.id} AIMS-authenticated job must use the canonical origin`);
    }
  } finally {
    restoreEnv("AIMS_BASE_URL", previous);
  }
});

test("historical AIMS origin is confined to the canonical default declaration", async () => {
  const executableFiles = [
    "../src/jobs.js",
    "../src/scheduler.js",
    "../scripts/ecosystemSmoke.js",
  ];

  for (const relativePath of executableFiles) {
    const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
    assert.equal(source.includes(HISTORICAL_AIMS_ORIGIN), false, `${relativePath} must not embed the historical origin`);
  }

  const originSource = await readFile(new URL("../src/service-origins.js", import.meta.url), "utf8");
  assert.equal(originSource.split(HISTORICAL_AIMS_ORIGIN).length - 1, 1);
});

test("private AIMS selection is fail-closed; purge and managed probes retain exact contract", async () => {
  const { assertProductionSecurityConfig } = await import("../src/security.js");
  const { acceptanceAimsOrigin } = await import("../scripts/monthlyAuditAcceptance.js");
  const origin = "http://aims.fixture-app.internal:3000";
  const prior = Object.fromEntries(["AIMS_BASE_URL", "AIMS_PRIVATE_MESH"].map(k => [k, process.env[k]]));
  const stateStatus = { ready: true, durable: true, backend: "r2" };
  assert.equal(aimsBaseUrl({ AIMS_PRIVATE_MESH: "true", AIMS_BASE_URL: origin }), origin);
  for (const value of [undefined, "https://public.example", "http://aims.fixture-app.internal.evil:3000", "http://aims.fixture-app.internal:8000", "http://other.fixture-app.internal:3000", "http://aims.fixture-app.internal:3000/path", "http://user@aims.fixture-app.internal:3000"]) {
    const env = { AIMS_PRIVATE_MESH: "true", AIMS_BASE_URL: value };
    assert.throws(() => aimsBaseUrl(env), /AIMS/);
    assert.throws(() => acceptanceAimsOrigin(env), /AIMS/);
  }
  assert.equal(acceptanceAimsOrigin({ AIMS_PRIVATE_MESH: "true", AIMS_BASE_URL: origin }), origin);
  assert.doesNotThrow(() => assertProductionSecurityConfig({ appEnv: "production", stateStatus, aimsOrigin: "http://aims.zeroth-kara.internal:3000", aimsPrivateMesh: true }));
  assert.throws(() => assertProductionSecurityConfig({ appEnv: "production", stateStatus, aimsOrigin: origin, aimsPrivateMesh: true }), /private origin/);
  assert.throws(() => assertProductionSecurityConfig({ appEnv: "production", stateStatus, aimsOrigin: origin }), /HTTPS/);
  assert.throws(() => assertProductionSecurityConfig({ appEnv: "production", stateStatus, aimsOrigin: "http://external.example", aimsPrivateMesh: true }), /private origin/);
  try {
    process.env.AIMS_BASE_URL = origin;
    process.env.AIMS_PRIVATE_MESH = "true";
    const { jobs } = await import("../src/jobs.js?private-aims-contract");
    const aimsJobs = jobs.filter(job => job.serviceOrigin === "aims");
    assert.ok(aimsJobs.length > 20);
    assert.ok(aimsJobs.every(job => new URL(job.url).origin === origin && new URL(job.targetUrl).origin === origin));
    const purge = aimsJobs.find(job => job.id === "cloudflare-daily-purge");
    assert.equal(purge.method, "POST");
    assert.equal(purge.url, origin + "/cloudflare/purge");
    assert.deepEqual(purge.body, { purge_everything: true });
    assert.equal(purge.authEnv, "AIMS_API_KEY");
    assert.deepEqual(purge.schedule.days, ["monday","tuesday","wednesday","thursday","friday"]);
    assert.equal(purge.schedule.time, "02:00");
    assert.deepEqual(purge.responsePolicy.checks.map(check => [check.path, check.value]), [["ok",true],["mode","purge_everything"]]);
  } finally {
    for (const [k,v] of Object.entries(prior)) restoreEnv(k,v);
  }
});


test("production AIMS scheduler and standalone audit acceptance pin exact canonical private origin", async () => {
  const { acceptanceAimsOrigin } = await import("../scripts/monthlyAuditAcceptance.js");
  const exact = "http://aims.zeroth-kara.internal:3000";
  for (const select of [aimsBaseUrl, acceptanceAimsOrigin]) {
    assert.equal(select({ NODE_ENV: "production", AIMS_PRIVATE_MESH: "true", AIMS_BASE_URL: exact }), exact);
    for (const env of [{}, { AIMS_PRIVATE_MESH: "true", AIMS_BASE_URL: "http://aims.alt.internal:3000" }, { AIMS_PRIVATE_MESH: "false", AIMS_BASE_URL: "https://other.example" }]) {
      assert.throws(() => select({ NODE_ENV: "production", ...env }), /AIMS/);
    }
    assert.equal(select({ NODE_ENV: "production", AIMS_PRIVATE_MESH: "false", AIMS_BASE_URL: HISTORICAL_AIMS_ORIGIN }), HISTORICAL_AIMS_ORIGIN);
  }
});
