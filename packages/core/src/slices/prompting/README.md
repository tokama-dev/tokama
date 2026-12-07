# prompting

What one agent call receives: the system text (Tokama rules, then the agent's role) and the user text (step instructions with `{{ step.field }}` references expanded once, then the inputs). A `{{ inputs.<id> }}` reference is expanded the same way: to a data block of that input's value, or an empty block that says "(not given)".
Untrusted content (item text, the values of the workflow's inputs, earlier results, diff, repo files, check output) goes inside data blocks fenced with a random mark that does not occur in the content.
A reviewer also gets, in the same place as the diff and under the same rules, the check output (`checksRun`) and a `flags` block (`flags`: what Tokama measured on the diff, with the flagged added lines). The flags block is left out with the diff, so a cloud step that sends only an approved summary never gets it. Added lines are not rewritten, as the diff is not; paths are scrubbed, and check output is scrubbed of tokens.
Enforces the data rules at runtime, behind workflow validation: a cloud step gets only what its `data` rule and `sees` allow, never connection results, and is refused otherwise.
Returns a record of what was included and, for a cloud agent, the exact prompt text Tokama sends (not what the agent later reads with its tools), for the item store.
Must not read files, run checks or start agents: the caller passes every input in.
