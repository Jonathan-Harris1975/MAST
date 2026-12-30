// Independent, default-off operational-event delivery. No production work or
// HIVE wake is performed. Persist the original projected envelope before POST.
const ENDPOINT = "https://sage.jonathan-harris.online/v1/ops/events";
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;
const EVENT_ID = /^[A-Za-z0-9._:/+=-]{1,160}$/;
const CODE = /^[A-Za-z0-9._:/+=-]{1,160}$/;
const TYPES = new Set(["scheduled_job_failure", "scheduler_configuration_invalid", "monthly_audit_recovery_unverified", "publishing_slot_failure"]);
const MAX_ROWS = 100;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_AGE_MS = 15 * 60_000;
const retryDelay = attempts => 60_000 * attempts;
const code = value => typeof value === "string" && CODE.test(value) ? value : null;
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const iso = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export const sageOpsEventsEnabled = (env = process.env) => env.OPS_EVENT_MAST_SAGE_ENABLED === "true";

// Do not transport arbitrary failure messages, nested response objects, URLs,
// credentials, or provider payloads. The primary result stays in MAST custody.
export function projectOperationalEvent(event, { now = Date.now(), environment = "production" } = {}) {
  if (!event || !EVENT_ID.test(event.event_id || "") || !TYPES.has(event.event_type)) return null;
  const { event_type: type, event_id: id } = event;
  const service = event.service || "MAST";
  if (service !== (type === "publishing_slot_failure" ? "AIMS" : "MAST")) return null;
  const d = event.details || {};
  let detail, title;
  if (type === "publishing_slot_failure") {
    if (!/^\d{4}-\d{2}-\d{2}:friday-pm$/.test(d.operation_id || "") || d.task !== "podcast" ||
      d.reason !== "PODCAST_TRANSCRIPT_QA_EXHAUSTED" || d.session_id !== `TT-${d.operation_id.slice(0,10)}` ||
      !/^[a-f0-9]{40}$/.test(event.release_id || "")) return null;
    detail = { operation_id: d.operation_id, session_id: d.session_id, task: d.task, reason: d.reason };
    title = "Podcast pre-publication QA exhausted";
  } else if (type === "scheduled_job_failure") {
    detail = { job: code(d.job), group: code(d.group), runKey: code(d.runKey), failureStreak: integer(d.failureStreak),
      reviewThreshold: integer(d.reviewThreshold), inReviewQueue: d.inReviewQueue === true, status: integer(d.status) };
    title = "MAST scheduled job failed";
  } else if (type === "monthly_audit_recovery_unverified") {
    detail = { auditKind: code(d.auditKind), month: code(d.month), lastSlot: code(d.lastSlot) };
    title = "Monthly audit completion remains unverified";
  } else {
    detail = { errorCount: Array.isArray(d.errors) ? d.errors.length : 0 };
    title = "MAST scheduler configuration is invalid";
  }
  const safeEnvironment = ["production", "development", "test", "staging"].includes(environment) ? environment : "production";
  return { event_id: id, source: "mast_runtime", service, environment: safeEnvironment,
    severity: event.severity === "critical" ? "critical" : "warning", event_type: type,
    title, summary: title, status: type === "monthly_audit_recovery_unverified" ? "open" : "failed",
    release_id: /^[a-f0-9]{40}$/.test(event.release_id || "") ? event.release_id : null,
    occurred_at: iso(event.occurred_at) || new Date(now).toISOString(), details: detail };
}

export async function postSageOperationalEvent(payload, { env = process.env, fetcher = fetch } = {}) {
  const token = String(env.OPS_EVENT_MAST_TOKEN || "").trim();
  if (!TOKEN.test(token)) return { ok: false, retry: false, reason: "not-configured" };
  const raw = Number(env.OPS_ALERT_TIMEOUT_MS || 8000);
  const timeout = Number.isFinite(raw) ? Math.max(1000, Math.min(8000, raw)) : 8000;
  try {
    const response = await fetcher(ENDPOINT, { method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(timeout) });
    const status = response.status;
    if (status !== 202) return { ok: false, status, retry: status === 408 || status === 429 || status >= 500, reason: "receipt-not-accepted" };
    let receipt;
    try { receipt = await response.json(); } catch { return { ok: false, status, retry: true, reason: "receipt-unverified" }; }
    return receipt?.ok === true && receipt.accepted === true && receipt.persisted === true && receipt.event?.event_id === payload.event_id
      ? { ok: true, status } : { ok: false, status, retry: true, reason: "receipt-unverified" };
  } catch { return { ok: false, retry: true, reason: "transport-unverified" }; }
}

export function createOpsEventCustody({ getRows, setRows, save, post = postSageOperationalEvent, now = Date.now }) {
  let queue = Promise.resolve();
  const serialize = fn => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const replace = row => setRows(getRows().map(item => item.payload.event_id === row.payload.event_id ? row : item));
  async function attempt(row) {
    if (row.outcome === "delivered") return { ok: true, status: row.status, deduplicated: true };
    if (row.outcome === "held") return { ok: false, reason: "delivery-held" };
    if (row.attempts >= MAX_ATTEMPTS || !Number.isFinite(row.createdAt) || now() - row.createdAt > MAX_RETRY_AGE_MS) {
      replace({ ...row, outcome: "held", reason: "delivery-window-expired" });
      try { await save(); } catch { return { ok: false, reason: "receipt-custody-unverified" }; }
      return { ok: false, reason: "delivery-held" };
    }
    if (row.nextAttemptAt > now()) return { ok: false, reason: "retry-pending" };
    const reserved = { ...row, attempts: row.attempts + 1, outcome: "pending", nextAttemptAt: now() + retryDelay(row.attempts + 1) };
    replace(reserved);
    try { await save(); } catch { return { ok: false, reason: "reservation-unverified" }; }
    let delivery;
    try { delivery = await post(reserved.payload); } catch { delivery = { ok: false, retry: true, reason: "transport-unverified" }; }
    const terminal = { ...reserved, status: integer(delivery?.status), outcome: delivery?.ok === true ? "delivered" :
      delivery?.retry === true && reserved.attempts < MAX_ATTEMPTS ? "pending" : "held", reason: code(delivery?.reason) };
    replace(terminal);
    try { await save(); } catch { return { ok: false, reason: "receipt-custody-unverified" }; }
    return { ok: terminal.outcome === "delivered", status: terminal.status, reason: terminal.reason || terminal.outcome };
  }
  return {
    send(event, environment) { return serialize(async () => {
      const payload = projectOperationalEvent(event, { now: now(), environment });
      if (!payload) return { ok: false, reason: "invalid-event" };
      let rows = getRows();
      const existing = rows.find(row => row.payload.event_id === payload.event_id);
      // Same event identity always uses the retained exact envelope (including
      // occurrence time), never a regenerated body following uncertainty.
      if (existing) return attempt(existing);
      if (rows.length >= MAX_ROWS) {
        const removable = rows.findIndex(row => row.outcome === "delivered");
        if (removable < 0) return { ok: false, reason: "custody-capacity-held" };
        rows = rows.filter((_, index) => index !== removable);
      }
      const row = { payload, attempts: 0, outcome: "pending", createdAt: now(), nextAttemptAt: now(), status: null, reason: null };
      setRows([...rows, row]);
      return attempt(row);
    }); },
    retryOne() { return serialize(async () => {
      const row = getRows().find(row => row.outcome === "pending" && row.nextAttemptAt <= now());
      return row ? attempt(row) : { ok: true, skipped: true };
    }); },
  };
}
