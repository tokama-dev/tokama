// What Tokama measured about a change that waits for approval: the check commands it ran itself
// on these files, the size of the change and its risk word. The agent's own account is never in
// these rows. Pure functions, tested without React.
import type { Decision, ItemRecord } from "@tokama/core";
import { changeText, touchesText } from "../../shared/risk-words.js";
import { MARKS, type ResultRow, riskRow } from "./result-view.js";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The Checks row: the latest attempt's check commands, all passed or how many failed, or that none ran. */
export function checkedRow(item: Pick<ItemRecord, "steps">, decision: Pick<Decision, "stepIndex">): ResultRow {
  const label = "Checks";
  const checks = item.steps[decision.stepIndex]?.attempts?.at(-1)?.checks ?? [];
  if (checks.length === 0) {
    return { key: "checked", label, mark: MARKS.warn, text: "No checks ran", detail: "no check commands to run for this repo", addChecks: true };
  }
  const failed = checks.filter((check) => !check.passed);
  const commands = checks.map((check) => check.command).join(", ");
  if (failed.length === 0) {
    return { key: "checked", label, mark: MARKS.ok, text: `${checks.length} of ${checks.length} ${checks.length === 1 ? "check command" : "check commands"} passed`, checksLink: true, detail: `${commands} · run by Tokama on these files` };
  }
  const named = failed.map((check) => `${check.command} ${check.exitCode === null ? "stopped by a signal" : `exit ${check.exitCode}`}`).join(", ");
  return { key: "checked", label, mark: MARKS.fail, text: `${failed.length} of ${plural(checks.length, "check command")} failed`, checksLink: true, detail: named };
}

/** The Changed row: files and lines, what kinds of files, and that nothing is committed yet. */
function changedRow(item: Pick<ItemRecord, "change">): ResultRow | undefined {
  const { change } = item;
  if (change === undefined) return undefined;
  return { key: "changed", label: "Changed", text: [changeText(change), ...touchesText(change), "nothing committed yet"].join(" · ") };
}

/** The rows of "Tokama measured" on a commit approval. */
export function measuredRows(item: Pick<ItemRecord, "steps" | "change" | "risk">, decision: Pick<Decision, "stepIndex">): ResultRow[] {
  return [checkedRow(item, decision), changedRow(item), riskRow(item)].filter((row) => row !== undefined);
}
