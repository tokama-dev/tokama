// A reviewer's must-fix lines and the evidence of an answer, drawn as facts: the verdict with its
// mark, the places and what is wrong there, the next step, and the full text behind one closed
// line. Everything the agent wrote is rendered as React text only; the marks come from the status
// table, each next to its words.
import type { EvidenceCheck, EvidenceNote } from "@tokama/core";
import { type ReactNode, useId } from "react";
import { type EvidenceSpread, type ItemRead, spreadOf } from "../../shared/item-reads.js";
import { EVIDENCE_CHECK_WORDS, type FindingsView, type ReviewView, approvedWithMustLine, evidenceChecksLine } from "../../shared/said-summary.js";
import { Button } from "../ui/Button.js";
import { Inline } from "../ui/Markdown.js";
import { ChevronIcon, HistoryIcon } from "../ui/icons.js";
import { PathText } from "../ui/PathText.js";
import { markOf, StatusMark } from "../ui/status.js";

const TEXT = {
  mustFix: "Must fix",
  evidence: "Evidence",
  evidenceNote: "where · what it shows",
  evidenceNoteRepos: "repo · where · what it shows",
  fromRepos: (found: number, read: number, atLeast: boolean) => `from ${atLeast ? "at least " : ""}${found} of the ${read} repos read`,
  quiet: (repo: string) => `${repo}: read, no evidence from it.`,
  nextStep: "Next step",
  noNext: "No next step given.",
  more: (count: number) => `+${count} more in the notes`,
  moreEvidence: (count: number) => `+${count} more in the write-up`,
  unlisted: (agent: string) => `${agent} did not list what must be fixed. Its notes are open below.`,
  notes: "Notes",
  allNotes: "All notes",
  otherNotes: "Other notes",
} as const;

/** The mark of a verdict: ✕ for changes needed (also an approve with must-fix lines), ✓ for a clean approve. */
export const verdictMark = (view: Pick<ReviewView, "tone">) => (view.tone === "changes" ? markOf("failed", "Changes needed") : markOf("passed", "Approved"));

/** How an evidence line was gathered, as a symbol and its words: ✓ checked again, the history icon and "from earlier notes", ○ not checked. */
function EvidenceMark({ check }: { readonly check: EvidenceCheck }) {
  return (
    <span className="sn-mk" data-check={check}>
      {check === "earlier" ? (
        <span className="sn-mk-icon">
          <HistoryIcon />
        </span>
      ) : (
        <StatusMark status={check === "not" ? markOf("pending", EVIDENCE_CHECK_WORDS.not) : markOf("passed", EVIDENCE_CHECK_WORDS[check])} />
      )}
      {EVIDENCE_CHECK_WORDS[check]}
    </span>
  );
}

/** Places and what is wrong or shown there: the place in the mono font, the words beside it. An evidence line that says how it was gathered leads with that mark. */
export function NoteRows({ rows, className, placed }: { readonly rows: readonly EvidenceNote[]; readonly className?: string; /** Where each row sits when the item read several repos: the repo's name leads the place, in grey. A row with none is drawn as written. */ readonly placed?: EvidenceSpread["placed"] | undefined }) {
  return (
    <ul className={["sn-rows", className].filter(Boolean).join(" ")}>
      {rows.map((row, index) => {
        const words = (
          <>
            {row.where !== undefined && (
              <code className="sn-where mono">
                {placed?.[index] === undefined ? (
                  <PathText path={row.where} />
                ) : (
                  <>
                    <span className="sn-repo">{placed[index].repoId}</span>
                    {" · "}
                    <PathText path={placed[index].rest} />
                  </>
                )}
              </code>
            )}
            <span className="sn-what" data-alone={row.where === undefined || undefined}>
              {row.what}
            </span>
          </>
        );
        return row.check === undefined ? (
          <li className="sn-row" key={index}>
            {words}
          </li>
        ) : (
          <li className="sn-row sn-row-marked" key={index}>
            <EvidenceMark check={row.check} />
            <span className="sn-row-words">{words}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** The verdict as a symbol and words: "✕ Changes needed · 2 must-fix". */
export function VerdictHead({ view }: { readonly view: ReviewView }) {
  return (
    <p className="sn-verdict" data-tone={view.tone}>
      <StatusMark status={verdictMark(view)} />
      <span>{view.head}</span>
    </p>
  );
}

/** The must-fix rows of a review: "MUST FIX · 2", each with its place. Nothing for a review with none. */
export function MustFix({ view }: { readonly view: ReviewView }) {
  const labelId = useId();
  if (view.rows.length === 0) return null;
  return (
    <section className="sn-part" aria-labelledby={labelId}>
      <h4 className="sn-label" id={labelId}>
        <span>{TEXT.mustFix}</span>
        <span>{`· ${view.rows.length + view.more}`}</span>
      </h4>
      <NoteRows rows={view.rows} />
      {view.more > 0 && <p className="sn-more">{TEXT.more(view.more)}</p>}
    </section>
  );
}

export interface ReviewSummaryProps {
  readonly view: ReviewView;
  readonly agent: string;
  /** The reviewer's one line; none when it wrote no headline (its first line is not that). */
  readonly headline: string | undefined;
  /** The points the reviewer wrote under its headline; none when it wrote none. */
  readonly points?: readonly string[];
  /** What went on after an approve with must-fix lines: the next step's name, or "Finish". */
  readonly next: string;
  /** The notes under the summary, behind one line; undefined while they are not loaded. */
  readonly notes: ReactNode;
  readonly notesFacts: string | undefined;
  readonly notesOpen: boolean;
  readonly onToggleNotes: () => void;
}

/** A review as the Output tab opens it: the verdict, the line, the must-fix rows, and the notes behind one closed line. */
export function ReviewSummary({ view, agent, headline, points = [], next, notes, notesFacts, notesOpen, onToggleNotes }: ReviewSummaryProps) {
  return (
    <div className="sn-card">
      <VerdictHead view={view} />
      {headline !== undefined && <p className="sn-headline"><Inline text={headline} /></p>}
      {points.length > 0 && (
        <ul className="sn-points">
          {points.map((point, index) => (
            <li key={index}>
              <Inline text={point} />
            </li>
          ))}
        </ul>
      )}
      {view.approvedWithMust && <p className="sn-grey">{approvedWithMustLine(next)}</p>}
      {view.notesOpen && <p className="sn-grey">{TEXT.unlisted(agent)}</p>}
      <MustFix view={view} />
      <NotesFold name={view.rows.length > 0 ? TEXT.otherNotes : view.verdict === "approve" ? TEXT.notes : TEXT.allNotes} facts={notesFacts} open={notesOpen} onToggle={onToggleNotes}>
        {notes}
      </NotesFold>
    </div>
  );
}

/** Evidence and the next step of an answer or an investigation, under its one line. */
export function FindingsParts({ view, reads }: { readonly view: FindingsView; /** The repos an item read, when it read several: evidence lines lead with their repo. */ readonly reads?: readonly ItemRead[] | undefined }) {
  const evidenceId = useId();
  const nextId = useId();
  const checks = evidenceChecksLine(view.checks);
  const spread = reads === undefined ? undefined : spreadOf(view.evidence.map((row) => row.where), reads, view.more);
  return (
    <div className="sn-findings">
      {view.evidence.length > 0 && (
        <section className="sn-part" aria-labelledby={evidenceId}>
          <h4 className="sn-label" id={evidenceId}>
            <span>{TEXT.evidence}</span>
            <span>{`· ${view.count}`}</span>
            <span className="sn-label-note">{spread === undefined ? TEXT.evidenceNote : TEXT.evidenceNoteRepos}</span>
            {checks !== undefined && <span className="sn-label-note sn-checks">{checks}</span>}
            {spread !== undefined && <span className="sn-label-note sn-label-end">{TEXT.fromRepos(spread.found, reads?.length ?? 0, view.more > 0)}</span>}
          </h4>
          <NoteRows rows={view.evidence} placed={spread?.placed} />
          {spread?.quiet.map((name) => (
            <p key={name} className="sn-more">
              {TEXT.quiet(name)}
            </p>
          ))}
          {view.more > 0 && <p className="sn-more">{TEXT.moreEvidence(view.more)}</p>}
        </section>
      )}
      {view.next !== undefined ? (
        <section className="sn-part" aria-labelledby={nextId}>
          <h4 className="sn-label" id={nextId}>
            {TEXT.nextStep}
          </h4>
          <p className="sn-next">{view.next}</p>
        </section>
      ) : (
        <p className="sn-grey">{TEXT.noNext}</p>
      )}
    </div>
  );
}

export interface NotesFoldProps {
  readonly name: string;
  readonly facts: string | undefined;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly children?: ReactNode;
}

/** The full text behind one closed line, with its size. */
export function NotesFold({ name, facts, open, onToggle, children }: NotesFoldProps) {
  const bodyId = useId();
  return (
    <section className="plan-fold" data-open={open || undefined} aria-label={name}>
      <Button variant="plain" className="plan-fold-line" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        <span className="sec-chev" aria-hidden="true">
          <ChevronIcon />
        </span>
        <span className="plan-fold-name">{name}</span>
        {facts !== undefined && <span className="plan-fold-facts mono">{facts}</span>}
      </Button>
      <div id={bodyId} className="plan-fold-body" hidden={!open}>
        {open && children}
      </div>
    </section>
  );
}
