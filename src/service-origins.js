export const DEFAULT_AIMS_BASE_URL = "https://zeroth-kara-jonathanharris-3296ed37.koyeb.app";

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
