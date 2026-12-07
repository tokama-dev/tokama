// `connections.yaml`: reading it with problems at their lines, and writing it as an edited YAML
// document (format line, comments and order kept) after the new text passes the same rules.
// Only the engine writes it, one change at a time. The file never holds a secret value.
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Document, isMap, isScalar, isSeq, LineCounter, parseDocument, type YAMLMap, type YAMLSeq } from "yaml";
import { errnoCode } from "../../kernel/errno/index.js";
import { readTextFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { cutText } from "../../kernel/text/index.js";
import { CONNECTIONS_FILE, CONNECTIONS_FORMAT, ConnectionsFileSchema, MAX_CONNECTIONS_BYTES, type ConnectionEntry } from "./format.js";

/** One thing wrong with the file, with its 1-based line when it has one. */
export interface ConnectionsProblem {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export const formatProblem = (problem: ConnectionsProblem): string =>
  problem.line === undefined ? `${problem.file}: ${problem.message}` : `${problem.file} line ${problem.line}: ${problem.message}`;

/** `connections.yaml` as it is now. */
export interface ConnectionsFile {
  /** The file to write: the real file behind a link, or where a new file goes. */
  readonly path: string;
  /** Undefined when there is no file yet. */
  readonly text: string | undefined;
  readonly entries: readonly ConnectionEntry[];
}

const problem = (message: string, line?: number): ConnectionsProblem => ({ file: CONNECTIONS_FILE, ...(line === undefined ? {} : { line }), message });

/** The text as entries, or every problem at its line. Never throws. Problems carry no value from the file except a name the person typed, cut short. */
export function parseConnections(text: string): Result<ConnectionEntry[], ConnectionsProblem[]> {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true });
  const lineAt = (offset: number) => lines.linePos(offset).line;
  if (doc.errors.length > 0) {
    return err(doc.errors.map((error) => problem(`isn't valid YAML: ${cutText(error.message.split(/ at line \d+/)[0]!, 200)}`, lineAt(error.pos[0]))));
  }
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch {
    return err([problem("isn't valid YAML")]);
  }
  const parsed = ConnectionsFileSchema.safeParse(data);
  if (parsed.success) return ok(parsed.data.connections);
  const found = parsed.error.issues.flatMap((issue) => {
    const keys = issue.code === "unrecognized_keys" ? issue.keys : [undefined];
    return keys.map((key) => {
      const path = key === undefined ? issue.path : [...issue.path, key];
      const field = String(path.at(-1) ?? "the file");
      const message = key === undefined ? (issue.code === "custom" ? issue.message : `${field} ${issue.message}`) : `'${cutText(key, 60)}' isn't a known field. A secret never goes in this file: list its name in secret_env or secret_headers.`;
      return problem(message, lineOf(doc, path, lineAt));
    });
  });
  return err(found.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)));
}

function lineOf(doc: Document, path: readonly PropertyKey[], lineAt: (offset: number) => number): number | undefined {
  let node: unknown = doc.contents;
  let found: { range?: [number, number, number] | null } | undefined = doc.contents ?? undefined;
  for (const segment of path) {
    if (isMap(node)) {
      const pair = node.items.find((item) => isScalar(item.key) && item.key.value === segment);
      if (pair === undefined) break;
      found = pair.key as typeof found;
      node = pair.value;
    } else if (isSeq(node) && typeof segment === "number") {
      node = node.items[segment];
      if (node === undefined || node === null) break;
      found = node as typeof found;
    } else break;
  }
  return found?.range === undefined || found.range === null ? undefined : lineAt(found.range[0]);
}

/** Reads `connections.yaml` in Tokama's home. No file: no connections. A link is followed, as for repos.yaml. */
export async function readConnectionsFile(tokamaHome: string): Promise<Result<ConnectionsFile, ConnectionsProblem[]>> {
  const link = join(tokamaHome, CONNECTIONS_FILE);
  let path = link;
  try {
    path = await realpath(link);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT") return err([problem(`can't be read (${code ?? "unknown error"})`)]);
  }
  const read = await readTextFile(path, { maxBytes: MAX_CONNECTIONS_BYTES });
  if (!read.ok) {
    if (read.error.reason === "not_found") return ok({ path, text: undefined, entries: [] });
    return err([problem(`can't be read (${read.error.code ?? read.error.reason})`)]);
  }
  const text = read.value.charCodeAt(0) === 0xfeff ? read.value.slice(1) : read.value;
  const parsed = parseConnections(text);
  return parsed.ok ? ok({ path, text, entries: parsed.value }) : err(parsed.error);
}

/** The document to edit: the file's own, or a new one with a short header. */
export function editableDocument(file: ConnectionsFile): Document {
  if (file.text !== undefined) return parseDocument(file.text, { uniqueKeys: true });
  const doc = new Document({ format: CONNECTIONS_FORMAT, connections: [] });
  doc.commentBefore = " The connections (MCP servers) Tokama can use. The app writes this file; comments and order are kept. Secret values are never here: they are in the OS secret store.";
  return doc;
}

export function connectionList(doc: Document): YAMLSeq | undefined {
  const list = doc.get("connections", true);
  return isSeq(list) ? list : undefined;
}

/**
 * Makes `map` hold exactly the fields of `fields`: a field that is not there any more is removed, one
 * that changed is replaced, and one that did not change is left as it is, comment included.
 */
export function syncMap(doc: Document, map: YAMLMap, fields: Readonly<Record<string, unknown>>): void {
  const current = map.toJSON() as Record<string, unknown>;
  for (const key of Object.keys(current)) if (!(key in fields)) map.delete(key);
  for (const [key, value] of Object.entries(fields)) {
    if (JSON.stringify(current[key]) !== JSON.stringify(value)) map.set(key, doc.createNode(value));
  }
}

/** Checks the new text with the rules of the file, then writes it atomically with mode 0600. */
export async function writeConnections(path: string, doc: Document): Promise<Result<void, { code: "invalid_request" | "write_failed"; message: string }>> {
  const text = doc.toString();
  const parsed = parseConnections(text);
  if (!parsed.ok) return err({ code: "invalid_request", message: `The change would break ${CONNECTIONS_FILE}: ${parsed.error.map(formatProblem).join("; ")}` });
  if (Buffer.byteLength(text) > MAX_CONNECTIONS_BYTES) return err({ code: "invalid_request", message: `${CONNECTIONS_FILE} would be larger than ${MAX_CONNECTIONS_BYTES / 1024 / 1024} MB.` });
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  } catch (error) {
    return err({ code: "write_failed", message: `${CONNECTIONS_FILE} can't be written (${errnoCode(error) ?? "unknown error"}).` });
  }
  const written = replaceTextSync(path, text, 0o600);
  return written.ok ? ok(undefined) : err({ code: "write_failed", message: `${CONNECTIONS_FILE} can't be written (${written.error.code ?? written.error.reason}).` });
}
