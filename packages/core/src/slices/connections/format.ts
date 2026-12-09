// The connections the person set up, as `connections.yaml` holds them, and the rules every
// connection must pass whether it comes from the file or from a command.
import { z } from "zod";
import { err, ok, type Result } from "../../kernel/result/index.js";
import {
  ConnectionIdSchema,
  MAX_CONNECTION_TOOLS,
  MAX_TEST_OUTPUT,
  MAX_TEST_REASON,
  MAX_TOOL_DESCRIPTION,
  SecretEnvNameSchema,
  SecretHeaderNameSchema,
  ToolNameSchema,
} from "../../kernel/schemas/index.js";

export const CONNECTIONS_FILE = "connections.yaml";
export const CONNECTIONS_FORMAT = 1;
/** The file holds listings of up to 200 tools per connection, so it is larger than the hand-written config files. */
export const MAX_CONNECTIONS_BYTES = 4 * 1024 * 1024;
export const MAX_CONNECTIONS = 100;

export type SecretKind = "env" | "header";

/**
 * The key a secret is kept under in the OS secret store, from the name of the variable or header
 * it belongs to. The store allows lowercase letters, digits and `-` only, so the name is
 * lowercased and `_` becomes `-`; `e-` or `h-` keeps the two kinds apart. This is not injective
 * on its own (`API_KEY` and `api_key` give one key), so `secretKeys` refuses two names of a
 * connection that give the same key. A key never depends on anything but the name.
 */
export function secretKey(kind: SecretKind, name: string): string {
  return `${kind === "env" ? "e" : "h"}-${name.toLowerCase().replaceAll("_", "-")}`;
}

/** The key of each secret name, or the reason two names cannot share a connection. */
export function secretKeys(kind: SecretKind, names: readonly string[]): Result<ReadonlyMap<string, string>, string> {
  const schema = kind === "env" ? SecretEnvNameSchema : SecretHeaderNameSchema;
  const keys = new Map<string, string>();
  const byKey = new Map<string, string>();
  for (const name of names) {
    if (!schema.safeParse(name).success) {
      return err(kind === "env" ? `'${shown(name)}' is not an environment variable name: use letters, digits and _, starting with a letter.` : `'${shown(name)}' is not a header name: use letters, digits and -.`);
    }
    const key = secretKey(kind, name);
    const other = byKey.get(key);
    if (other !== undefined) {
      return err(
        other === name
          ? `The secret '${name}' is listed twice.`
          : `The secrets '${other}' and '${name}' would be kept under the same key, because ${kind === "env" ? "names are compared without case and `_` equals `-`" : "header names do not differ by case"}. Rename one.`,
      );
    }
    byKey.set(key, name);
    keys.set(name, key);
  }
  return ok(keys);
}

const shown = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 60);

// Names that say a value is a secret. Such a value must be a secret name (its value goes to the OS secret store), never a plain value in the file.
// Only names that clearly hold a credential. A word counts as a whole segment between `_` or `-`,
// so `PASSWORDLESS`, `TOKENIZERS_PARALLELISM` and `PAT_EXPIRY` pass. Also `PGPASSWORD`, a personal
// access token (`GITHUB_PAT`, `PAT` as the last segment) and the connection string of a database
// (`DATABASE_URL`). Broader names (`REDIS_URL`, `ODBC_DSN`, `DB_CONNECTION`, a broker URL) pass:
// the value is what shows a credential there, and `credentialInValueWarning` looks at the value.
const SECRET_LOOKING =
  /(^|[_-])(secret|token|pwd|passw(or)?d|pass|credentials?|api[_-]?key|access[_-]?key|private[_-]?key|auth|authorization|bearer|cookie|session)([_-]|$)|[_-]key$|(^|[_-])pat$|^pgpassword$|^(database|db)[_-]?(url|uri)$/i;

/**
 * Why a plain environment variable or query parameter of this name is refused, or undefined. A
 * variable can be listed as a secret; a URL parameter cannot, so its message says what to do instead.
 */
export function secretLookingProblem(name: string, where: "environment variable" | "URL parameter"): string | undefined {
  if (!SECRET_LOOKING.test(name)) return undefined;
  return where === "environment variable"
    ? `The environment variable '${shown(name)}' looks like a secret. List it as a secret so its value goes to the OS secret store, not into connections.yaml.`
    : `The URL parameter '${shown(name)}' looks like a secret, and the URL is stored as plain text. Take the value out of the URL: send it as a header and list that header as a secret.`;
}

// `scheme://user:password@host`: a credential inside a value that is stored as plain text.
// The user may be empty (`redis://:password@host`).
const URL_WITH_CREDENTIALS = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]*:[^\s/?#@]+@/i;

/**
 * A warning (not a refusal: the value may be a sample or a local test) when an argument or an
 * environment variable holds a password inside a URL.
 */
export function credentialInValueWarning(field: "argument" | "environment variable", value: string): string | undefined {
  if (!URL_WITH_CREDENTIALS.test(value)) return undefined;
  return field === "argument"
    ? "An argument holds a user name and password in a URL. It is saved as plain text in connections.yaml, and any user of this computer can read it in the process list. Put the password in a secret environment variable instead."
    : "An environment variable holds a user name and password in a URL. It is saved as plain text in connections.yaml. List the variable as a secret instead.";
}

const HEADERS_TOKAMA_SETS = new Set(["host", "content-type", "content-length", "accept", "connection", "transfer-encoding", "upgrade", "mcp-session-id", "mcp-protocol-version"]);

/** Whether Tokama sets the header itself, so it cannot be a secret header. */
export const tokamaSetsHeader = (name: string): boolean => HEADERS_TOKAMA_SETS.has(name.toLowerCase());

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why the URL cannot be a connection's, in plain words; undefined when it can. */
export function urlProblem(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "The URL is not a valid address. Use one like https://mcp.example.com/mcp.";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    return "The URL must be an https address. A plain http address works only for this computer (localhost).";
  }
  if (url.username !== "" || url.password !== "") return "The URL must not hold a user name or password. List the secret as a header.";
  for (const name of url.searchParams.keys()) {
    const problem = secretLookingProblem(name, "URL parameter");
    if (problem !== undefined) return problem;
  }
  return undefined;
}

const text = (max: number) => z.string().min(1).max(max).refine((value) => !/\p{Cc}/u.test(value), "can't hold control characters");

const toolSchema = z.strictObject({
  name: ToolNameSchema,
  description: z.string().max(MAX_TOOL_DESCRIPTION).optional(),
  read_hint: z.literal(true).optional(),
});

const testedSchema = z.strictObject({
  at: z.int().nonnegative(),
  ok: z.boolean(),
  took_ms: z.int().nonnegative().optional(),
  reason: z.string().min(1).max(MAX_TEST_REASON).optional(),
  output: z.string().min(1).max(MAX_TEST_OUTPUT).optional(),
});

const common = {
  id: ConnectionIdSchema,
  name: text(100),
  account: z.literal("read-only").optional(),
  local_ai_only: z.literal(true).optional(),
  tools: z.array(toolSchema).max(MAX_CONNECTION_TOOLS).optional(),
  ticked: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
  tested: testedSchema.optional(),
  // What the last successful Test found: tools that were not listed before, and ticked tools that vanished.
  new_tools: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
  gone_tools: z.array(ToolNameSchema).max(MAX_CONNECTION_TOOLS).optional(),
};

const entrySchema = z.discriminatedUnion("transport", [
  z.strictObject({
    ...common,
    transport: z.literal("stdio"),
    command: text(500),
    args: z.array(z.string().max(1000)).max(50).optional(),
    env: z.record(SecretEnvNameSchema, z.string().max(2000)).optional(),
    secret_env: z.array(SecretEnvNameSchema).max(20).optional(),
  }),
  z.strictObject({
    ...common,
    transport: z.literal("http"),
    url: z.string().min(1).max(2000),
    secret_headers: z.array(SecretHeaderNameSchema).max(20).optional(),
  }),
]);

export const ConnectionsFileSchema = z
  .strictObject({ format: z.literal(CONNECTIONS_FORMAT), connections: z.array(entrySchema).max(MAX_CONNECTIONS) })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.connections.forEach((entry, index) => {
      if (seen.has(entry.id)) ctx.addIssue({ code: "custom", path: ["connections", index, "id"], message: `'${entry.id}' is used by an earlier connection` });
      seen.add(entry.id);
      for (const problem of entryProblems(entry)) ctx.addIssue({ code: "custom", path: ["connections", index, problem.field], message: `Connection '${entry.id}', field '${problem.field}': ${problem.message}` });
    });
  });

type Entry = z.output<typeof entrySchema>;
export type ConnectionEntry = Entry;

function entryProblems(entry: Entry): { field: string; message: string }[] {
  const found: { field: string; message: string }[] = [];
  if (entry.transport === "stdio") {
    for (const name of Object.keys(entry.env ?? {})) {
      const problem = secretLookingProblem(name, "environment variable");
      if (problem !== undefined) found.push({ field: "env", message: problem });
    }
    const keys = secretKeys("env", entry.secret_env ?? []);
    if (!keys.ok) found.push({ field: "secret_env", message: keys.error });
    for (const name of entry.secret_env ?? []) if (entry.env !== undefined && Object.hasOwn(entry.env, name)) found.push({ field: "env", message: `'${name}' is in env and in secret_env. Keep it as a secret only.` });
  } else {
    const problem = urlProblem(entry.url);
    if (problem !== undefined) found.push({ field: "url", message: problem });
    const keys = secretKeys("header", entry.secret_headers ?? []);
    if (!keys.ok) found.push({ field: "secret_headers", message: keys.error });
    for (const name of entry.secret_headers ?? []) if (tokamaSetsHeader(name)) found.push({ field: "secret_headers", message: `Tokama sets the header '${name}' itself.` });
  }
  const names = new Set((entry.tools ?? []).map((tool) => tool.name));
  if (names.size !== (entry.tools ?? []).length) found.push({ field: "tools", message: "a tool is listed twice" });
  for (const name of entry.ticked ?? []) if (!names.has(name)) found.push({ field: "ticked", message: `'${name}' is ticked but not in tools` });
  if (new Set(entry.ticked).size !== (entry.ticked ?? []).length) found.push({ field: "ticked", message: "a tool is ticked twice" });
  return found;
}
