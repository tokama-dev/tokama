// The guard of Settings > Privacy: every address the code can reach, and every file that makes a
// network call or starts a tool that does, has a row on the page, or a reason it is not a call.
// A new outgoing call fails this file until its row (renderer/settings/privacyFacts.ts) and its
// entry here are added in the same change.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GROUPS, type RowId } from "../renderer/settings/privacyFacts.js";

const repo = join(import.meta.dirname, "..", "..", "..", "..");
const SOURCE_DIRS = ["apps/desktop/src", "apps/desktop/scripts", "apps/engine/src", "packages/core/src", "packages/client/src"];

/** The non-test source files of the product, as repo-relative paths. */
const sources = SOURCE_DIRS.flatMap((dir) =>
  readdirSync(join(repo, dir), { recursive: true, encoding: "utf8" })
    .map((path) => `${dir}/${path.replaceAll("\\", "/")}`)
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !/(^|\/)testing(\.ts|\/)/.test(path) && !path.includes("node_modules")),
);
const text = (path: string) => readFileSync(join(repo, path), "utf8");
const ROW_IDS = new Set<string>(GROUPS.flatMap((group) => group.rows.map((row) => row.id)));

/** Hosts a row names, by row: what the code contacts. */
const ROW_HOSTS: Record<string, RowId> = { "updates.tokama.dev": "updates", "api.tokama.dev": "diagnostics" };
/** Hosts the app only ever opens in the user's browser, never contacts itself. */
const BROWSER_ONLY = new Set(["tokama.dev"]);
/** Hosts in the source that are not a call, each with its reason. */
const NOT_CONTACTED: Record<string, string> = {
  "www.anthropic.com": "where a brand asset came from, in a comment",
  "openai.com": "where a brand asset came from, in a comment",
  "cdn.openai.com": "where a brand asset came from, in a comment",
  "nodejs.org": "the build script that fetches Node for packaging; it does not ship in the app",
  "127.0.0.1": "the loopback test server a development build may be pointed at",
  "mcp.example.com": "an example address of a sample connection and in a message; a connection reaches only the address its owner typed",
  host: "a placeholder in a comment about address parsing",
  evil: "a hostile example in a comment about address parsing",
};

describe("every address in the source", () => {
  const found = new Map<string, string[]>();
  for (const path of sources) {
    for (const match of text(path).matchAll(/(?:https?|wss?):\/\/([a-z0-9.-]+)/gi)) found.set(match[1]!.toLowerCase(), [...(found.get(match[1]!.toLowerCase()) ?? []), path]);
  }

  it("has a row, a browser-only mark or a reason for not being a call", () => {
    const unknown = [...found].filter(([host]) => !(host in ROW_HOSTS) && !BROWSER_ONLY.has(host) && !(host in NOT_CONTACTED));
    expect(unknown.map(([host, files]) => `${host} in ${[...new Set(files)].join(", ")}`)).toEqual([]);
  });

  it("lists no address the source no longer holds", () => {
    const listed = [...Object.keys(ROW_HOSTS), ...BROWSER_ONLY, ...Object.keys(NOT_CONTACTED)];
    expect(listed.filter((host) => !found.has(host))).toEqual([]);
  });

  it("points every row address at a row of the page", () => {
    for (const row of Object.values(ROW_HOSTS)) expect(ROW_IDS.has(row), row).toBe(true);
  });

  it("is named on the page in the row it belongs to", () => {
    for (const [host, id] of Object.entries(ROW_HOSTS)) {
      const row = GROUPS.flatMap((group) => group.rows).find((candidate) => candidate.id === id)!;
      expect(row.goes.some((part) => "host" in part && part.host === host), `${host} in ${id}`).toBe(true);
    }
  });
});

/** The files that make a network call, with the rows they belong to. */
const NETWORK_FILES: Record<string, readonly RowId[]> = {
  "packages/core/src/kernel/egress/post.ts": ["diagnostics"],
  "packages/core/src/kernel/egress/index.ts": ["diagnostics"],
  // Sends to the address of a connection the person set up (an MCP server over HTTP), and to nowhere else. Its Privacy row comes with the connections screens.
  "packages/core/src/kernel/egress/request.ts": [],
  "packages/core/src/index.ts": ["diagnostics"],
  "apps/desktop/src/main/sharing-send.ts": ["diagnostics"],
  "apps/desktop/src/main/diagnostics-send.ts": ["diagnostics"],
  "apps/desktop/src/main/update/electron-updater.ts": ["updates"],
  "apps/desktop/src/main/update/port.ts": ["updates"],
  "apps/desktop/src/main/index.ts": ["updates", "diagnostics"],
  // Names the updater among the licences the app shows; makes no call.
  "apps/desktop/src/renderer/about/notices.ts": [],
};
const NETWORK_CODE = /electron-updater|\bfetch\(|netSession|net\.request|http\.request|https\.request|from "(node:)?https?"|postGzipJson|\bWebSocket\b|from "(node:)?(tls|dgram|dns)"/;
/** Files that use `node:net`, which is raw TCP: each only opens the engine's own local socket. */
const LOCAL_SOCKET_FILES = new Set(["packages/client/src/client.ts", "apps/engine/src/engine.ts", "packages/core/src/kernel/process/own-engine.ts"]);

describe("every file that makes a network call", () => {
  it("is one of the files pinned to a row", () => {
    const calling = sources.filter((path) => NETWORK_CODE.test(text(path)) && !path.startsWith("apps/desktop/scripts/"));
    expect(calling.sort()).toEqual(Object.keys(NETWORK_FILES).sort());
  });

  it("opens a raw socket only in the files that serve the engine's own local socket", () => {
    const raw = sources.filter((path) => /from "(node:)?net"/.test(text(path)) && !path.startsWith("apps/desktop/scripts/"));
    expect(raw.sort()).toEqual([...LOCAL_SOCKET_FILES].sort());
  });

  it("names rows that exist", () => {
    for (const [path, rows] of Object.entries(NETWORK_FILES)) for (const row of rows) expect(ROW_IDS.has(row), `${row} for ${path}`).toBe(true);
  });

  it("keeps the build scripts out of the shipped app: none is imported by the app's source", () => {
    const imports = sources.filter((path) => !path.startsWith("apps/desktop/scripts/")).filter((path) => /from "[^"]*\/scripts\//.test(text(path)));
    expect(imports).toEqual([]);
  });
});

/** Tools the product starts that reach a network, by the file that starts them and the text that shows it. */
const SPAWNED: readonly { readonly path: string; readonly shows: RegExp; readonly row: RowId }[] = [
  { path: "packages/core/src/slices/worktrees/pull-request.ts", shows: /"auth", "status", "--hostname"/, row: "login_git" },
  { path: "packages/core/src/adapters/agent/claude-code/status.ts", shows: /"auth", "status", "--json"/, row: "login_ai" },
  { path: "packages/core/src/adapters/agent/codex-cli/status.ts", shows: /run\(\["login", "status"\]\)/, row: "login_ai" },
  { path: "packages/core/src/adapters/agent/claude-code/plan-usage.ts", shows: /subtype: "get_usage"/, row: "plan_limits" },
  { path: "packages/core/src/kernel/git/git.ts", shows: /"push", "--no-verify"/, row: "push_pr" },
  { path: "packages/core/src/slices/worktrees/pull-request.ts", shows: /"api", "--hostname", repo\.host, "--method", "POST"/, row: "push_pr" },
  { path: "packages/core/src/slices/worktrees/pull-request.ts", shows: /"api", "--hostname", repo\.host, "--method", "GET"/, row: "push_pr" },
];

/**
 * Every file that starts a process, with the row it belongs to or the reason it reaches no network.
 * This pins the set of files only: it fails when a new file starts a process. The commands that
 * reach a network are pinned one by one in SPAWNED below.
 */
const STARTS_PROCESSES: Record<string, RowId | string> = {
  "packages/core/src/kernel/process/runner.ts": "the runner every start goes through",
  "packages/core/src/kernel/process/detached.ts": "starts the engine on this computer",
  "apps/desktop/src/main/editor/platform.ts": "asks xdg-mime, a local lookup, for the system's text editor on Linux",
  "packages/core/src/kernel/process/launch.ts":"starts the user's editor on a file; it reads no network",
  "packages/core/src/kernel/process/leftover.ts": "reads the process table (ps)",
  "packages/core/src/kernel/process/orphans.ts": "reads the process table (ps) to find what a call left running",
  "packages/core/src/kernel/process/login-path.ts": "reads the login shell's PATH",
  "packages/core/src/kernel/metrics/macos.ts": "reads local system numbers",
  "packages/core/src/kernel/secrets/keychain.ts": "reads the macOS keychain",
  "packages/core/src/kernel/secrets/secret-service.ts": "reads the Linux keyring (the Secret Service on the local session bus)",
  "packages/core/src/kernel/git/git.ts": "push_pr",
  "packages/core/src/slices/worktrees/pull-request.ts": "login_git",
  "packages/core/src/slices/verification/checks.ts": "repo_commands",
  "packages/core/src/slices/workflow-engine/run-loop.ts": "repo_commands",
  "apps/engine/src/real/helpers.ts": "helpers",
  "apps/engine/src/real/trials.ts": "repo_commands",
  "packages/core/src/adapters/agent/claude-code/runtime.ts": "agent_calls",
  "packages/core/src/adapters/agent/claude-code/plan-usage.ts": "plan_limits",
  "packages/core/src/adapters/agent/claude-code/status.ts": "login_ai",
  "packages/core/src/adapters/agent/codex-cli/runtime.ts": "agent_calls",
  "packages/core/src/adapters/agent/codex-cli/status.ts": "login_ai",
  "packages/core/src/adapters/agent/codex-cli/version.ts": "runs `codex --version`, which reads no network",
  "packages/core/src/adapters/agent/codex-cli/models.ts": "asks Codex CLI for its own bundled model list on this computer (`--bundled`: no network)",
  "packages/core/src/adapters/agent/codex-cli/support.ts": "a local probe of the Codex CLI",
  "packages/core/src/adapters/agent/codex-cli/mcp-servers.ts": "runs `codex mcp list --json`, which lists the MCP servers in Codex CLI's own config on this computer and starts none of them",
  "packages/core/src/adapters/connector/mcp/stdio.ts": "starts the program of a connection the person set up (an MCP server), in its own process group; what that program reaches is its own, and the Privacy row for connections comes with the connections screens",
  "apps/engine/src/engine.ts": "creates the runner",
  "packages/client/src/client.ts": "starts the engine on this computer",
  "apps/desktop/src/main/index.ts": "makes the runner for the sound player",
  "apps/desktop/src/main/sound/player.ts": "plays a sound file with a local player",
};
const STARTS_PROCESS_CODE = /from "(node:)?child_process"|createProcessRunner\(|spawnDetached\(|[rR]unner\.run\(|\brun\(\[|runner\)?\.(run|start)\(/;

describe("every tool the product starts that reaches a network", () => {
  it("is found only in the files that start processes and are listed here, so a new one fails until it is read", () => {
    const starting = sources.filter((path) => STARTS_PROCESS_CODE.test(text(path)) && !path.startsWith("apps/desktop/scripts/"));
    expect(starting.sort()).toEqual(Object.keys(STARTS_PROCESSES).sort());
  });

  it("names rows that exist for the files it ties to a row", () => {
    for (const [path, row] of Object.entries(STARTS_PROCESSES)) if (/^[a-z_]+$/.test(row)) expect(ROW_IDS.has(row), `${row} for ${path}`).toBe(true);
  });

  it.each(SPAWNED)("$row: $path still starts it", ({ path, shows, row }) => {
    expect(ROW_IDS.has(row)).toBe(true);
    expect(text(path)).toMatch(shows);
  });

  it("starts no git command that reads from a remote: no fetch, pull, clone or ls-remote", () => {
    const git = sources.filter((path) => path.startsWith("packages/core/src/kernel/git/") || path.startsWith("packages/core/src/slices/worktrees/"));
    expect(git.length).toBeGreaterThan(3);
    const reading = git.filter((path) => /["'](fetch|pull|clone|ls-remote)["']/.test(text(path)));
    expect(reading).toEqual([]);
  });

  it("gives git no transport but push: every other git call runs with transports off", () => {
    expect(text("packages/core/src/kernel/git/git.ts")).toMatch(/args\[0\] === "push" \? \[\] : \[NO_TRANSPORT\]/);
  });
});
