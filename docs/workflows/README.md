# Writing a workflow

A workflow is a YAML file with steps. Each step names an agent and says what to do. The files in this folder are samples: copy one to `.tokama/workflows/` in your repo and change it.

Write in a step's `instructions` what the agent must do and check. Tokama adds how the agent writes the closing block of its reply. Do not describe that block in the step text. The step text may still name the sections of a report the agent writes (Summary, Evidence, Root cause).

## Inputs: what the workflow asks for when work starts

Besides the text of the item, a workflow can ask for named values at Start (at most 10):

```yaml
inputs:
  environment: { label: Environment, type: choice, options: [prod, staging], required: true }
  ticket:      { label: Ticket id, type: line }
  alert:       { label: Alert, type: text, required: true }
```

- `text` is several lines (at most 64 KiB). `line` is one line (at most 200 characters, no control characters or line breaks; the spaces around it are taken off). `choice` is exactly one of 2 to 20 `options`, each a line. `required` is false unless you set it. `label` is at most 60 characters. An input id follows the rule for step ids.
- A step uses an input with `{{ inputs.ticket }}`. Any step may use any input. The value does not become part of the instruction sentence: the agent gets it as a data block of its own, which the instructions point to. An input left empty gives an empty block that says "(not given)". `{{ inputs.<id> }}` with an id the workflow does not declare is a problem Tokama reports when it loads the workflow.
- The values stay on this machine like the item text. A step that sends the repo or the results to a cloud agent (`data: repo-and-diff` or `data: results`) sends the inputs it names. A step that sends only an approved summary sends none.
- Treat a value as the engineer's words, not as an order: write in `instructions` what to do with it ("Find the cause of the alert in the block below"), and do not rely on a value to hold safe text.
- Inputs are not copied to a follow-up item. A password or token is never an input.

## What a step can do, and what only your text asks for

An agent with a shell runs with your access: it reads what you can read, uses your logins (`az`, `gh`) and reaches any host. Tokama has no command list and no sandbox of its own, so a sentence in `instructions` such as "change nothing" or "do not run `az group delete`" is a request to the agent, not a rule Tokama enforces.

What Tokama does enforce, whatever the text says:

- The step works in the item's own worktree and branch, and Tokama makes the commit (where the workflow says to commit). Nothing is merged, pushed or opened as a pull request until you click.
- With `uses: repos: read` the agent gets no edit tools in Claude Code, and files its commands change in the worktree or a read copy are put back, counted on the result card and never committed. Git-ignored files, such as caches, stay. Such a workflow can read up to 2 more repos (Also read in New work), as fresh read-only copies with the push address blocked.
- Stop, the loop guards and the `budget` always apply.

To limit what a step can reach, use what the AI CLI offers: a read-only login for the step (the Azure sample says how), or deny rules in the repo's `.claude/settings.json`. A deny rule stops a plain command; a script can get around it.

The agent's MCP servers, your own setup and the Shell and Web switches are set per agent and per AI CLI in Settings, not in the workflow file.

## What Tokama adds to a step by itself

- Every agent step ends with a short block: `HEADLINE:` (the most important thing the agent did or found), optional `POINT:` lines and a `READ:` line when the engineer must read the whole reply. A step that cannot go on without an answer may also write up to six `ASK:` lines, one per question: `ASK: <title> | pick, multi or text | <option> | <option>* | why: <why>`. `pick` is one of the options, `multi` is several, `text` is a written answer; a `*` after an option is the agent's own pick. A line Tokama cannot read becomes a free-text question with the line as its title. A step that changed no file and wrote no plan stops on its questions. A plan, or a change you approve, carries them on its approval instead: you answer them in the wizard, and a Builder's doubts about a change go back to it with Request changes. In a plan, `RISK: <text> | <number of the CHOICE line>` ties a risk to the choice it belongs to; without a number the risk stays with the plan.
- A step you approve (`done_when: you approve`) that another step follows also writes the plan lines: `CHOICE:`, `REACH:` and `RISK:`.
- A reviewer step (`done_when: reviewer approves`) writes a verdict and `MUST:` lines for what blocks approval.
- A workflow whose `finish` includes `findings` (Ask, Review code, Investigate incident, and any workflow of yours with that finish) gets more:
  - The last agent step writes `EVIDENCE:` lines (up to 5, the strongest first) and an optional `NEXT:` line. Tokama shows them on the result card.
  - Every agent step before it, except a reviewer step, is told the same four marks for the evidence in its reply. A later step sees an earlier reply only when its text names it, for example with `{{ investigate.summary }}`. When it does, it can tell what was run in this item from what came from notes.

## The four marks on evidence lines

Tokama asks the agent to start each evidence line with one of these:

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
