// What the rail's AI tool buttons say in words: which tools an agent works on now, and each
// button's accessible name. Pure functions that take the clock as an argument.
import type { AiCliId, CliPlan, ItemRecord, Setup } from "@tokama/core";
import { workingAgent } from "../agent/agent-info.js";
import { LEVEL_SPOKEN, limitTail, type NoReading, type Ring, windowWords } from "../insights/usage-model.js";
import { cliName } from "../model.js";

/**
 * The agents working on each AI tool now, by name, each once, in item order. An agent works when its
 * row shows the breathing badge (`workingAgent`); a step Tokama checks itself, a waiting item and an
 * ended one count for nothing. Helper runs (check suggestions, summaries) are not items and do not count.
 */
export function runningTools(items: readonly Pick<ItemRecord, "workflowId" | "state" | "steps">[], setup: Setup | undefined): ReadonlyMap<AiCliId, readonly string[]> {
  const running = new Map<AiCliId, string[]>();
  for (const item of items) {
    const info = workingAgent(item, setup);
    if (info?.cliId === undefined) continue;
    const names = running.get(info.cliId) ?? [];
    if (!names.includes(info.name)) names.push(info.name);
    running.set(info.cliId, names);
  }
  return running;
}

const WHY: Readonly<Record<NoReading, string>> = {
  logged_out: "logged out",
  not_installed: "not found",
  loading: "usage not loaded yet",
  local: "runs on this machine, no plan limit",
  pay_per_use: "pays per use, no plan limit",
  unknown: "plan windows unknown",
};

/**
 * The button's accessible name: "Claude Code · 68% of the weekly window used, high · running: Builder".
 * A tool at its limit says the limit sentence instead of the percentage.
 */
export function toolName(cliId: AiCliId, ring: Ring, running: readonly string[], plan: CliPlan | undefined, now: number): string {
  const name = cliName(cliId);
  let state: string;
  if (ring.kind === "none") state = WHY[ring.why];
  else if (ring.level === "limit") state = limitTail(plan, now) ?? `${ring.percent}% of the ${windowWords(ring.window)} window used, ${LEVEL_SPOKEN.limit}`;
  else state = `${ring.percent}% of the ${windowWords(ring.window)} window used${ring.level === "ok" ? "" : `, ${LEVEL_SPOKEN[ring.level]}`}`;
  return [name, state, running.length === 0 ? undefined : `running: ${running.join(", ")}`].filter((part) => part !== undefined).join(" · ");
}
