// What Tokama measured about a change that waits for approval: the check commands it ran itself
// on these files, the size of the change and its risk word. The agent's own account is never in
// these rows. Pure functions, tested without React.
import type { Decision, ItemRecord, Setup } from "@tokama/core";
import { changeText, touchesText } from "../../shared/risk-words.js";
import { MARKS, type ResultRow, reviewedRow, riskRow } from "./result-view.js";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

type Check = NonNullable<ItemRecord["steps"][number]["attempts"]>[number]["checks"][number];

/**
 * The Checks row: the latest attempt's check commands, all passed or how many failed. When that attempt ran
 * none, it says why: the setup failed, the engine says they passed on this very tree in an earlier attempt, the
 * engine says a later step runs them (`laterChecks`), or no step does: then the repo has some or has none (the
 * link to add some shows only when `setup` says so).
 */
export function checkedRow(item: Pick<ItemRecord, "steps" | "repoIds">, decision: Pick<Decision, "stepIndex" | "setupFailed" | "checked" | "laterChecks">, setup?: Setup): ResultRow {
  const label = "Checks";
  const attempt = item.steps[decision.stepIndex]?.attempts?.at(-1);
  let checks: readonly Check[] = attempt?.checks ?? [];
  let detailTail = "run by Tokama on these files";
  if (checks.length === 0) {
    if (attempt?.setup?.passed === false || decision.setupFailed?.when === "checks") {
      return { key: "checked", label, mark: MARKS.warn, text: "Setup failed, so the checks did not run" };
    }
    const earlier = decision.checked === undefined ? undefined : item.steps[decision.checked.stepIndex]?.attempts?.find((candidate) => candidate.attempt === decision.checked!.attempt)?.checks;
    if (earlier === undefined || earlier.length === 0) {
      const repo = setup?.repos.find((candidate) => candidate.id === item.repoIds[0]);
      // `repo` names a later step that takes the repo's commands: it runs something only while the repo lists some, read from the live setup.
      if (decision.laterChecks === "listed" || (decision.laterChecks === "repo" && repo !== undefined && repo.checks.length > 0)) return { key: "checked", label, mark: MARKS.none, text: "Checks run in a later step" };
      if (repo !== undefined && repo.checks.length > 0) return { key: "checked", label, mark: MARKS.warn, text: "No checks ran · no step of this workflow runs them" };
      return { key: "checked", label, mark: MARKS.warn, text: "No checks ran", detail: "no check commands to run for this repo", ...(repo !== undefined && repo.checks.length === 0 && { addChecks: true }) };
    }
    checks = earlier;
    detailTail = "passed earlier on these same files";
  }
  const failed = checks.filter((check) => !check.passed);
  const commands = checks.map((check) => check.command).join(", ");
  if (failed.length === 0) {
    return { key: "checked", label, mark: MARKS.ok, text: `${checks.length} of ${checks.length} ${checks.length === 1 ? "check command" : "check commands"} passed`, checksLink: true, detail: `${commands} · ${detailTail}` };
  }
  const named = failed.map((check) => (attempt?.result === "run_failed" ? check.command : `${check.command} ${check.exitCode === null ? "stopped by a signal" : `exit ${check.exitCode}`}`)).join(", ");
  return { key: "checked", label, mark: MARKS.fail, text: `${failed.length} of ${plural(checks.length, "check command")} failed`, checksLink: true, detail: named };
}

/** The Changed row: files and lines, what kinds of files, and that nothing is committed yet. */
function changedRow(item: Pick<ItemRecord, "change"> & Partial<Pick<ItemRecord, "commitsNothing">>): ResultRow | undefined {
  const { change } = item;
  if (change === undefined) return undefined;
  return { key: "changed", label: "Changed", text: [changeText(change), ...touchesText(change), item.commitsNothing === true ? "this workflow commits nothing" : "nothing committed yet"].join(" · ") };
}

/** The Reviewed row, when the workflow has a review step: the Risk row already says "no review step" when it has none. */
function reviewerRow(item: Pick<ItemRecord, "steps"> & Partial<Pick<ItemRecord, "notes">>, setup: Setup | undefined): ResultRow | undefined {
  return item.steps.some((step) => step.doneWhen === "reviewer approves") ? reviewedRow(item as ItemRecord, setup, true) : undefined;
}

/** The rows of "Tokama measured" on a commit approval. */
export function measuredRows(item: Pick<ItemRecord, "steps" | "change" | "risk" | "repoIds"> & Partial<Pick<ItemRecord, "notes" | "commitsNothing">>, decision: Pick<Decision, "stepIndex" | "setupFailed" | "checked" | "laterChecks">, setup?: Setup): ResultRow[] {
  // A workflow that commits nothing runs no checks before a commit: no Checks row warns about one.
  return [item.commitsNothing === true ? undefined : checkedRow(item, decision, setup), reviewerRow(item, setup), changedRow(item), riskRow(item, setup)].filter((row) => row !== undefined);
}
