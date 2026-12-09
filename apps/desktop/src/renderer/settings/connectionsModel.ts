// What the Connections page works out from the engine's records: the words and labels of a row,
// the one command line the form shows for a server's command and arguments, the id of a new
// connection, and the fields an edit sends. Plain functions, so every rule has a test.
import type { Connection, ConnectionTool } from "@tokama/core";
import { type Mark, markOf } from "../ui/status.js";

/** Splits a command line into the program and its arguments, as the engine starts them (no shell). Double and single quotes group words; inside double quotes `\"` and `\\` are escapes. */
export function splitCommand(line: string): string[] {
  const parts: string[] = [];
  let current: string | undefined;
  let quote: '"' | "'" | undefined;
  for (let at = 0; at < line.length; at++) {
    const char = line[at]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (quote === '"' && char === "\\" && (line[at + 1] === '"' || line[at + 1] === "\\")) current += line[++at]!;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= "";
    } else if (/\s/.test(char)) {
      if (current !== undefined) parts.push(current);
      current = undefined;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (current !== undefined) parts.push(current);
  return parts;
}

/** The command line for a program and its arguments: a word that needs quotes gets double quotes. `splitCommand` gives the words back. */
export function joinCommand(parts: readonly string[]): string {
  return parts.map((part) => (part !== "" && !/[\s"'\\]/.test(part) ? part : `"${part.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`)).join(" ");
}

/** The id for a new connection: the name in lowercase letters, digits and hyphens, and a number when that id is taken. */
export function connectionId(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/\P{ASCII}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56)
      .replace(/-+$/, "") || "connection";
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** The state word of a connection, with its symbol: "✓ ready", "! not tested", "✕ failed". */
export const stateOf = (connection: Pick<Connection, "tested">): Mark =>
  connection.tested === undefined ? markOf("warning", "not tested") : connection.tested.ok ? markOf("passed", "ready") : markOf("failed", "failed");

/** The labels of a connection, in the order of the board. "read tools only" says what the person ticked; "read-only account" only what they said. */
export function labelsOf(connection: Pick<Connection, "ticked" | "account">): string[] {
  return [connection.ticked.length > 0 ? "read tools only" : "no tool ticked yet", ...(connection.account === "read-only" ? ["read-only account"] : [])];
}

/** "3 of 6 ticked". */
export const tickedCount = (ticked: number, total: number): string => `${ticked} of ${total} ticked`;

/** "1 tool" or "6 tools". */
export const toolCount = (count: number): string => (count === 1 ? "1 tool" : `${count} tools`);

/** The tools the server says only read: what "Tick the ones the server says only read" ticks. */
export const readOnlyTools = (tools: readonly ConnectionTool[]): string[] => tools.filter((tool) => tool.readHint === true).map((tool) => tool.name);

/** What a Test changed in the listing: tools that were not there before (not ticked) and ticked tools that are gone. Absent for the first Test, where every tool is new. */
export interface ListingChange {
  readonly added: readonly string[];
  readonly gone: readonly string[];
  /** What the engine said about the saved fields (a password in a URL kept as plain text); shown under the heading like the rest. */
  readonly warnings?: readonly string[] | undefined;
}

/** The change with the engine's warnings added; the warnings alone make a change worth showing. */
export function withWarnings(change: ListingChange | undefined, warnings: readonly string[] | undefined): ListingChange | undefined {
  return warnings === undefined || warnings.length === 0 ? change : { added: change?.added ?? [], gone: change?.gone ?? [], warnings };
}

export function listingChange(before: readonly ConnectionTool[], after: readonly ConnectionTool[], gone: readonly string[]): ListingChange | undefined {
  if (before.length === 0) return undefined;
  const known = new Set(before.map((tool) => tool.name));
  const added = after.filter((tool) => !known.has(tool.name)).map((tool) => tool.name);
  return added.length === 0 && gone.length === 0 ? undefined : { added, gone };
}

/** The fields `edit_connection` and `add_connection` share, as the form holds them. */
export interface FormFields {
  readonly name: string;
  readonly kind: "stdio" | "http";
  /** The command line (stdio) or the URL (http). */
  readonly reach: string;
  /** Environment variable or header names whose values are secrets, in the order shown. */
  readonly secretNames: readonly string[];
  readonly account: boolean;
}

/** The one-field text of how a connection is reached. */
export const reachOf = (connection: Pick<Connection, "transport">): string =>
  connection.transport.kind === "stdio" ? joinCommand([connection.transport.command, ...connection.transport.args]) : connection.transport.url;

export const secretNamesOf = (connection: Pick<Connection, "transport">): string[] =>
  (connection.transport.kind === "stdio" ? connection.transport.secretEnv : connection.transport.secretHeaders).map((secret) => secret.name);

/**
 * The fields of an add or an edit. An edit replaces the whole record, so what the form does not
 * show (the plain environment values of a command) is carried over from `previous`. A command
 * line with no program gives no server: the caller keeps Save grey until there is one.
 */
export function commandFields(form: FormFields, previous?: Pick<Connection, "transport" | "localAiOnly">) {
  const server =
    form.kind === "stdio"
      ? (() => {
          const [command, ...args] = splitCommand(form.reach);
          return {
            transport: "stdio" as const,
            command: command ?? "",
            args,
            ...(previous?.transport.kind === "stdio" && Object.keys(previous.transport.env).length > 0 ? { env: { ...previous.transport.env } } : {}),
          };
        })()
      : { transport: "http" as const, url: form.reach.trim() };
  return {
    name: form.name.trim(),
    server,
    secretNames: [...form.secretNames],
    ...(form.account ? { account: "read-only" as const } : {}),
    // This screen has no control for the switch yet; an edit replaces the whole record, so a saved value is carried over.
    ...(previous?.localAiOnly === true ? { localAiOnly: true } : {}),
  };
}

/** A server as the engine tells servers apart: a command line by its words (extra spaces are no change), a URL by its text, and the set of secret names (a changed set is another server; a replaced value is not). */
export const serverKey = (kind: "stdio" | "http", reach: string, secretNames: readonly string[] = []): string =>
  JSON.stringify([kind === "stdio" ? splitCommand(reach) : reach.trim(), [...new Set(secretNames)].sort()]);

/** The names the engine accepts for a secret (the renderer may not import core's schemas; a test holds these to them). */
const SECRET_NAMES = {
  stdio: { pattern: /^[A-Za-z][A-Za-z0-9_]{0,59}$/, rule: "must be an environment variable name: letters, digits and _, starting with a letter" },
  http: { pattern: /^[A-Za-z0-9][A-Za-z0-9-]{0,59}$/, rule: "must be a header name: letters, digits and -" },
} as const;

/** Why the engine would refuse these secret names for a server of this kind, or undefined. Checked before Save, so a refusal does not cost the typed values. */
export function secretNamesProblem(kind: "stdio" | "http", names: readonly string[]): string | undefined {
  const { pattern, rule } = SECRET_NAMES[kind];
  const seen = new Set<string>();
  for (const name of names) {
    if (!pattern.test(name)) return `The secret name “${name}” ${rule}.`;
    if (seen.has(name)) return `The secret “${name}” is listed twice.`;
    seen.add(name);
  }
  return undefined;
}

/** Save stays grey until there is a name and something to reach. */
export const canSave = (form: Pick<FormFields, "name" | "kind" | "reach">): boolean =>
  form.name.trim() !== "" && (form.kind === "stdio" ? splitCommand(form.reach).length > 0 : form.reach.trim() !== "");
