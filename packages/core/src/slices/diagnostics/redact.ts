// The diagnostics redactor: cleans an error's stack before it is written, so no path, repo name,
// email, URL, token or user name reaches the file or a reply.
//
// Order matters. Known literals go first, longest first, so a home folder with a space in it is
// still caught. Then URLs, so their slashes are not taken for paths; then emails and token
// shapes; then every remaining path, absolute or relative; then repo and user names; and last
// long hex or base64 runs. The input is cut to INPUT_CAP before any pattern runs, so a huge stack
// cannot make them slow, and the result is cut far shorter, so a secret split at the input cut
// never survives.
import { sha256Hex } from "../../kernel/hash/index.js";
import { MAX_STACK_CHARS, MAX_STACK_LINES } from "../../kernel/schemas/index.js";
import { REDACTED, scrubTokens } from "../../kernel/text/index.js";

export interface RedactionContext {
  /**
   * Folders of Tokama's own code. A path inside one keeps its part below the folder, as
   * `<app>/dist/engine.js`, when that part looks like a built file of Tokama's own; otherwise it
   * becomes `<path>` like any other path.
   */
  readonly codeRoots: readonly string[];
  /** Folders that become `<path>` with everything below them: the home folder, Tokama's home, repo folders. */
  readonly paths: readonly string[];
  /** Names that become `<repo>`: repo ids and their folder names. */
  readonly repoNames: readonly string[];
  /** The user's login name, which becomes `<user>`. */
  readonly userName?: string;
}

export const PLACEHOLDERS = ["<app>", "<path>", "<url>", "<email>", "<token>", "<repo>", "<user>"] as const;

const INPUT_CAP = 32_000;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// What a path may hold in a stack line: it ends at whitespace, quotes, brackets or the `:line:col`.
const PATH_CHARS = "[^\\s'\"<>()\\[\\]{},;:*|]";
// Built files of Tokama's own, below a code root; never a path that climbs out with `..`.
const OWN_FILE = /^(?!(?:.*\/)?\.\.(?:\/|$))(?:(?:apps|packages)\/[a-z0-9-]+\/)?(?:dist|out)\/[A-Za-z0-9._/-]+\.[cm]?js$|^node_modules\/[A-Za-z0-9@._/-]+\.[cm]?js$/;

// The lookbehinds start a match only at the start of a run, which keeps these linear on long input.
const URL_PATTERN = /(?<![a-zA-Z0-9+.-])[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"<>()]+/g;
// Letters and digits of any script: a name such as `jürgen.müller@kanzlei-müller.de` is caught too.
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
// Wider than the kernel's token shapes, because here a false hit costs nothing (the text is for a
// report, not for an agent that must read it): any `sk-` run of 16 or more, digit or not, and a word
// of any case before a short run, which the kernel keeps in prose.
const SK_RUN = /\bsk-[A-Za-z0-9_-]{16,}/g;
const BEARER = /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// A value whose key names a secret, the key's other parts included: `DB_PASSWORD=...`,
// `"client_secret":"..."`, `--api-key=...`. A quoted value goes whole, spaces too, up to its quote.
// Linear: the key is read as one run and tested for a secret word afterwards (a pattern with the
// word inside the run re-scans the run from every start, which is quadratic), and a value is read
// only for a key that names a secret, so a key that does not cannot make the value scan twice.
const ASSIGNMENT_KEY = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+["']?\s*[=:]\s*)/g;
const ASSIGNMENT_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s'",;})]+/y;
const SECRET_WORD = /password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential/i;
const WINDOWS_PATH = /\b[A-Za-z]:\\[^\s'"<>()|*?]*/g;
const UNC_PATH = /\\\\[^\s'"<>()|*?]+/g;
// Not inside a word of any script, and not after `<app>`, whose built-file path is kept.
const ABSOLUTE_PATH = new RegExp(`(?<![\\p{L}\\p{N}_.~/\\\\-])(?<!<app>)~?/${PATH_CHARS}+`, "gu");
// Relative paths: two or more parts with `/` or `\`, in any script. Not right after `node:`, so
// `node:internal/...` stays, and not inside `<app>/...`.
const RELATIVE_PATH = /(?<![\p{L}\p{N}_.+=/\\<-])(?<!node:)[\p{L}\p{N}_.+=-]+(?:[/\\][\p{L}\p{N}_.+=-]+)+[/\\]?/gu;
const LONG_HEX = /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g;
// Not after `=`, so `STRIPE_KEY=rk_live_...` is caught too.
const LONG_BASE64 = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/=_-])/g;

/** Cleans any text by the rules above. Pure; never throws. */
export function redactText(input: string, context: RedactionContext): string {
  // NUL marks own files below; one in the input is dropped so it cannot forge a mark.
  let text = input.slice(0, INPUT_CAP).replaceAll("\u0000", "");

  // Own built files are set aside under a mark (NUL, one private-use character, NUL), so the later passes cannot cut into them
  // (a pnpm folder such as `zod@4.6.7` would otherwise look like an email or a path).
  const own: string[] = [];
  for (const root of byLength(context.codeRoots)) {
    const pattern = new RegExp(`(?:file://)?${escape(trimSlash(root))}/(${PATH_CHARS}*)`, "g");
    text = text.replace(pattern, (_match, rel: string) => (OWN_FILE.test(rel) && own.length < 6000 ? ownMark(own.push(`<app>/${rel}`) - 1) : "<path>"));
  }
  // Other file URLs are paths: they get the path rules and keep their `:line:col`.
  text = text.replace(/\bfile:\/\//g, "");
  text = text.replace(URL_PATTERN, "<url>");
  for (const path of byLength(context.paths)) {
    // It must end at a separator or a delimiter, so `/src/api` does not match the start of `/src/api-gateway`.
    text = text.replace(new RegExp(`${escape(trimSlash(path))}(?:[/\\\\]${PATH_CHARS}*)?(?![^\\s'"<>()\\[\\]{},;:*|/\\\\])`, "g"), "<path>");
  }
  text = text.replace(EMAIL, "<email>");
  // The kernel's token shapes; its marker becomes this redactor's.
  text = scrubTokens(text).replaceAll(REDACTED, "<token>");
  text = text.replace(SK_RUN, "<token>");
  text = text.replace(BEARER, "$1 <token>");
  text = redactAssignments(text);
  text = text.replace(WINDOWS_PATH, "<path>").replace(UNC_PATH, "<path>");
  text = text.replace(ABSOLUTE_PATH, "<path>");
  text = text.replace(RELATIVE_PATH, "<path>");
  // Names may also be words of the message; they never touch a placeholder.
  for (const name of byLength(context.repoNames)) text = text.replace(wordPattern(name), "<repo>");
  if (context.userName !== undefined && context.userName !== "") text = text.replace(wordPattern(context.userName), "<user>");
  text = text.replace(LONG_HEX, "<token>");
  text = text.replace(LONG_BASE64, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? "<token>" : run));
  // A path right after a placeholder (`<path>/x`) became a second placeholder; keep one.
  text = text.replace(/(<path>|<url>|<email>|<token>)(?:<path>)+/g, "$1");
  own.forEach((path, index) => (text = text.replaceAll(ownMark(index), path)));
  return text;
}

/** What an error's name may be: `Error`, `NonError`, or a class name such as `TypeError` or `DOMException`. */
export const ERROR_CLASS = /^(?:NonError|[A-Z][A-Za-z0-9]{0,50}(?:Error|Exception))$/;
const NAME_OF_LINE = /^([A-Za-z][A-Za-z0-9]{0,63})(?: \[[A-Z0-9_]{1,64}\])?(?::|$)/;

/** The error name a header line starts with (`TypeError: ...`, `Error [ERR_X]: ...`); `Error` when it is not an error class name. */
function nameOfLine(text: string): string {
  const name = NAME_OF_LINE.exec(text.trimStart())?.[1];
  return name !== undefined && ERROR_CLASS.test(name) ? name : "Error";
}

// A frame as V8 prints it: `at name (place)`, `at async name (place)`, `at new Name (place)` or `at place`.
const NAME = "[A-Za-z0-9_$<>]{1,60}(?:\\.[A-Za-z0-9_$<>]{1,60}){0,3}";
const FRAME = new RegExp(`^ {4}at (?:(?:async |new )?(?<name>${NAME})(?: \\[as [A-Za-z0-9_$]{1,60}\\])? \\((?<named>[^()\\n]{1,300})\\)|(?<bare>[^\\s()]{1,300}))$`);
// Where a frame may point: Tokama's own built file (after the redactor), Node's own code, or a native function.
// Node's own code: a public module (`node:fs`), or `node:internal/<folder>/...` under a folder Node has.
// The first words are fixed by these lists (the names Node has, from its source), so text cannot
// ride in a `node:` place by its first word; what follows a known internal folder is the one free
// part, short and in the shape of a file name. A name a newer Node adds drops its frame until listed.
const NODE_MODULES =
  "_http_agent|_http_client|_http_common|_http_incoming|_http_outgoing|_http_server|_stream_duplex|_stream_passthrough|_stream_readable|_stream_transform|_stream_wrap|_stream_writable|_tls_common|_tls_wrap|assert|async_hooks|buffer|child_process|cluster|console|constants|crypto|dgram|diagnostics_channel|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|stream|string_decoder|sys|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib|sqlite|sea|test|ffi";
const NODE_INTERNAL_DIRS =
  "abort_controller|assert|async_context_frame|async_hooks|async_local_storage|bench_runner|blob|blocklist|bootstrap|buffer|child_process|cli_table|cluster|console|constants|crypto|data_url|debugger|deps|dgram|dns|dtls|encoding|error_serdes|errors|event_target|events|ffi|ffi-shared-buffer|file|fixed_queue|freelist|freeze_intrinsics|fs|heap_utils|histogram|http|http2|inspector|inspector_async_hook|inspector_network_tracking|js_stream_socket|legacy|linkedlist|locks|main|mime|modules|navigator|net|options|per_context|perf|priority_queue|process|promise_hooks|querystring|quic|readline|repl|socket_list|socketaddress|source_map|stream_base_commons|streams|test|test_runner|timers|tls|trace_events|trace_events_async_hooks|tty|url|util|v8|v8_prof_polyfill|validators|vfs|vm|wasm_web_api|watch_mode|watchdog|webidl|webstorage|webstreams|webworker|worker|zip";
// Electron's own init bundles, which its processes print as `node:electron/js2c/...`.
const ELECTRON_BUNDLES = "electron/js2c/(?:browser_init|renderer_init|sandbox_bundle|isolated_bundle|node_init|utility_init|worker_init)";
const NODE_PLACE =`node:(?:(?:${NODE_MODULES})(?:/(?:promises|strict|web|consumers|posix|win32|types|reporters|iter))?|internal/(?:${NODE_INTERNAL_DIRS})(?:/[A-Za-z0-9_.-]{1,40}){0,4}|${ELECTRON_BUNDLES})`;
const APP_PLACE = "<app>/(?:(?:apps|packages)/[a-z0-9-]+/)?(?:(?:dist|out)/[A-Za-z0-9._/-]+|node_modules/[A-Za-z0-9@._/-]+)\\.[cm]?js";
const OWN_PLACE = new RegExp(`^(?:${APP_PLACE}|${NODE_PLACE})(?::\\d+(?::\\d+)?)?$`);
// A native frame names a built-in of the language; any other name before `(native)` or `(<anonymous>)` could be text.
const BUILTIN = /^(?:Array|Object|Promise|JSON|Map|Set|WeakMap|String|Number|Function|Reflect|RegExp|Proxy|Generator|AsyncFunction|Module|process|Date|Error)(?:\.[A-Za-z0-9_$]+)?$|^(?:Promise|Map|Set|Array)$/;

/**
 * A stack, cleaned and cut to MAX_STACK_LINES lines and MAX_STACK_CHARS characters. The message of
 * an error can hold anything (a file's text, a name, a command), so only the error's name is kept
 * on the first line and on each `Caused by:` line, followed by the frames; every other line goes.
 * A frame stays only when it points into Tokama's own code (`<app>/…`), Node (`node:…`) or a
 * native function: a function name of the user's code, or a line that only looks like a frame,
 * goes with its place.
 */
export function cleanStack(stack: string, context: RedactionContext): string {
  const kept: string[] = [];
  for (const raw of stack.slice(0, 32_000).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.trim() === "") continue;
    if (/^\s+at\s/.test(line)) kept.push(line);
    else if (line.trimStart().startsWith("Caused by:")) kept.push(`Caused by: ${nameOfLine(line.trimStart().slice("Caused by:".length))}`);
    else if (kept.length === 0) kept.push(nameOfLine(line));
  }
  // The redactor runs first: `<app>` exists only after it.
  const lines = redactText(kept.join("\n"), context)
    .split("\n")
    .filter((line) => line !== "" && (!/^\s+at\s/.test(line) || isOwnFrame(line)))
    .slice(0, MAX_STACK_LINES);
  return lines.join("\n").slice(0, MAX_STACK_CHARS);
}

function isOwnFrame(line: string): boolean {
  const found = FRAME.exec(line)?.groups;
  const where = found?.["named"] ?? found?.["bare"];
  if (where === undefined) return false;
  if (where === "native" || where === "<anonymous>") return found?.["name"] !== undefined && BUILTIN.test(found["name"]);
  return OWN_PLACE.test(where);
}

/**
 * A stable id for the same failure: the error's name and its first frames without line and
 * column numbers, so a rebuild or an edit elsewhere in a file keeps it. Without frames, the first
 * line with its digits removed. Takes a cleaned stack.
 */
export function fingerprint(name: string, cleanedStack: string): string {
  const lines = cleanedStack.split("\n");
  const frames = lines
    .filter((line) => /^\s*at\s/.test(line))
    .slice(0, 8)
    .map((line) => line.trim().replace(/:\d+(?::\d+)?(?=\)?$)/, ""));
  const basis = frames.length > 0 ? frames : [(lines[0] ?? "").replace(/\d+/g, "#")];
  return sha256Hex([name, ...basis].join("\n"), 16);
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,40}$/;

/** The error code of a reported stack's first line (`Error [ERR_X]: ...`); undefined when it has none that is a fixed word. */
export function codeOfStack(stack: string): string | undefined {
  const code = /^[A-Za-z][A-Za-z0-9]{0,63} \[([A-Z0-9_]{1,64})\](?::|$)/.exec(stack.trimStart().split("\n")[0] ?? "")?.[1];
  return code !== undefined && ERROR_CODE.test(code) ? code : undefined;
}

/**
 * An error's stack without its message (`TypeError: text` becomes `TypeError`). A message can hold
 * any text, a line in the shape of a frame included, and `cleanStack` cannot tell such a line from
 * a real frame; so a caller that knows the message takes it out first.
 */
export function stackWithoutMessage(stack: string, message: string): string {
  const at = message === "" ? -1 : stack.indexOf(`: ${message}`);
  return at === -1 ? stack : stack.slice(0, at) + stack.slice(at + 2 + message.length);
}

/** The name, code (when the error has one that is a fixed word) and raw stack of anything thrown: an Error (with one level of `cause`) or any other value. */
export function describeThrown(thrown: unknown): { name: string; stack: string; code?: string } {
  if (thrown instanceof Error) {
    const name = ERROR_NAME.test(thrown.name) ? thrown.name : "Error";
    const raw = (thrown as { code?: unknown }).code;
    const code = typeof raw === "string" && ERROR_CODE.test(raw) ? raw : undefined;
    let stack = typeof thrown.stack === "string" && thrown.stack !== "" ? stackWithoutMessage(thrown.stack, thrown.message) : `${name}: ${safeString(thrown.message)}`;
    if (thrown.cause !== undefined) {
      const cause = thrown.cause instanceof Error ? stackWithoutMessage(thrown.cause.stack ?? `${thrown.cause.name}: ${thrown.cause.message}`, thrown.cause.message) : safeString(thrown.cause);
      stack += `\nCaused by: ${cause}`;
    }
    return code === undefined ? { name, stack } : { name, stack, code };
  }
  return { name: "NonError", stack: `NonError: ${safeString(thrown)}` };
}

/** The error name at the start of a reported stack (`TypeError: ...`); `Error` when there is none. */
export function nameOfStack(stack: string): string {
  const first = /^([A-Za-z][A-Za-z0-9_]{0,63})(?::|$)/.exec(stack.trimStart().split("\n")[0] ?? "")?.[1];
  return first !== undefined && ERROR_NAME.test(first) ? first : "Error";
}

/** The first line of a thrown value as text: a later line could be in the shape of a frame. */
function safeString(value: unknown): string {
  try {
    return (typeof value === "string" ? value : String(value)).split("\n", 1)[0]!;
  } catch {
    return "(unprintable value)";
  }
}

/** The mark an own file waits under: NUL, one private-use character, NUL. No pattern matches it. */
function ownMark(index: number): string {
  return `\u0000${String.fromCharCode(0xe000 + index)}\u0000`;
}

/** Replaces the value of every `key=value` or `key: value` whose key names a secret. */
export function redactAssignments(text: string): string {
  let out = "";
  let done = 0;
  ASSIGNMENT_KEY.lastIndex = 0;
  for (let match = ASSIGNMENT_KEY.exec(text); match !== null; match = ASSIGNMENT_KEY.exec(text)) {
    if (!SECRET_WORD.test(match[1]!)) continue;
    ASSIGNMENT_VALUE.lastIndex = ASSIGNMENT_KEY.lastIndex;
    const value = ASSIGNMENT_VALUE.exec(text)?.[0];
    if (value === undefined) continue;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
    out += `${text.slice(done, ASSIGNMENT_KEY.lastIndex)}${quote}<token>${quote}`;
    done = ASSIGNMENT_KEY.lastIndex + value.length;
    ASSIGNMENT_KEY.lastIndex = done;
  }
  return out + text.slice(done);
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[/\\]+$/, "") : path;
}

/** Longest first, so `/home/a/b` is replaced before `/home/a`. Empty and root-only entries are skipped. */
function byLength(values: readonly string[]): string[] {
  return [...new Set(values)].filter((value) => trimSlash(value).replace(/[/\\]/g, "") !== "").sort((a, b) => b.length - a.length);
}

function wordPattern(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_.<-])${escape(name)}(?![A-Za-z0-9_>-])`, "gi");
}
