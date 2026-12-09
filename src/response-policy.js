function valueAtPath(value, path = "") {
  return String(path || "").split(".").filter(Boolean).reduce((current, key) => current?.[key], value);
}

function describe(value) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function evaluateResponsePolicy(policy, responseText) {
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
  for (const check of policy.checks) {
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
        || (Number.isSafeInteger(value) && value >= 0);
      const identifiersPresent = Array.isArray(values) && values.length > 0 && keys.length > 0
        && values.every((item) => keys.some((key) => hasIdentifier(item?.[key])));
      const noDuplicates = !check.unique || (identifiersPresent && keys.every((key) => {
        const ids = values.map((item) => item[key]).filter(hasIdentifier).map((value) => String(value).trim()); // coerce to canonical string representation (numbers become strings; no case normalization)
        return new Set(ids).size === ids.length;
      }));
      if (!identifiersPresent || !noDuplicates) failures.push({
        type: check.type,
        path: check.path,
        keys,
        message: check.message || (check.unique ? `${check.path} contains an item with a missing or duplicate identifier.` : `${check.path} contains an item without a required identifier.`),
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

  return { ok: failures.length === 0, checked: true, failures };
}
