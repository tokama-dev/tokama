# codex-cli

AI CLI adapter (`codexCliAdapter`, in `adapter.ts`, the one export `composition.ts` wires): the CLI's name, login and update commands, minimum version, runtime, health check, launch description and the limits it cannot run, as one object the engine loops over.

AgentRuntime adapter: runs one headless `codex exec --json` call per launch through the kernel process runner, the prompt on stdin, parses the JSON lines into typed events, and classifies failures (quota, rate limit, auth, crash, timeout).

Codex CLI 0.172.0 or newer (`CODEX_MIN`), read with `codex --version` before every call. `status.ts` runs `codex --version` and `codex login status` (the exit code is the answer; the text is never read), then a sandbox check. Every `codex` call carries `--no-daemon` and `--disable daemon_auto_start`, so Tokama's calls are plain children of Tokama and never clients of Codex's background daemon.

`models.ts` lists the models an agent can pick: `codex debug models --bundled` (the CLI's own copy of the list, no network call; the same no-daemon words, a 10 s limit, output capped at 4 MB), keeping the models it shows (`visibility` `list`), best `priority` first, the first as the default. A call that fails, times out or answers something else is a `problem` in words, never a throw.

`args.ts` builds the argv of one call. Rules it holds, checked by its tests:
- No user config, no rules, no hooks, no repo `.codex/` (never `--trust`), no repo agent instructions, `--ephemeral`, `--strict-config` (an unknown setting fails the call instead of being ignored).
- `approval_policy="never"`: a command the sandbox refuses stays refused.
- One permission profile, `tokama`, set with `default_permissions` and never with `-s` (with a profile the legacy sandbox settings are silently ignored). A read-only step extends `:read-only`; a step that edits extends `:workspace`, with `/tmp` read-only and the call's own temp folder (`TMPDIR`, made per call, removed after it) the one writable temp folder. Network is off in both, whatever hosts a step lists: Codex cannot filter by host. Well-known secret paths, Tokama's folder, Codex's own folder, the engine's folders and every `.env` file under the working directory are closed with `"none"`.
- Limit on Linux: Codex closes a `**` pattern there by scanning the folder, so the profile caps the scan at 16 levels below the working directory and below each repo (`glob_scan_max_depth`; measured on Ubuntu 26.04: about 60 ms for 2,400 files). An environment file deeper than that stays readable. macOS closes them at any depth.
- It never passes `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`, `--approve-for-me`, `--trust`, `--add-dir` or `-s`, nor a setting that sets another sandbox, a config profile or a trusted folder. `buildArgs` refuses an argv that holds one, in every spelling Codex reads.
- An agent with a list of commands is refused (`COMMAND_LIST_PROBLEM`), by `limitsProblem` where agents are resolved and again by the runtime: Codex runs any command inside its sandbox or none.

`toml.ts` writes the `-c key=value` values. Codex reads a value that is not valid TOML as a plain string, so a wrongly built value would not fail; every value is built there, with escaping, and a text with a broken character is refused.

`support.ts` checks the sandbox by running it: `codex sandbox` with the same profile, in a decoy home folder. A command must run, a read of a decoy secret and a write the profile does not allow must fail. The runtime checks before a call and keeps only a pass, per profile and version. On Linux the failure names the AppArmor fix.

`stream.ts` reads the events. The stream is not a full audit: a command that only hits a sandbox denial can leave no item, and a sub-agent's commands show only as `collab_tool_call` items of its parent. The sandbox holds the limits, not the stream. Sub-agents cannot be turned off, so each `collab_tool_call` is a tool call for the loop guards. An error before `turn.started`, a web search in a step with web off, and a turn that ends without a result fail the call. Tokens are the call's totals: input without its cached part, the cached part as cache read.

A stop sends SIGINT to the CLI and then SIGKILL to each process of the tree it had when the stop began (`interruptTree` in the kernel). Codex does not stop the command it started when it gets SIGTERM, and a sandboxed command can leave the CLI's process group.

Three more rules, each with a test:
- Helpers are refused. A helper is a call that must answer from its prompt alone (`plain`), and Codex always gives the model a shell. `limitsProblem(limits, { plain })` says so ("Helpers can't run on Codex CLI yet: it always gives the model a shell."), so the Repo dialog shows the reason before a run; the argv builder and the runtime refuse such a call too.
- A read-only root inside the working folder is closed to writes when the step edits (`"<root>"="read"` in the profile), because `:workspace` would make it writable with the rest of the folder. The runtime passes the spec's roots; the kernel spec check refuses such a root until its carve-out lands, so the runtime part is not reachable yet and only the profile part is proved (against the real sandbox).
- Another configured repo whose path has a glob character (`* ? [ ] { }`) is left out of the closed environment files, and the engine's log says so, because Codex would read the path as a pattern and close something else. The call's own repo with such a path is refused, with the reason.

Read scope: the profile extends `:read-only` or `:workspace`, which read the whole disk except the closed paths. A command can read files outside the worktree that are not on the closed list (other repos, shell history, `~/.config/*`), and the model and the step output then hold them. Closing the home folder and re-opening the worktree breaks `git` in a worktree under home (tested), so the closed list is the shared `CREDENTIAL_PATHS` of the kernel (logins, keys, shell and client history files, tool settings with tokens), the same for every adapter, and the environment files of every configured repo (`repoRoots`), not only the current one. The "!" tooltip must say commands can read other files outside the worktree.

Known limit of Stop: the tree is found by parent id, so a command that detaches a child (a second fork, `setsid`, so that its parent becomes init) leaves it. On macOS that child stays inside the sandbox profile and can write the working directory after the call or Stop has ended. The checks and the commit run on the live worktree, so such a child could change a file between staging and a check. Closing this needs a sweep of orphans started during the call, or checks on an export of the staged tree; neither is built. The same holds for commands of the Claude Code adapter.

Calls run the sandbox on the machine's own mechanism: Seatbelt on macOS, bubblewrap on Linux (Codex brings its own; on Ubuntu 24.04 and newer an AppArmor rule can block it, see the check's message).

Tests run against `testing/fake-codex.ts`, which replays recorded JSON lines (`testing/fixtures`, folders rewritten to neutral ones). `real.int.test.ts` runs the profile, the sandbox check and Stop through the real `codex sandbox` (no login, no model call, a decoy home folder); opt in with `TOKAMA_REAL_CODEX=<absolute path of codex>`. `real-run.int.test.ts` makes a few real model calls on the person's login (with a decoy home): add `TOKAMA_REAL_CODEX_RUN=1`.
