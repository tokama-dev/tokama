# Tokama

Agent workbench for engineers. Your steps. Its checks. Your OK.

Tokama runs AI coding agents one step at a time, following workflows you write. Each step names the agent that runs it and says when the step is done: the checks pass, a reviewer approves, or you approve. Tokama is a desktop app with its own local engine.

## Status

Alpha. Version 0.1.0 is the first release and has rough edges. Tokama works with Claude Code and Codex CLI. Local models come later.

| Platform | Download |
| --- | --- |
| macOS, Apple silicon | signed and notarized `.dmg`. Intel Macs are not supported yet. |
| Linux, x86_64 | `.deb` for Ubuntu 24.04 or newer and Debian 12 or newer; `.rpm` for the current and previous Fedora |
| Windows | later |

## Install

Download the file for your system from [tokama.dev/download](https://tokama.dev/download).

- macOS: open the `.dmg` and drag Tokama to Applications.
- Debian or Ubuntu: `sudo apt install ./Tokama-<version>-amd64.deb`
- Fedora: `sudo dnf install ./Tokama-<version>-x86_64.rpm`

Each release has a `SHA256SUMS.txt` with the SHA-256 hash of every file. On Linux, check a download with `sha256sum --ignore-missing -c SHA256SUMS.txt` in the folder that holds both files. On macOS, run `shasum -a 256` on the file and compare the result with its line in the list.

Tokama checks for updates by itself and shows a chip in the sidebar when one is ready. It installs the update only when you choose Restart now, never when you quit. On Linux the system asks for your password at that point, because it installs the package as root.

## Safety

Read this before you run a workflow.

Tokama trusts your AI CLI (Claude Code or Codex CLI) during a step and checks the result afterwards. It has no sandbox of its own and no list of allowed commands. An agent with a shell works with your access, as if you ran the CLI by hand in that folder.

### What Tokama enforces

- Work happens in git worktrees on the item's own branch, so your main checkout stays untouched while a task runs. Tokama makes the commit, not the agent: an item whose branch an agent moved stops. Where a workflow says so, Tokama commits without a click (Plan and build after the reviewer approves, Quick change with **Commit by itself when the checks pass**).
- Tokama merges, pushes and opens pull requests only when you click. Its engine refuses these commands unless the Tokama app signed them. A worktree, a read copy and a trial worktree also have their push address blocked, including an address your git config rewrites with `url.<base>.insteadOf`, so a plain `git push` there fails. The block does not cover a bare clone with worktrees or a submodule checkout.
- A step that only reads (Ask, Review code, Investigate incident, and any workflow with `repos: read`) gets no edit tools in Claude Code. Files its commands change in the worktree or in a read copy are put back and never committed; the result card counts them. Git-ignored files, such as caches and `node_modules`, stay as they are, and nothing outside the worktree is put back.
- Stop ends the processes a step started, including programs left running in the background. If one cannot be ended (a program that removes Tokama's run variable from its environment can escape, and so can a background program made only of Apple's own tools on macOS), the step fails before any check runs. Every agent call has loop guards and a time budget.
- Tokama never starts an agent with a skip-all-permissions flag. Claude Code runs in `dontAsk` mode; Codex CLI keeps its own workspace sandbox.
- What Tokama itself puts into a cloud agent's prompt follows the step's data rule. The result card lists what was sent out, including how many commands and file reads the agent added by itself.
- Tokama never sends your code, task texts, chats, agent answers, file paths, or repo and branch names to Tokama's maker. Tokama asks before it shares usage and diagnostics, with no answer chosen for you, and the switch stays in Settings › Privacy.

### What your AI CLI decides, not Tokama

- Which commands a step runs, which files it reads and which hosts it reaches. A step can read what you can read (secret files and `.env` files included), use your logins (`az`, `gh`, `aws`) and use the network.
- Claude Code also gets deny rules for `git commit`, `git push`, `gh pr create` and `gh pr merge`, and for plain commands and file tools in `~/.tokama` and the engine's socket folder. They stop a plain command; a script can get around them. Codex CLI's profile closes the same two folders.
- Codex CLI's workspace sandbox limits its writes to the item's worktree and the temp folder. It does not limit what it reads, and the network is on.
- An agent reads text it did not write (repo files, issues, logs, web pages) and can be misled by it into running a command with your access. This is the same risk as running the CLI by hand with auto-accept.
- A line in a step's instructions such as "change nothing" is a request to the agent. Tokama enforces only what is under What Tokama enforces.
- A script that runs git itself, edits Tokama's files on disk (`repos.yaml`, agent and workflow files) or starts its own engine is not stopped.
- Checks and setup commands that Tokama runs itself (for example `pnpm test`) run as you, with no sandbox.

### Your own setup

- "Bring my Claude Code setup" and "Bring my Codex CLI setup" in Settings › AI CLIs are off by default. Off, Tokama's agents use the repo's own setup and skip your settings, hooks and skills. Off saves about 10k tokens a turn. Some of it still gets in: Claude Code with a shell still loads your global `CLAUDE.md` and its auto-memory, because no option drops only those, and Codex CLI still reads your `~/.codex/AGENTS.md`, because it has no switch against it. With the switch off, an agent with its shell off skips every `CLAUDE.md`, the repo's too. A login or provider that you set only in your own settings (an API key helper, a base URL, a custom Codex provider) is skipped too, and a call that fails for it says so.
- Your MCP servers follow their own switch: **MCP servers** in Settings › Agents, next to Shell and Web, on by default for an agent with a shell. On, the servers you set up in Claude Code or Codex CLI work in a step, with your logins, and Tokama does not limit what their tools do. A Claude Code agent with its shell off loads none; a Codex CLI agent always has its shell, so its switch counts. Connectors of your Claude account are never passed. Tokama records a server's name only, never its command, address or keys.
- AI suggestions (the buttons marked "with AI", such as Suggest with AI in Add repo) run on your first ready AI tool, with none of your MCP servers: Claude Code with file reads only (Read, Glob, Grep) in an empty folder and no shell, or Codex CLI in its read-only sandbox with the network off. Codex CLI can still read your `~/.codex/AGENTS.md`. One switch in Settings › General turns them all off. On a cloud AI tool they send what their tooltip says, and Tokama asks once before the first send to each tool.

Check and setup commands and their output can go to a cloud agent whose step sends the repo and diff. When a setup fails before a step's checks, Tokama stops and asks you; it hands the setup output to the step's agent only when you choose "Send the output", and only where the step's data rule lets check output go there.

Review workflows and check commands before you run them, especially ones you did not write.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Requirements

- Claude Code 2.1.315 or newer, or Codex CLI 0.172.0 or newer, installed and logged in (one of the two is enough to start)
- git 2.38 or newer (a repo that is a partial clone needs git 2.44 or newer)
- Linux only: `bubblewrap`, for Codex CLI's sandbox. The package installs it. On Ubuntu, AppArmor can still stop bubblewrap (Ubuntu 24.04 and newer restrict it), and a Codex CLI step then fails and says how to allow it. How to allow it: https://tokama.dev/docs/linux-sandbox

## Add a repo

In the sidebar choose **+ Add repo**, then pick the top folder of a git repo. Tokama suggests an id, the base branch and the check commands it finds (for example `pnpm test`); change them if you want, then confirm. The repo can also have one setup command, such as `pnpm install --frozen-lockfile`, which runs in every new worktree before the checks (a new worktree holds only what is in git, so installed packages are missing). Tokama suggests one when the folder has a known lockfile or project file, and runs nothing until you press Try checks or start work. The repo is saved in `~/.tokama/repos.yaml`, and removing it from the sidebar never touches the folder itself.

## Built-in workflows

Five workflows ship with Tokama:

- **Quick change**: a builder makes the change and Tokama runs the repo's checks, if it has any. You read the diff and the check results, then approve it or ask for changes. Then it commits. Turn on **Commit by itself when the checks pass** in New work and Tokama asks nothing: it sends a failed check back to the builder (up to three attempts), and commits when the checks pass. The switch is off by default, and New work remembers your last choice for each repo. In the API, the start option is `commitByItself`.
- **Plan and build**: an architect writes a plan and you approve it. A builder implements it until the checks pass, and a reviewer checks the change against the plan. Then it commits.
- **Ask**: an agent answers a question about the repo. Nothing it writes is kept, and it finishes by itself.
- **Review code**: a reviewer reads the code you point at and reports findings. Nothing it writes is kept, and it finishes by itself.
- **Investigate incident**: paste a complaint or an alert. The Investigator agent reads the logs, telemetry and code your own command-line logins can reach, and reports the cause with its evidence. A second step, Challenge, tries to prove the report wrong, and then asks "Done with these findings?": you say Done, ask the agent a follow-up question (as often as you like), or stop. Nothing it writes is kept and it commits nothing, and it has a 45 minute budget. Its commands run with your logins, so use a read-only login for the investigation. A sample for a team on Azure is in `docs/workflows/investigate-incident-azure.yaml`.

Ask, Review code and Investigate incident, and any workflow of yours with `repos: read`, can read up to 2 more repos: **Also read** in New work adds them as fresh read-only copies. A change edits one repo per item; to bring in code from other repos, read them with **Also read**.

These three end with findings. The agent is asked to start each evidence line with one of four marks: checked, checked again, from earlier notes, or not checked. A line with no mark is accepted. The marks are the agent's own claim, and Tokama does not check them against what the step ran.

## Agents and workflows

- Agents are files named `<id>.md` in `~/.tokama/agents/` (yours) or `.tokama/agents/` in a repo (shared with the team): YAML front matter, then the role text. **Settings › Agents** lists them, with the problems of any file that does not load, and a Shell, Web and MCP servers switch for each agent. Codex CLI cannot turn its shell off yet, so an agent on it runs with the shell on whatever its file says.
- Workflows are YAML files in `.tokama/workflows/` in a repo. You can write your own or copy the built-in ones as a start. A workflow whose repo is `repos: read` gets no edit tools for its agents, and nothing is committed. A workflow whose last step has `done_when: you approve` and that finishes with `commit` gets the switch **Commit by itself when the checks pass** in New work: on, that step runs as `done_when: checks pass` with `checks: from-repo` (or the step's own `checks` list) and `if_failed: retry`.

## Build from source

You need Node 22.18 or newer, and pnpm at the version in `packageManager` in `package.json`. Node 25 and later do not bundle corepack, so install it with the Node you use (`npm install -g corepack@latest`) and then run `corepack enable`. Clone this repository, then from its top folder:

```sh
pnpm install
pnpm build
pnpm dev
```

`pnpm dev` starts the desktop app with its own engine process, in real mode: work you start runs real agents on your repos. To look around first, run `pnpm dev:sample`. It uses sample repos and items that are not saved, and starts no agent.

On Linux, use a Node version manager that reads `.node-version`, for example fnm with `--use-on-cd`, and check that `which node` points to it and not to the distro Node. With the distro Node, `corepack enable` and a global `npm install` fail with `EACCES`.

## Tests

```sh
pnpm test                              # fast unit tests
pnpm test:all                          # also the integration tests
pnpm --filter @tokama/desktop e2e      # the desktop app, driven in a real window
pnpm e2e:real                          # local only, needs a real Claude Code login, costs a few cents (see e2e/README.md)
```

On Linux the end-to-end tests need a display: run them under `xvfb-run --auto-servernum`. Screenshots go to `apps/desktop/e2e-output`.

`pnpm typecheck`, `pnpm lint` and `pnpm removal-test` are the other checks CI runs.

## Licence

Apache-2.0. See [LICENSE](LICENSE). Third-party licences are listed in the app under About.

Website: [tokama.dev](https://tokama.dev)
