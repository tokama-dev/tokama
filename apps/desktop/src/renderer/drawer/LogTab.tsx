// The Log tab: what the agent does while it works, one step at a time. A picker holds the item's
// agent steps; the picked step shows its attempts' log lines in order, each line a time, a kind
// word and text. While the step runs the tab follows the newest line, and scrolling up or Pause
// stops that ("N new lines · Jump to end" goes back). A finished step shows the same lines from
// the saved record under one counted line. Every text is the engine's and is drawn as React text,
// never as HTML or Markdown; the only links are Tokama's own: Diff →, Checks → and Needs you →.
import type { FlagKind, ItemRecord, LogLineRef, Setup } from "@tokama/core";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { formatDuration } from "../format/duration.js";
import { clock, clockSeconds } from "../format/time.js";
import { Button } from "../ui/Button.js";
import { Placeholder } from "../ui/EmptyState.js";
import { LiveDot } from "../ui/LiveDot.js";
import { markOf, StatusMark } from "../ui/status.js";
import { type TermRow, TermLog } from "../ui/TermLog.js";
import { useNow } from "../useNow.js";
import { agentSteps } from "./attempt-view.js";
import { agoText, notCountedOf, ranText, rowsOf, serversOf, spanText, sumRan, usedText } from "./log-view.js";
import { OpenFile } from "./OpenFile.js";
import { trackOf } from "./progress-view.js";
import { useAttemptLines } from "./useAttemptLines.js";

const TEXT = {
  none: "No agent has run yet. What it does appears here as it works.",
  notRun: "This step has not run yet.",
  loading: "Loading the log",
  failed: (message: string) => `Could not load the log: ${message}`,
  noLines: "No lines yet.",
  steps: "Step",
  log: (step: string, live: boolean) => `${step}, ${live ? "live" : "finished"}`,
  following: "Following",
  follow: "Follow",
  pause: "Pause",
  paused: "Paused",
  live: (ago: string | undefined) => (ago === undefined ? "Live" : `Live · last line ${ago}`),
  pausedAt: (time: string) => `Paused at ${time}`,
  newLines: (count: number) => (count === 0 ? "Jump to end ↓" : `${count} new ${count === 1 ? "line" : "lines"} · Jump to end ↓`),
  ended: (time: string | undefined) => (time === undefined ? "Ended · nothing is running" : `Ended ${time} · nothing is running`),
  total: (count: number) => `${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"} · text only`,
  gap: (count: number, attempt: number, first: boolean) => `${first ? "The first " : ""}${count.toLocaleString("en-US")} ${count === 1 ? "line" : "lines"} of attempt ${attempt} ${count === 1 ? "is" : "are"} in the saved file · `,
  running: (time: string) => `running ${time}`,
  moreLines: (count: number) => `${count} more ${count === 1 ? "line" : "lines"} ▾`,
  fewerLines: "fewer lines ▴",
  notKept: (count: number) => ` · ${count} more ${count === 1 ? "line" : "lines"} are not kept in the log`,
  diff: "Diff →",
  checks: "Checks →",
  needsYou: "Needs you →",
  attempts: (count: number) => `${count} ${count === 1 ? "attempt" : "attempts"}`,
} as const;

const PAUSE = "⏸"; // status-guard: not a status: it is the button's picture

/** The words of a step's state on its picker button and in the counted line. */
const stateWord = (word: string): string => (word === "passed" ? "done" : word);

export interface LogTabProps {
  readonly bridge: TokamaBridge;
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  readonly full: boolean;
  /** Picks this step, again for each new `seq`: a stopped step's "See the log". */
  readonly focus?: { readonly stepIndex: number; readonly seq: number } | undefined;
  /** The item has a Diff tab to lead to; without one, no line has a "Diff →". */
  readonly canShowDiff: boolean;
  /** "Diff →" on an edit, at its file, or on a flag line, cut to its flag. */
  readonly onShowDiff: (path?: string, flag?: FlagKind) => void;
  /** "Checks →" on a check line: the Checks tab with that step's attempt open. */
  readonly onShowChecks: (at: { readonly stepIndex: number; readonly attempt: number }) => void;
  /** "Needs you →" on a question that waits for an answer: the card above the tabs. */
  readonly onShowNeedsYou: () => void;
  /** Whether the picked step runs now: the tab's name says "Log · live". */
  readonly onLive?: ((live: boolean) => void) | undefined;
}

/** The step the tab opens on: the one that runs, else the last one that ran, else the first. */
function defaultStep(item: Pick<ItemRecord, "steps">, indexes: readonly number[]): number {
  const running = indexes.find((index) => item.steps[index]!.attempts?.at(-1)?.result === undefined && (item.steps[index]!.attempts ?? []).length > 0);
  return running ?? indexes.findLast((index) => (item.steps[index]!.attempts ?? []).length > 0) ?? indexes[0] ?? 0;
}

export function LogTab({ bridge, item, setup, full, focus, canShowDiff, onShowDiff, onShowChecks, onShowNeedsYou, onLive }: LogTabProps) {
  const indexes = agentSteps(item);
  const [picked, setPicked] = useState<number | undefined>(undefined);
  const asked = focus?.seq;
  const askedStep = focus?.stepIndex;
  useEffect(() => {
    if (asked !== undefined && askedStep !== undefined) setPicked(askedStep);
    // Only a new ask acts.
  }, [asked, askedStep]);
  const index = picked !== undefined && indexes.includes(picked) ? picked : defaultStep(item, indexes);
  const step = item.steps[index];
  const attempts = step?.attempts ?? [];
  const live = attempts.length > 0 && attempts.at(-1)!.result === undefined;
  useEffect(() => onLive?.(live), [live, onLive]);
  const track = trackOf(item, setup?.agents ?? []).steps;

  if (indexes.length === 0 || step === undefined) return <Placeholder>{TEXT.none}</Placeholder>;
  return (
    <div className="lg" data-full={full ? "true" : undefined}>
      <div className="lg-bar">
        <div className="lg-steps" role="group" aria-label={TEXT.steps}>
          {indexes.map((at) => {
            const mark = track[at]!.mark;
            return (
              <Button key={at} variant="plain" className="lg-step" aria-pressed={at === index} onClick={() => setPicked(at)}>
                <span aria-hidden="true">{mark.symbol}</span> {item.steps[at]!.name}
                <span className="visually-hidden"> {stateWord(mark.word)}</span>
              </Button>
            );
          })}
        </div>
      </div>
      <StepLog key={`${item.id}:${index}`} bridge={bridge} item={item} index={index} live={live} canShowDiff={canShowDiff} onShowDiff={onShowDiff} onShowChecks={onShowChecks} onShowNeedsYou={onShowNeedsYou} markWord={stateWord(track[index]!.mark.word)} markSymbol={track[index]!.mark.symbol} />
    </div>
  );
}

interface StepLogProps {
  readonly bridge: TokamaBridge;
  readonly item: ItemRecord;
  readonly index: number;
  readonly live: boolean;
  readonly markWord: string;
  readonly markSymbol: string;
  readonly canShowDiff: boolean;
  readonly onShowDiff: LogTabProps["onShowDiff"];
  readonly onShowChecks: LogTabProps["onShowChecks"];
  readonly onShowNeedsYou: LogTabProps["onShowNeedsYou"];
}

/** One picked step's log. Keyed by item and step, so a new pick starts from nothing: following, with every output folded. */
function StepLog({ bridge, item, index, live, markWord, markSymbol, canShowDiff, onShowDiff, onShowChecks, onShowNeedsYou }: StepLogProps) {
  const step = item.steps[index]!;
  const attempts = step.attempts ?? [];
  const now = useNow(live);
  const [following, setFollowing] = useState(true);
  const [paused, setPaused] = useState<{ readonly time: number; readonly lines: number } | undefined>(undefined);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const { rows: held, loading, failed } = useAttemptLines(
    bridge,
    item.id,
    index,
    attempts.map((attempt) => ({ attempt: attempt.attempt, running: attempt.result === undefined })),
  );
  const rows = useMemo(() => rowsOf(held, now, unfolded), [held, now, unfolded]);
  const total = held.reduce((sum, entry) => sum + entry.last, 0);
  const lastLine = held.at(-1)?.lines.at(-1);
  const waiting = item.state === "needs_you" && item.decision?.stepIndex === index;

  const setFollow = (on: boolean) => {
    setFollowing(on);
    // Pausing again keeps the marker of the first pause, so the count of new lines is not lost.
    setPaused((before) => (on ? undefined : (before ?? { time: lastLine?.at ?? now, lines: total })));
  };
  const fold = (id: string) =>
    setUnfolded((open) => {
      const next = new Set(open);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  /** The link a line leads by: Diff, Checks, or the card of a question that waits for its answer. */
  const linkOf = (ref: LogLineRef, attempt: number): ReactNode => {
    if (ref.tab === "diff") {
      return !canShowDiff ? null : (
        <Button variant="link" onClick={() => onShowDiff(ref.path, ref.flag)}>
          {TEXT.diff}
          {ref.path !== undefined && <span className="visually-hidden"> at {ref.path}</span>}
        </Button>
      );
    }
    if (ref.tab === "checks") {
      return (
        <Button variant="link" onClick={() => onShowChecks({ stepIndex: index, attempt: ref.attempt })}>
          {TEXT.checks}
        </Button>
      );
    }
    return waiting && attempt === attempts.at(-1)?.attempt ? (
      <Button variant="link" onClick={onShowNeedsYou}>
        {TEXT.needsYou}
      </Button>
    ) : null;
  };

  const termRows = rows.map((row): TermRow => {
    const attempt = Number(row.id.split(":")[0]);
    if (row.gap !== undefined) {
      return {
        id: row.id,
        tone: "gap",
        time: "",
        word: "",
        text: TEXT.gap(row.gap.lines, row.gap.attempt, row.gap.first),
        link: <OpenFile bridge={bridge} name={{ itemId: item.id, stepIndex: index, attempt: row.gap.attempt, file: "transcript" }} />,
      };
    }
    const end = row.end;
    const note =
      end !== undefined ? (
        <span className="term-note" data-ok={end.ok}>
          {end.ok && (
            <span className="term-mark" aria-hidden="true">
              {markOf("passed").symbol}
            </span>
          )}
          {end.facts}
          {end.foldable > 0 && (
            <>
              {end.facts === "" ? "" : " · "}
              <Button variant="plain" className="term-fold" aria-expanded={unfolded.has(row.id)} onClick={() => fold(row.id)}>
                {unfolded.has(row.id) ? TEXT.fewerLines : TEXT.moreLines(end.foldable)}
              </Button>
            </>
          )}
          {end.notKept > 0 && TEXT.notKept(end.notKept)}
        </span>
      ) : row.runningFor !== undefined ? (
        <>
          <span className="term-running">{TEXT.running(row.runningFor)}</span>
          <span className="term-cursor" aria-hidden="true" />
        </>
      ) : undefined;
    return {
      id: row.id,
      tone: row.tone,
      time: row.time,
      word: row.word,
      text: row.text,
      ...(note !== undefined && { note }),
      ...(row.ref !== undefined && { link: linkOf(row.ref, attempt) }),
    };
  });

  if (attempts.length === 0) return <Placeholder>{TEXT.notRun}</Placeholder>;
  if (failed !== undefined && held.length === 0) {
    return (
      <p className="inline-error" role="alert">
        <StatusMark status="failed" className="symbol" />
        {TEXT.failed(failed)}
      </p>
    );
  }
  if (loading && held.length === 0) return <Placeholder>{TEXT.loading}</Placeholder>;

  const ran = sumRan(attempts);
  // The servers the step called come last on the counted line, all of them.
  const used = usedText(serversOf(attempts));
  const ranLine = [ran === undefined ? undefined : ranText(ran, notCountedOf(attempts)), used].filter((part) => part !== undefined).join(" · ") || undefined;
  const span = spanText(attempts);
  const worked = attempts.reduce((sum, attempt) => sum + (attempt.durationMs ?? 0), 0);
  const endedAt = attempts.findLast((attempt) => attempt.endedAt !== undefined)?.endedAt;
  const newLines = paused === undefined ? 0 : Math.max(0, total - paused.lines);
  return (
    <>
      {live ? (
        <div className="lg-ctl">
          <Button variant="plain" className="lg-btn" aria-pressed={following} onClick={() => setFollow(true)}>
            {following ? (
              <>
                <LiveDot /> {TEXT.following}
              </>
            ) : (
              <>▶ {TEXT.follow}</>
            )}
          </Button>
          <Button variant="plain" className="lg-btn" aria-pressed={!following} onClick={() => setFollow(false)}>
            <span aria-hidden="true">{PAUSE}</span> {following ? TEXT.pause : TEXT.paused}
          </Button>
        </div>
      ) : (
        <p className="lg-sum">
          <span className="lg-sum-main">
            <span aria-hidden="true">{markSymbol}</span> {step.name} {markWord} · {TEXT.attempts(attempts.length)}
            {span === undefined ? "" : ` · ${span}`}
            {worked > 0 ? ` · ${formatDuration(worked, "coarse")}` : ""}
          </span>
          {ranLine !== undefined && <span className="lg-sum-ran">{ranLine}</span>}
        </p>
      )}
      <TermLog
        rows={termRows}
        label={TEXT.log(step.name, live)}
        following={following}
        onFollowingChange={setFollow}
        empty={TEXT.noLines}
        foot={
          live ? (
            following ? (
              <>
                <span>
                  <LiveDot /> {TEXT.live(agoText(lastLine, now))}
                </span>
                <span>{TEXT.total(total)}</span>
              </>
            ) : (
              <>
                <span>
                  <span aria-hidden="true">{PAUSE}</span> {TEXT.pausedAt(clockSeconds(paused?.time ?? now))}
                </span>
                <Button variant="link" onClick={() => setFollow(true)}>
                  {TEXT.newLines(newLines)}
                </Button>
              </>
            )
          ) : (
            <>
              <span>{TEXT.ended(endedAt === undefined ? undefined : clock(endedAt))}</span>
              <span>{TEXT.total(total)}</span>
            </>
          )
        }
      />
    </>
  );
}
