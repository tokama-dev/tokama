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
const LOCAL_SOCKET_FILES = new Set(["packages/client/src/client.ts", "apps/engine/src/engine.ts", "packages/core/src/kernel/process/own-engine.ts", "packages/core/src/adapters/agent/codex-cli/support.ts"]);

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
  { path: "packages/core/src/adapters/agent/claude-code/plan-usage.ts", shows: /subtype: "get_usage"/, row: "plan_limits" },
  { path: "packages/core/src/kernel/git/git.ts", shows: /"push", "--no-verify"/, row: "push_pr" },
  { path: "packages/core/src/slices/worktrees/pull-request.ts", shows: /"api", "--hostname", repo\.host, "--method", "POST"/, row: "push_pr" },
];

describe("every tool the product starts that reaches a network", () => {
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
