// What Tokama measured about a change that waits for approval: the check commands it ran itself
// on these files, the size of the change and its risk word. The agent's own account is never in
// these rows. Pure functions, tested without React.
import type { Decision, ItemRecord } from "@tokama/core";
import { changeText, touchesText } from "../../shared/risk-words.js";
import { MARKS, type ResultRow, riskRow } from "./result-view.js";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

type Check = NonNullable<ItemRecord["steps"][number]["attempts"]>[number]["checks"][number];

/** The latest attempt, on any step, whose check commands all passed: the result that stands when the asked attempt ran none because they had already passed on the same files. */
function earlierPassed(item: Pick<ItemRecord, "steps">): readonly Check[] | undefined {
  const passed = item.steps.flatMap((step) => step.attempts ?? []).filter((attempt) => attempt.checks.length > 0 && attempt.checks.every((check) => check.passed));
  return passed.at(-1)?.checks;
}

/**
 * The Checks row: the latest attempt's check commands, all passed or how many failed. When that attempt ran
 * none, it says why: the setup failed, they passed earlier on the same files, a later step runs them, or the
 * repo has none.
 */
export function checkedRow(item: Pick<ItemRecord, "steps" | "risk">, decision: Pick<Decision, "stepIndex" | "setupFailed">): ResultRow {
  const label = "Checks";
  const attempt = item.steps[decision.stepIndex]?.attempts?.at(-1);
  let checks: readonly Check[] = attempt?.checks ?? [];
  let detailTail = "run by Tokama on these files";
  if (checks.length === 0) {
    if (attempt?.setup?.passed === false || decision.setupFailed?.when === "checks") {
      return { key: "checked", label, mark: MARKS.warn, text: "Setup failed, so the checks did not run" };
    }
    const earlier = item.risk?.reasons?.includes("no_checks") === false ? earlierPassed(item) : undefined;
    if (earlier === undefined) {
      if (item.steps.slice(decision.stepIndex + 1).some((step) => step.doneWhen === "checks pass")) {
        return { key: "checked", label, mark: MARKS.none, text: "Checks run in a later step" };
      }
      return { key: "checked", label, mark: MARKS.warn, text: "No checks ran", detail: "no check commands to run for this repo", addChecks: true };
    }
    checks = earlier;
    detailTail = "passed earlier on these same files";
  }
  const failed = checks.filter((check) => !check.passed);
  const commands = checks.map((check) => check.command).join(", ");
  if (failed.length === 0) {
    return { key: "checked", label, mark: MARKS.ok, text: `${checks.length} of ${checks.length} ${checks.length === 1 ? "check command" : "check commands"} passed`, checksLink: true, detail: `${commands} · ${detailTail}` };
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
export function measuredRows(item: Pick<ItemRecord, "steps" | "change" | "risk">, decision: Pick<Decision, "stepIndex" | "setupFailed">): ResultRow[] {
  return [checkedRow(item, decision), changedRow(item), riskRow(item)].filter((row) => row !== undefined);
}
