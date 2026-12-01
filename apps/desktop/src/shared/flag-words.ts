// The words of the flags on a change: what each kind is called, how its count reads, whether it
// raises the risk word, and what a flag list says when part of the change was not read. The
// engine measures and sends codes; the words are made here. Type imports only: the renderer and
// the main process both use this file.
import type { ChangeSummary, Flag, FlagKind } from "@tokama/core";

type Unit = "line" | "file" | "package";

/** The words of each kind. A new kind fails typecheck here until it has them. */
const WORDS: Readonly<Record<FlagKind, { readonly label: string; readonly unit: Unit }>> = {
  checks_off: { label: "Checks switched off", unit: "line" },
  tests_deleted: { label: "Tests deleted", unit: "file" },
  new_packages: { label: "New packages", unit: "package" },
  ci: { label: "CI files changed", unit: "file" },
  tests_skipped: { label: "Tests skipped", unit: "line" },
  deps_manifest_only: { label: "Dependency manifest changed without its lockfile", unit: "file" },
  deps_lockfile_only: { label: "Lockfile changed without its dependency manifest", unit: "file" },
  deps: { label: "Dependencies changed", unit: "file" },
  tests_edited: { label: "Tests edited", unit: "file" },
  snapshots: { label: "Snapshots changed", unit: "file" },
  test_config: { label: "Test configuration changed", unit: "file" },
  tokama_files: { label: "Tokama files changed", unit: "file" },
  git_attributes: { label: "Git attributes changed", unit: "file" },
  migrations: { label: "Migrations changed", unit: "file" },
  infrastructure: { label: "Infrastructure files changed", unit: "file" },
  secrets: { label: "Secrets-like files changed", unit: "file" },
  sign_in: { label: "Sign-in code changed", unit: "file" },
  outside_plan: { label: "Files outside the approved plan", unit: "file" },
};

/** The flags that make the risk High, whether or not a second agent approved the change: the engine's rule, in the order it lists them. */
const RAISING: ReadonlySet<FlagKind> = new Set<FlagKind>(["checks_off", "tests_deleted", "new_packages", "ci", "git_attributes", "tests_skipped"]);

/** The most flags a list names before "N more flags". */
export const FLAGS_SHOWN = 6;

/** The most flags a Needs you row names. */
export const ROW_FLAGS_SHOWN = 3;

/** The paths a flag names on its line before "and N more". */
export const PATHS_SHOWN = 3;

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
const list = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

export const flagLabel = (kind: FlagKind): string => WORDS[kind].label;

/** "2 lines", "1 file", "1 package": what the flag counts. */
export const flagCount = (flag: Pick<Flag, "kind" | "count">): string => plural(flag.count, WORDS[flag.kind].unit);

/** What a flag counts and where: "2 lines in 1 file", "2 files". */
export function flagWhere(flag: Flag): string {
  const files = flag.paths.length + flag.more;
  return WORDS[flag.kind].unit === "file" ? flagCount(flag) : `${flagCount(flag)} in ${plural(files, "file")}`;
}

/** The flag raises the risk word; a second agent's approval does not clear it. */
export const raisesRisk = (kind: FlagKind): boolean => RAISING.has(kind);

/** What a flag names under its words: the files, or the packages by name and version. Paths are repo content: the screen shows them as text. */
export function flagNamed(flag: Flag): { readonly items: readonly string[]; readonly more: number } {
  if (flag.kind === "new_packages" && flag.names !== undefined && flag.names.length > 0) return { items: flag.names.slice(0, PATHS_SHOWN), more: Math.max(0, flag.count - PATHS_SHOWN) };
  return { items: flag.paths.slice(0, PATHS_SHOWN), more: Math.max(0, flag.paths.length - PATHS_SHOWN) + flag.more };
}

/** Every flag of a change, the ones that raise the risk first, otherwise in the engine's order. */
function ordered(flags: readonly Flag[]): Flag[] {
  return [...flags.filter((flag) => raisesRisk(flag.kind)), ...flags.filter((flag) => !raisesRisk(flag.kind))];
}

/** What the engine did not read, said as what is missing; nothing when all of it was read. */
export function scanNotes(change: Pick<ChangeSummary, "linesScanned" | "packagesScanned">): string[] {
  return [
    ...(change.linesScanned === false ? ["Lines not all scanned: checks switched off and tests skipped may be missing. Flags about files are complete."] : []),
    ...(change.packagesScanned === false ? ["Packages not all scanned: new packages may be missing."] : []),
  ];
}

export interface FlagsView {
  /** Every flag, the ones that raise the risk first. */
  readonly all: readonly Flag[];
  /** The flags named, the ones that raise the risk first. */
  readonly shown: readonly Flag[];
  /** Flags past those named. */
  readonly more: number;
  /** How many flags raise the risk word. */
  readonly raising: number;
  /** Total flags. */
  readonly total: number;
  /** Sentences about what was not scanned; an empty list of flags with a note never reads as "no flags". */
  readonly notes: readonly string[];
}

/**
 * The flags of a change for a list. Undefined when the change has none recorded (an item from
 * before flags, or a flag read that failed): nothing is said, and "no flags" is never guessed.
 */
export function flagsView(change: ChangeSummary | undefined, limit: number = FLAGS_SHOWN): FlagsView | undefined {
  if (change?.flags === undefined) return undefined;
  const flags = ordered(change.flags);
  return { all: flags, shown: flags.slice(0, limit), more: Math.max(0, flags.length - limit), raising: flags.filter((flag) => raisesRisk(flag.kind)).length, total: flags.length, notes: scanNotes(change) };
}

/** "N more flags" or "1 more flag". */
export const moreFlags = (count: number): string => `${count} more ${count === 1 ? "flag" : "flags"}`;

const RAISING_WORDS: Readonly<Partial<Record<FlagKind, (count: number) => string>>> = {
  checks_off: () => "checks switched off",
  tests_deleted: () => "tests deleted",
  new_packages: (count) => (count === 1 ? "a new package" : "new packages"),
  ci: () => "CI files changed",
  git_attributes: () => "Git attributes changed",
  tests_skipped: () => "tests skipped",
};

/** The flags that raise the risk in one phrase: "checks switched off and a new package". */
export function raisingText(change: Pick<ChangeSummary, "flags"> | undefined): string {
  const words = (change?.flags ?? []).filter((flag) => raisesRisk(flag.kind)).flatMap((flag) => RAISING_WORDS[flag.kind]?.(flag.count) ?? []);
  return words.length === 0 ? "flagged changes" : list.format(words);
}
