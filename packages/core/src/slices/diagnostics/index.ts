// Diagnostics: errors, warnings, usage counts, crashes and usage events, cleaned and kept on this machine.
export { BODY_OVERHEAD_BYTES, type BatchHeader, diagnosticsBody, entryBodyBytes, entryText, eventsBatchText } from "./body.js";
export {
  basedOn,
  type CallEnd,
  type CallProblem,
  callReason,
  callResult,
  type GuardStop,
  type KnownWorkflow,
  modelLabel,
  PUBLIC_LOCAL_MODELS,
  reposRange,
  runFailureReason,
  type StepSignature,
  stepRef,
  workflowEventRef,
  type WorkflowSubject,
} from "./events.js";
export { cleanStack, describeThrown, fingerprint, nameOfStack, PLACEHOLDERS, redactText, type RedactionContext, stackWithoutMessage } from "./redact.js";
export { diagnosticsDirOf, markStoppedByApp, STOPPED_BY_APP_FILE, STOPPED_BY_APP_MAX_AGE_MS, takeStoppedByApp, unmarkStoppedByApp } from "./stopped-by-app.js";
export { DiagnosticsStore, ENTRIES_FILE, OUTBOX_FILE, RUNNING_FILE, SETTINGS_FILE, utcDay, type DeleteTarget, type DiagnosticsFilter, type DiagnosticsStoreOptions, type SettingsChange } from "./store.js";
export { SAMPLE_MACHINE, sampleBatch, sampleEvents } from "./samples.js";
