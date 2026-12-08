// What protects an item's work from the agent and from the commands Tokama runs for it.
//
// - Git's own config and hooks (and the worktree's HEAD and `.git` file): hashed once,
//   before setup runs at Start. A later difference in the shared config or hooks, setup's own
//   included, is listed at Finish.
// - Files the checks run on (package and test config, lockfiles, CI, the base commit's tests):
//   listed from the tree Tokama stages, against the base commit. Nothing stops for them.
import type { TreeChange } from "../../kernel/git/index.js";
import { sha256Hex } from "../../kernel/hash/index.js";
import { baseCategory, patternCategory, type ProtectedCategory, type ProtectedHashes, type TamperChange } from "../integrity/index.js";

export const steers = (category: ProtectedCategory): boolean => category === "git" || category === "tokama";

export type SteeringEntry = ProtectedHashes extends ReadonlyMap<string, infer V> ? V & { readonly key: string } : never;

/** The hashed files that steer Tokama, sorted. The item branch is left out: it is compared with the base commit on its own. */
export function steeringEntries(hashes: ProtectedHashes, branch: string): SteeringEntry[] {
  const branchKey = `git:refs/heads/${branch}`;
  return [...hashes]
    .filter(([key, file]) => key !== branchKey && steers(file.category))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, file]) => ({ ...file, key }));
}

/**
 * The entries of the shared git dir: its config, info files, hooks and object redirects (replace refs, grafts, alternates). They steer a merge and a
 * push in the engineer's checkout as much as Tokama's own calls; the worktree's own entries are
 * left out, since the worktree may be gone by now.
 */
export const sharedEntries = (entries: readonly SteeringEntry[]): SteeringEntry[] =>
  entries.filter((e) => e.area === "git" && e.category === "git" && e.path !== "HEAD" && !e.path.startsWith("worktrees/") && (!e.path.startsWith("refs/") || e.path.startsWith("refs/replace/")));

export function digestOf(entries: readonly SteeringEntry[]): string {
  return sha256Hex(JSON.stringify(entries.map((e) => [e.key, e.hash])));
}

/** What changed between two sets of steering entries, as tamper changes. */
export function steeringChanges(before: readonly SteeringEntry[], after: readonly SteeringEntry[]): TamperChange[] {
  const was = new Map(before.map((e) => [e.key, e]));
  const now = new Map(after.map((e) => [e.key, e]));
  return [...new Set([...was.keys(), ...now.keys()])].sort().flatMap((key): TamperChange[] => {
    const a = was.get(key);
    const b = now.get(key);
    if (a !== undefined && b !== undefined) return a.hash === b.hash ? [] : [{ area: b.area, path: b.path, category: b.category, change: "modified" }];
    const file = (b ?? a)!;
    return [{ area: file.area, path: file.path, category: file.category, change: b === undefined ? "removed" : "added" }];
  });
}

/**
 * The order changes are listed in: what chooses which code runs (git, Tokama's files, package and
 * CI config, lockfiles, test config) before test files and snapshots, so a long list that is cut
 * to fit a decision never hides them.
 */
const LISTED_FIRST: readonly ProtectedCategory[] = ["git", "tokama", "package", "ci", "lockfile", "test-config", "test", "snapshot"];
const byWeight = <T extends { readonly category: ProtectedCategory }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => LISTED_FIRST.indexOf(a.category) - LISTED_FIRST.indexOf(b.category));

export interface TreeFinding {
  readonly path: string;
  readonly category: ProtectedCategory;
  readonly change: "added" | "removed" | "modified";
}

/** The protected paths a staged tree changes against the base commit. */
export function protectedInTree(changes: readonly TreeChange[]): TreeFinding[] {
  return changes.flatMap((c): TreeFinding[] => {
    // Test files and snapshots count only when the base commit had them; the rest wherever they are.
    const category = patternCategory(c.path) ?? (c.status === "A" ? undefined : baseCategory(c.path));
    if (category === undefined) return [];
    const change = c.status === "A" ? "added" : c.status === "D" ? "removed" : "modified";
    return [{ path: c.path, category, change }];
  });
}

export const describeFindings = (findings: readonly TreeFinding[]): string => byWeight(findings).map((f) => `${f.change} ${f.path} (${f.category})`).join("\n");
