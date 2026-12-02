# Writing a workflow

A workflow is a YAML file with steps. Each step names an agent and says what to do. The files in this folder are samples: copy one to `.tokama/workflows/` in your repo and change it.

Write in a step's `instructions` what the agent must do and check. Tokama adds how the agent writes the closing block of its reply. Do not describe that block in the step text. The step text may still name the sections of a report the agent writes (Summary, Evidence, Root cause).

## What Tokama adds to a step by itself

- Every agent step ends with a short block: `HEADLINE:` (the most important thing the agent did or found), optional `POINT:` lines and a `READ:` line when the engineer must read the whole reply. A step that cannot go on without an answer may also write `ASK:` and `OPTION:` lines.
- A step you approve (`done_when: you approve`) that another step follows also writes the plan lines: `CHOICE:`, `REACH:` and `RISK:`.
- A reviewer step (`done_when: reviewer approves`) writes a verdict and `MUST:` lines for what blocks approval.
- A workflow whose `finish` includes `findings` (Ask, Review code, Investigate incident, and any workflow of yours with that finish) gets more:
  - The last agent step writes `EVIDENCE:` lines (up to 5, the strongest first) and an optional `NEXT:` line. Tokama shows them on the result card.
  - Every agent step before it, except a reviewer step, is told the same four marks for the evidence in its reply. A later step sees an earlier reply only when its text names it, for example with `{{ investigate.summary }}`. When it does, it can tell what was run in this item from what came from notes.

## The four marks on evidence lines

Each evidence line starts with one of these:

| Start | Meaning |
|---|---|
| `checked:` | the agent, or an earlier step of this item, ran the command or query or read the file during this item |
| `checked again:` | an earlier step of this item checked it and the agent ran it again itself in this step |
| `from earlier notes:` | not run in this item: from notes, docs or an earlier analysis |
| `not checked:` | nobody ran or read it; the agent says why |

A line taken from an earlier step's reply without running it again keeps the mark it has there. When the agent cannot tell, it writes `not checked:`. The card shows each mark with a symbol and its words, and counts them beside the evidence label.

The marks are the agent's own claim. Tokama does not compare them with the commands the step ran. A line with no mark is accepted and shown without one.

## Do not define your own marks

Leave marks, evidence formats and `HEADLINE:` lines out of the step text. Tokama's block comes after your text, and it reads only the four starts above. Words of your own, such as "verified:", are shown as part of the line.

What does belong in the step text is the method: which checks to run, which to always run (for example the deploys of the incident day), and that a skipped check is listed with its reason.
