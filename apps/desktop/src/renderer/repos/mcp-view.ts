// What the repo dialog says about the MCP servers a repo's own files define, as plain data: the names
// it shows (at most four, each cut after 24 characters), the count it names and the words around them.
// Server names are text from the repo: nothing here builds markup from one. Pure functions, tested
// without React.
import type { RepoMcpServers } from "@tokama/core";

/** A name is cut after this many characters. */
export const NAME_CUT = 24;
/** The names a line spells out; the others are counted. */
export const NAMES_SHOWN = 4;

export interface ShownName {
  /** The name as the repo wrote it: for a tooltip and for a screen reader. */
  readonly full: string;
  /** The name as the line shows it. */
  readonly text: string;
  readonly cut: boolean;
}

/** Control, bidi and other invisible format characters (Unicode Cc and Cf) can hide or reorder what a name says: each is shown as U+FFFD. */
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;

/** A name as the line shows it: invisible characters replaced, then whole, or its first 24 characters and "…". */
export function shownName(name: string): ShownName {
  const full = name.replace(INVISIBLE, "�");
  const letters = Array.from(full);
  return letters.length > NAME_CUT ? { full, text: `${letters.slice(0, NAME_CUT).join("")}…`, cut: true } : { full, text: full, cut: false };
}

/** The first four of `names`, and how many are left over. */
export function nameList(names: readonly string[], more = 0): { readonly shown: readonly ShownName[]; readonly rest: number } {
  return { shown: names.slice(0, NAMES_SHOWN).map(shownName), rest: Math.max(0, names.length - NAMES_SHOWN) + more };
}

/** How many servers the repo's files define. */
export const serverCount = (info: Pick<RepoMcpServers, "names" | "more">): number => info.names.length + info.more;

/** "1 MCP server" or "3 MCP servers". */
export const serversText = (count: number): string => `${count.toLocaleString("en-US")} MCP server${count === 1 ? "" : "s"}`;
