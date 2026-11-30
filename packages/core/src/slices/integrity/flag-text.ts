// The flags of a change as plain text for a reviewing agent: one line for each flag, then the
// flagged added lines with their file and line number. Everything in it is also in the diff the
// reviewer is given (paths, added lines, package names), so it adds no data to what the step's
// data rule already lets go; it only points at it.
import type { FlagKind } from "../../kernel/schemas/index.js";
import type { Hit } from "./flags.js";

/** The most flagged lines and package names listed; the rest are counted. */
export const FLAG_TEXT_LIMITS = { lines: 40, lineChars: 200, names: 10, bytes: 30 * 1024 } as const;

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

const counted = (count: number, unit: Unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;

// Control, format, separator-line and separator-paragraph characters. A tab in a line of code stays.
const UNSAFE = /[\p{C}\p{Zl}\p{Zp}]/gu;

/** Each unsafe character as `\u{hex}`, so it cannot start a line or fake a line of this text. */
const escaped = (text: string): string => text.replace(UNSAFE, (char) => (char === "\t" ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`));

/** A path or a package name as it is; in quotes, with the unsafe characters escaped, when it holds one. */
const named = (text: string): string => (escaped(text) === text ? text : escaped(JSON.stringify(text)));

/** One line, cut at `FLAG_TEXT_LIMITS.lineChars` characters, with the unsafe characters (line breaks, terminal codes) escaped. */
function oneLine(text: string): string {
  const flat = escaped(text).trim();
  const chars = [...flat];
  return chars.length > FLAG_TEXT_LIMITS.lineChars ? `${chars.slice(0, FLAG_TEXT_LIMITS.lineChars).join("")} (cut)` : flat;
}

/** What was not looked at is said, so "no flags" never stands for lines or packages nobody read. */
export interface FlagScan {
  readonly linesScanned: boolean;
  readonly packagesScanned: boolean;
}

export function flagsText(hits: readonly Hit[], scan: FlagScan): string {
  const lines: string[] = [];
  lines.push("Tokama measured these facts on the change. A flag is something to look at, not a verdict.");
  if (hits.length === 0) lines.push("No flags on this change.");
  for (const hit of hits) {
    const { label, unit } = WORDS[hit.kind];
    const names = hit.names === undefined ? "" : ` (${hit.names.slice(0, FLAG_TEXT_LIMITS.names).map(named).join(", ")}${hit.names.length > FLAG_TEXT_LIMITS.names ? `, and ${hit.names.length - FLAG_TEXT_LIMITS.names} more` : ""})`;
    lines.push(`${label}: ${counted(hit.count, unit)}${names}`);
  }
  const notes: string[] = [];
  if (!scan.linesScanned) notes.push("", "Added lines were not all scanned (the change is too large, or git shows no lines of a file): flagged lines may be missing.");
  if (!scan.packagesScanned) notes.push("", "Not every changed package.json was read: new packages may be missing.");
  const flagged = hits.flatMap((hit) => (hit.lines ?? []).map((line) => ({ label: WORDS[hit.kind].label, line })));
  if (flagged.length > 0) {
    lines.push("", "Flagged added lines (file:line: the line):");
    // The text stays under the byte cap, so a long path or a wide line cannot make the prompt too large.
    let spare = FLAG_TEXT_LIMITS.bytes - [...lines, ...notes, `and ${flagged.length} more flagged lines (see the diff)`].reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
    let listed = 0;
    for (const { label, line } of flagged.slice(0, FLAG_TEXT_LIMITS.lines)) {
      const text = `${named(line.path)}:${line.line}: ${oneLine(line.text)}   [${label}]`;
      spare -= Buffer.byteLength(text, "utf8") + 1;
      if (spare < 0) break;
      lines.push(text);
      listed += 1;
    }
    if (flagged.length > listed) lines.push(`and ${flagged.length - listed} more flagged lines (see the diff)`);
  }
  return [...lines, ...notes].join("\n");
}
