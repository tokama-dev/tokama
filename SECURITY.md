# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, not in a public issue or pull request.

Use GitHub's private vulnerability reporting: on the repository page, open the Security tab and choose **Report a vulnerability**. It is turned on for this repository. If you cannot use it, write to hello@tokama.dev.

Say which version you tested (About shows it), your operating system, and what you did, so that I can repeat it. A short proof of concept helps. Please do not test against other people's machines or accounts.

## What is in scope

Anything in this repository and in the apps built from it, for example:

- a way to get Tokama to merge, push or open a pull request without your click, to commit something other than what the workflow ran and you or its reviewer approved, or to get past anything else the README lists under "What Tokama enforces" (the signed approvals, the push block, the read-only steps)
- a way for a repo's content or a workflow to make Tokama itself run something it should not, or to change Tokama's settings through its engine without the Tokama app's signature
- a way for an agent to read or write the Tokama folder or the engine's socket folder, other than a script that gets around Claude Code's deny rule
- leaks of secrets that Tokama handles, such as its own tokens and keys, or data sent beyond a step's data rule or against your sharing choice
- a flaw in how Tokama installs, signs or verifies updates and release files
- a flaw in the local engine and its API, such as access by another user or by a web page

Out of scope:

- anything the README lists under "What your AI CLI decides, not Tokama" (an agent with a shell has your access; Tokama has no sandbox or command list of its own)
- a prompt injection in text an agent reads (repo files, issues, logs, web pages) that makes the agent run a command with your access, unless it also gets past what Tokama enforces
- check and setup commands that run as your user with no sandbox, or a step's instruction that an agent does not follow
- a workflow or check command you chose to run that does harm
- problems in Claude Code, git, Electron or another dependency with no way to trigger them through Tokama (report those to their own projects)
- reports from automated scanners with no demonstrated effect

## What to expect

One person maintains Tokama, so there is no fixed response time. I fix confirmed problems as soon as I can. Please give me time to ship a fix before you publish details.

There is no bounty program.
