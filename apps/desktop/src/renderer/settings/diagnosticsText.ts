// The words of Settings > Diagnostics: each entry's type, summary, time and size, and the bottom
// bar's lines. Pure, so each state's text is tested without the page. Summaries come from the
// entry's typed fields only; the entry's text is shown as it is elsewhere.
import type { AgentCallReason, DiagnosticEntry, ItemEndReason } from "@tokama/core";
import type { DiagnosticsSendFailure } from "../../shared/bridge.js";
import { backendOf } from "../brand/backends/index.js";
import { clock, dayLabel, dayStart, localDay, monthName } from "../format/time.js";

/** The type filters. A crash counts as an error: the filter has no type of its own for it. */
export type ShownType = "agent_run" | "error" | "warning" | "usage";
export const TYPE_FILTERS = [
  { id: "all", label: "All" },
  { id: "agent_run", label: "Agent run" },
  { id: "error", label: "Error" },
  { id: "warning", label: "Warning" },
  { id: "usage", label: "Usage" },
] as const;
export type TypeFilter = (typeof TYPE_FILTERS)[number]["id"];

export const DATE_FILTERS = [
  { id: "today", label: "Today" },
  { id: "7d", label: "Last 7 days" },
  { id: "30d", label: "Last 30 days" },
  { id: "all", label: "All" },
] as const;
export type DateFilter = (typeof DATE_FILTERS)[number]["id"];

export const shownType = (entry: DiagnosticEntry): ShownType => {
  switch (entry.type) {
    case "crash":
      return "error";
    case "agent_call":
    case "item_outcome":
      return "agent_run";
    // A start of Tokama is a count, like the daily summary.
    case "session_start":
      return "usage";
    case "error":
    case "warning":
    case "usage":
      return entry.type;
  }
};

export const TYPE_WORD: Record<ShownType, string> = { agent_run: "Agent run", error: "Error", warning: "Warning", usage: "Usage" };

const SOURCE_WORD = { engine: "engine", desktop: "app", renderer: "window" } as const;
const WHERE_WORD = {
  uncaught: "not caught",
  unhandled_rejection: "not caught",
  request: "while answering a request",
  startup: "at start",
  recovery: "while recovering items",
  storage: "in item storage",
  shutdown: "at shutdown",
} as const;
const WARNING_WORD = {
  item_not_loaded: "An item's log did not load",
  index_rebuilt: "The usage database was rebuilt",
  renderer_unresponsive: "The window stopped answering for a while",
  update_check_failed: "The check for an update failed",
  update_download_failed: "The download of an update failed",
  update_install_failed: "An update could not be installed",
} as const;
const CRASH_WORD = {
  unclean_exit: "stopped unexpectedly",
  crashed: "crashed",
  oom: "ran out of memory",
  killed: "was killed",
  launch_failed: "did not start",
  integrity_failure: "failed a code integrity check",
  abnormal_exit: "stopped unexpectedly",
  memory_eviction: "was closed to free memory",
} as const;
const CRASH_SUBJECT = { engine: "Engine", desktop: "Tokama", renderer: "Window" } as const;
/** Why an agent run or an item ended as it did; `ok` has no reason to say. */
const REASON_WORD: Record<AgentCallReason | ItemEndReason, string> = {
  ok: "",
  loop_guard: "loop guard",
  silent: "no output for too long",
  tool_silent: "a tool call without output",
  turn_cap: "turn limit",
  timeout: "time limit",
  user_stopped: "stopped by you",
  engine_restart: "engine restarted",
  quota: "plan quota used up",
  rate_limit: "rate limit",
  auth: "not logged in",
  crash: "the AI tool crashed",
  sandbox_refused: "the sandbox refused a call",
  cli_missing: "AI tool not found",
  output_unreadable: "output not readable",
  other: "another reason",
  checks_failed: "checks failed",
  setup_failed: "setup failed",
};
const OUTCOME_WORD = { done: "done", no_action_needed: "needed no action", failed: "failed", stopped: "stopped" } as const;

/** A step by its id ("write-tests" is "Write tests"), or by its place in a workflow of the user's own. */
const stepWord = ({ id, index }: { readonly id: string | null; readonly index: number }): string => {
  if (id === null) return `Step ${index}`;
  const words = id.replace(/[-_]+/g, " ").trim();
  return words === "" ? `Step ${index}` : words.charAt(0).toUpperCase() + words.slice(1);
};

/** One line about the entry, from its typed fields. */
export function summary(entry: DiagnosticEntry): string {
  switch (entry.type) {
    case "error":
      return `${entry.name} in the ${SOURCE_WORD[entry.source]}, ${WHERE_WORD[entry.where]}`;
    case "warning":
      return WARNING_WORD[entry.code];
    case "usage": {
      const [, month, day] = entry.day.split("-").map(Number);
      return `Daily usage summary for ${day} ${monthName(month ?? 1)}`;
    }
    case "crash":
      return `${CRASH_SUBJECT[entry.source]} ${CRASH_WORD[entry.kind]}`;
    case "session_start":
      return "Tokama started";
    case "agent_call": {
      const reason = REASON_WORD[entry.reason];
      const cli = `${backendOf(entry.cli.id).name}${entry.cli.version === null ? "" : ` ${entry.cli.version}`}`;
      return `${stepWord(entry.step)} ${entry.result}${reason === "" ? "" : `: ${reason}`} · ${cli}${entry.attempt > 1 ? ` · attempt ${entry.attempt}` : ""}`;
    }
    case "item_outcome": {
      const reason = entry.reason === null ? "" : REASON_WORD[entry.reason];
      return `Item ${OUTCOME_WORD[entry.outcome]}${reason === "" ? "" : `: ${reason}`}${entry.endedAt === null ? "" : ` · at ${stepWord(entry.endedAt)}`}`;
    }
  }
}

/** "Today 14:52", "Yesterday 18:40", or "Mon 23 Nov" before that; local time. */
export function timeLabel(at: number, now: number): string {
  const day = dayLabel(localDay(at), now);
  return day === "Today" || day === "Yesterday" ? `${day} ${clock(at)}` : day;
}

/** The text's size: "0.6 KB", "1.1 KB". */
export function sizeLabel(text: string): string {
  const kb = new TextEncoder().encode(text).byteLength / 1024;
  return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
}

/** Whether an entry recorded at `at` shows under the date filter. */
export function inDateRange(at: number, filter: DateFilter, now: number): boolean {
  switch (filter) {
    case "all":
      return true;
    case "today":
      return at >= dayStart(now);
    case "7d":
      return at >= dayStart(now, 6);
    case "30d":
      return at >= dayStart(now, 29);
  }
}

const entries = (count: number) => (count === 1 ? "1 entry" : `${count} entries`);

export const sendLabel = (count: number) => `Send all (${count})`;
export const sendingLine = (count: number) => `Sending all ${entries(count)}…`;
export const sentLine = (count: number, kept = 0) =>
  kept === 0 ? `Sent ${entries(count)}. ${count === 1 ? "It was" : "They were"} removed from this computer.` : `Sent ${entries(count)}. ${entries(kept)} couldn’t be removed from this computer and may be sent again.`;
/** The sent entries' report ids, as one text to show and copy. */
export const reportIdText = (reports: readonly string[]) => reports.join(", ");

export const FAILURE_REASON: Record<DiagnosticsSendFailure, string> = {
  timeout: "tokama.dev didn’t answer within 30 seconds.",
  network: "tokama.dev couldn’t be reached. Check the connection.",
  rate_limited: "tokama.dev has too many reports right now; try again in a minute.",
  busy_today: "The server is busy today; try tomorrow.",
  too_large: "They are larger than tokama.dev takes.",
  rejected: "tokama.dev didn’t accept them.",
  unsupported: "tokama.dev didn’t accept how they were packed.",
  server: "tokama.dev couldn’t store them.",
  bad_reply: "tokama.dev’s answer didn’t confirm they were stored.",
  not_connected: "The engine isn’t running.",
  no_receiver: "This development build sends to no server.",
  sharing_on: "Sharing is on, so entries go by themselves.",
  sharing_off: "Sharing is off.",
  busy: "A send is running already.",
  nothing: "Nothing was waiting.",
};

/** `detail`: the receiver's own short reason for a refusal, shown after the plain words. */
export const failedLine = (count: number, reason: DiagnosticsSendFailure, detail?: string) =>
  `Couldn’t send ${entries(count)}. ${reason === "rejected" && detail !== undefined ? `tokama.dev didn’t accept them: ${detail.replace(/\.$/, "")}.` : FAILURE_REASON[reason]} ${count === 1 ? "It is" : "They are"} kept here.`;
