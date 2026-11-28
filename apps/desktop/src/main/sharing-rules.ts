// Which entries may go where, as pure functions. The invariant they keep: an entry that went, or
// could go, in a shared batch (under a support id) never goes in a manual batch (no id), because
// the receiver keys rows on the entry id and a second copy would tie a report id to the support id.
// Sharing is turned off by the main process only, so these two rules are the whole story; change
// them here.
import { type DiagnosticEntry, type DiagnosticId, type DiagnosticsList, type DiagnosticsSettings, SHARING_LIST_VERSION } from "@tokama/core";

/** Whether entries go out by themselves now: the answer is Share for the current list and an id exists. */
export const sharesNow = (settings: DiagnosticsSettings): boolean => settings.sharing.answer === "share" && settings.sharing.listVersion === SHARING_LIST_VERSION && settings.supportId !== null;

/** Whether the answer is Share at all, for any list: Send all is not offered then, whether sending is paused for a newer list or not. */
export const answerIsShare = (settings: DiagnosticsSettings): boolean => settings.sharing.answer === "share";

/**
 * When sharing is turned off, the entries recorded while it was on and not yet sent are deleted
 * from this computer: `unsent` is what the engine lists as still sendable, taken before the
 * answer changes. Nothing is deleted when sharing was not on (every older entry is "unsent" then).
 */
export function idsToDeleteOnTurnOff(settings: DiagnosticsSettings, unsent: readonly DiagnosticEntry[]): DiagnosticId[] {
  return answerIsShare(settings) && settings.sharingSince !== null ? unsent.map((entry) => entry.id) : [];
}

/** What Send all may take from `entries`: not an entry a shared batch took. */
export const manualSendable = (entries: readonly DiagnosticEntry[], marks: DiagnosticsList["marks"]): DiagnosticEntry[] => entries.filter((entry) => marks[entry.id]?.state !== "sent");
