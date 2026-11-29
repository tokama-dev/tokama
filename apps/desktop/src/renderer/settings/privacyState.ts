// The state each Privacy row shows, as pure functions of what the window already reads: the update
// state, the diagnostics settings and the sharing info. Nothing here asks the engine or the main
// process for anything new, so opening the page sends nothing. A state is always a word, with a
// symbol when it is not plain, so colour is never the only signal.
import type { DiagnosticsSettings } from "@tokama/core";
import type { SharingInfo } from "../../shared/bridge.js";
import type { UpdateState } from "../../shared/update.js";
import { clock, sameDay, shortDate } from "../format/time.js";
import { type Mark, markOf } from "../ui/status.js";
import { DIAGNOSTICS_HOST, type RowId, span, UPDATE_EVERY_MS, UPDATE_FEED_HOST } from "./privacyFacts.js";

/** The pages a state links to. */
export type Target = "about" | "insights" | "diagnostics" | "workflows" | "ai-clis" | "repos" | "get-started";

export interface Link {
  readonly label: string;
  readonly to: Target;
}

export interface RowState {
  readonly mark?: Mark;
  readonly word: string;
  /** A second line, in the muted tone. */
  readonly note?: string;
  readonly link?: Link;
}

const ON: Mark = markOf("on", "On");
const OFF: Mark = markOf("unknown", "Off");
const WARN: Mark = markOf("warning");
const DONE: Mark = markOf("done");

const LINKS = {
  about: { label: "About › Updates", to: "about" },
  insights: { label: "Insights › Usage", to: "insights" },
  diagnostics: { label: "Settings › Diagnostics", to: "diagnostics" },
  workflows: { label: "Settings › Workflows", to: "workflows" },
  aiClis: { label: "Settings › AI CLIs", to: "ai-clis" },
  repos: { label: "Settings › Repos", to: "repos" },
} as const satisfies Record<string, Link>;

const retry = `${UPDATE_FEED_HOST} did not answer. Tokama tries again in ${span(UPDATE_EVERY_MS)}.`;

function updateState(update: UpdateState | undefined, now: number): RowState {
  const link = LINKS.about;
  if (update === undefined) return { word: "Reading", link };
  switch (update.status) {
    case "unavailable":
      return update.reason === "development"
        ? { mark: OFF, word: "Not in this build", note: "A build you made from source has no update address and checks nothing.", link }
        : update.reason === "platform"
          ? { mark: OFF, word: "Not checking", note: "Updates are manual on this system, so Tokama checks nothing.", link }
          : { mark: OFF, word: "Not checking yet", note: "Tokama checks for updates once it is in the Applications folder.", link };
    case "idle":
      return { mark: ON, word: "On", ...(update.checkedAt !== undefined && { note: `Last check ${sameDay(update.checkedAt, now) ? "today" : shortDate(update.checkedAt)} ${clock(update.checkedAt)} · up to date` }), link };
    case "checking":
      return { mark: ON, word: "On", note: "Checking now.", link };
    case "downloading":
      return { mark: ON, word: "On", note: `Downloading version ${update.version}.`, link };
    case "ready":
      return { mark: ON, word: "On", note: `Version ${update.version} is ready to install.`, link };
    case "installing":
      return { mark: ON, word: "On", note: "Restarting to update.", link };
    case "stalled":
      return { mark: WARN, word: "Update didn't install", note: "Tokama tries again when you quit.", link };
    case "error":
      return update.stage === "check"
        ? { mark: WARN, word: "Last check failed", note: retry, link }
        : update.stage === "download"
          ? { mark: WARN, word: "Last download failed", note: retry, link }
          : { mark: WARN, word: "Update didn't install", note: "Tokama tries again when you quit.", link };
  }
}

/** The state of every row but Usage and diagnostics, which has a switch of its own (`sharingState`). */
export function stateOf(row: Exclude<RowId, "diagnostics">, inputs: { readonly update: UpdateState | undefined; readonly now: number }): RowState {
  switch (row) {
    case "updates":
      return updateState(inputs.update, inputs.now);
    case "agent_calls":
      return { word: "Shown per item", note: "\"Sends\" on every question, \"Sent out\" on every result" };
    case "helpers":
      return { word: "Shown at the button", note: "The line under the button names what goes where" };
    case "plan_limits":
      return { mark: ON, word: "On", link: LINKS.insights };
    case "agent_web":
      return { word: "Off unless a workflow turns it on", link: LINKS.workflows };
    case "login_ai":
      return { mark: ON, word: "On", link: LINKS.aiClis };
    case "login_git":
      return { mark: ON, word: "On" };
    case "push_pr":
      return { word: "Shown on Finish" };
    case "agent_commands":
      return { mark: markOf("on", "Limited"), word: "Limited", note: "Package registries only" };
    case "repo_commands":
      return { mark: WARN, word: "Not limited yet", link: LINKS.repos };
  }
}

/** The Usage and diagnostics row's switch, its state line and its support id. */
export interface SharingView {
  /** No switch and no id: this build or this computer sends nothing. */
  readonly available: boolean;
  /** Undefined while the settings are not read. */
  readonly on: boolean | undefined;
  /** The list of what is shared changed: the switch waits, and "Review and answer" opens the question. */
  readonly review: boolean;
  readonly state: RowState;
  readonly supportId: string | null;
}

/** `deleted`: the receiver confirmed, in this window, the deletion the user asked for. */
export function sharingState(inputs: { readonly settings: DiagnosticsSettings | undefined; readonly info: SharingInfo | undefined; readonly deleted: boolean }): SharingView {
  const { settings, info, deleted } = inputs;
  const link = LINKS.diagnostics;
  if (info !== undefined && !info.available) {
    return { available: false, on: false, review: false, supportId: null, state: { mark: OFF, word: "Not in this build", note: "This build has no address to send to, or TOKAMA_TELEMETRY=0 is set on this computer.", link } };
  }
  if (info === undefined || settings === undefined) return { available: true, on: undefined, review: false, supportId: null, state: { word: "Reading", link } };
  const { answer, listVersion, answeredAt } = settings.sharing;
  if (answer === "share" && listVersion !== info.listVersion) {
    return { available: true, on: false, review: true, supportId: null, state: { mark: OFF, word: "Off · the list of what is shared changed", note: "A new version of the list waits for your answer. Sharing is paused until you answer.", link } };
  }
  if (answer === "share" && settings.supportId !== null) {
    const since = answeredAt === null ? undefined : new Date(answeredAt);
    const date = since === undefined ? "" : ` since ${shortDate(answeredAt!)} ${since.getFullYear()}`;
    return { available: true, on: true, review: false, supportId: settings.supportId, state: { mark: ON, word: `On${date}`, link } };
  }
  const off = (state: RowState): SharingView => ({ available: true, on: false, review: false, supportId: null, state });
  if (settings.pendingForget.length > 0) {
    return off({ mark: WARN, word: "Off · deleting what was sent is waiting", note: `${DIAGNOSTICS_HOST} did not answer. Tokama tries again by itself.`, link });
  }
  if (deleted) return off({ mark: DONE, word: "Off · what was sent is deleted", link });
  if (settings.crashWaiting) return off({ mark: WARN, word: "A crash report is waiting", note: "Not sent. Read it on Diagnostics, then send or delete it.", link });
  if (!settings.collect) return off({ mark: OFF, word: "Collecting is off", note: "Nothing is saved, so there is nothing to send.", link });
  return off({ word: "Nothing is sent by itself.", link });
}
