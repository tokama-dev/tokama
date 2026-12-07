// Id formats.
// - Names are ids the engineer writes in config and workflows (`local-investigator`, `app-insights`):
//   lowercase letters, digits and hyphens, starting with a letter or digit, at most 64 characters.
// - Generated ids are `<prefix>_<lowercase UUID>` (`item_0b9f...`), made by the engine.
import { z } from "zod";

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "must be lowercase letters, digits and hyphens (at most 64)");
const generated = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`), `must be ${prefix}_<uuid>`);

/** The AI CLIs and model hosts Tokama drives. Clients map the id to a label. */
export const AiCliIdSchema = z.enum(["claude-code", "codex-cli", "ollama"]);
export const WorkflowIdSchema = name.brand<"WorkflowId">();
export const AgentIdSchema = name.brand<"AgentId">();
export const RepoIdSchema = name.brand<"RepoId">();
/** Workflow refs are <repo>/<id>; these first words are Tokama's own (built-in and personal workflows), so no repo may take them. */
export const RESERVED_REPO_IDS: readonly string[] = ["builtin", "personal"];
export const ConnectionIdSchema = name.brand<"ConnectionId">();
/** A step's id inside its workflow (`build`); `back: <id>` and references use it. */
export const StepIdSchema = name.brand<"StepId">();
/** A workflow input's id (`ticket`): the step id rule. `{{ inputs.<id> }}` and `start_item` use it. */
export const InputIdSchema = name.brand<"InputId">();
/**
 * A workflow as the engine refers to it: `<repo id>/<workflow id>` for a repo's workflow,
 * `builtin/<workflow id>` for one that ships with Tokama. Two repos can each have a `quick-fix`.
 */
export const WorkflowRefSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}$/, "must be <repo>/<workflow id> or builtin/<workflow id>")
  .brand<"WorkflowRef">();
export const ItemIdSchema = generated("item").brand<"ItemId">();
export const CallIdSchema = generated("call").brand<"CallId">();
/** A question the engine put to the engineer (plan approval, cloud-step approval, retry or stop, quota). */
export const DecisionIdSchema = generated("decision").brand<"DecisionId">();
/** The machine that created a record. Made once per machine and kept in Tokama's home folder. */
export const HostIdSchema = generated("host").brand<"HostId">();
/** One diagnostics entry. */
export const DiagnosticIdSchema = generated("diag").brand<"DiagnosticId">();
/**
 * This install, for diagnostics only: random, never derived from the machine, and replaced when
 * the user resets it. Unlike the host id, it ties no record to a machine for good.
 */
export const InstallIdSchema = generated("install").brand<"InstallId">();
/**
 * The id of one install while it shares usage: `support_<uuid v4>`. Random, never derived from the
 * machine and never made by `newId`, whose UUIDv7 holds the time. It is an opaque string to a receiver.
 */
export const SupportIdSchema = generated("support").brand<"SupportId">();
/** One upload of diagnostics events. */
export const BatchIdSchema = generated("batch").brand<"BatchId">();
/** One run of the engine, from its start to its stop. */
export const SessionIdSchema = generated("session").brand<"SessionId">();
/** An item as events name it: 16 hex of an HMAC with this install's secret salt, so it joins one item's events and cannot be turned back. */
export const ItemCodeSchema = z.string().regex(/^[0-9a-f]{16}$/, "must be 16 hex characters").brand<"ItemCode">();
/** A workflow of the user's own as events name it: made like an item code, so two installs never match. */
export const WorkflowCodeSchema = z.string().regex(/^[0-9a-f]{16}$/, "must be 16 hex characters").brand<"WorkflowCode">();

/** The small AI tasks Tokama runs for itself, by id. Clients map the id to a label. */
export const HelperIdSchema = z.enum(["suggest-checks"]);
/** One run of a helper. */
export const HelperRunIdSchema = generated("hrun").brand<"HelperRunId">();
/** One Try checks run. */
export const CheckTrialIdSchema = generated("trial").brand<"CheckTrialId">();

export type HelperId = z.output<typeof HelperIdSchema>;
export type HelperRunId = z.output<typeof HelperRunIdSchema>;
export type CheckTrialId = z.output<typeof CheckTrialIdSchema>;
export type WorkflowId = z.output<typeof WorkflowIdSchema>;
export type AgentId = z.output<typeof AgentIdSchema>;
export type RepoId = z.output<typeof RepoIdSchema>;
export type ConnectionId = z.output<typeof ConnectionIdSchema>;
export type StepId = z.output<typeof StepIdSchema>;
export type InputId = z.output<typeof InputIdSchema>;
export type WorkflowRef = z.output<typeof WorkflowRefSchema>;
export type ItemId = z.output<typeof ItemIdSchema>;
export type CallId = z.output<typeof CallIdSchema>;
export type DecisionId = z.output<typeof DecisionIdSchema>;
export type HostId = z.output<typeof HostIdSchema>;
export type DiagnosticId = z.output<typeof DiagnosticIdSchema>;
export type InstallId = z.output<typeof InstallIdSchema>;
export type SessionId = z.output<typeof SessionIdSchema>;
export type SupportId = z.output<typeof SupportIdSchema>;
export type BatchId = z.output<typeof BatchIdSchema>;
export type ItemCode = z.output<typeof ItemCodeSchema>;
export type WorkflowCode = z.output<typeof WorkflowCodeSchema>;

/** Milliseconds since the Unix epoch, as the kernel clock returns them. */
export const EpochMsSchema = z.int().nonnegative();

/** A new support id: a random UUID (v4), so it holds no time and nothing of the machine. */
export function newSupportId(): `support_${string}` {
  return `support_${globalThis.crypto.randomUUID()}`;
}

/**
 * A new generated id: `<prefix>_<UUIDv7>`. The first 48 bits are `nowMs`, so ids sort by creation
 * time; the rest is random. Uses Web Crypto, so it runs in every client too.
 */
export function newId<P extends string>(prefix: P, nowMs: number): `${P}_${string}` {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let ms = Math.floor(nowMs);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
