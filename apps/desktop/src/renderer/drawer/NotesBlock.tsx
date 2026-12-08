// The "Your notes" block of a result with a change, on the result card and on the commit approval:
// each note the engineer wrote, word for word, and under it what each agent that was asked said
// about it. The lines are the agents' claims and stay under "<Agent> says"; the grey line is
// Tokama's own check of the place the agent named. Every mark has its word beside it. Notes and
// agent text are rendered as React text only.
import { useState } from "react";
import { Button } from "../ui/Button.js";
import { MARKS, type NoteLine, type NoteView } from "./result-view.js";

const TEXT = {
  label: "Your notes",
  wrote: (givenAt: string) => `You wrote · given at ${givenAt}`,
  answered: (agent: string | undefined, givenAt: string) => `You answered${agent === undefined ? "" : ` the ${agent}`} · at ${givenAt}`,
  says: (agent: string) => `${agent} says`,
  tokama: (place: string) => `Tokama: ${place}`,
  showAll: "Show the whole note",
  showLess: "Show less",
} as const;

/** The note, cut to two lines; a click shows all of it, another cuts it again. */
function NoteText({ text, number }: { readonly text: string; readonly number: number }) {
  const [open, setOpen] = useState(false);
  return (
    <Button variant="plain" className="rc-note-text" data-open={open || undefined} aria-expanded={open} aria-label={`${open ? TEXT.showLess : TEXT.showAll}, note ${number}`} onClick={() => setOpen(!open)}>
      {`“${text}”`}
    </Button>
  );
}

/** One agent's answer: the claim on one line, Tokama's check of its place under it. */
function Line({ line }: { readonly line: NoteLine }) {
  const answered = line.word !== "did not answer";
  return (
    <div className="rc-note-line">
      <p className="rc-note-claim">
        <span className="rc-note-agent">{answered ? TEXT.says(line.agent) : line.agent}</span>{" "}
        <span className="rc-mark" data-tone={line.mark.tone === "fail" ? "fail" : undefined} aria-hidden="true">
          {line.mark.symbol}
        </span>{" "}
        <span className="rc-note-word">{line.word}</span>
        {line.where !== undefined && (
          <>
            {" · "}
            <span className="mono">{line.where}</span>
          </>
        )}
        {line.what !== undefined && ` · ${line.what}`}
      </p>
      {line.place !== undefined && <p className="rc-note-place">{TEXT.tokama(line.place)}</p>}
    </div>
  );
}

export function NotesBlock({ notes }: { readonly notes: readonly NoteView[] }) {
  return (
    <section className="rc-notes" aria-label={TEXT.label}>
      <p className="rc-who">
        <span className="rc-label">{TEXT.label}</span>
        <span>{notes.length}</span>
      </p>
      <ul className="rc-notes-list">
        {notes.map((note) => (
          <li key={note.number} className="rc-note">
            <span className="rc-note-given">{note.answer === undefined ? TEXT.wrote(note.givenAt) : TEXT.answered(note.answer.agent, note.givenAt)}</span>
            {note.leftOut ? (
              <p className="rc-note-given">
                <span className="rc-mark" aria-hidden="true">
                  {MARKS.warn.symbol}
                </span>{" "}
                {note.text}
              </p>
            ) : (
              <NoteText text={note.text} number={note.number} />
            )}
            {note.lines.map((line, index) => (
              <Line key={index} line={line} />
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
