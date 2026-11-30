# claude-code

AI CLI adapter (`claudeCodeAdapter`, in `adapter.ts`, the one export `composition.ts` wires): the CLI's name, login and update commands, minimum version, runtime, health check, launch description, plan windows and session-log reader as one object the engine loops over.

Its models are Claude Code's own aliases, `opus`, `sonnet` and `haiku` (default `sonnet`), a fixed list in `models.ts`: an alias always means the latest model of its kind, and the built-in agents use all three on the oldest version Tokama runs. A full model name still works in an agent file.

AgentRuntime adapter: runs one headless `claude -p` call per launch through the kernel process runner, stream-json in and out.
Maps the step's tool limits onto Claude Code's own permission flags (never a skip-permissions flag), parses the stream into typed events, and classifies failures (quota, rate limit, auth, crash, timeout).
Also reads the plan windows (the `limits` list, with weekly limits scoped to one model and their share, or else the older fixed windows): Claude Code's own `get_usage` answer from an idle restricted session (version-checked), else the `cachedUsageUtilization` key of `~/.claude.json`, read-only.
Also reads Claude Code's session logs (`~/.claude/projects/**/*.jsonl`) for the usage of every Claude Code call on this machine: only the model, the four token counts, the time and the message id of assistant messages, through fs-safe (real folders only, no links, size caps), from where the last read of each log ended. Message text, tool inputs and tool outputs are dropped as each line is parsed; project folder names leave the reader only as hashes.
A step with an agent runs with `--permission-mode=dontAsk`: `--allowedTools` lists `Bash` (shell on), `Edit(./**)` (edit on) and `WebFetch`, `WebSearch` (web on); `--disallowedTools` lists `git commit`, `git push`, `gh pr create` and `gh pr merge` as Bash prefixes, reads and edits of Tokama's own folder and the engine's socket folder, `EnterWorktree`, and by name each tool the step does not have (`Edit`, `Write`, `NotebookEdit` on a read-only step, so a user's own allow rule cannot give them back). Commands run with the engineer's own access, as when the engineer runs the CLI; a script can get around a deny rule, so the rules are a guard against a plain command, not a sandbox. Tokama puts back what a read-only step wrote. A step with the shell turned off uses the restricted launch (`--restricted`, `--strict-mcp-config`, `--tools` without `Bash`), as a helper does. When the AI CLIs switch for your own setup is off, `--setting-sources=project,local`, `--strict-mcp-config` and `ENABLE_CLAUDEAI_MCP_SERVERS=false` keep your global settings (and with them plugins and hooks) and MCP servers out and the repo's own settings in. Known limit: no flag drops only your CLAUDE.md and keeps the repo's. A real call showed that `--setting-sources` leaves your global CLAUDE.md and auto-memory loaded, and `--safe-mode` drops every CLAUDE.md, the repo's too. So a step with a shell keeps both, and a step with no shell (which takes `--safe-mode` when the switch is off) keeps neither. `--strict-mcp-config` with `--mcp-config=<working folder>/.mcp.json` (when that file exists, checked by the runtime) leaves out your MCP servers and keeps the repo's.

What limits each tool:

| Tool | Files | Network |
| --- | --- | --- |
| Bash and its children | the engineer's own access; the deny rules above | the engineer's own access |
| Edit, Write | the permission rules (working directory only, Tokama's folder denied) | none |
| WebFetch, WebSearch | none | any website, only when the step has web turned on |

A helper call (`plain`) keeps the restricted launch and has no Bash. No call writes a settings file.
Must not read Claude Code's credentials or any other of its files, and must not send anything itself: the CLI does the network calls.
Tests run against `testing/fake-claude.ts`, which replays recorded stream-json samples; `TOKAMA_REAL_CLAUDE=1` adds one call to the real CLI.
