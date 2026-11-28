// What Settings > Diagnostics says about sharing, as pure functions of what the page reads: the
// diagnostics settings, the sharing info, the sender's status and the entries with their marks.
// The line under the title in each state, and each entry's Sent word. Pure, so every state's text
// is tested without the page.
import type { DiagnosticsSettings } from "@tokama/core";
import type { DiagnosticsItem, DiagnosticsSendFailure, SharingInfo, SharingStatus } from "../../shared/bridge.js";
import { clock, dayLabel, localDay, sameDay, shortDate } from "../format/time.js";
import { type Mark, markOf } from "../ui/status.js";
import { FAILURE_REASON } from "./diagnosticsText.js";
import { DIAGNOSTICS_HOST, SHARING_SEND_EVERY_MS, span } from "./privacyFacts.js";

/** With no send for this long, the entries older than the store keeps are gone unsent. */
const KEPT_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Where sharing stands for this page. `on`: entries go by themselves. `paused`: the answer is Share but
 * nothing is sent (the list of what is shared changed and waits for an answer, or this computer sends nothing).
 * `off`: Send all is how entries leave. `unknown`: the settings are not read.
 */
export type SharingPhase = "on" | "paused" | "off" | "unknown";

export function sharingPhase(settings: DiagnosticsSettings | undefined, info: SharingInfo | undefined): SharingPhase {
  if (settings === undefined || info === undefined) return "unknown";
  if (settings.sharing.answer !== "share") return "off";
  return info.available && settings.sharing.listVersion === info.listVersion && settings.supportId !== null ? "on" : "paused";
}

/** What an entry's Sent cell is: a time (sent), still to go, or never going (not sent). */
export type SentState = "sent" | "waiting" | "not_sent";

export interface SentCell {
  readonly state: SentState;
  readonly mark: Mark;
  /** The cell's word: a time, "Waiting" or "Not sent". */
  readonly word: string;
  /** One line for the detail: what the state means. */
  readonly gloss: string;
  /** The time of the send, in full. */
  readonly at?: number;
}

const SENT: Mark = markOf("passed", "Sent");
const WAITING: Mark = markOf("waiting", "Waiting");
const NOT_SENT: Mark = markOf("unknown", "Not sent");

/** A time as a clock on `now`'s day, and as a short date on any other. */
export const sentWord = (at: number, now: number): string => (sameDay(at, now) ? clock(at) : shortDate(at));

/**
 * The Sent cell of an entry, or undefined when the column says nothing: sharing is off, or paused, and
 * no send took the entry. An entry a send took keeps its time in every phase.
 */
export function sentCell(item: DiagnosticsItem, settings: DiagnosticsSettings | undefined, phase: SharingPhase, now: number): SentCell | undefined {
  const { mark } = item;
  if (mark?.state === "sent") return { state: "sent", mark: SENT, word: sentWord(mark.at, now), gloss: "Sent by itself at that time. The entry stays in the list so you can read what went out.", at: mark.at };
  if (mark?.state === "not_sent") return { state: "not_sent", mark: NOT_SENT, word: "Not sent", gloss: "The server refused it three times. It stays here and does not block the others." };
  if (phase !== "on" || settings === undefined) return undefined;
  // Automatic sends take the entries recorded after the answer; 0 means every entry.
  if (settings.sharingSince === 0 || (settings.sharingSince !== null && item.entry.at > settings.sharingSince)) return { state: "waiting", mark: WAITING, word: "Waiting", gloss: "Goes with the next send." };
  return { state: "not_sent", mark: NOT_SENT, word: "Not sent", gloss: "Recorded before sharing was on." };
}

/** The entries a send may still take: not one a send took. This is what Send all offers and counts. */
export const manualItems = (items: readonly DiagnosticsItem[]): DiagnosticsItem[] => items.filter((item) => item.mark?.state !== "sent");

/** The entries waiting for the next automatic send. */
export const waitingItems = (items: readonly DiagnosticsItem[], settings: DiagnosticsSettings | undefined, phase: SharingPhase, now: number): DiagnosticsItem[] =>
  items.filter((item) => sentCell(item, settings, phase, now)?.state === "waiting");

/** The entries that Send these N too would add: recorded before the answer, not sent, not refused. */
export const earlierItems = (items: readonly DiagnosticsItem[], settings: DiagnosticsSettings): DiagnosticsItem[] =>
  settings.sharingSince === null || settings.sharingSince === 0 ? [] : items.filter((item) => item.mark === undefined && item.entry.at <= settings.sharingSince!);

const entries = (count: number) => (count === 1 ? "1 entry" : `${count} entries`);

/** "today 14:35", "yesterday 18:10", or "Mon 23 Nov 09:00": a time inside a sentence. */
export function when(at: number, now: number): string {
  const label = dayLabel(localDay(at), now);
  return label === "Today" || label === "Yesterday" ? `${label.toLowerCase()} ${clock(at)}` : `${label} ${clock(at)}`;
}

/** The time until a try, as "less than a minute", "5 minutes" or "2 hours": rounded up, so it never says 0. */
export function inTime(ms: number): string {
  const minutes = Math.ceil(Math.max(0, ms) / 60_000);
  if (minutes < 2) return "a minute";
  if (minutes <= 90) return span(minutes * 60_000);
  return span(Math.ceil(minutes / 60) * 60 * 60_000);
}

/** What the line offers to do. */
export type LineAction = "try_now" | "include_earlier" | "privacy";

export interface Line {
  readonly mark: Mark;
  /** The first words, in bold. */
  readonly lead: string;
  readonly text?: string;
  /** The words that go after the text at the right: the last send and what waits. */
  readonly tail?: string;
  readonly action?: { readonly kind: LineAction; readonly label: string };
}

export interface LineInputs {
  /** Undefined while not read. */
  readonly settings: DiagnosticsSettings | undefined;
  readonly info: SharingInfo | undefined;
  readonly status: SharingStatus;
  readonly items: readonly DiagnosticsItem[];
  readonly now: number;
  /** Send now was pressed, for this many entries. */
  readonly sendingNow?: number | undefined;
  /** A line of the page's own, after something that did not work. */
  readonly notice?: string | undefined;
}

const SENDING: Mark = markOf("checking", "sending");
const ON: Mark = markOf("on", "On");
const OFF: Mark = markOf("unknown", "Off");
const WARN: Mark = markOf("warning");
const FAILED: Mark = markOf("failed");

/** Why the background send failed, in the words under the line. */
const failureWords = (reason: DiagnosticsSendFailure): string => (reason === "timeout" || reason === "network" ? `${DIAGNOSTICS_HOST} did not answer.` : FAILURE_REASON[reason]);

/** The line under the title. Undefined while the settings or the sharing info are not read. */
export function sharingLine(inputs: LineInputs): Line | undefined {
  const { settings, info, status, items, now } = inputs;
  const phase = sharingPhase(settings, info);
  if (settings === undefined || info === undefined || phase === "unknown") return undefined;
  const toPrivacy: Line["action"] = { kind: "privacy", label: "Settings › Privacy" };
  if (phase === "off") {
    return { mark: OFF, lead: "Sharing is off.", text: "Nothing is sent until you press Send all.", ...(info.available && { action: { kind: "privacy" as const, label: "Turn on sharing in Settings › Privacy" } }) };
  }
  if (phase === "paused") {
    return {
      mark: OFF,
      lead: "Sharing is paused.",
      text: info.available ? "The list of what is shared changed. Nothing is sent until you answer." : "This computer sends nothing: TOKAMA_TELEMETRY=0 is set, or this build has no address.",
      ...(info.available && { action: toPrivacy }),
    };
  }
  if (inputs.notice !== undefined) return { mark: FAILED, lead: inputs.notice };
  const waiting = waitingItems(items, settings, phase, now);
  if (inputs.sendingNow !== undefined || status.sending) return { mark: SENDING, lead: `Sending ${entries(inputs.sendingNow ?? waiting.length)}…` };
  const sentTimes = items.flatMap((item) => (item.mark?.state === "sent" ? [item.mark.at] : []));
  const lastSent = sentTimes.length === 0 ? undefined : Math.max(...sentTimes);
  // The sender has failed for 30 days while entries wait: the store keeps 30 days, so the oldest are gone unsent.
  // Only a failure the sender saw counts: an app that was closed for a month failed at nothing.
  if (waiting.length > 0 && status.failing !== undefined && now - status.failing.since >= KEPT_DAYS * DAY_MS) {
    return { mark: WARN, lead: "No connection for 30 days or more.", text: "The oldest entries were dropped to stay within 30 days and 2 MB. They were never sent." };
  }
  // With nothing waiting (the list was cleared) the failure has nothing to say.
  if (status.failing !== undefined && waiting.length > 0) {
    const { since: failedAt, reason, retryAt } = status.failing;
    return {
      mark: WARN,
      lead: `Could not send since ${when(failedAt, now)}.`,
      text: `${failureWords(reason)} ${waiting.length === 1 ? "1 entry waits" : `${waiting.length} entries wait`} here. Tokama tries again in ${inTime(retryAt - now)}.`,
      action: { kind: "try_now", label: "Try now" },
    };
  }
  const earlier = settings.canIncludeEarlier ? earlierItems(items, settings) : [];
  if (earlier.length > 0 && settings.sharing.answeredAt !== null) {
    return {
      mark: ON,
      lead: `Sharing is on since ${when(settings.sharing.answeredAt, now)}.`,
      text: `${entries(earlier.length)} from before that ${earlier.length === 1 ? "is" : "are"} still here and ${earlier.length === 1 ? "was" : "were"} not sent.`,
      action: { kind: "include_earlier", label: `Send these ${earlier.length} too` },
    };
  }
  return {
    mark: ON,
    lead: "Sharing is on.",
    text: `Entries are sent by themselves, about every ${span(SHARING_SEND_EVERY_MS)}.`,
    tail: `${lastSent === undefined ? "Nothing sent yet" : `Last sent ${when(lastSent, now)}`} · ${waiting.length === 0 ? "nothing waiting" : `${waiting.length} waiting`}`,
  };
}
