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

- Tokama does its work in git worktrees, so your main checkout stays untouched while a task runs.
- It checks the shell commands an agent wants to run against rules, and it asks you before changes that leave your machine, such as a push or a pull request.
- An agent with a shell runs with your access: it can read what you can read and use the network. Claude Code runs with deny rules, not a sandbox: they refuse its file tools and plain commands (such as `cat`) in `~/.tokama`, and `git commit`, `git push`, `gh pr create` and `gh pr merge`; a script can get around them. Codex CLI runs in its own workspace sandbox, which closes Tokama's folders and limits writes to the item's worktree and the temp folder. A worktree also has its push address blocked, so a plain `git push` there fails. Tokama itself merges, pushes and opens pull requests only when you click: its engine refuses these commands unless the Tokama app signed them. A script that runs git itself, edits Tokama's files on disk (repos.yaml, agent and workflow files) or starts its own engine is not stopped.
- Your own setup: with "Use my own setup" off, Tokama's agents skip your own settings, hooks and MCP servers and use the repo's own. With the shell on, Claude Code still loads your own `CLAUDE.md`. An agent with the shell off skips every `CLAUDE.md`, the repo's too.
- Checks and setup commands that Tokama runs itself (for example `pnpm test`) are not sandboxed. They run as you and can do anything your user can do.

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
- **Ask**: an agent answers a question about the repo. It changes no file.
- **Review code**: a reviewer reads the code you point at and reports findings. It changes no file.
- **Investigate incident**: paste a complaint or an alert. The Investigator agent reads the logs, telemetry and code your own command-line logins can reach, and reports the cause with its evidence. A second step, Challenge, tries to prove the report wrong, and then asks "Done with these findings?": you say Done, ask the agent a follow-up question (as often as you like), or stop. It changes no file and commits nothing, and it has a 45 minute budget. A sample for a team on Azure is in `docs/workflows/investigate-incident-azure.yaml`.

## Agents and workflows

- Agents are files named `<id>.md` in `~/.tokama/agents/` (yours) or `.tokama/agents/` in a repo (shared with the team): YAML front matter, then the role text. **Settings > Agents** lists them, with the problems of any file that does not load.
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
