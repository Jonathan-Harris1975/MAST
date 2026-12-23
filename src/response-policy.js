function valueAtPath(value, path = "") {
  return String(path || "").split(".").filter(Boolean).reduce((current, key) => current?.[key], value);
}

function describe(value) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

// AIMS reports on the previous closed UTC ISO week. Its daily housekeeping
// lease is keyed by the Europe/London business date, not the weekly report key.
function reflectionWindow(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - (date.getUTCDay() || 7) + 1));
  const thursday = new Date(monday.getTime() - 4 * 86400000);
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((thursday - yearStart) / 86400000 + 1) / 7);
  return {
    windowKey: `daily:${parts.year}-${parts.month}-${parts.day}`,
    weekKey: `${thursday.getUTCFullYear()}-W${String(week).padStart(2, "0")}`,
  };
}

function reflectionOutcome(payload, check, at) {
  const expected = reflectionWindow(at);
  const matches = Array.isArray(payload?.stages)
    ? payload.stages.filter((stage) => stage?.name === "weekly_intelligence_reflection") : [];
  const stage = matches[0];
  const sameDayReplay = payload?.skipped === true && payload?.reason === "window_complete";
  if (!expected || payload?.ok !== true || payload?.runType !== "daily" || payload?.permanent !== true
    || payload.windowKey !== expected.windowKey
    || (sameDayReplay ? (payload.dryRun !== undefined && payload.dryRun !== false)
      : (payload.skipped === true || payload.dryRun !== false))) {
    return { state: "invalid_housekeeping_window" };
  }
  if (matches.length !== 1 || stage?.ok !== true || stage.dryRun === true) {
    return { state: "invalid_reflection_stage" };
  }
  if (stage.generated === false && stage.reason === "ledger_disabled"
    && stage.weekKey == null && stage.reportId == null) {
    return { state: check.requireReport === true ? "report_required_ledger_disabled" : "ledger_disabled" };
  }
  if (stage.reason != null || (stage.generated !== true && !(stage.generated === false && stage.reused === true))) {
    return { state: "report_not_confirmed" };
  }
  if (stage.weekKey !== expected.weekKey) return { state: "incorrect_week", expectedWeekKey: expected.weekKey };
  if (typeof stage.reportId !== "string" || !/^rfl_[0-9a-hjkmnp-tv-z]{26}$/.test(stage.reportId)) {
    return { state: "missing_report_receipt" };
  }
  return { state: sameDayReplay || stage.reused === true ? "reused" : "generated", weekKey: stage.weekKey, reportId: stage.reportId };
}

export function evaluateResponsePolicy(policy, responseText, { at = new Date() } = {}) {
  if (!policy?.checks?.length) return { ok: true, checked: false, failures: [] };

  let payload;
  try {
    payload = JSON.parse(responseText);
  } catch {
    return {
      ok: false,
      checked: true,
      failures: [{ type: "invalid-json", message: "Response policy expected JSON but the response body was not valid JSON." }],
    };
  }

  const failures = [];
  const observations = [];
  for (const check of policy.checks) {
    if (check?.type === "weeklyIntelligenceReflection") {
      const outcome = reflectionOutcome(payload, check, at);
      observations.push({ type: check.type, ...outcome });
      if (!["generated", "reused", "ledger_disabled"].includes(outcome.state)) {
        failures.push({
          type: check.type,
          actual: outcome.state,
          message: `${check.message || "Reflection outcome not verified."} (${outcome.state})`,
        });
      }
      continue;
    }

    if (check?.type === "websiteDiscoveryRecurring") {
      const slotDate = new Date(at).toISOString().slice(0, 10);
      if (payload?.ok !== true || payload?.provider !== check.provider || payload?.slotDate !== slotDate
        || !["retained", "no_work", "duplicate"].includes(payload?.status)) {
        failures.push({ type: check.type, message: "AIMS did not confirm the exact Website Discovery slot." });
      } else {
        observations.push({ type: check.type, provider: check.provider, slotDate, status: payload.status });
      }
      continue;
    }

    if (check?.type === "optionalEditorialNoWork") {
      const outcome = valueAtPath(payload, check.path);
      const completed = outcome?.ok === true;
      const noWork = outcome?.ok === false
        && outcome?.skipped === true
        && outcome?.confirmed === false
        && outcome?.lane === check.lane
        && outcome?.outcome === check.outcome
        && outcome?.scheduledCount === 0
        && Array.isArray(outcome?.researchAttempts)
        && outcome.researchAttempts.length > 0
        && Array.isArray(outcome?.posts)
        && outcome.posts.length === 0
        && (check.reasons || []).includes(outcome?.reason);
      if (!completed && !noWork) failures.push({
        type: check.type,
        path: check.path,
        actual: outcome,
        message: check.message || "Optional editorial job did not complete or record an allowed no-work decision.",
      });
      else observations.push({ type: check.type, outcome: noWork ? "editorial-no-work" : "completed" });
      continue;
    }

    if (check?.type === "equals") {
      const actual = valueAtPath(payload, check.path);
      if (actual !== check.value) failures.push({
        type: check.type,
        path: check.path,
        expected: check.value,
        actual,
        message: check.message || `${check.path} expected ${describe(check.value)} but received ${describe(actual)}.`,
      });
      continue;
    }

    if (check?.type === "oneOf") {
      const actual = valueAtPath(payload, check.path);
      const values = Array.isArray(check.values) ? check.values : [];
      if (!values.includes(actual)) failures.push({
        type: check.type,
        path: check.path,
        expected: values,
        actual,
        message: check.message || `${check.path} did not match an allowed value.`,
      });
      continue;
    }

    if (check?.type === "arrayEveryEquals") {
      const values = valueAtPath(payload, check.path);
      const array = Array.isArray(values) ? values : null;
      const failed = !array || array.some((item) => item?.[check.key] !== check.value);
      if (failed) failures.push({
        type: check.type,
        path: check.path,
        key: check.key,
        expected: check.value,
        actual: array ? array.map((item) => item?.[check.key]) : values,
        message: check.message || `${check.path} contains an item whose ${check.key} does not match the expected value.`,
      });
      continue;
    }

    if (check?.type === "arrayEveryHasIdentifier") {
      const values = valueAtPath(payload, check.path);
      const keys = Array.isArray(check.keys) ? check.keys : [];
      const hasIdentifier = (value) => (typeof value === "string" && value.trim().length > 0)
        || (Number.isSafeInteger(value) && value > 0);
      const identifiersPresent = Array.isArray(values) && values.length > 0 && keys.length > 0
        && values.every((item) => keys.some((key) => hasIdentifier(item?.[key])));
      const noDuplicates = !check.unique || (identifiersPresent && keys.every((key) => {
        const ids = values.map((item) => item[key]).filter(hasIdentifier).map((value) => String(value).trim());
        return new Set(ids).size === ids.length;
      }));
      if (!identifiersPresent || !noDuplicates) failures.push({
        type: check.type,
        path: check.path,
        keys,
        message: check.message || `${check.path} contains an item without a required identifier.`,
      });
      continue;
    }

    if (check?.type === "fieldsEqual") {
      const left = valueAtPath(payload, check.leftPath);
      const right = valueAtPath(payload, check.rightPath);
      if (left !== right) failures.push({
        type: check.type,
        leftPath: check.leftPath,
        rightPath: check.rightPath,
        left,
        right,
        message: check.message || `${check.leftPath} (${describe(left)}) did not equal ${check.rightPath} (${describe(right)}).`,
      });
      continue;
    }

    if (check?.type === "arrayKeySetEquals") {
      const values = valueAtPath(payload, check.path);
      const array = Array.isArray(values) ? values : null;
      const expected = Array.isArray(check.values) ? [...check.values].sort() : [];
      const actual = array ? array.map((item) => item?.[check.key]).sort() : values;
      const matches = Array.isArray(actual)
        && actual.length === expected.length
        && actual.every((value, index) => value === expected[index]);
      if (!matches) failures.push({
        type: check.type,
        path: check.path,
        key: check.key,
        expected,
        actual,
        message: check.message || `${check.path} did not contain the exact expected ${check.key} set.`,
      });
      continue;
    }

    failures.push({
      type: "unsupported-check",
      message: `Unsupported response policy check type: ${check?.type || "<missing>"}.`,
    });
  }

  return { ok: failures.length === 0, checked: true, failures, ...(observations.length ? { observations } : {}) };
}
