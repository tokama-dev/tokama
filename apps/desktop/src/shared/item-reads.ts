// What an item that read several repos says about them, as plain words: the "+ 2 more" of its row,
// the repo a path belongs to, and how many files were opened in each. Type imports only: the
// renderer and the main process both use this file. Engine text is never rebuilt: a path belongs
// to a repo when its first part equals the repo's `folder`, and nothing else is guessed.
import type { ItemRecord } from "@tokama/core";

/** One repo the item reads: the record's `reads` entry. */
export type ItemRead = NonNullable<ItemRecord["reads"]>[number];

const list = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/** The repos the item only reads, in the record's order. Empty for an item of one repo. */
export const alsoRead = (item: Pick<ItemRecord, "reads">): readonly ItemRead[] => item.reads?.filter((read) => read.role === "also") ?? [];

/** The row's "+ 2 more", and the tooltip that names them; undefined for an item of one repo. */
export function moreRepos(item: Pick<ItemRecord, "reads">): { readonly text: string; readonly names: string } | undefined {
  const others = alsoRead(item);
  return others.length === 0 ? undefined : { text: `+ ${others.length} more`, names: `Also reads ${list.format(others.map((read) => read.repoId))}` };
}

/** The repo whose folder is the first part of a path the agent wrote, and the rest of the path. Undefined when no read matches. */
export function placeIn(path: string, reads: readonly Pick<ItemRead, "folder" | "repoId">[]): { readonly repoId: string; readonly rest: string } | undefined {
  const slash = path.indexOf("/");
  if (slash <= 0) return undefined;
  const folder = path.slice(0, slash);
  const read = reads.find((candidate) => candidate.folder === folder);
  return read === undefined ? undefined : { repoId: read.repoId, rest: path.slice(slash + 1) };
}

/**
 * What the agent opened in one repo, in words. `opened` is a lower bound and absent means not
 * known, never none; 0 is a repo in the agent's folder that no file was opened in, which is not
 * "nothing sent": the folder was there. `opened` counts the agent's own file tools only; a file
 * read through a shell command is not placed in a repo, so when the agent ran `commands` commands
 * a repo with 0 says it may still have been read through them.
 */
export function openedText(read: Pick<ItemRead, "opened">, commands = 0): string {
  if (read.opened === undefined) return "not known";
  if (read.opened === 0) return commands === 0 ? "in the agent's folder, no file opened" : `in the agent's folder, no file opened with its file tools · it may have read some through its ${commands} ${commands === 1 ? "command" : "commands"}`;
  return `opened at least ${read.opened} ${read.opened === 1 ? "file" : "files"}`;
}

/** A commit as the screens show it: its first 7 characters. */
export const shortCommit = (commit: string): string => commit.slice(0, 7);

/** How evidence lines spread over the repos read: the repo of each line (undefined when no repo matches), how many repos have lines, and the repos read with none. */
export interface EvidenceSpread {
  /** The repo and the rest of the path of each line; undefined for a line that names no repo read. */
  readonly placed: readonly ({ readonly repoId: string; readonly rest: string } | undefined)[];
  /** Repos with at least one line. */
  readonly found: number;
  /** Repos the agent opened files in and wrote no line about. */
  readonly quiet: readonly string[];
}

/**
 * Undefined while there are no evidence lines: nothing is then tagged or counted. `more` is how
 * many lines the record dropped: they may be about any repo, so no repo is then said to have none.
 */
export function spreadOf(where: readonly (string | undefined)[], reads: readonly ItemRead[], more = 0): EvidenceSpread | undefined {
  if (where.length === 0 || reads.length < 2) return undefined;
  const placed = where.map((path) => (path === undefined ? undefined : placeIn(path, reads)));
  const named = new Set(placed.map((place) => place?.repoId).filter((repo) => repo !== undefined));
  return {
    placed,
    found: named.size,
    quiet: more > 0 ? [] : reads.filter((read) => !named.has(read.repoId) && (read.opened ?? 0) > 0).map((read) => read.repoId),
  };
}
