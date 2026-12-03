// Tokama's own check of the place an agent names in a NOTE line: does the path resolve to one file
// of the tree the agent judged, and does the line exist in it. No AI and no extra call: three
// git reads on the tree. The check says where the place is, never whether the claim is true.
import type { Git } from "../../kernel/git/index.js";
import type { NoteAnswer, NotePlace } from "../../kernel/schemas/index.js";

/** The most bytes of a file read to count its lines; a longer file is judged by the part read. */
const MAX_FILE_BYTES = 1024 * 1024;

/** A path and, when the agent wrote one, the line it points at (the end of a range). */
export interface NoteWhere {
  readonly path: string;
  readonly line?: number;
}

/**
 * The file and line of a `where` text: `src/a.ts:42`, `src/a.ts:42-60`, `src/a.ts#L42`, a bare
 * path, in backticks or quotes. Only its first token counts (`a.ts:3, b.ts:9` is `a.ts:3`).
 * Undefined when the text names no path.
 */
export function parseWhere(where: string): NoteWhere | undefined {
  const first = /^[\s`'"(<[]*([^\s,;`'")>\]]+)/.exec(where)?.[1];
  // A sentence end or a trailing colon is no part of the place.
  const token = first?.replace(/[.:]+$/, "");
  if (token === undefined || token === "") return undefined;
  // `:42`, `:L42`, `:42-60`, `:42:7` (a column is dropped) or `#L42`.
  const match = /^(.+?)(?::L?(\d+)(?:[-–]L?(\d+))?(?::\d+)?|#L(\d+)(?:-L?(\d+))?)?$/.exec(token);
  if (match === null) return undefined;
  const path = match[1]!.replace(/^(?:\.\/)+/, "");
  if (path === "" || path.startsWith("/") || path.split("/").includes("..")) return undefined;
  const line = [match[3], match[2], match[5], match[4]].find((digits) => digits !== undefined);
  return { path, ...(line !== undefined && Number(line) > 0 && { line: Number(line) }) };
}

/** The one file of the tree the path names: the path itself, or the only file that ends with it as whole folder names. */
export function resolveFile(files: readonly string[], path: string): string | undefined {
  if (files.includes(path)) return path;
  const ending = files.filter((file) => file.endsWith(`/${path}`));
  return ending.length === 1 ? ending[0] : undefined;
}

/**
 * Sets `place` on every answer that names a `where`: `in_change` when the file is one the item
 * changed (between `base` and `tree`), `outside_change` when it is any other file of the tree,
 * `not_found` when the path is not one file of the tree or the file has no such line. For a plan
 * (`plan`) nothing is changed yet, so a place that exists is `found` and the change is not read.
 * An answer with no `where` stays as it is. A git read that fails makes every place `not_found`, so a
 * place is never claimed that was not read.
 */
export async function placeNotes(git: Git, dir: string, base: string, tree: string, answers: readonly NoteAnswer[], plan = false): Promise<NoteAnswer[]> {
  if (!answers.some((answer) => answer.where !== undefined)) return [...answers];
  const [listed, changed] = await Promise.all([git.lsTree(dir, tree), plan ? undefined : git.diffNames(dir, base, tree)]);
  const files = listed.ok ? listed.value : undefined;
  const changes = new Set(changed?.ok ? changed.value : []);
  const lengths = new Map<string, number | undefined>();
  const linesOf = async (file: string): Promise<number | undefined> => {
    if (!lengths.has(file)) {
      const blob = await git.catBlob(dir, tree, file, MAX_FILE_BYTES);
      lengths.set(file, blob.ok ? blob.value.text.split("\n").length - (blob.value.text.endsWith("\n") ? 1 : 0) : undefined);
    }
    return lengths.get(file);
  };
  const placeOf = async (where: string): Promise<NotePlace> => {
    const parsed = parseWhere(where);
    const file = parsed === undefined || files === undefined ? undefined : resolveFile(files, parsed.path);
    if (parsed === undefined || file === undefined) return "not_found";
    if (parsed.line !== undefined) {
      const length = await linesOf(file);
      if (length === undefined || parsed.line > length) return "not_found";
    }
    if (plan) return "found";
    return changes.has(file) ? "in_change" : "outside_change";
  };
  return Promise.all(answers.map(async (answer) => (answer.where === undefined ? answer : { ...answer, place: await placeOf(answer.where) })));
}
