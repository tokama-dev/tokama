// The log lines of one step's attempts, for the Log tab. Each attempt is read once when the tab
// opens on it. While an attempt runs, the engine's `attempt_lines` notice (and a return to
// "connected", since events are not replayed) makes the tab ask for the lines after the last one it
// has, so a line is never read twice and none is missed. Answers that arrive out of order are
// merged by line number. Only the newest KEEP_LINES lines of an attempt stay in memory.
import type { LogLine } from "@tokama/core";
import { useEffect, useMemo, useReducer } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { type AttemptLines, KEEP_LINES } from "./log-view.js";

export type LinesState = { readonly kind: "loading" } | { readonly kind: "failed"; readonly message: string } | { readonly kind: "loaded"; readonly lines: readonly LogLine[]; readonly last: number };

export interface StepAttempt {
  readonly attempt: number;
  /** The attempt has not ended: more lines may come. */
  readonly running: boolean;
}

type Action = { readonly type: "reset" } | { readonly type: "failed"; readonly attempt: number; readonly message: string } | { readonly type: "lines"; readonly attempt: number; readonly lines: readonly LogLine[]; readonly last: number };

type State = ReadonlyMap<number, LinesState>;

/** Lines by number: the ones already held and the new ones, each number once, the newest KEEP_LINES. */
export function mergeLines(held: readonly LogLine[], fresh: readonly LogLine[]): LogLine[] {
  const bySeq = new Map<number, LogLine>();
  for (const line of [...held, ...fresh]) bySeq.set(line.seq, line);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-KEEP_LINES);
}

function reduce(state: State, action: Action): State {
  if (action.type === "reset") return new Map();
  const next = new Map(state);
  if (action.type === "failed") {
    // A failed read keeps the lines already shown.
    if (state.get(action.attempt)?.kind !== "loaded") next.set(action.attempt, { kind: "failed", message: action.message });
    return next;
  }
  const held = state.get(action.attempt);
  next.set(action.attempt, { kind: "loaded", lines: mergeLines(held?.kind === "loaded" ? held.lines : [], action.lines), last: Math.max(action.last, held?.kind === "loaded" ? held.last : 0) });
  return next;
}

/** `attempts` is the step's attempts, oldest first. Returns the lines of each, as the tab holds them, and whether any read is still out or failed. */
export function useAttemptLines(
  bridge: TokamaBridge,
  itemId: string,
  stepIndex: number,
  attempts: readonly StepAttempt[],
): { readonly rows: readonly AttemptLines[]; readonly loading: boolean; readonly failed: string | undefined } {
  const [state, dispatch] = useReducer(reduce, new Map() as State);
  // The attempts that exist and whether each runs, as one string: the effect runs again when it changes.
  const shape = attempts.map((entry) => `${entry.attempt}${entry.running ? "r" : "e"}`).join(",");

  // Another step or item starts from nothing; a new attempt or an end only reads again.
  useEffect(() => dispatch({ type: "reset" }), [itemId, stepIndex]);
  useEffect(() => {
    let current = true;
    const held = new Map<number, number>();
    const ask = (attempt: number) => {
      void bridge
        .query({ type: "attempt_lines", itemId, stepIndex, attempt, after: held.get(attempt) ?? 0 })
        .then((reply) => {
          if (!current) return;
          if (!reply.ok) return dispatch({ type: "failed", attempt, message: reply.error.message });
          held.set(attempt, Math.max(held.get(attempt) ?? 0, reply.data.last));
          dispatch({ type: "lines", attempt, lines: reply.data.lines, last: reply.data.last });
        })
        .catch((cause: unknown) => {
          if (current) dispatch({ type: "failed", attempt, message: String(cause) });
        });
    };
    const entries = shape === "" ? [] : shape.split(",").map((part) => ({ attempt: Number(part.slice(0, -1)), running: part.endsWith("r") }));
    for (const entry of entries) ask(entry.attempt);
    const running = new Set(entries.filter((entry) => entry.running).map((entry) => entry.attempt));
    const stopEvents = bridge.onEvent(({ event }) => {
      if (event.type === "attempt_lines" && event.itemId === itemId && event.stepIndex === stepIndex && entries.some((entry) => entry.attempt === event.attempt) && event.last > (held.get(event.attempt) ?? 0)) ask(event.attempt);
    });
    // Notices are not replayed: after a return to "connected" the running attempts are read again (an ended attempt gets lines too, an answer to a question for one, so the notice is taken for any attempt).
    const stopConnection = bridge.onConnection((connection) => {
      if (connection.status === "connected") for (const attempt of running) ask(attempt);
    });
    return () => {
      current = false;
      stopEvents();
      stopConnection();
    };
  }, [bridge, itemId, stepIndex, shape]);

  // The same array while nothing changed, so the log is not drawn and scrolled again for nothing.
  const rows = useMemo(
    () =>
      attempts.flatMap((entry): AttemptLines[] => {
        const lines = state.get(entry.attempt);
        return lines?.kind === "loaded" ? [{ attempt: entry.attempt, lines: lines.lines, last: lines.last, running: entry.running }] : [];
      }),
    [state, shape],
  );
  const failed = attempts.flatMap((entry) => {
    const lines = state.get(entry.attempt);
    return lines?.kind === "failed" ? [lines.message] : [];
  })[0];
  return { rows, loading: attempts.some((entry) => state.get(entry.attempt) === undefined), failed };
}
