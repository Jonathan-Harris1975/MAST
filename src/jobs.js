import { aimsUrl } from "./service-origins.js";

export const SERVICE_NAME = "MAST";
export const LOCAL_TIME_ZONE = "Europe/London";
export const USER_AGENT = "Jonathan-Harris-MAST/1.2.3 (+https://jonathan-harris.online)";

const EVERY_DAY = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const WEEKDAYS_MON_TO_FRI = ["monday", "tuesday", "wednesday", "thursday", "friday"];
// Keep these opening times aligned with AIMS services/ops/contentRecoverySchedule.js.
const CONTENT_AM_RECOVERY_SLOTS = [["06:30", "afternoon", 75], ["08:25", "evening", 45]];
const PODCAST_FRIDAY_RECOVERY_SLOTS = [["10:30", "evening", 45], ["13:00", "late", 35]];
const OUTREACH_DAYS = ["monday", "wednesday", "friday"];
const AM_OPERATION_TIME = String(process.env.MAST_AM_OPERATION_TIME || "04:00");
const AM_OPERATION_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_AM_OPERATION_CATCH_UP_MINUTES || 180));
const FRIDAY_PM_OPERATION_TIME = String(process.env.MAST_PODCAST_OPERATION_TIME || "07:00");
const FRIDAY_PM_OPERATION_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_FRIDAY_PM_OPERATION_CATCH_UP_MINUTES || 180));
/**
 * Existing Koyeb workers may retain the original Friday audit env values.
 * Migrate only those known legacy defaults, otherwise an older deployment
 * setting would silently defeat the new podcast/audit deconfliction.
 * Explicit non-legacy operator overrides remain supported.
 */
export function collisionSafeAuditClock(value, previous, revised) {
  const actual = String(value ?? "").trim();
  return !actual || actual === previous ? revised : actual;
}
const WEBSITE_AUDIT_WAKE_TIME = collisionSafeAuditClock(process.env.MAST_WEBSITE_AUDIT_WAKE_TIME, "11:30", "19:00");
const WEBSITE_AUDIT_RUN_TIME = collisionSafeAuditClock(process.env.MAST_WEBSITE_AUDIT_RUN_TIME, "12:00", "19:30");
const WEBSITE_AUDIT_WAKE_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_WEBSITE_AUDIT_WAKE_CATCH_UP_MINUTES || 120));
const WEBSITE_AUDIT_RUN_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_WEBSITE_AUDIT_RUN_CATCH_UP_MINUTES || 180));
const AIMS_AUDIT_WAKE_TIME = collisionSafeAuditClock(process.env.MAST_AIMS_AUDIT_WAKE_TIME, "17:45", "19:00");
const AIMS_AUDIT_RUN_TIME = collisionSafeAuditClock(process.env.MAST_AIMS_AUDIT_RUN_TIME, "18:00", "19:30");
const AIMS_AUDIT_WAKE_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_AIMS_AUDIT_WAKE_CATCH_UP_MINUTES || 120));
const AIMS_AUDIT_RUN_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_AIMS_AUDIT_RUN_CATCH_UP_MINUTES || 180));
const HIVE_DAILY_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_HIVE_DAILY_CATCH_UP_MINUTES || 180));
const HIVE_WEEKLY_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_HIVE_WEEKLY_CATCH_UP_MINUTES || 360));
const HIVE_MONTHLY_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_HIVE_MONTHLY_CATCH_UP_MINUTES || 1020));
const CLOUDFLARE_PURGE_TIME = String(process.env.MAST_CLOUDFLARE_PURGE_TIME || "02:00");
const CLOUDFLARE_PURGE_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_CLOUDFLARE_PURGE_CATCH_UP_MINUTES || 120));
const COMMS_HOUSEKEEPING_TIME = String(process.env.MAST_COMMS_HOUSEKEEPING_TIME || "04:00");
const COMMS_HOUSEKEEPING_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_COMMS_HOUSEKEEPING_CATCH_UP_MINUTES || 1200));
const COMMS_QUARANTINE_REVIEW_TIME = String(process.env.MAST_COMMS_QUARANTINE_REVIEW_TIME || "08:00");
const COMMS_QUARANTINE_REVIEW_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_COMMS_QUARANTINE_REVIEW_CATCH_UP_MINUTES || 720));
const COMMS_QUARANTINE_TIDY_TIME = String(process.env.MAST_COMMS_QUARANTINE_TIDY_TIME || "08:00");
const COMMS_QUARANTINE_TIDY_CATCH_UP_MINUTES = Math.max(0, Number(process.env.MAST_COMMS_QUARANTINE_TIDY_CATCH_UP_MINUTES || 720));
export const HIVE_GOVERNED_REPOSITORIES = Object.freeze([
  "HIVE",
  "HIVE-UI",
  "AIMS",
  "AIMS-UI",
  "RAMS",
  "MAST",
  "IRS",
  "Website",
]);

function endpoint(envName, fallbackUrl) {
  const configured = envName ? process.env[envName] : undefined;
  return configured && configured.trim() ? configured.trim() : fallbackUrl;
}

// Koyeb's REST API exposes POST /v1/services/{id}/pause and /v1/services/{id}/resume.
// Service IDs are environment-specific (not secret, but not portable across accounts),
// so they are read from env at startup rather than hardcoded.
// If a service id env var isn't set yet, the job still gets built (so job counts/tests stay
// stable) but points at a deliberately-broken URL that fails loudly in the run log instead
// of silently doing nothing.
export function koyebServiceUrl(serviceIdEnvName, action) {
  const serviceId = String(process.env[serviceIdEnvName] || "").trim();
  if (!serviceId) {
    return `https://app.koyeb.com/v1/services/UNSET-${serviceIdEnvName}/${action}`;
  }
  return `https://app.koyeb.com/v1/services/${serviceId}/${action}`;
}

function postJob({
  id,
  group,
  description,
  schedule,
  urlEnv,
  fallbackUrl,
  targetUrl,
  targetPath,
  body,
  addLocalDateAsWeekStartDate = false,
  localDateField = null,
  authEnv = null,
  asyncStatus = null,
  requiredServices = [],
  pretriggerOffsets = null,
  responsePolicy = null,
  requestRetries = null,
  consumeFailureWindow = false,
  operationRecoveryOf = null,
}) {
  return {
    id,
    group,
    description,
    method: "POST",
    schedule,
    urlEnv,
    url: endpoint(urlEnv, fallbackUrl),
    targetUrl,
    targetPath,
    body: body || {},
    addLocalDateAsWeekStartDate,
    localDateField,
    authEnv,
    asyncStatus,
    requiredServices,
    pretriggerOffsets,
    responsePolicy,
    requestRetries,
    consumeFailureWindow,
    operationRecoveryOf,
  };
}

function getJob({
  id,
  group,
  description,
  schedule,
  urlEnv,
  fallbackUrl,
  targetUrl,
  targetPath,
  authEnv = null,
  requiredServices = [],
  responsePolicy = null,
  requestRetries = null,
  consumeFailureWindow = false,
}) {
  return {
    id,
    group,
    description,
    method: "GET",
    schedule,
    urlEnv,
    url: endpoint(urlEnv, fallbackUrl),
    targetUrl,
    targetPath,
    authEnv,
    requiredServices,
    responsePolicy,
    requestRetries,
    consumeFailureWindow,
  };
}

function aimsJob(buildJob, options) {
  const targetUrl = aimsUrl(options.targetPath);
  const { urlEnv: _unusedUrlEnv, ...job } = buildJob({
    ...options,
    urlEnv: null,
    fallbackUrl: targetUrl,
    targetUrl,
  });
  return { ...job, serviceOrigin: "aims" };
}

function aimsPostJob(options) {
  return aimsJob(postJob, options);
}

function aimsGetJob(options) {
  return aimsJob(getJob, options);
}

const rssRewrite = aimsPostJob({
  id: "rss-rewrite",
  group: "rss",
  description: "Run the RSS rewrite pipeline.",
  schedule: { type: "manual" },
  targetPath: "/rss/rewrite",
  authEnv: "AIMS_API_KEY",
  body: { batchSize: 5 },
});

const outreachBatchNext = aimsPostJob({
  id: "outreach-batch-next",
  group: "outreach",
  description: "Process the next outreach batch.",
  schedule: { type: "manual" },
  targetPath: "/outreach/batch/next",
  authEnv: "AIMS_API_KEY",
});

const outreachScheduledJobs = [
  aimsPostJob({
    id: "outreach-weekday-am",
    group: "outreach",
    description: "Automatically process the morning Outreach batch on Monday, Wednesday and Friday.",
    schedule: boolEnv("MAST_GUEST_ARTICLE_OUTREACH_ENABLED", false)
      ? { type: "weekly", days: OUTREACH_DAYS, time: "09:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 120 }
      : { type: "manual" },
    pretriggerOffsets: { health: 179, preflight: 111, warmup: 29 },
    targetPath: "/outreach/batch/next",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
  }),

];

// Register the separate assessment schedule behind an explicit deployment
// switch. Its AIMS endpoint has no outbound dispatch path.
const bookFeatureAssessment = aimsPostJob({
  id: "book-feature-outreach-assessment",
  group: "book-feature-outreach",
  description: "Assess this week's featured book on Tuesday and Thursday without sending messages.",
  schedule: boolEnv("MAST_BOOK_FEATURE_ASSESSMENT_ENABLED", false)
    ? { type: "weekly", days: ["tuesday", "thursday"], time: "09:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 120 }
    : { type: "manual" },
  targetPath: "/outreach/book-feature/run",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  asyncStatus: {
    responseIdField: "sessionId", statusPath: "/outreach/book-feature/jobs/run/{id}", statusField: "status",
    terminalResponsePolicy: { checks: [
      { type: "equals", path: "result.ok", value: true, message: "Book Feature assessment did not complete." },
      { type: "equals", path: "result.dispatched", value: 0, message: "Assessment must not dispatch outreach." },
      { type: "equals", path: "result.queued", value: 0, message: "Assessment must not queue outreach." },
    ] },
  },
});

// Bootstrapping jobs cannot activate the normal campaign. AIMS accepts these
// only for a versioned, single-inbox controlled test without a prior item.
function controlledOutreachSchedule(regularJob, days) {
  if (!boolEnv("MAST_CONTROLLED_OUTREACH_ACCEPTANCE_ENABLED", true) || regularJob.schedule.type !== "manual") {
    return { type: "manual" };
  }
  return { type: "weekly", days, time: "09:05", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 115 };
}

const controlledOutreachAcceptanceJobs = [
  aimsPostJob({
    id: "guest-article-controlled-acceptance", group: "outreach-acceptance",
    description: "Assess one approved-inbox Guest Article test; never send to prospects.",
    schedule: controlledOutreachSchedule(outreachScheduledJobs[0], OUTREACH_DAYS),
    targetPath: "/outreach/guest-article/controlled-assessment", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
  }),
  aimsPostJob({
    id: "book-feature-controlled-acceptance", group: "outreach-acceptance",
    description: "Assess one approved-inbox Book Feature test; never send to prospects.",
    schedule: controlledOutreachSchedule(bookFeatureAssessment, ["tuesday", "thursday"]),
    targetPath: "/outreach/book-feature/controlled-assessment", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    // AIMS alone admits the versioned approved inbox. A successful controlled
    // assessment may queue exactly one item, but cannot dispatch it itself.
    // Keep the ordinary assessment's zero-queue contract unchanged.
    asyncStatus: {
      ...bookFeatureAssessment.asyncStatus,
      terminalResponsePolicy: { checks: [
        { type: "equals", path: "result.ok", value: true, message: "Controlled Book Feature assessment did not complete." },
        { type: "equals", path: "result.dispatched", value: 0, message: "Controlled assessment must not dispatch outreach." },
        { type: "oneOf", path: "result.queued", values: [0, 1], message: "Controlled assessment must queue at most one approved-inbox item." },
      ] },
    },
  }),
];

const cloudflareDailyPurge = aimsPostJob({
  id: "cloudflare-daily-purge",
  group: "cloudflare-maintenance",
  description: "Purge the complete configured Cloudflare cache Monday to Friday at 02:00 Europe/London.",
  schedule: {
    type: "weekly",
    days: WEEKDAYS_MON_TO_FRI,
    time: CLOUDFLARE_PURGE_TIME,
    timezone: LOCAL_TIME_ZONE,
    catchUpMinutes: CLOUDFLARE_PURGE_CATCH_UP_MINUTES,
  },
  targetPath: "/cloudflare/purge",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { purge_everything: true },
  consumeFailureWindow: true,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "The daily Cloudflare cache purge failed." },
      { type: "equals", path: "mode", value: "purge_everything", message: "AIMS did not confirm a complete Cloudflare cache purge." },
    ],
  },
});

const storageHousekeepingWeekly = aimsPostJob({
  id: "storage-housekeeping-weekly",
  group: "cloudflare-maintenance",
  description: "Archive and retain governed R2 and non-KDP D1 data with verified copies before bounded cleanup.",
  schedule: { type: "weekly", days: ["sunday"], time: "05:30", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 720 },
  targetPath: "/storage/housekeeping/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
  body: { dryRun: false, confirmation: "run-governed-storage-housekeeping" },
  asyncStatus: {
    responseIdField: "sessionId", statusPath: "/storage/housekeeping/jobs/weekly/{id}", statusField: "status",
    terminalResponsePolicy: { checks: [
      { type: "equals", path: "result.ok", value: true, message: "Governed storage housekeeping did not complete across every resource." },
      { type: "equals", path: "result.dryRun", value: false, message: "Storage housekeeping returned a preview instead of a live run." },
      { type: "equals", path: "result.coverage.r2", value: 6, message: "Storage housekeeping did not cover all six governed R2 buckets." },
      { type: "equals", path: "result.coverage.kdpD1Touched", value: false, message: "KDP D1 must remain excluded from housekeeping." },
    ] },
  },
});

const oneComMailboxCleanup = aimsPostJob({
  id: "onecom-mailbox-cleanup",
  group: "email-maintenance",
  description: "Permanently empty the one.com Trash and Junk/Spam folders for Info, Admin and Newsletter every Monday at 12:00 Europe/London.",
  schedule: {
    type: "weekly",
    days: ["monday"],
    // Do not inherit the retired monthly time or catch-up overrides.
    time: "12:00",
    timezone: LOCAL_TIME_ZONE,
    catchUpMinutes: 180,
  },
  pretriggerOffsets: { health: 174, preflight: 114, warmup: 24 },
  targetPath: "/comms-hub/email/maintenance/cleanup",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { confirmation: "permanently-delete-trash-and-spam" },
  requestRetries: 0,
  // Mailbox deletion is UID-based and retry-safe: an already-expunged folder is empty.
  // Do not mark a failed weekly run as completed. MAST must recover within the
  // existing catch-up window after temporary AIMS, network or IMAP failures.
  consumeFailureWindow: false,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "One or more one.com mailboxes failed weekly cleanup." },
      { type: "equals", path: "permanent", value: true, message: "The one.com cleanup response did not confirm permanent deletion." },
      { type: "fieldsEqual", leftPath: "accountsSucceeded", rightPath: "accountsTotal", message: "Not every one.com mailbox completed cleanup." },
      {
        type: "arrayKeySetEquals",
        path: "accounts",
        key: "accountKey",
        values: ["info", "admin", "newsletter"],
        message: "The one.com cleanup response did not cover the exact three governed mailboxes.",
      },
      { type: "arrayEveryEquals", path: "accounts", key: "ok", value: true, message: "At least one governed one.com mailbox reported a cleanup failure." },
    ],
  },
});

const commsHubMonthlyHousekeeping = aimsPostJob({
  id: "comms-hub-monthly-housekeeping",
  group: "comms-maintenance",
  description: "Run the complete monthly AIMS Communications Hub housekeeping cycle.",
  schedule: {
    type: "monthly",
    dayOfMonth: 1,
    time: COMMS_HOUSEKEEPING_TIME,
    timezone: LOCAL_TIME_ZONE,
    catchUpMinutes: COMMS_HOUSEKEEPING_CATCH_UP_MINUTES,
  },
  pretriggerOffsets: { health: 170, preflight: 110, warmup: 20 },
  targetPath: "/comms-hub/maintenance/run",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { confirmation: "run-comms-hub-monthly-housekeeping", dryRun: false },
  requestRetries: 0,
  consumeFailureWindow: true,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "One or more Comms Hub housekeeping stages failed." },
      { type: "equals", path: "permanent", value: true, message: "The Comms Hub response did not confirm a mutating housekeeping run." },
      { type: "equals", path: "runType", value: "monthly", message: "AIMS returned the wrong housekeeping run type." },
      {
        type: "arrayKeySetEquals",
        path: "stages",
        key: "name",
        values: [
          "retention_policy_health",
          "database_janitor",
          "quarantine_review",
          "private_storage_reconciliation",
          "telemetry",
          "backup_restore_and_rotation",
          "info_mailbox_archive",
        ],
        message: "The monthly Comms Hub response omitted one or more required housekeeping stages.",
      },
      { type: "arrayEveryEquals", path: "stages", key: "ok", value: true, message: "At least one monthly Comms Hub housekeeping stage reported failure." },
    ],
  },
});

const commsHubWeeklyIntelligenceReflection = aimsPostJob({
  id: "comms-hub-weekly-intelligence-reflection",
  group: "comms-maintenance",
  description: "Run AIMS daily housekeeping weekly so its leased, idempotent intelligence reflection stage can produce the weekly report.",
  // Monday runs after the preceding Monday-to-Sunday reporting window has closed.
  schedule: { type: "weekly", days: ["monday"], time: "06:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 720 },
  pretriggerOffsets: { health: 60, preflight: 30, warmup: 10 },
  targetPath: "/comms-hub/maintenance/run",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { runType: "daily", dryRun: false },
  requestRetries: 0,
  consumeFailureWindow: true,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "AIMS daily Comms Hub housekeeping did not complete." },
      { type: "equals", path: "runType", value: "daily", message: "AIMS returned the wrong Comms Hub housekeeping run type." },
      {
        type: "arrayKeySetEquals",
        path: "stages",
        key: "name",
        values: ["retention_policy_health", "database_janitor", "intelligence_attribution_expiry", "weekly_intelligence_reflection", "telemetry"],
        message: "The daily Comms Hub response omitted a required housekeeping stage.",
      },
      { type: "arrayEveryEquals", path: "stages", key: "ok", value: true, message: "At least one daily Comms Hub housekeeping stage failed." },
      {
        type: "weeklyIntelligenceReflection",
        requireReport: boolEnv("MAST_COMMS_HUB_REFLECTION_REQUIRE_REPORT", false),
        message: "AIMS weekly reflection did not prove a valid report outcome.",
      },
    ],
  },
});

const commsHubWeeklyQuarantineReview = aimsPostJob({
  id: "comms-hub-weekly-quarantine-review",
  group: "comms-maintenance",
  description: "Report unresolved AIMS Communications Hub quarantine items every Saturday without automatically deleting them.",
  schedule: {
    type: "weekly",
    days: ["saturday"],
    time: COMMS_QUARANTINE_REVIEW_TIME,
    timezone: LOCAL_TIME_ZONE,
    catchUpMinutes: COMMS_QUARANTINE_REVIEW_CATCH_UP_MINUTES,
  },
  pretriggerOffsets: { health: 178, preflight: 113, warmup: 25 },
  targetPath: "/comms-hub/maintenance/quarantine-review",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { dryRun: false },
  requestRetries: 0,
  consumeFailureWindow: true,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "The weekly Comms Hub quarantine review failed." },
      { type: "equals", path: "runType", value: "quarantine_review", message: "AIMS returned the wrong quarantine-review run type." },
      { type: "arrayKeySetEquals", path: "stages", key: "name", values: ["quarantine_review"], message: "The quarantine review response omitted its required stage." },
      { type: "arrayEveryEquals", path: "stages", key: "ok", value: true, message: "The quarantine review stage reported failure." },
    ],
  },
});

const commsHubWeeklyQuarantineTidy = aimsPostJob({
  id: "comms-hub-weekly-quarantine-tidy",
  group: "comms-maintenance",
  description: "Tidy completed and obsolete Comms Hub failures and purge expired terminal history every Monday; preserve unresolved work.",
  schedule: {
    type: "weekly",
    days: ["monday"],
    time: COMMS_QUARANTINE_TIDY_TIME,
    timezone: LOCAL_TIME_ZONE,
    catchUpMinutes: COMMS_QUARANTINE_TIDY_CATCH_UP_MINUTES,
  },
  pretriggerOffsets: { health: 178, preflight: 113, warmup: 25 },
  targetPath: "/comms-hub/maintenance/quarantine-tidy",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  body: { dryRun: false },
  requestRetries: 2,
  consumeFailureWindow: true,
  responsePolicy: {
    checks: [
      { type: "equals", path: "ok", value: true, message: "The weekly Comms Hub tidy-up failed." },
      { type: "equals", path: "result.dryRun", value: false, message: "AIMS returned a preview instead of applying the authorised tidy-up." },
      { type: "equals", path: "result.limit", value: 500, message: "AIMS omitted the bounded quarantine tidy result." },
    ],
  },
});

const podcastRun = aimsPostJob({
  id: "podcast-run",
  group: "podcast",
  description: "Trigger the podcast pipeline.",
  schedule: { type: "manual" },
  targetPath: "/podcast/run",
  authEnv: "AIMS_API_KEY",
});

const blogWeeklyBuild = aimsPostJob({
  id: "blog-weekly-build",
  group: "blog",
  description: "Build the weekly blog package.",
  schedule: { type: "manual" },
  targetPath: "/blog/weekly/build",
  authEnv: "AIMS_API_KEY",
});

const blogDailySocialBuild = aimsPostJob({
  id: "blog-daily-social-build",
  group: "blog",
  description: "Build and publish the daily social media blog RSS package.",
  schedule: { type: "manual" },
  targetPath: "/blog/social/daily/build",
  authEnv: "AIMS_API_KEY",
});

const newsletterAiEdgeGenerate = aimsPostJob({
  id: "newsletter-ai-edge-generate",
  group: "newsletter",
  description: "Build today's AI Edge newsletter issue (RSS ingest, ranking, composition, QA loop and hero image) before the governed morning delivery step.",
  schedule: { type: "manual" },
  targetPath: "/newsletter/generate",
  authEnv: "AIMS_API_KEY",
  body: { profileId: "ai-edge" },
});

const newsletterAiEdgeSend = aimsPostJob({
  id: "newsletter-ai-edge-send",
  group: "newsletter",
  description: "Send today's built AI Edge newsletter issue via Brevo (creates the campaign and sends it immediately).",
  schedule: { type: "manual" },
  targetPath: "/newsletter/send",
  authEnv: "AIMS_API_KEY",
  body: { profileId: "ai-edge" },
});

// Friday's AIMS window prepares both artefacts. These jobs only deliver them.
const weekendNewsletterJobs = [
  ...[["saturday", "17:10"], ["sunday", "05:10"]].map(([day, time]) => aimsPostJob({
    id: `newsletter-ai-edge-${day}-send`,
    group: "newsletter",
    description: `Deliver the Friday-prepared ${day} AI Edge email in its maintenance-free slot; never generate content at the weekend.`,
    schedule: { type: "weekly", days: [day], time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: 30 },
    targetPath: `/newsletter/weekend/send/${day}`,
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
    requestRetries: 0,
  })),
];

const zernioDailyJobs = [
  aimsPostJob({
    id: "zernio-monday",
    group: "zernio-daily",
    description: "Trigger Monday Motivation post build and schedule for Monday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/monday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-tuesday",
    group: "zernio-daily",
    description: "Trigger Tuesday Tech Talk post build and schedule for Tuesday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/tuesday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-wednesday",
    group: "zernio-daily",
    description: "Trigger Wednesday Writer's Corner post build and schedule for Wednesday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/wednesday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-thursday",
    group: "zernio-daily",
    description: "Trigger Thursday Industry AI post build and schedule for Thursday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/thursday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-friday",
    group: "zernio-daily",
    description: "Trigger Friday post build and schedule for Friday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/friday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-saturday",
    group: "zernio-daily",
    description: "Trigger Saturday post build and schedule for Saturday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/saturday",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "zernio-sunday",
    group: "zernio-daily",
    description: "Trigger Sunday post build and schedule for Sunday.",
    schedule: { type: "manual" },
    targetPath: "/zernio/daily/sunday",
    authEnv: "AIMS_API_KEY",
  }),
];

// Queue each promotion from the previous day's dispatched issue. AIMS owns the
// public-slot mapping; these jobs are isolated from the AM newsletter delivery.
const zernioNewsletterPromoJobs = [
  "monday",
  "wednesday",
  "friday",
].map((weekday) => aimsPostJob({
  id: "zernio-newsletter-promo-" + weekday,
  group: "zernio-newsletter",
  description: "Schedule the source-grounded AI Edge " + weekday + " promotion from the previous day's dispatched issue using the AIMS-owned publish slot.",
  schedule: { type: "weekly", days: [weekday], time: "11:15", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 150 },
  targetPath: "/zernio/newsletter/promo",
  authEnv: "AIMS_API_KEY",
  requiredServices: ["aims"],
  requestRetries: 0,
  body: { weekday, dryRun: false },
  asyncStatus: {
    responseIdField: "sessionId",
    statusPath: "/zernio/jobs/newsletter-promo/{id}",
    pollUntilLocalTime: weekday === "friday" ? "15:15" : "16:15",
    statusField: "status",
    successStatuses: ["completed"],
    pendingStatuses: ["queued", "accepted", "running"],
    failureStatuses: ["failed"],
    terminalResponsePolicy: {
      checks: [
        { type: "equals", path: "result.ok", value: true, message: "AI Edge promotion did not complete." },
        { type: "equals", path: "result.confirmed", value: true, message: "AI Edge promotion was not confirmed on Zernio (duplicate or dry-run check)." },
        { type: "equals", path: "result.scheduleVerification.matchesOriginalTime", value: true,
          message: "AI Edge promotion is missing proof of its original publish time." },
      ],
    },
  },
}));

// Formerly hidden inside the Monday/Thursday daily Zernio operation: these
// independent heavy editorial tasks now have distinct receipts and bounded
// catch-up windows. A failed weekly extra cannot misreport the daily post.
const zernioWeeklyEditorialJobs = [
  {
    id: "zernio-weekly-mini-series",
    weekday: "monday", time: "14:30",
    lane: "weekly-mini-series", path: "/zernio/mini-series/weekly",
    description: "Research and schedule the optional evidence-led Zernio weekly mini-series independently of Monday's daily post.",
  },
  {
    id: "zernio-thursday-podcast-promo",
    weekday: "thursday", time: "14:30",
    lane: "podcast-thursday-promo", path: "/zernio/podcast/thursday-promo",
    description: "Schedule the source-verified Thursday podcast promotion independently of Thursday's daily Zernio post.",
  },
].map(({ id, weekday, time, lane, path, description }) => aimsPostJob({
  id, group: "zernio-editorial",
  description,
  schedule: { type: "weekly", days: [weekday], time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: lane === "podcast-thursday-promo" ? 120 : 150 },
  targetPath: path,
  authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
  body: { dryRun: false },
  requestRetries: 0,
  consumeFailureWindow: true,
  asyncStatus: {
    responseIdField: "sessionId",
    statusPath: `/zernio/jobs/${lane}/{id}`,
    ...(lane === "podcast-thursday-promo" ? { pollUntilLocalTime: "18:15" } : {}),
    statusField: "status",
    successStatuses: ["completed"],
    pendingStatuses: ["queued", "running", "accepted"],
    failureStatuses: ["failed"],
    terminalResponsePolicy: { checks: [
      ...(lane === "weekly-mini-series"
        ? [{
            type: "optionalEditorialNoWork",
            path: "result",
            lane: "weekly-mini-series",
            outcome: "no-suitable-topic",
            reasons: ["research-panel-skip", "research-threshold-not-met", "mini-series-no-suitable-topic"],
            message: "Mini-series must either pass its source and publication checks or record an evidence-backed no-work decision.",
          }]
        : [{
            type: "equals", path: "result.ok", value: true,
            message: "Standalone Zernio weekly editorial job did not pass its source and publication checks.",
          }]),
      ...(lane === "podcast-thursday-promo" ? [
        { type: "equals", path: "result.scheduleVerification.accepted", value: true,
          message: "Thursday promotion lacks a confirmed receipt for every account." },
        { type: "equals", path: "result.scheduleVerification.matchesOriginalTime", value: true,
          message: "Thursday promotion was not verified for its original publish time." },
      ] : []),
    ] },
  },
}));

// The primary Thursday editorial admission can be lost without an AIMS receipt
// when scheduler readiness changes during its bounded catch-up window. Run one
// later, independently receipted recovery admission before the 18:30 publish
// slot. AIMS remains the exact-slot authority, so an already-scheduled promo is
// returned through its normal duplicate-safe boundary rather than published twice.
const zernioPodcastPromoBackstop = {
  ...zernioWeeklyEditorialJobs.find(job => job.id === "zernio-thursday-podcast-promo"),
  id: "zernio-thursday-podcast-promo-backstop",
  description: "Recover a missing Thursday podcast promotion admission before its 18:30 publish slot.",
  schedule: { type: "weekly", days: ["thursday"], time: "16:45", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 35 },
  pretriggerOffsets: { health: 45, preflight: 25, warmup: 10 },
};

const zernioWeeklyQuiz = aimsPostJob({
  id: "zernio-weekly-quiz",
  group: "zernio-quiz",
  description: "Build and schedule the weekly AI quiz pair.",
  schedule: { type: "manual" },
  targetPath: "/zernio/quiz/weekly",
  authEnv: "AIMS_API_KEY",
});

const monthlyAuditJobs = [
  aimsPostJob({
    id: "website-audit-pipeline",
    group: "audits",
    description: [
      `Run the complete website audit at ${WEBSITE_AUDIT_RUN_TIME} on the first Friday of each month.`,
      "AIMS owns the full council/report/RAMS sequence and MAST waits for terminal completion.",
    ].join(" "),
    schedule: { type: "nth-weekday-monthly", weekday: "friday", occurrence: 1, time: WEBSITE_AUDIT_RUN_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: WEBSITE_AUDIT_RUN_CATCH_UP_MINUTES },
    targetPath: "/audits/monthly/website",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims", "rams"],
    pretriggerOffsets: { health: 20, preflight: 15, warmup: 10 },
    asyncStatus: {
      responseIdField: "sessionId",
      statusPath: "/audits/website/jobs/{id}",
      statusField: "job.status",
      successStatuses: ["completed"],
      pendingStatuses: ["queued", "accepted", "running"],
      failureStatuses: ["failed"],
    },
    body: {
      requestedBy: SERVICE_NAME,
      notes: "First-Friday website audit. AIMS owns sequencing, monthly cadence enforcement, final publication and the required RAMS remediation handoff.",
    },
  }),
  aimsPostJob({
    id: "aims-audit-pipeline",
    group: "audits",
    description: `Run the complete AIMS audit at ${AIMS_AUDIT_RUN_TIME} on the second Friday of each month. AIMS owns the full council/report/RAMS sequence.`,
    schedule: { type: "nth-weekday-monthly", weekday: "friday", occurrence: 2, time: AIMS_AUDIT_RUN_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: AIMS_AUDIT_RUN_CATCH_UP_MINUTES },
    // Every audit readiness probe now follows its 19:00 RAMS wake.
    pretriggerOffsets: { health: 20, preflight: 15, warmup: 10 },
    targetPath: "/audits/monthly/aims",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims", "rams"],
    asyncStatus: {
      responseIdField: "sessionId",
      statusPath: "/audits/content-master/jobs/{id}",
      statusField: "status",
      successStatuses: ["completed"],
      pendingStatuses: ["queued", "accepted", "running"],
      failureStatuses: ["failed"],
    },
    body: {
      requestedBy: SERVICE_NAME,
      notes: "Second-Friday AIMS audit. AIMS owns sequencing, final PDF/HTML/JSON publication and RAMS remediation handoff.",
    },
  }),
];

const monthlyAuditPrimaries = monthlyAuditJobs.map((job, index) => ({
  ...job,
  monthlyAuditKind: index === 0 ? "website" : "content",
  requestRetries: 0,
  consumeFailureWindow: true,
}));

const monthlyAuditRecoveryOffsets = Object.freeze([1, 3, 8, 13]);
const monthlyAuditRecoveryJobs = monthlyAuditPrimaries.map((primary) => ({
  ...aimsPostJob({
    id: primary.id.replace("-audit-pipeline", "-audit-recovery-pipeline"),
    group: "audits",
    description: `Recover the current month's ${primary.monthlyAuditKind} audit or its RAMS handoff in a bounded window.`,
    schedule: { ...primary.schedule, offsetDays: monthlyAuditRecoveryOffsets, time: "21:30", catchUpMinutes: 120 },
    targetPath: `${primary.targetPath}/recover`,
    authEnv: primary.authEnv,
    requiredServices: primary.requiredServices,
    pretriggerOffsets: primary.pretriggerOffsets,
    asyncStatus: primary.asyncStatus,
    body: { requestedBy: SERVICE_NAME },
    requestRetries: 0,
    consumeFailureWindow: true,
  }),
  monthlyAuditKind: primary.monthlyAuditKind,
  monthlyAuditRecovery: true,
}));

// Owner-authorised, date-bound year-end acceptance; not a monthly recovery.
export const WEBSITE_170_ONE_OFF_ID = "website-170-acceptance-2026-12-13";
export const WEBSITE_170_ONE_OFF_DATE = "2026-12-13";
const website170Acceptance = {
  ...aimsPostJob({
    id: WEBSITE_170_ONE_OFF_ID,
    group: "audits",
    description: "Run one fresh Website issue #170 acceptance audit after the December monthly audits and RAMS settle.",
    schedule: { type: "once", date: WEBSITE_170_ONE_OFF_DATE, time: "08:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 60 },
    targetPath: "/audits/website/run",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims", "rams"],
    pretriggerOffsets: { health: 20, preflight: 15, warmup: 10 },
    asyncStatus: {
      responseIdField: "sessionId",
      statusPath: "/audits/website/jobs/{id}",
      statusField: "job.status",
      successStatuses: ["completed"],
      pendingStatuses: ["queued", "accepted", "running"],
      failureStatuses: ["failed"],
    },
    body: {
      sessionId: "AUD-WEBSITE-issue-170-2026-12-13",
      requestedBy: SERVICE_NAME,
      notes: "Owner-authorised one-off fresh production acceptance for Website issue #170; exclude KDP under the current audit policy. Preserve December monthly reports and normal cadence.",
    },
    requestRetries: 0,
    consumeFailureWindow: true,
  }),
  oneOffAuditKind: "website",
  oneOffAuditRole: "run",
};

const kdpRoyaltyFloorJobs = ["14:35", "16:35", "17:35"].map((time) => aimsPostJob({
  id: `kdp-uk-royalty-floor-${time.replace(":", "")}`,
  group: "kdp",
  description: "Reconcile one existing UK Kindle price against the £4.50 delivery-adjusted royalty floor; exact title and publication checks.",
  schedule: { type: "weekly", days: ["monday", "tuesday", "wednesday", "thursday"],
    time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: time === "16:35" ? 145 : time === "17:35" ? 85 : 30 },
  targetPath: "/kdp/audit/pricing/royalty-floor/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
  body: { dryRun: false },
  requestRetries: 0,
  // A status failure or lost response is not proof that the worker made no
  // price change. Reconcile in the next independent scheduled window instead.
  consumeFailureWindow: true,
  asyncStatus: {
    responseIdField: "sessionId", statusPath: "/kdp/jobs/audit-royalty-floor/{id}", statusField: "status",
    terminalResponsePolicy: { checks: [
      { type: "equals", path: "result.ok", value: true, message: "KDP royalty-floor reconciliation needs attention." },
    ] },
  },
}));

// Reuse the existing KDP pricing lane, but govern print independently of
// Kindle's £4.50 delivery-adjusted royalty corrections. One print edition
// per run; AIMS shares the R2 KDP-research lease for all remote price writes.
const kdpPrintPricingJobs = ["15:40", "17:10"].map((time) => aimsPostJob({
  id: `kdp-print-pricing-${time.replace(":", "")}`,
  group: "kdp",
  description: "Monitor published paperback and hardback prices; update one verified edition when UK/US margins or sensible retail bounds need correction.",
  schedule: { type: "weekly", days: ["monday", "tuesday", "wednesday", "thursday"],
    time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: time === "17:10" ? 110 : 15 },
  targetPath: "/kdp/audit/pricing/print/run",
  authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
  body: { dryRun: false }, requestRetries: 0, consumeFailureWindow: true,
  asyncStatus: {
    responseIdField: "sessionId", statusPath: "/kdp/jobs/audit-print-pricing/{id}", statusField: "status",
    terminalResponsePolicy: { checks: [
      { type: "equals", path: "result.ok", value: true, message: "Print pricing has unresolved KDP errors or price updates." },
      { type: "equals", path: "result.schemaVersion", value: 1, message: "Print repricer did not return the production contract." },
    ] },
  },
}));

const kdpWeeklyJobs = [
  aimsPostJob({
    id: "kdp-print-preflight", group: "kdp",
    description: "Inventory every existing Kindle title for paperback and hardback preparation; do not create or submit to KDP.",
    schedule: { type: "weekly", days: ["monday"], time: "15:30", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 150 },
    targetPath: "/kdp/print/preflight/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    body: {},
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/print-preflight/{id}", statusField: "status",
      terminalResponsePolicy: { checks: [
        { type: "equals", path: "result.ok", value: true, message: "KDP print preflight was not saved." },
        { type: "equals", path: "result.kdpWritesPerformed", value: false, message: "Print preflight must never create or submit KDP titles." },
      ] },
    },
  }),


  aimsPostJob({
    id: "kdp-print-production", group: "kdp",
    description: "Submit eligible existing books in paperback and hardcover, with 3-book session capacity and a weekly ceiling of two creations and two first submissions per format.",
    // Keep the 16:10 slot eligible after an earlier job releases the shared lane.
    schedule: { type: "weekly", days: ["monday", "tuesday", "wednesday", "thursday"], time: "16:10", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 40 },
    targetPath: "/kdp/print/production/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    body: {},
    requestRetries: 0,
    // A confirmed failed or malformed async result consumes this publishing
    // window; a repeat POST is not proof that the first KDP call did no writes.
    // The next weekday has a distinct run identity and can reconcile safely.
    consumeFailureWindow: true,
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/print-production/{id}", statusField: "status",
      terminalResponsePolicy: { checks: [
        { type: "equals", path: "result.ok", value: true, message: "KDP live print production returned blocked or uncertain editions." },
        { type: "equals", path: "result.schemaVersion", value: 1, message: "KDP print production did not return the live worker contract." },
        { type: "oneOf", path: "result.capacity.weeklyLimitPerFormat", values: [1, 2], message: "The AIMS runtime KDP print weekly limit exceeds the published ceiling or is missing." },
        { type: "equals", path: "result.maxBooksPerRun", value: 3, message: "KDP print production is not configured to process three books per evening." },
        { type: "equals", path: "result.quotaUsageAfter.weeklyLimitPerFormat", value: 2, message: "KDP print quota ledger does not enforce the published two-per-format ceiling." },
        { type: "equals", path: "result.externalWeeklyLimitDetected", value: false, message: "KDP rejected the requested print publication rate: stop and review account limit." },
      ] },
    },
  }),

  // 12:05 verification is Friday-only; later weekday slots overlap Tuesday–Thursday research.
  // Keep the 17:05 weekday slot after the research window has finished.
  ...["12:05", "13:05", "14:05", "15:20", "17:05"].map((time) => aimsPostJob({
    id: `kdp-update-verification-${time.replace(":", "")}`, group: "kdp", description: "Submit eligible queued updates in-window and verify prior KDP publications.",
    schedule: { type: "weekly", days: time === "12:05"
      ? ["friday"] : WEEKDAYS_MON_TO_FRI,
      time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: time === "17:05" ? 115 : 45 },
    targetPath: "/kdp/research/updates/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    // This route may submit metadata as well as verifying an earlier write.
    requestRetries: 0, consumeFailureWindow: true,
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/weekly-update-verification/{id}", statusField: "status",
      terminalResponsePolicy: { checks: [{ type: "equals", path: "result.ok", value: true, message: "KDP update verification needs attention." }] },
    },
  })),
  aimsPostJob({
    id: "kdp-weekly-audit", group: "kdp", description: "Create the weekly public KDP audit.",
    schedule: { type: "weekly", days: ["monday"], time: "12:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 170 },
    targetPath: "/kdp/audit/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"], body: { mode: "public", marketplace: "US" },
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/audit-run/{id}", statusField: "status",
      terminalResponsePolicy: { checks: [{ type: "equals", path: "result.complete", value: true, message: "KDP audit was incomplete." }] },
    },
  }),
  aimsPostJob({
    id: "kdp-weekly-metadata-sync", group: "kdp", description: "Refresh the signed-in KDP setup metadata snapshot.",
    schedule: { type: "weekly", days: ["monday"], time: "12:15", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 155 },
    targetPath: "/kdp/audit/metadata/sync", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/audit-metadata-sync/{id}", statusField: "status",
      terminalResponsePolicy: { checks: [{ type: "equals", path: "result.ok", value: true, message: "KDP setup metadata sync failed." }] },
    },
  }),
  aimsPostJob({
    id: "kdp-weekly-research", group: "kdp", description: "Run or resume the weekly KDP research batch.",
    schedule: { type: "weekly", days: ["tuesday", "wednesday", "thursday"], time: "12:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 170 },
    targetPath: "/kdp/research/weekly/run", authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    asyncStatus: {
      responseIdField: "sessionId", statusPath: "/kdp/jobs/weekly-research/{id}", statusField: "status",
      // Allow terminal read-back after the 15:00 update close, then release the
      // shared lane for the separately scheduled price and print workers.
      pollUntilLocalTime: "15:20",
      terminalResponsePolicy: { checks: [{ type: "equals", path: "result.ok", value: true, message: "KDP research did not complete." }] },
    },
  }),
];

const zernioEbooksWeekly = aimsPostJob({
  id: "zernio-ebooks-weekly",
  group: "zernio-ebooks",
  description: "Schedule the Tuesday, Thursday, and Saturday ebook posts for the current featured book.",
  schedule: { type: "manual" },
  targetPath: "/zernio/ebooks/weekly",
  authEnv: "AIMS_API_KEY",
  addLocalDateAsWeekStartDate: true,
  body: {
    dryRun: false,
    profileName: "Default",
    accountId: "ALL",
    usePodcastFeaturedBook: true,
  },
});


const blotatoVideoJobs = [
  aimsPostJob({
    id: "blotato-news-insight-publish",
    group: "blotato-videos",
    description: "Governed manual recovery: schedule the Monday Blotato AI News Insight social video across Instagram, YouTube, TikTok, and Facebook.",
    schedule: { type: "manual" },
    targetPath: "/blotato/shorts/news-insight/schedule",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "blotato-model-verdict-publish",
    group: "blotato-videos",
    description: "Governed manual recovery: schedule the Tuesday Blotato AI model/tool verdict social video across Instagram, YouTube, TikTok, and Facebook.",
    schedule: { type: "manual" },
    targetPath: "/blotato/shorts/model-verdict/schedule",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "blotato-ai-at-work-publish",
    group: "blotato-videos",
    description: "Governed manual recovery: schedule the Wednesday Blotato AI at Work social video across Instagram, YouTube, TikTok, and Facebook.",
    schedule: { type: "manual" },
    targetPath: "/blotato/shorts/ai-at-work/schedule",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "blotato-reality-check-publish",
    group: "blotato-videos",
    description: "Governed manual recovery: schedule the Thursday Blotato AI risk and reality-check social video across Instagram, YouTube, TikTok, and Facebook.",
    schedule: { type: "manual" },
    targetPath: "/blotato/shorts/reality-check/schedule",
    authEnv: "AIMS_API_KEY",
  }),
  aimsPostJob({
    id: "blotato-ai-playbook-publish",
    group: "blotato-videos",
    description: "Governed manual recovery: schedule the Friday Blotato AI playbook/how-to social video across Instagram, YouTube, TikTok, and Facebook.",
    schedule: { type: "manual" },
    targetPath: "/blotato/shorts/ai-playbook/schedule",
    authEnv: "AIMS_API_KEY",
  }),
];

// The main AIMS content operation remains the sole creator of daily content.
// These low-cost backstops call the same idempotent scheduled routes after
// transient outages; AIMS must reconcile an existing paid video before doing
// anything that could incur another Blotato render charge.
const blotatoRecoveryStatus = {
  responseIdField: "sessionId",
  statusPath: "/blotato/jobs/{id}",
  statusField: "job.status",
  // AIMS's render poll is capped at 60m. Give ordinary QA and receipt
  // reconciliation some runway without monopolizing MAST's shared lane.
  // This read-only cap is not an AIMS job cancellation or a retry trigger.
  pollTimeoutMs: 75 * 60_000,
  terminalResponsePolicy: {
    checks: [
      { type: "equals", path: "job.result.ok", value: true,
        message: "Blotato video did not complete scheduling." },
      { type: "arrayKeySetEquals", path: "job.result.posts", key: "platform",
        values: ["facebook", "instagram", "tiktok", "youtube"],
        message: "Blotato did not return exactly one scheduling receipt for each expected platform." },
      { type: "arrayEveryEquals", path: "job.result.posts", key: "confirmed", value: true,
        message: "At least one Blotato platform did not confirm scheduling." },
      { type: "arrayEveryHasIdentifier", path: "job.result.posts", keys: ["postSubmissionId", "scheduleId"], unique: true,
        message: "Blotato receipts have missing or duplicate provider submission or schedule IDs." },
    ],
  },
};
const blotatoRecoveryJobs = [
  // Final admission closes at 09:00. Even then 75 minutes remain before
  // the 10:15 provider handoff cutoff for the unchanged 10:30 slot.
  ...[["07:50", WEEKDAYS_MON_TO_FRI.slice(0, 4), "blotato-weekday-am-backstop", 30],
    ["07:50", ["friday"], "blotato-friday-am-backstop", 30],
    ["08:35", WEEKDAYS_MON_TO_FRI, "blotato-weekday-am-late-backstop", 25]]
    .map(([time, days, id, catchUpMinutes]) => aimsPostJob({
    id,
    group: "blotato-recovery",
    description: `${time} weekday check: retry the existing AM Blotato slot without a duplicate paid render.`,
    schedule: { type: "weekly", days, time,
      timezone: LOCAL_TIME_ZONE, catchUpMinutes },
    targetPath: "/blotato/autoshorts/schedule",
    authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    // Stop the first observer before the second admission begins. The
    // final observer still owns the full original provider handoff deadline.
    asyncStatus: { ...blotatoRecoveryStatus,
      pollUntilLocalTime: time === "07:50" ? "08:33" : "10:15",
      boundAdmissionToCutoff: time === "07:50" },
    requestRetries: 0, consumeFailureWindow: true,
  })),
  ...[
    ["monday", "news-insight"], ["tuesday", "model-verdict"],
    ["wednesday", "ai-at-work"], ["thursday", "reality-check"],
    ["friday", "ai-playbook"],
  ].flatMap(([day, lane]) => ["11:50", "14:10"].map((time, index) => aimsPostJob({
    id: index === 0 ? `blotato-${day}-pm-backstop` : `blotato-${day}-pm-late-backstop`,
    group: "blotato-recovery",
    description: `${time} ${day} check: recover the existing PM ${lane} short, never duplicate publication.`,
    schedule: { type: "weekly", days: [day], time,
      timezone: LOCAL_TIME_ZONE, catchUpMinutes: 50 },
    targetPath: `/blotato/shorts/${lane}/schedule`,
    authEnv: "AIMS_API_KEY", requiredServices: ["aims"],
    asyncStatus: { ...blotatoRecoveryStatus, pollUntilLocalTime: day === "friday" ? "16:15"
      : ["wednesday", "thursday"].includes(day) ? "18:45" : "18:15" },
    requestRetries: 0, consumeFailureWindow: true,
  }))),
];

const healthPing = aimsGetJob({
  id: "suite-health-ping",
  group: "health",
  description: "Manual fallback ping for the AI Management Suite health endpoint.",
  schedule: { type: "manual" },
  targetPath: "/health",
});




const ramsJobs = [
  getJob({
    id: "rams-health",
    group: "rams",
    description: "Check RAMS liveness manually without bearer auth.",
    schedule: { type: "manual" },
    urlEnv: null,
    fallbackUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/health",
    targetUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/health",
    targetPath: "/health",
  }),
  getJob({
    id: "rams-readiness",
    group: "rams",
    description: "Check authenticated RAMS dependency readiness before triggering remediation.",
    schedule: { type: "manual" },
    urlEnv: null,
    fallbackUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/readiness",
    targetUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/readiness",
    targetPath: "/readiness",
    authEnv: "RMS_API_KEY",
  }),
  postJob({
    id: "rams-rebuild-on-brand",
    group: "rams",
    description: "Manual RAMS On-Brand remediation recovery control. Normal audit remediation is triggered by AIMS in sequence.",
    schedule: { type: "manual" },
    urlEnv: null,
    fallbackUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/rebuild/on-brand/run",
    targetUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/rebuild/on-brand/run",
    targetPath: "/rebuild/on-brand/run",
    authEnv: "RMS_API_KEY",
  }),
  getJob({
    id: "rams-report-on-brand-latest",
    group: "rams-reports",
    description: "Manual RAMS On-Brand report recovery control. Normal audit reporting is orchestrated by AIMS.",
    schedule: { type: "manual" },
    urlEnv: null,
    fallbackUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/reports/on-brand/latest",
    targetUrl: "https://static-helaina-jonathanharris-6df5d241.koyeb.app/reports/on-brand/latest",
    targetPath: "/reports/on-brand/latest",
    authEnv: "RMS_API_KEY",
  }),
];

// --- Koyeb power management -------------------------------------------------------
//
// AIMS and HIVE stay online continuously. AIMS owns Comms Hub workers and HIVE
// owns operational-event ingestion, so suspending either would break unattended
// automation. RAMS remains demand-woken for monthly remediation/audit work.

function koyebPowerManagementEnabled() {
  const raw = process.env.KOYEB_POWER_MANAGEMENT_ENABLED;
  if (raw === undefined || raw === null || raw === "") return true;
  return ["1", "true", "yes", "y", "on"].includes(String(raw).trim().toLowerCase());
}

function koyebPowerJob({ id, group, description, schedule, serviceIdEnv, action }) {
  const lifecycleService = serviceIdEnv === "KOYEB_SERVICE_ID_AIMS" ? "aims" : serviceIdEnv === "KOYEB_SERVICE_ID_RAMS" ? "rams" : serviceIdEnv === "KOYEB_SERVICE_ID_HIVE" ? "hive" : null;
  return {
    ...postJob({
      id,
      group,
      description,
      schedule,
      urlEnv: null,
      fallbackUrl: koyebServiceUrl(serviceIdEnv, action),
      targetUrl: koyebServiceUrl(serviceIdEnv, action),
      targetPath: `/v1/services/{${serviceIdEnv}}/${action}`,
      authEnv: "KOYEB_TOKEN",
      body: {},
    }),
    // Consumed by scheduler.runJob(): on a successful pause/resume call, the lifecycle
    // ledger is updated so HIVE/MAST agree on intentional Standby vs a genuine fault,
    // and (for resume) a bounded background poll confirms the service actually came
    // back online rather than assuming success from the Koyeb API call alone.
    lifecycle: lifecycleService ? { service: lifecycleService, action } : null,
  };
}

const ramsPowerResumeWebsiteAudit = koyebPowerJob({
  id: "rams-power-resume-website-audit",
  group: "power-rams",
  description: `Resume RAMS at ${WEBSITE_AUDIT_WAKE_TIME} for the first-Friday website audit remediation sequence controlled by AIMS.`,
  schedule: { type: "nth-weekday-monthly", weekday: "friday", occurrence: 1, time: WEBSITE_AUDIT_WAKE_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: WEBSITE_AUDIT_WAKE_CATCH_UP_MINUTES },
  serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
  action: "resume",
});

const ramsPowerResumeAimsAudit = koyebPowerJob({
  id: "rams-power-resume-aims-audit",
  group: "power-rams",
  description: `Resume RAMS at ${AIMS_AUDIT_WAKE_TIME} for the second-Friday AIMS audit remediation sequence controlled by AIMS.`,
  schedule: { type: "nth-weekday-monthly", weekday: "friday", occurrence: 2, time: AIMS_AUDIT_WAKE_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: AIMS_AUDIT_WAKE_CATCH_UP_MINUTES },
  serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
  action: "resume",
});

function posttriggerPauseJob({ id, group, description, sourceJobId, serviceIdEnv, delayMinutes = 0 }) {
  return koyebPowerJob({
    id,
    group,
    description,
    schedule: { type: "posttrigger", sourceJobId, delayMinutes },
    serviceIdEnv,
    action: "pause",
  });
}

const ramsAuditPauseJobs = [
  posttriggerPauseJob({
    id: "rams-power-pause-after-website-audit",
    group: "power-rams",
    description: "Pause RAMS one hour after AIMS completes the first-Friday website audit/remediation sequence.",
    sourceJobId: "website-audit-pipeline",
    delayMinutes: 60,
    serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
  }),
  posttriggerPauseJob({
    id: "rams-power-pause-after-aims-audit",
    group: "power-rams",
    description: "Pause RAMS one hour after AIMS completes the second-Friday AIMS audit/remediation sequence.",
    sourceJobId: "aims-audit-pipeline",
    delayMinutes: 60,
    serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
  }),
];

// AIMS and HIVE are intentionally always-on production services. AIMS hosts
// Comms Hub continuous workers; HIVE receives operational events and governance
// requests. Scheduled Koyeb power management therefore applies only to RAMS.
const monthlyAuditRecoveryPowerJobs = monthlyAuditRecoveryJobs.flatMap((job) => [
  {
    ...koyebPowerJob({
      id: `rams-power-resume-${job.id}`,
      group: "power-rams",
      description: `Wake RAMS for a still-unsettled ${job.monthlyAuditKind} audit recovery window.`,
      schedule: { ...job.schedule, time: "21:00", catchUpMinutes: 150 },
      serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
      action: "resume",
    }),
    monthlyAuditKind: job.monthlyAuditKind,
    monthlyAuditRecoveryWake: true,
  },
  posttriggerPauseJob({
    id: `rams-power-pause-after-${job.id}`,
    group: "power-rams",
    description: `Pause RAMS after the ${job.monthlyAuditKind} recovery actually finishes and RAMS is idle.`,
    sourceJobId: job.id,
    serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
    delayMinutes: 60,
  }),
]);

const website170PowerJobs = [
  {
    ...koyebPowerJob({
      id: "rams-power-resume-website-170-2026-12-13",
      group: "power-rams",
      description: "Wake RAMS for the owner-authorised one-off Website acceptance audit.",
      schedule: { type: "once", date: WEBSITE_170_ONE_OFF_DATE, time: "07:30", timezone: LOCAL_TIME_ZONE, catchUpMinutes: 90 },
      serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
      action: "resume",
    }),
    oneOffAuditRole: "wake",
  },
  {
    ...posttriggerPauseJob({
      id: "rams-power-pause-after-website-170-2026-12-13",
      group: "power-rams",
      description: "Pause RAMS after verified one-off Website audit completion and idle check, before the maintenance cutoff.",
      sourceJobId: WEBSITE_170_ONE_OFF_ID,
      serviceIdEnv: "KOYEB_SERVICE_ID_RAMS",
      delayMinutes: 60,
    }),
    oneOffAuditRole: "pause",
  },
];

const koyebPowerJobs = koyebPowerManagementEnabled()
  ? [
    ramsPowerResumeWebsiteAudit,
    ramsPowerResumeAimsAudit,
    ...ramsAuditPauseJobs,
    ...monthlyAuditRecoveryPowerJobs,
    ...website170PowerJobs,
  ]
  : [];

// --- HIVE governance jobs (read-only ecosystem checks + AI Council) --------------
//
// HIVE exposes a set of admin-authenticated diagnostic/report endpoints (see
// backend/app/api/system.py, env_audit.py, providers.py, skills.py,
// vectorize.py, buckets.py, connectors.py, model_registry.py, optimisation_engine.py)
// that were previously never called by anything except a human opening HIVE-UI.
// HIVE remains always-on; its liveness probe is separate from these governance checks.
// Repository snapshots are rehydrated from R2 after HIVE restarts. After both monthly
// RAMS/AIMS audit windows have completed, MAST also triggers HIVE's governed GitHub
// repository refresh. HIVE downloads fresh snapshots and runs the combined Repository
// Intelligence workflow, while MAST polls the asynchronous job to terminal completion.
//
// Monthly report generation is the deliberate reporting-write exception. It aggregates
// catalogues, benchmarks/ranks eligible models and may promote sufficiently high-confidence
// defaults. The Model Registry is persisted to D1 and restored at HIVE startup, while the
// AI Council run history provides the audit trail.
function hiveBaseUrl() {
  return String(process.env.HIVE_BASE_URL || "https://liable-loreen-jonathanharris-57884580.koyeb.app").replace(/\/+$/, "");
}

function hiveJob({
  id,
  group,
  description,
  schedule,
  targetPath,
  method = "GET",
  body,
  requiresAuth = true,
  responsePolicy = null,
  asyncStatus = null,
  requestRetries = null,
  consumeFailureWindow = false,
}) {
  const url = `${hiveBaseUrl()}${targetPath}`;
  const shared = {
    id,
    group,
    description,
    schedule,
    targetUrl: url,
    targetPath,
    authEnv: requiresAuth ? "HIVE_ADMIN_BEARER_TOKEN" : null,
    requiredServices: ["hive"],
    responsePolicy,
    asyncStatus,
    requestRetries,
    consumeFailureWindow,
  };
  return method === "POST"
    ? postJob({ ...shared, urlEnv: null, fallbackUrl: url, body: body || {} })
    : getJob({ ...shared, urlEnv: null, fallbackUrl: url });
}

const hiveGovernanceDailyJobs = [
  hiveJob({
    id: "hive-production-manager-check",
    group: "hive-governance",
    description: "Require HIVE's ecosystem Production Manager to certify the governed estate GREEN/ALLOW each day.",
    schedule: { type: "weekly", days: EVERY_DAY, time: "07:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/system/production-manager?force_refresh=true",
    responsePolicy: {
      checks: [
        { type: "equals", path: "state", value: "GREEN", message: "HIVE Production Manager did not certify the ecosystem GREEN." },
        { type: "equals", path: "release_decision", value: "ALLOW", message: "HIVE Production Manager is holding or blocking ecosystem release." },
      ],
    },
  }),
  hiveJob({
    id: "hive-readiness-check",
    group: "hive-governance",
    description: "Check HIVE's full runtime readiness (providers, storage, config) once a day.",
    schedule: { type: "weekly", days: EVERY_DAY, time: "07:20", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/runtime/readiness",
    responsePolicy: { checks: [{ type: "equals", path: "ready", value: true, message: "HIVE runtime readiness reported ready=false." }] },
  }),
  hiveJob({
    id: "hive-repo-health-check",
    group: "hive-governance",
    description: "Fetch HIVE's governed repo-ecosystem liveness/readiness report (Repository Health Review).",
    schedule: { type: "weekly", days: EVERY_DAY, time: "07:05", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/system/repo-health",
    responsePolicy: { checks: [{ type: "oneOf", path: "overall_status", values: ["healthy"], message: "HIVE repository ecosystem is not healthy." }] },
  }),
  hiveJob({
    id: "hive-provider-health-check",
    group: "hive-governance",
    description: "Check the health of every configured AI provider (AI Provider Monitoring).",
    schedule: { type: "weekly", days: EVERY_DAY, time: "07:10", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/providers/health",
    responsePolicy: { checks: [{ type: "arrayEveryEquals", path: "providers", key: "ok", value: true, message: "One or more configured HIVE providers reported unhealthy." }] },
  }),
  hiveJob({
    id: "hive-ops-events-digest",
    group: "hive-governance",
    description: "Pull the last day of redacted HIVE operational events for the executive/ops trail.",
    schedule: { type: "weekly", days: EVERY_DAY, time: "07:15", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/system/ops-events?limit=100",
  }),

];

const hiveGovernanceWeeklyJobs = [
  hiveJob({
    id: "hive-env-audit",
    group: "hive-governance-weekly",
    description: "Run HIVE's environment/config audit (Environment Validation).",
    schedule: { type: "weekly", days: ["monday"], time: "07:25", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_WEEKLY_CATCH_UP_MINUTES },
    targetPath: "/v1/environment/audit",
    responsePolicy: {
      checks: [
        { type: "equals", path: "env_example_found", value: true, message: "HIVE environment audit could not find .env.example." },
        { type: "equals", path: "undocumented_field_count", value: 0, message: "HIVE environment audit found Settings fields missing from .env.example." },
      ],
    },
  }),
  hiveJob({
    id: "hive-repo-hygiene-check",
    group: "hive-governance-weekly",
    description: "Run HIVE's own repo-hygiene scan for duplicate/orphan/generated files.",
    schedule: { type: "weekly", days: ["monday"], time: "07:30", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_WEEKLY_CATCH_UP_MINUTES },
    targetPath: "/v1/system/repo-hygiene",
  }),
  hiveJob({
    id: "hive-vectorize-diagnostics",
    group: "hive-governance-weekly",
    description: "Check Vectorize/embeddings diagnostics (R2 Storage Validation).",
    schedule: { type: "weekly", days: ["monday"], time: "07:40", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_WEEKLY_CATCH_UP_MINUTES },
    targetPath: "/v1/vectorize/diagnostics",
    responsePolicy: { checks: [{ type: "equals", path: "ok", value: true, message: "HIVE Vectorize diagnostics reported ok=false." }] },
  }),
  hiveJob({
    id: "hive-buckets-check",
    group: "hive-governance-weekly",
    description: "Check configured R2 bucket lanes are reachable and correctly scoped.",
    schedule: { type: "weekly", days: ["monday"], time: "07:45", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_WEEKLY_CATCH_UP_MINUTES },
    targetPath: "/v1/buckets",
  }),
  hiveJob({
    id: "hive-connectors-check",
    group: "hive-governance-weekly",
    description: "Check the status of every registered HIVE connector (GitHub, R2, OpenRouter, AI-search).",
    schedule: { type: "weekly", days: ["monday"], time: "07:50", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_WEEKLY_CATCH_UP_MINUTES },
    targetPath: "/v1/connectors",
  }),
  hiveJob({
    id: "hive-weekly-lifecycle-report",
    group: "hive-governance-weekly",
    description: "Refresh the current ISO-week lifecycle overview every evening so evidence published after Monday is included.",
    schedule: { type: "weekly", days: EVERY_DAY, time: "18:10", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
    targetPath: "/v1/system/lifecycle-reports/weekly",
    method: "POST",
    body: {},
    responsePolicy: {
      checks: [
        { type: "equals", path: "ok", value: true, message: "HIVE did not persist the lifecycle report." },
        { type: "equals", path: "report.scope", value: "current_heads_at_observation", message: "HIVE lifecycle report lacks current-head evidence scope." },
        { type: "equals", path: "report.evidence_complete", value: true, message: "HIVE lifecycle report is missing current evidence for one or more repositories." },
        {
          type: "arrayKeySetEquals", path: "report.repositories", key: "repository",
          values: HIVE_GOVERNED_REPOSITORIES.map((repository) => repository === "Website" ? "jonathan-harris-website" : repository),
          message: "HIVE lifecycle report does not cover the exact eight-repository catalogue.",
        },
        { type: "arrayEveryEquals", path: "report.repositories", key: "report_created", value: true, message: "One or more repository overview files was not created." },
      ],
    },
  }),

];

// MAST owns the monthly schedule. HIVE accepts this request quickly, atomically
// claims the period in D1, then runs the Council/report work in a background task.
// Polling is read-only; a timed-out POST is never retried because the D1 claim fences
// duplicate downstream writes and must be reconciled before any manual retry.
const hiveGovernanceMonthlyJobs = [
  hiveJob({
    id: "hive-monthly-governance-review",
    group: "hive-governance-monthly",
    description: "Start HIVE's D1-claimed monthly AI Council, AIMS/RAMS propagation and archived review; poll the persistent job to terminal status.",
    schedule: { type: "monthly", dayOfMonth: 1, time: "07:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_MONTHLY_CATCH_UP_MINUTES },
    targetPath: "/v1/monthly-review/generate",
    method: "POST",
    body: {},
    requestRetries: 0,
    consumeFailureWindow: true,
    asyncStatus: {
      responseIdField: "period",
      statusPath: "/v1/monthly-review/jobs/{id}",
      statusField: "state.status",
      successStatuses: ["completed"],
      pendingStatuses: ["claimed"],
      failureStatuses: ["failed"],
      terminalResponsePolicy: {
        checks: [
          { type: "equals", path: "state.status", value: "completed", message: "HIVE monthly governance did not persist completed status." },
        ],
      },
    },
  }),
  hiveJob({
    id: "hive-optimisation-stats-snapshot",
    group: "hive-governance-monthly",
    description: "Pull optimisation-engine decision/experiment stats for the monthly executive governance report.",
    // The stats snapshot must follow completed Council/governance, not merely
    // start 16 minutes after a potentially multi-hour monthly process.
    schedule: { type: "posttrigger", sourceJobId: "hive-monthly-governance-review", delayMinutes: 15 },
    targetPath: "/v1/optimisation/stats",
    consumeFailureWindow: true,
    responsePolicy: { checks: [{ type: "equals", path: "ok", value: true, message: "HIVE optimisation ledger could not be read for the monthly snapshot." }] },
  }),

];

const hiveRepositoryMonthlyRefresh = hiveJob({
  id: "hive-repositories-monthly-refresh",
  group: "hive-repositories",
  description: "Independently refresh all governed repository snapshots after the second-Friday audit window, even if that audit fails.",
  schedule: { type: "nth-weekday-monthly", weekday: "saturday", occurrence: 2, time: "19:00", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_MONTHLY_CATCH_UP_MINUTES },
  targetPath: "/v1/repositories/refresh-all",
  method: "POST",
  requestRetries: 0,
  consumeFailureWindow: true,
  asyncStatus: {
    responseIdField: "job_id",
    statusPath: "/v1/repositories/refresh-jobs/{id}",
    statusField: "status",
    successStatuses: ["completed"],
    pendingStatuses: ["accepted", "running"],
    failureStatuses: ["completed-with-failures", "failed"],
    terminalResponsePolicy: {
      checks: [
        { type: "equals", path: "ok", value: true, message: "HIVE repository refresh terminal payload reported ok=false." },
        { type: "equals", path: "repository_count", value: HIVE_GOVERNED_REPOSITORIES.length, message: "HIVE repository refresh did not cover all eight governed repositories." },
        { type: "equals", path: "completed_count", value: HIVE_GOVERNED_REPOSITORIES.length, message: "HIVE repository refresh did not complete all eight governed repositories." },
        { type: "equals", path: "failed_count", value: 0, message: "HIVE repository refresh reported one or more failed repositories." },
        {
          type: "arrayKeySetEquals",
          path: "results",
          key: "repository_id",
          values: HIVE_GOVERNED_REPOSITORIES,
          message: "HIVE repository refresh terminal results did not contain the exact governed eight-repository catalogue.",
        },
        { type: "arrayEveryEquals", path: "results", key: "ok", value: true, message: "HIVE repository refresh terminal results contain a failed repository." },
      ],
    },
  },
});

// A daily bootstrap fills missing snapshots; HIVE can also claim one overdue
// monthly recovery using durable evidence, without repeating covered repositories.
const hiveRepositorySnapshotBootstrap = hiveJob({
  id: "hive-repository-snapshot-bootstrap",
  group: "hive-repositories",
  description: "Recover missing governed HIVE repository snapshots and bounded overdue monthly refreshes.",
  schedule: { type: "weekly", days: EVERY_DAY, time: "08:05", timezone: LOCAL_TIME_ZONE, catchUpMinutes: HIVE_DAILY_CATCH_UP_MINUTES },
  targetPath: "/v1/repositories/refresh-all?missing_only=true&recover_overdue=true",
  method: "POST",
  requestRetries: 0,
  consumeFailureWindow: true,
  asyncStatus: {
    responseIdField: "job_id",
    statusPath: "/v1/repositories/refresh-jobs/{id}",
    statusField: "status",
    successStatuses: ["completed"],
    pendingStatuses: ["accepted", "running"],
    failureStatuses: ["completed-with-failures", "failed"],
    terminalResponsePolicy: {
      checks: [
        { type: "equals", path: "ok", value: true, message: "Governed repository bootstrap did not complete successfully." },
        { type: "equals", path: "failed_count", value: 0, message: "One or more governed repository snapshots could not be restored." },
        { type: "arrayEveryEquals", path: "results", key: "ok", value: true, message: "A missing repository failed ingestion or Intelligence." },
      ],
    },
  },
});

const hiveGovernanceJobs = [
  ...hiveGovernanceDailyJobs,
  ...hiveGovernanceWeeklyJobs,
  ...hiveGovernanceMonthlyJobs,
  hiveRepositoryMonthlyRefresh,
  hiveRepositorySnapshotBootstrap,
];


const operationWindowJobs = [
  ...["monday", "tuesday", "wednesday", "thursday", "friday"].map((day) => aimsPostJob({
    id: `operation-${day}-am`,
    group: "operations",
    description: [
      `${day} AM AIMS operating window: all weekday content preparation, including both scheduled Blotato posts;`,
      "Monday also owns weekly blog, ebooks, quiz and the mini-series through its Zernio lane, while Friday also",
      "prepares weekend Zernio content and both scheduled AI Edge weekend editions.",
    ].join(" "),
    schedule: { type: "weekly", days: [day], time: AM_OPERATION_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: AM_OPERATION_CATCH_UP_MINUTES },
    targetPath: `/ops/run/${day}-am`,
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
    requestRetries: 0,
  })),
  aimsPostJob({
    id: "operation-friday-pm",
    group: "operations",
    description: "Friday podcast-only AIMS operating window.",
    schedule: { type: "weekly", days: ["friday"], time: FRIDAY_PM_OPERATION_TIME, timezone: LOCAL_TIME_ZONE, catchUpMinutes: FRIDAY_PM_OPERATION_CATCH_UP_MINUTES },
    targetPath: "/ops/run/friday-pm",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
    requestRetries: 0,
  }),
];


// Governed pre-publication backstops for every AIMS content operation, not just video.
// Keep the legacy job IDs so operational controls and historical receipts still map.
// The original operation receipt is the idempotency boundary. A successful
// window is a no-op; incomplete windows resume only unfinished tasks through
// AIMS's durable receipt and its bounded recovery budget. Never force-replay.
const operationContentBackstops = [
  ...["monday", "tuesday", "wednesday", "thursday", "friday"].flatMap((day) =>
    CONTENT_AM_RECOVERY_SLOTS.map(([time, slot, catchUpMinutes]) => aimsPostJob({
      id: `operation-${day}-am-${slot}-backstop`,
      group: "operations-backstop",
      description: `Reconcile and recover unfinished ${day} AM content, without rerunning confirmed successes.`,
      schedule: { type: "weekly", days: [day], time, timezone: LOCAL_TIME_ZONE,
        catchUpMinutes },
      targetPath: `/ops/run/${day}-am`,
      operationRecoveryOf: `operation-${day}-am`,
      authEnv: "AIMS_API_KEY",
      requiredServices: ["aims"],
      requestRetries: 0,
      consumeFailureWindow: true,
    }))),
  ...PODCAST_FRIDAY_RECOVERY_SLOTS.map(([time, slot, catchUpMinutes]) => aimsPostJob({
    id: `operation-friday-pm-${slot}-backstop`,
    group: "operations-backstop",
    description: "Reconcile and resume the original Friday podcast operation without a duplicate episode.",
    schedule: { type: "weekly", days: ["friday"], time, timezone: LOCAL_TIME_ZONE,
      catchUpMinutes },
    targetPath: "/ops/run/friday-pm",
    operationRecoveryOf: "operation-friday-pm",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
    requestRetries: 0,
    consumeFailureWindow: true,
  })),
];

// Weekend editions have a fixed provider-verified 45-minute delivery window.
// Keep recovery INSIDE that window; server-side durable delivery leases block
// any replay of an already-dispatched or reconciliation-pending email.
const weekendNewsletterBackstops = [
  ...[["saturday", ["17:25", "17:40"]], ["sunday", ["05:25", "05:40"]]].flatMap(([day, times]) =>
    times.map((time, index) => aimsPostJob({
      id: `newsletter-ai-edge-${day}-send-backstop-${index + 1}`,
      group: "newsletter-backstop",
      description: `Reconcile ${day} AI Edge delivery within its provider cut-off; do not generate or double-send.`,
      schedule: { type: "weekly", days: [day], time, timezone: LOCAL_TIME_ZONE, catchUpMinutes: 5 },
      targetPath: `/newsletter/weekend/send/${day}`,
      authEnv: "AIMS_API_KEY",
      requiredServices: ["aims"],
      requestRetries: 0,
      consumeFailureWindow: true,
      responsePolicy: { checks: [{ type: "equals", path: "ok", value: true,
        message: "The weekend edition was neither dispatched nor already confirmed as sent." }] },
    }))),
];


// Optional, bounded evidence slots. Exact provider and owner admission stay in AIMS.
const websiteDiscoveryRecurringJobs = [
  { provider: "seo-metrics-api", flag: "MAST_WEBSITE_DISCOVERY_SEO_RECURRING_ENABLED", weekday: "tuesday", time: "20:15" },
  { provider: "cloro", flag: "MAST_WEBSITE_DISCOVERY_CLORO_RECURRING_ENABLED", weekday: "thursday", time: "21:15" },
  { provider: "crawlgraph", flag: "MAST_WEBSITE_DISCOVERY_CRAWLGRAPH_RECURRING_ENABLED", weekday: "friday", time: "09:40" },
  { provider: "serpapi", flag: "MAST_WEBSITE_DISCOVERY_SERPAPI_RECURRING_ENABLED", weekday: "tuesday", time: "21:15" },
  { provider: "openpagerank", flag: "MAST_WEBSITE_DISCOVERY_OPENPAGERANK_RECURRING_ENABLED", weekday: "wednesday", time: "20:15" },
  { provider: "cloudflare-crawler", flag: "MAST_WEBSITE_DISCOVERY_CLOUDFLARE_CRAWLER_RECURRING_ENABLED", weekday: "thursday", time: "20:15" },
  { provider: "cloudflare-self-identified-crawler", flag: "MAST_WEBSITE_DISCOVERY_CLOUDFLARE_SELF_IDENTIFIED_RECURRING_ENABLED", weekday: "monday", time: "21:15" },
  { provider: "google-index-inspection", flag: "MAST_WEBSITE_DISCOVERY_GOOGLE_INDEX_INSPECTION_RECURRING_ENABLED", weekday: "wednesday", time: "21:15" },
].filter(({ flag }) => boolEnv(flag, false)).map(({ provider, flag, weekday, time }) => ({
  ...aimsPostJob({
    id: `website-discovery-recurring-${provider}`,
    group: "website-discovery-recurring",
    description: `Request at most one approved ${provider} evidence probe in this weekly UTC slot.`,
    schedule: { type: "weekly", days: [weekday], time, timezone: "UTC", catchUpMinutes: 30 },
    targetPath: "/ops/website-discovery/provider-recurring",
    authEnv: "AIMS_API_KEY",
    requiredServices: ["aims"],
    body: { provider },
    localDateField: "slotDate",
    responsePolicy: { checks: [{ type: "websiteDiscoveryRecurring", provider }] },
    requestRetries: 0,
    consumeFailureWindow: true,
  }),
  websiteDiscoveryRecurring: true,
  websiteDiscoveryEnableEnv: flag,
}));

export const baseJobs = [
  ...operationWindowJobs,
  ...operationContentBackstops,
  rssRewrite,
  outreachBatchNext,
  ...outreachScheduledJobs,
  bookFeatureAssessment,
  ...controlledOutreachAcceptanceJobs,
  cloudflareDailyPurge,
  storageHousekeepingWeekly,
  oneComMailboxCleanup,
  commsHubMonthlyHousekeeping,
  commsHubWeeklyIntelligenceReflection,
  commsHubWeeklyQuarantineReview,
  commsHubWeeklyQuarantineTidy,
  podcastRun,
  blogWeeklyBuild,
  blogDailySocialBuild,
  newsletterAiEdgeGenerate,
  newsletterAiEdgeSend,
  ...weekendNewsletterJobs,
  ...weekendNewsletterBackstops,
  ...zernioDailyJobs,
  ...zernioNewsletterPromoJobs,
  ...zernioWeeklyEditorialJobs,
  zernioPodcastPromoBackstop,
  zernioWeeklyQuiz,
  ...monthlyAuditPrimaries,
  ...monthlyAuditRecoveryJobs,
  ...websiteDiscoveryRecurringJobs,
  website170Acceptance,
  ...kdpWeeklyJobs,
  ...kdpRoyaltyFloorJobs,
  ...kdpPrintPricingJobs,
  zernioEbooksWeekly,
  ...blotatoVideoJobs,
  ...blotatoRecoveryJobs,
  healthPing,
  ...hiveGovernanceJobs,
  ...ramsJobs,
  ...koyebPowerJobs,
].map((job) => ({
  ...job,
  // Owner decision, 17 December 2026: do not send routine print writes
  // until Kindle acceptance is independently proved. Preserve the timetable,
  // read-only preflight and the original production contracts for reactivation.
  ...(["/kdp/print/production/run", "/kdp/audit/pricing/print/run"].includes(job.targetPath)
    ? { ownerHold: "kdp-kindle-acceptance-hold" } : {}),
  // Do not let one multi-hour AIMS operation or other accepted async job
  // monopolise the single scheduler tick, starving later content backstops.
  // Only status-polled/durable work uses this mode; normal provider writes
  // remain synchronous and governed by their own idempotency contracts.
  nonBlocking: job.group === "operations"
    || job.group === "operations-backstop"
    || Boolean(job.asyncStatus)
    || job.websiteDiscoveryRecurring === true,
  // These exact-slot backstops must reach AIMS even while the morning
  // operation is still polling the same render. Serialise the backstops
  // with each other; AIMS's slot claim, render lease and credit guard still
  // decide whether to observe or recover the existing paid work.
  executionLane: job.websiteDiscoveryRecurring ? "aims-website-discovery-recurring"
    : job.group === "blotato-recovery" ? "aims-blotato-recovery"
    : ["operations", "operations-backstop", "zernio-newsletter", "zernio-editorial",
      "audits", "kdp", "outreach", "book-feature-outreach"].includes(job.group)
      ? "aims-heavy" : ["email-maintenance", "comms-maintenance"].includes(job.group)
        ? "aims-comms" : job.group === "hive-governance-monthly"
          ? "hive-monthly" : null,
}));

function boolEnv(name, fallback = true) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(String(raw).trim().toLowerCase());
}

function serviceForJob(job) {
  if (job.group?.startsWith("zernio")) return "zernio";
  if (job.group?.startsWith("blotato")) return "blotato";
  if (job.group?.includes("audit")) return "audits";
  if (job.group === "podcast") return "podcast";
  if (job.group === "rss") return "rss";
  if (job.group === "blog") return "blog";
  if (job.group === "newsletter") return "newsletter";
  if (job.group === "outreach") return "outreach";
  if (job.group === "book-feature-outreach") return "outreach";
  if (job.group === "email-maintenance") return "email-maintenance";
  if (job.group === "cloudflare-maintenance") return "cloudflare-maintenance";
  if (job.group === "comms-maintenance") return "comms-maintenance";
  return "suite";
}

function pretriggerUrl(stage, sourceJob, offsetMinutes) {
  const url = new URL(aimsUrl(`/ops/${stage}`));
  url.searchParams.set("service", serviceForJob(sourceJob));
  url.searchParams.set("sourceJob", sourceJob.id);
  url.searchParams.set("sourceGroup", sourceJob.group || "");
  url.searchParams.set("targetPath", sourceJob.targetPath || "");
  url.searchParams.set("offsetMinutes", String(offsetMinutes));
  return url.toString();
}

function pretriggerJob(sourceJob, stage, offsetMinutes) {
  const authEnv = stage === "health" ? null : "AIMS_API_KEY";
  return {
    id: `pretrigger-${sourceJob.id}-${stage}`,
    group: "aims-pretrigger",
    description: `Run ${stage} check ${offsetMinutes} minutes before ${sourceJob.id}.`,
    method: "GET",
    schedule: { type: "pretrigger", sourceJobId: sourceJob.id, offsetMinutes },
    url: pretriggerUrl(stage, sourceJob, offsetMinutes),
    targetUrl: pretriggerUrl(stage, sourceJob, offsetMinutes),
    targetPath: `/ops/${stage}`,
    authEnv,
    managedPretrigger: true,
    pretriggerStage: stage,
    pretriggerOffsetMinutes: offsetMinutes,
    sourceJobId: sourceJob.id,
    sourceTargetPath: sourceJob.targetPath || null,
    serviceOrigin: "aims",
  };
}

function shouldHavePretriggers(job) {
  return job?.authEnv === "AIMS_API_KEY"
    && ["weekly", "monthly", "nth-weekday-monthly", "once"].includes(job.schedule?.type)
    && !job.managedPretrigger
    && !["operations", "operations-backstop", "newsletter-backstop", "website-discovery-recurring"].includes(job.group);
}

function buildPretriggerJobs(sourceJobs) {
  if (!boolEnv("AIMS_PRETRIGGER_CHECKS_ENABLED", true)) return [];

  return sourceJobs
    .filter(shouldHavePretriggers)
    .flatMap((job) => {
      const offsets = job.pretriggerOffsets || { health: 180, preflight: 120, warmup: 30 };
      return [
        pretriggerJob(job, "health", Number(offsets.health ?? 180)),
        pretriggerJob(job, "preflight", Number(offsets.preflight ?? 120)),
        pretriggerJob(job, "warmup", Number(offsets.warmup ?? 30)),
      ];
    });
}

export const pretriggerJobs = buildPretriggerJobs(baseJobs);
export const jobs = [...baseJobs, ...pretriggerJobs];
