// Only an exact pre-publication QA failure is eligible for a recovery incident.
export function publishingRecoverySignal(job, result) {
  const operation = result?.operationJob;
  if (result?.ok !== false || job?.targetPath !== "/ops/run/friday-pm"
      || !["operations", "operations-backstop"].includes(job.group)
      || !["failed", "completed-with-failures"].includes(operation?.status)
      || !/^[a-f0-9]{40}$/.test(operation.executionRevision || "")) return null;
  const match = /^(\d{4}-\d{2}-\d{2}):friday-pm$/.exec(operation.id || "");
  if (!match) return null;
  const failures = (operation.results || []).filter((task) => task?.ok === false);
  if (failures.length !== 1) return null;
  const task = failures[0];
  if (task.name !== "podcast" || task.reason !== "PODCAST_TRANSCRIPT_QA_EXHAUSTED"
      || task.retryable !== false || task.sessionId !== `TT-${match[1]}`) return null;
  return {
    event_id: `mast:publishing:${operation.id}:podcast:${operation.executionRevision}`,
    service: "AIMS", event_type: "publishing_slot_failure", status: "failed",
    release_id: operation.executionRevision, severity: "critical",
    title: "Podcast pre-publication QA exhausted",
    details: { operation_id: operation.id, session_id: task.sessionId,
      task: "podcast", reason: task.reason },
  };
}
