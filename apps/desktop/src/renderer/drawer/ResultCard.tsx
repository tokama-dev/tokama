// The result card of an ended item, under its header: what the work produced in its agent's own
// words (a headline; with points and "Read more"; or a must-read with its reading time and a
// button to the reader), then what Tokama measured: Checked, Reviewed, Changed, Sent out and Risk. An item that did
// not finish says where it stopped first. Agent output, check commands and engine text are
// rendered as React text only.
import type { FlagKind, ItemRecord, ItemUsage, Setup } from "@tokama/core";
import { useEffect, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";
import { answeredNoChange, findingsEndOf } from "../../shared/item-said.js";
import { Button } from "../ui/Button.js";
import { Inline, Markdown } from "../ui/Markdown.js";
import { Pill } from "../ui/Pill.js";
import { AttemptsBlock } from "./AttemptsBlock.js";
import type { ChecksAt } from "./attempts-view.js";
import { FlagsBlock } from "./FlagsBlock.js";
import { NotesBlock } from "./NotesBlock.js";
import { RanBlock } from "./RanBlock.js";
import { finishView } from "./finish-view.js";
import { sizeOf } from "./OutputTab.js";
import type { Mark as MarkData } from "../ui/status.js";
import { ASK_ID } from "../newwork/needs.js";
import { endedNothingChanged, type FetchWords, followUpText, hasFindings, type LinesWords, MARKS, type ResultNote, type ResultRow, type ReviewerWords, type SaidWords, resultView, unansweredQuestion } from "./result-view.js";
import { FindingsBody, FollowUpForm } from "./FindingsEnd.js";
import { stepAgent } from "./describe.js";
import { useStepOutput } from "./StepOutput.js";

const TEXT = {
  label: "Result",
  measured: "Tokama measured",
  addChecks: "Add checks in Settings › Repos",
  editRepo: "Edit repo",
  changedSince: " · new or changed since you turned them on",
  says: (agent: string, scope: SaidWords["scope"]) => `${agent} says${scope === "whole" ? " · the whole change" : scope === "last_run" ? " · about its last run" : ""}`,
  reviewerSays: (agent: string) => `${agent} says`,
  said: (agent: string) => `${agent} said: `,
  firstLines: (agent: string) => `First lines of ${agent}'s output`,
  readMore: (size: string) => `Read more · ${size} →`,
  readWriteUp: "Read the write-up",
  readAnswer: "Read the answer",
  startFrom: "Start work from this…",
  readReport: "Read the full report →",
  askFollowUp: "Ask a follow-up…",
  asked: (agent: string) => `${agent} asked, and got no answer`,
  morePoints: (count: number) => `+${count} more in the output`,
  more: (count: number) => `+${count} more`,
} as const;

export interface ResultCardProps {
  readonly bridge: TokamaBridge;
  readonly item: ItemRecord;
  readonly setup: Setup | undefined;
  /** What the item used, for the share of tokens that went to retries. */
  readonly usage: ItemUsage | undefined;
  /** The full view: the attempts start open. */
  readonly full: boolean;
  /** The full view with room: the words on the left, the facts on the right. */
  readonly columns: boolean;
  /** "Read more": the Output tab on that step. */
  readonly onReadMore: (stepIndex: number) => void;
  /** "Read the write-up": the reader on that step's document. */
  readonly onRead: (stepIndex: number) => void;
  /** "check commands": the Checks tab. */
  readonly onShowChecks: () => void;
  /** A cell of the checks grid: the Checks tab with that attempt open. */
  readonly onShowChecksAt: (at: ChecksAt) => void;
  /** A flag: the Diff tab cut to its files and lines. */
  readonly onShowFlag: (flag: FlagKind) => void;
  /** "Open the log →" on the What ran line: the Log tab. */
  readonly onOpenLog: () => void;
  /** The "Add checks" link of a Checked row that says the repo has no check commands. Without it the row has no such link. */
  readonly onAddChecks?: (() => void) | undefined;
  /** The link of the "Repo MCP servers not started" point: Edit repo of that repo, on its MCP switch. Without it the point has no link. */
  readonly onEditRepoMcp?: ((repoId: string) => void) | undefined;
  /** An Ask answer's "Start work from this…": New work opens with the question and the answer, and no workflow. Without it the card has no such link. */
  readonly onStartFrom?: ((prefill: { readonly repoId?: string; readonly noRepo?: true; readonly text: string }) => void) | undefined;
  /** "Ask a follow-up…" on a finished Ask or Review code: sends the question. Without it the card has no such button. */
  readonly onAskFollowUp?: ((question: string) => void) | undefined;
  readonly busy?: boolean | undefined;
}

export function ResultCard({ bridge, item, setup, usage, full, columns, onReadMore, onRead, onShowChecks, onShowChecksAt, onShowFlag, onOpenLog, onAddChecks, onEditRepoMcp, onStartFrom, onAskFollowUp, busy = false }: ResultCardProps) {
  const { failure, failureMark, words, reviewer, notes, rows, heading } = resultView(item, setup);
  const [asking, setAsking] = useState(false);
  const ending = findingsEndOf(item);
  const canAsk = onAskFollowUp !== undefined && item.followUpOffer !== undefined;
  const lastStep = item.steps.at(-1);
  const agentName = lastStep === undefined ? "The agent" : stepAgent(lastStep, setup?.agents ?? []).name;
  // The item's one filled button is Finish while it is offered; the write-up button is then plain.
  // Without a commit only Discard is offered, and that is never the item's main action.
  const offered = finishView(item, setup);
  const finishOffered = offered?.kind === "offer" && offered.ahead !== undefined;
  const answer = item.workflowId === ASK_ID || heading !== undefined;
  // An investigation that wrote evidence or a next step can start work from it, whatever its workflow.
  const text = answer || hasFindings(item) ? followUpText(item) : undefined;
  // An answer that read several repos does not say where work belongs: Repo stays empty for the user to choose.
  const repoId = item.reads === undefined ? item.repoIds[0] : undefined;
  const startFrom = onStartFrom === undefined || text === undefined ? undefined : () => onStartFrom({ ...(repoId !== undefined && { repoId }), ...(item.reads !== undefined && { noRepo: true as const }), text });
  // An item that ended because its agent asked and nobody answered keeps the question and can start new work from it.
  const unanswered = unansweredQuestion(item, setup);
  // An item that ended because its agent changed nothing can start new work from what the agent said.
  const empty = endedNothingChanged(item, setup);
  return (
    <section className="result-card" aria-label={TEXT.label} data-columns={columns || undefined}>
      <div className="rc-main">
        <h3 className="rc-label">{heading ?? TEXT.label}</h3>
        {failure !== undefined && (
          <>
            <p className="rc-headline">
              <Mark mark={failureMark} />
              {failure}
            </p>
            {words?.kind === "said" && (
              <>
                <p className="rc-agent-said">
                  {TEXT.said(words.agent)}
                  <Inline text={words.headline} />
                </p>
                {words.points.length > 0 && (
                  <ul className="rc-points">
                    {words.points.map((point, index) => (
                      <li key={index}>
                        <Inline text={point} />
                      </li>
                    ))}
                  </ul>
                )}
                {ending === "stopped" && <FindingsBody item={item} view={words.findings} agent={words.agent} reads={item.reads} />}
              </>
            )}
            {empty !== undefined && onStartFrom !== undefined && (
              <Button variant="link" className="rc-action" onClick={() => onStartFrom({ ...(repoId !== undefined && { repoId }), ...(item.reads !== undefined && { noRepo: true as const }), text: empty.start })}>
                {TEXT.startFrom}
              </Button>
            )}
            {unanswered !== undefined && (
              <div className="rc-question">
                <p className="rc-who">{TEXT.asked(unanswered.agent)}</p>
                <p className="rc-headline">
                  <Inline text={unanswered.question} />
                </p>
                {unanswered.options.length > 0 && (
                  <ul className="rc-points">
                    {unanswered.options.map((option, index) => (
                      <li key={index}>
                        <Inline text={option} />
                      </li>
                    ))}
                  </ul>
                )}
                {onStartFrom !== undefined && (
                  <Button variant="link" className="rc-action" onClick={() => onStartFrom({ ...(repoId !== undefined && { repoId }), ...(item.reads !== undefined && { noRepo: true as const }), text: unanswered.start })}>
                    {TEXT.startFrom}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {failure === undefined && words?.kind === "said" && <Said item={item} words={words} reads={item.reads} filled={!finishOffered} answer={answer} onReadMore={onReadMore} onRead={onRead} onStartFrom={asking && canAsk ? undefined : startFrom} quiet={asking && canAsk} />}
        {ending !== undefined && words?.kind === "said" && (
          <div className="rc-action">
            {asking && canAsk ? (
              <FollowUpForm step={lastStep?.name ?? "The step"} agent={agentName} session={item.followUpOffer?.session ?? "new"} busy={busy} onSend={(question) => onAskFollowUp?.(question)} onCancel={() => setAsking(false)} />
            ) : (
              <>
                {words.read === undefined && (
                  <Button variant="link" onClick={() => onRead(words.stepIndex)}>
                    {TEXT.readReport}
                  </Button>
                )}
                {canAsk && (
                  <Button variant="secondary" disabled={busy} onClick={() => setAsking(true)}>
                    {TEXT.askFollowUp}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
        {failure === undefined && words?.kind === "lines" && <Lines words={words} onReadMore={onReadMore} />}
        {failure === undefined && words?.kind === "fetch" && <FetchedLines bridge={bridge} itemId={item.id} words={words} onReadMore={onReadMore} />}
        {reviewer !== undefined && <ReviewerSays words={reviewer} onReadMore={onReadMore} />}
        {notes !== undefined && <NotesBlock notes={notes} />}
      </div>
      {rows.length > 0 && (
        <div className="rc-side">
          <h3 className="rc-label">{TEXT.measured}</h3>
          <dl className="rc-facts">
            {rows.map((row) => (
              <Row key={row.key} row={row} onShowChecks={onShowChecks} onAddChecks={onAddChecks} bridge={bridge} onEditRepo={onEditRepoMcp} />
            ))}
          </dl>
          {item.state === "done" && item.change !== undefined && item.change.files > 0 && !answeredNoChange(item) && <FlagsBlock change={item.change} onSelect={onShowFlag} />}
        </div>
      )}
      <AttemptsBlock item={item} setup={setup} usage={usage} full={full} onShowChecksAt={onShowChecksAt} />
      <RanBlock item={item} onOpenLog={onOpenLog} />
    </section>
  );
}

function Said({
  item,
  words,
  reads,
  filled,
  answer,
  onReadMore,
  onRead,
  onStartFrom,
  quiet,
}: {
  readonly item: ItemRecord;
  readonly words: SaidWords;
  /** The follow-up box is open and takes the place of the read and start-work actions. */
  readonly quiet: boolean;
  readonly reads: ItemRecord["reads"];
  readonly filled: boolean;
  readonly answer: boolean;
  readonly onReadMore: (stepIndex: number) => void;
  readonly onRead: (stepIndex: number) => void;
  readonly onStartFrom: (() => void) | undefined;
}) {
  return (
    <>
      <p className="rc-who">
        <span>{TEXT.says(words.agent, words.scope)}</span>
        {words.read !== undefined && <Pill>{words.read}</Pill>}
      </p>
      <p className="rc-headline">
        <Inline text={words.headline} />
      </p>
      {words.points.length > 0 && (
        <ul className="rc-points">
          {words.points.map((point, index) => (
            <li key={index}>
              <Inline text={point} />
            </li>
          ))}
        </ul>
      )}
      {words.morePoints > 0 && <p className="rc-who">{TEXT.morePoints(words.morePoints)}</p>}
      {words.findings !== undefined && <FindingsBody item={item} view={words.findings} agent={words.agent} reads={reads} />}
      {words.read !== undefined && !quiet && (
        <div className="rc-action">
          <Button variant={filled ? "primary" : "secondary"} onClick={() => onRead(words.stepIndex)}>
            {answer ? TEXT.readAnswer : TEXT.readWriteUp}
          </Button>
        </div>
      )}
      {words.more !== undefined && (
        <Button variant="link" className="rc-action" onClick={() => onReadMore(words.stepIndex)}>
          {TEXT.readMore(words.more)}
        </Button>
      )}
      {onStartFrom !== undefined && (
        <Button variant="link" className="rc-action" onClick={onStartFrom}>
          {TEXT.startFrom}
        </Button>
      )}
    </>
  );
}

/** The Reviewer's headline and points, after the Builder's words. */
function ReviewerSays({ words, onReadMore }: { readonly words: ReviewerWords; readonly onReadMore: (stepIndex: number) => void }) {
  return (
    <div className="rc-reviewer">
      <p className="rc-who">{TEXT.reviewerSays(words.agent)}</p>
      <p className="rc-headline">
        <Inline text={words.headline} />
      </p>
      <ul className="rc-points">
        {words.points.map((point, index) => (
          <li key={index}>
            <Inline text={point} />
          </li>
        ))}
      </ul>
      {words.morePoints > 0 && <p className="rc-who">{TEXT.morePoints(words.morePoints)}</p>}
      {words.more !== undefined && (
        <Button variant="link" className="rc-action" onClick={() => onReadMore(words.stepIndex)}>
          {TEXT.readMore(words.more)}
        </Button>
      )}
    </div>
  );
}

function Lines({ words, onReadMore }: { readonly words: Omit<LinesWords, "kind">; readonly onReadMore: (stepIndex: number) => void }) {
  return (
    <>
      <p className="rc-who">{TEXT.firstLines(words.agent)}</p>
      <div className="rc-lines">
        <Markdown text={words.lines.join("\n")} />
      </div>
      {words.more !== undefined && (
        <Button variant="link" className="rc-action" onClick={() => onReadMore(words.stepIndex)}>
          {TEXT.readMore(words.more)}
        </Button>
      )}
    </>
  );
}

/** An item from before headlines: the first lines of the output, asked for once the card is on the screen. */
function FetchedLines({ bridge, itemId, words, onReadMore }: { readonly bridge: TokamaBridge; readonly itemId: string; readonly words: FetchWords; readonly onReadMore: (stepIndex: number) => void }) {
  const output = useStepOutput(bridge, itemId, words.stepIndex, words.attempt, `result ${words.stepIndex} ${words.attempt}`);
  if (output?.kind !== "loaded") return null;
  const { summary, text } = output.output;
  const lines = summary === undefined || summary.kind === "empty" ? [] : summary.lines;
  if (lines.length === 0) return null;
  return <Lines words={{ agent: words.agent, stepIndex: words.stepIndex, lines, more: sizeOf(text) }} onReadMore={onReadMore} />;
}

/** The symbol of a row, grey unless it is ✕ or !; its word is for screen readers. */
function Mark({ mark }: { readonly mark: MarkData }) {
  return (
    <>
      <span className="rc-mark" data-tone={mark.tone === "fail" || mark.tone === "warn" ? mark.tone : undefined} aria-hidden="true">
        {mark.symbol}
      </span>
      <span className="visually-hidden">{mark.word}: </span>
    </>
  );
}

/** The text of a row; the words "check commands" are a link to the Checks tab when the row says so. */
function RowText({ row, onShowChecks }: { readonly row: ResultRow; readonly onShowChecks: () => void }) {
  const at = row.checksLink === true ? /check commands?/.exec(row.text) : null;
  if (at === null) return row.text;
  return (
    <>
      {row.text.slice(0, at.index)}
      <Button variant="link" inline onClick={onShowChecks}>
        {at[0]}
      </Button>
      {row.text.slice(at.index + at[0].length)}
    </>
  );
}

/**
 * A grey point under a row. With a repo to edit it ends in a link to Edit repo, on the switch. When the repo's switch is on and
 * the servers the point counts are still new or changed, it says so: the item's record keeps names only, so the repo is asked now.
 */
function NoteLine({ note, bridge, onEditRepo }: { readonly note: ResultNote; readonly bridge: TokamaBridge | undefined; readonly onEditRepo: ((repoId: string) => void) | undefined }) {
  const { repoId } = note;
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (bridge === undefined || repoId === undefined) return;
    let live = true;
    void bridge
      .query({ type: "repo_mcp_servers", repoId })
      .catch(() => undefined)
      .then((reply) => {
        if (live && reply?.ok === true) setChanged(reply.data.start && note.names.some((name) => reply.data.changed.includes(name)));
      });
    return () => {
      live = false;
    };
  }, [bridge, repoId, note.names]);
  return (
    <span className="rc-detail" title={note.hint}>
      <Mark mark={note.mark} />
      {note.text}
      {changed && TEXT.changedSince}
      {repoId !== undefined && onEditRepo !== undefined && (
        <>
          {" · "}
          <Button variant="link" inline onClick={() => onEditRepo(repoId)}>
            {TEXT.editRepo}
          </Button>
        </>
      )}
    </span>
  );
}

/**
 * One fact row of "Tokama measured", on the result card and on the commit approval. `onAddChecks` is the link of a row that says no checks ran.
 * `onEditRepo` is the link of a point about the repo's switches; without it, or without a `bridge` to ask the repo, the point has no link.
 */
export function Row({
  row,
  onShowChecks,
  onAddChecks,
  bridge,
  onEditRepo,
}: {
  readonly row: ResultRow;
  readonly onShowChecks: () => void;
  readonly onAddChecks?: (() => void) | undefined;
  readonly bridge?: TokamaBridge | undefined;
  readonly onEditRepo?: ((repoId: string) => void) | undefined;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const more = row.more ?? [];
  return (
    <div className="rc-row">
      <dt title={row.help}>{row.label}</dt>
      <dd>
        {row.mark !== undefined && <Mark mark={row.mark} />}
        <RowText row={row} onShowChecks={onShowChecks} />
        {more.length > 0 && !moreOpen && (
          <>
            {" "}
            <Button variant="link" inline onClick={() => setMoreOpen(true)}>
              {TEXT.more(more.length)}
            </Button>
          </>
        )}
        {moreOpen && <span className="rc-detail">{more.join("; ")}</span>}
        {row.detail !== undefined && <span className="rc-detail mono">{row.detail}</span>}
        {row.addChecks === true && onAddChecks !== undefined && (
          <Button variant="link" className="rc-action" onClick={onAddChecks}>
            {TEXT.addChecks}
          </Button>
        )}
        {row.repoLines?.map((line) => (
          <span key={line} className="rc-detail">
            {line}
          </span>
        ))}
        {row.points?.map((point) => (
          <span key={point} className="rc-detail">
            <Mark mark={MARKS.warn} />
            {point}
          </span>
        ))}
        {row.notes?.map((note) => (
          <NoteLine key={note.text} note={note} bridge={bridge} onEditRepo={onEditRepo} />
        ))}
      </dd>
    </div>
  );
}
