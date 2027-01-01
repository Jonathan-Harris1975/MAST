export const DEFAULT_AIMS_BASE_URL = "https://zeroth-kara-jonathanharris-3296ed37.koyeb.app";
export const PRIVATE_AIMS_ORIGIN = "http://aims.zeroth-kara.internal:3000";

function configuredOrigin(envName, fallback, env = process.env) {
  const raw = String(env[envName] || fallback || "").trim();
  if (!raw) throw new Error(`${envName} is required.`);

  const normalised = raw.replace(/\/+$/, "");
  let url;
  try {
    url = new URL(normalised);
  } catch {
    throw new Error(`${envName} must be an absolute HTTP(S) service origin.`);
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${envName} must use http or https.`);
  }
  if (url.username || url.password) {
    throw new Error(`${envName} must not contain embedded credentials.`);
  }
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error(`${envName} must be a service origin without a path, query or fragment.`);
  }

  return url.origin;
}

// Permit cleartext HTTP only within the explicitly selected encrypted Koyeb
// native service mesh and only at the provisioned AIMS service port.
export function isAimsPrivateMeshOrigin(origin) {
  return /^http:\/\/aims\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.internal:3000$/.test(origin);
}

export function aimsBaseUrl(env = process.env) {
  const origin = configuredOrigin("AIMS_BASE_URL", DEFAULT_AIMS_BASE_URL, env);
  const production = ["production", "prod"].includes(String(env.APP_ENV || env.NODE_ENV || "").trim().toLowerCase());
  if (production && env.AIMS_PRIVATE_MESH === "true" && (!env.AIMS_BASE_URL || origin !== PRIVATE_AIMS_ORIGIN)) {
    throw new Error("Production AIMS_PRIVATE_MESH requires the exact provisioned AIMS private origin");
  }
  if (production && env.AIMS_PRIVATE_MESH !== "true" && (env.AIMS_PRIVATE_MESH !== "false" || !env.AIMS_BASE_URL || origin !== DEFAULT_AIMS_BASE_URL)) {
    throw new Error("Production AIMS requires explicit private selection or exact authorised rollback");
  }
  if (env.AIMS_PRIVATE_MESH === "true") {
    if (!env.AIMS_BASE_URL || !isAimsPrivateMeshOrigin(origin)) {
      throw new Error("AIMS_PRIVATE_MESH requires the provisioned AIMS internal service on port 3000");
    }
    if (String(env.AIMS_BASE_URL).trim().replace(/\/+$/, "") !== origin) {
      throw new Error("AIMS_PRIVATE_MESH requires a canonical internal origin");
    }
  }
  return origin;
}

export function aimsUrl(targetPath) {
  const path = String(targetPath || "").trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    throw new Error("AIMS target paths must be root-relative paths on the configured AIMS origin.");
  }

  const origin = aimsBaseUrl();
  const url = new URL(path, `${origin}/`);
  if (url.origin !== origin) {
    throw new Error("AIMS target path resolved outside the configured AIMS origin.");
  }
  return url.toString();
}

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

// HIVE is an operator workstation, not an external dependency for MAST.
// When selected, pin its provisioned Koyeb service identity; other HTTP
// origins and the historical public endpoint are never fallback routes.
export const DEFAULT_HIVE_BASE_URL = "https://liable-loreen-jonathanharris-57884580.koyeb.app";
export const PRIVATE_HIVE_ORIGIN = "http://hive.liable-loreen.internal:8000";
export const PRIVATE_HIVE_REPLACEMENT_ORIGIN = "http://hive-private.liable-loreen.internal:8000";
const hiveServiceIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function isProvisionedHivePrivateOrigin(origin) {
  return origin === PRIVATE_HIVE_ORIGIN || origin === PRIVATE_HIVE_REPLACEMENT_ORIGIN;
}

export function hiveBaseUrl(env = process.env) {
  const raw = String(env.HIVE_BASE_URL || DEFAULT_HIVE_BASE_URL).trim().replace(/\/+$/, "");
  const selection = env.HIVE_PRIVATE_ROUTE || "original";
  if (!["original", "replacement"].includes(selection))
    throw Error("HIVE private route selection is invalid");
  // The fixed alternate is available only by explicit selection with the
  // matching provisioned service identity and guarded custody. Never let a
  // hostname change alone select a different provider or an Internet origin.
  if (selection === "replacement" && (env.HIVE_PRIVATE_MESH !== "true" ||
      env.HIVE_GUARDED_WAKE_ENABLED !== "true" || env.HIVE_POWER_CUSTODY_ENABLED !== "true" ||
      !hiveServiceIdPattern.test(env.HIVE_PRIVATE_REPLACEMENT_SERVICE_ID || "") ||
      env.HIVE_PRIVATE_REPLACEMENT_SERVICE_ID !== env.KOYEB_SERVICE_ID_HIVE))
    throw Error("HIVE private replacement identity is unverified");
  if (env.HIVE_PRIVATE_MESH === "true") {
    const selectedOrigin = selection === "replacement" ? PRIVATE_HIVE_REPLACEMENT_ORIGIN : PRIVATE_HIVE_ORIGIN;
    if (!env.HIVE_BASE_URL || raw !== selectedOrigin)
      throw Error("HIVE_PRIVATE_MESH requires the exact provisioned HIVE internal origin");
    return raw;
  }
  if (isProvisionedHivePrivateOrigin(raw)) throw Error("HIVE private origin is not selected");
  return configuredOrigin("HIVE_BASE_URL", DEFAULT_HIVE_BASE_URL, env);
}

export function hiveUrl(path, env = process.env) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\#]/.test(path))
    throw Error("HIVE target path must be root-relative");
  const origin = hiveBaseUrl(env), target = new URL(path, origin);
  if (target.origin !== origin) throw Error("HIVE target must remain on its configured origin");
  return target.toString();
}

export function hiveHealthUrl(env = process.env) {
  const override = String(env.HIVE_HEALTH_URL || "").trim();
  if (env.HIVE_PRIVATE_MESH !== "true") return override || DEFAULT_HIVE_BASE_URL + "/livez";
  const target = hiveUrl("/livez", env);
  if (override && override !== target) throw Error("HIVE_HEALTH_URL conflicts with HIVE_PRIVATE_MESH");
  return target;
}

export function hiveOpsAlertUrl(env = process.env) {
  const override = String(env.OPS_ALERT_WEBHOOK_URL || "").trim();
  if (env.HIVE_PRIVATE_MESH !== "true") return override;
  const target = hiveUrl("/v1/ops/events", env);
  if (override !== target) throw Error("OPS_ALERT_WEBHOOK_URL conflicts with HIVE_PRIVATE_MESH");
  return target;
}
