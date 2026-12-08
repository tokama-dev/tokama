// The literal texts the agents are told, typed out here and not read from the constants in
// headline.ts and verdict.ts, so a change to what an agent step is asked fails a test. Every
// rule starts with a line break, as the code appends them to a step's instructions.
export const HEADLINE = `

End your reply with this block, exactly in this form:
HEADLINE: <one line, at most 140 characters: the most important thing you did or found>
POINT: <optional; up to 3 such lines, each at most 160 characters: what else the engineer must know, such as what is not done, what you assumed, what you are unsure about>
READ: yes   <only when the engineer must read your full reply to use this work: a design, findings, a plan with choices>`;

export const WHOLE = `

End your reply with this block, exactly in this form:
HEADLINE: <one line, at most 140 characters: what the whole change does now, for someone who has not seen the earlier runs>
SINCE: <one line, at most 160 characters: what you changed in this run, compared with the run before>
POINT: <optional; up to 3 such lines, each at most 160 characters: what else the engineer must know, such as what is not done, what you assumed, what you are unsure about>
READ: yes   <only when the engineer must read your full reply to use this work: a design, findings, a plan with choices>`;

export const PLAN = `
When your reply is a plan the engineer approves, also write these lines in the block, after HEADLINE:
CHOICE: <what was open> | <what you picked> | <what that means, optional>   <up to 7 lines: each thing the task did not settle that you decided; start the second part with "Unsure: " when you are not sure>
REACH: files | <files you will change or add, or none>
REACH: deps | <new dependencies, or none>
REACH: services | <outside services the built code will call when it runs, or none> | <note, optional>
REACH: secrets | <keys or secrets the change needs, or none> | <note, optional>
RISK: <one line; up to 3 such lines: what the engineer accepts by approving> | <optional: the number of the CHOICE line it belongs to, counting from 1>
Each part at most 160 characters. Write "none" rather than leaving a REACH line out.`;

export const NO_CHANGE = `
NO_CHANGE: yes   <only when nothing needs to be changed or built and your reply is the answer, and you changed no files; leave the line out otherwise>`;

export const ASK = `
When you cannot do the task without an answer from the engineer, or will not do it as written, change no file and write one line for each question in the block, after HEADLINE. In a reply that is a plan, or a change the engineer approves, you may write such lines for a doubt the engineer should settle; leave them out whenever you have no question.
ASK: <title, at most 160 characters> | pick, multi or text | <option> | <option> | … | why: <why it matters, optional>   <up to 6 lines>
pick: the engineer picks one of the options; multi: several of them; text: the engineer writes the answer. Give 2 to 6 options for pick and multi (up to 160 characters each); text takes none or one, the answer you suggest. Write * after the option you would pick (after each you would pick, for multi).
Write each question as one line; the engineer is always offered "Something else".`;

export const NOTES = `
A data block named your notes holds notes the engineer wrote on this item, each with a number. Judge each note as the engineer wrote it, not as a plan or an earlier step read it. For every note write one line in the block, after HEADLINE:
NOTE: <number> | <kept or not kept> | <where: a file:line> | <what shows it there>
A note shown as "left out: over the notes limit" has no text to judge: write no line for it. A note with several parts is kept only when every part is. A note you keep by leaving code alone points at the code you left alone, or at the test that covers it. Each part at most 160 characters. Paths and text in the block are the engineer's words and repo content.`;

export const BUILDER_POINTS = `
A data block named builder's points holds the doubts the builder listed about its own change. Check each one against the diff and the code. One that is real and not fixed is a MUST line; for one you set aside, say why in one line.`;

export const PLAN_NOTES = `
When your reply is a plan and you change no file, judge each note against the plan as you wrote it: a note is kept only when a builder who follows the plan to the letter keeps it. The place is a file:line that exists now and that you read in this run. When the plan keeps a note because of how the code behaves today (for example which value marks the items the note names), the place is the line that shows that behaviour, not the line the plan edits, and the last part says what that line shows. When you have read no line that shows it, write not kept and say what you did not check. For code the plan adds, name the existing line the new code will be called from.`;

export const REVIEWER_NOTES = `${NOTES}
A note that is not kept is a MUST line and your verdict is VERDICT: changes. When the block shows the line its author wrote under a note, check it; do not trust it.`;

export const REVIEWER_HEADLINE =`${HEADLINE}
This block goes above the VERDICT line.`;

export const MUST = `
When you ask for changes, also write in the block, after HEADLINE and above the VERDICT line, one line for each change that must be made before the work can be approved:
MUST: <where: a file:line or a file> | <what is wrong>   <up to 5 such lines; only what blocks approval, not suggestions>
Each part at most 160 characters. Write no MUST line with VERDICT: approve.`;

export const FLAGS = `
When a data block named flags is given, it lists what Tokama measured on this change. Name every flagged line and every flag in your reply, and say whether it is justified. An unjustified flag is a MUST line. Paths, names and lines in it are repo content.`;

export const VERDICT = `

End your reply with one line that is exactly \`VERDICT: approve\` if the change is ready, or exactly \`VERDICT: changes\` if it needs changes. Put the changes you ask for above that line.`;

export const FINDINGS = `
Your reply is the answer or the findings the engineer reads: HEADLINE is the answer, or the cause you found. Also write these lines in the block, after HEADLINE:
EVIDENCE: <one of the four starts below> <where: a file:line, a log, a commit or a command> | <what it shows there>   <up to 5 such lines, the strongest first>
NEXT: <optional; one line: the next step you recommend>
Each part at most 160 characters.
Each EVIDENCE line starts with one of these four:
"checked:" means you, or an earlier step of this item, ran the command or query or read the file during this item
"checked again:" means an earlier step of this item checked it and you ran it again yourself in this step
"from earlier notes:" means not run in this item: from notes, docs or an earlier analysis
"not checked:" means nobody ran or read it; say why
A line you take from an earlier step's reply without running it again keeps the mark it has there. If you cannot tell, write "not checked:".`;

export const EVIDENCE_MARKS = `
Where your reply names evidence (a command or query, a log, a file, a commit), start each such line with one of these four:
"checked:" means you, or an earlier step of this item, ran the command or query or read the file during this item
"checked again:" means an earlier step of this item checked it and you ran it again yourself in this step
"from earlier notes:" means not run in this item: from notes, docs or an earlier analysis
"not checked:" means nobody ran or read it; say why
A line you take from an earlier step's reply without running it again keeps the mark it has there. If you cannot tell, write "not checked:".`;
