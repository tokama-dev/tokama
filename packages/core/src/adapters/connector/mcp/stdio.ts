// An MCP server reached by a command. The kernel's process runner starts it in its own process
// group, in an empty temp folder, with the allowlisted environment plus the connection's values
// and secrets; the whole group is ended when the conversation ends, and the folder is removed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorError } from "../../../kernel/ports/index.js";
import type { ChildInput, ProcessRunner, RunResult } from "../../../kernel/process/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";
import { type Secret, scrubSecrets } from "../../../kernel/secrets/index.js";
import { cutText } from "../../../kernel/text/index.js";
import { fault, faultWithOutput, MAX_MESSAGE_BYTES, parseMessage, plain, plainLines, waited } from "./protocol.js";
import type { Rpc } from "./session.js";

export interface StdioServer {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly secrets: Readonly<Record<string, Secret>>;
}

export interface StdioOptions {
  readonly runner: ProcessRunner;
  /** Environment the engine adds for every server, such as the PATH it found for the person's tools. */
  readonly baseEnv?: Readonly<Record<string, string>>;
  /** The whole conversation, start included, ends after this. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

const STDERR_KEPT = 2000;
/** The first lines of a server's stdout that are not MCP, kept for the reason of a failure. */
const NOISE_KEPT = 300;
/** A write to a server that is not there. Compared by identity: the real reason is read from how the server ended. */
const CLOSED = fault("exited", "The server closed its input.");

/** The last STDERR_KEPT characters; when the text was cut, the partial line at its start is dropped too, so no part of a line leads the reason. */
function keepTail(text: string): string {
  if (text.length <= STDERR_KEPT) return text;
  const tail = cutText(text, STDERR_KEPT, { keep: "tail" });
  const lineBreak = tail.indexOf("\n");
  return lineBreak < 0 ? tail : tail.slice(lineBreak);
}

/** Runs `work` while the server runs, and ends the server's process group when it returns. */
export async function withStdio<T>(server: StdioServer, options: StdioOptions, work: (rpc: Rpc) => Promise<Result<T, ConnectorError>>): Promise<Result<T, ConnectorError>> {
  const values = Object.values(server.secrets);
  const dir = await mkdtemp(join(tmpdir(), "tokama-mcp-"));
  try {
    const stop = new AbortController();
    const pending = new Map<number, (result: Result<unknown, ConnectorError>) => void>();
    let next = 1;
    let input: ChildInput | undefined;
    let found: ConnectorError | undefined;
    let stderr = "";
    let noise = "";
    let worked: Promise<Result<T, ConnectorError>> | undefined;
    let outcome: Result<T, ConnectorError> | undefined;

    const failAll = (error: ConnectorError) => {
      for (const resolve of pending.values()) resolve(err(error));
      pending.clear();
    };
    const fail = (error: ConnectorError) => {
      found ??= error;
      failAll(error);
      stop.abort();
    };
    const send = (message: Record<string, unknown>): boolean => input?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`) === true;

    const rpc: Rpc = {
      request: (method, params) =>
        new Promise((resolve) => {
          const id = next++;
          pending.set(id, resolve);
          if (!send({ id, method, params })) {
            pending.delete(id);
            resolve(err(found ?? CLOSED));
          }
        }),
      notify: (method, params) => Promise.resolve(send({ method, ...(params === undefined ? {} : { params }) }) ? ok(undefined) : err(found ?? CLOSED)),
      agreed: () => {},
    };

    const onLine = (line: string, cut?: boolean) => {
      if (cut === true || line.length > MAX_MESSAGE_BYTES) return fail(fault("too_large", "The server sent a message longer than 1 MiB."));
      if (line.trim() === "") return;
      const message = parseMessage(line);
      // A banner or log line on stdout is skipped, as the AI CLIs do; a server that never answers initialize fails by how it ends.
      if (!message.ok) {
        if (noise.length < NOISE_KEPT) noise = `${noise} ${line}`.trim();
        return;
      }
      const { id, method } = message.value;
      if (method !== undefined) {
        // A request of the server: only ping is answered; the rest is a method this client does not have.
        if (id !== undefined) send(method === "ping" ? { id, result: {} } : { id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      if (typeof id !== "number") return;
      const resolve = pending.get(id);
      if (resolve === undefined) return;
      pending.delete(id);
      if (message.value.error !== undefined) resolve(err(faultWithOutput("failed", "The server answered with an error.", message.value.error.message ?? "", values)));
      else resolve(ok(message.value.result));
    };

    const result = await options.runner.run({
      command: { argv: [server.command, ...server.args] },
      cwd: dir,
      env: { ...options.baseEnv, ...server.env, ...Object.fromEntries(Object.entries(server.secrets).map(([name, secret]) => [name, secret.reveal()])) },
      timeoutMs: options.timeoutMs,
      signal: AbortSignal.any([options.signal, stop.signal]),
      sweepOrphans: true,
      interactive: (child) => {
        input = child;
        worked = work(rpc).then((done) => {
          outcome = done;
          stop.abort();
          return done;
        });
      },
      stdout: { onLine },
      // Each line is scrubbed as it arrives (a secret holds no line break), so no later cut can leave a part of a value.
      stderr: { onLine: (line) => void (stderr = keepTail(`${stderr}\n${scrubSecrets(line, values)}`)) },
    });
    // The server is gone: whoever still waits for an answer gets the reason.
    failAll(found ?? ended(result, server, { stderr, noise }, values, options.signal, options.timeoutMs));
    await worked;
    // A write to a server that is already gone says only that: the way it ended says more.
    if (outcome !== undefined && (outcome.ok || outcome.error !== CLOSED)) return outcome;
    return err(found ?? ended(result, server, { stderr, noise }, values, options.signal, options.timeoutMs));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Why the server is not there to answer, as one plain sentence. */
function ended(result: RunResult, server: StdioServer, said: { stderr: string; noise: string }, secrets: readonly Secret[], signal: AbortSignal, timeoutMs: number): ConnectorError {
  if (result.kind === "not-started") {
    if (result.reason === "aborted") return fault("aborted", "The test was stopped.");
    return result.code === "ENOENT"
      ? fault("not_found", `The program '${plain(server.command, 100, [])}' was not found. Check the command, or install the program.`)
      : fault("not_found", `The program '${plain(server.command, 100, [])}' could not be started (${result.code ?? "unknown error"}).`);
  }
  if (result.timedOut) return fault("timed_out", `The server did not answer in time (${waited(timeoutMs)}).`);
  if (signal.aborted) return fault("aborted", "The test was stopped.");
  const message = result.exitCode !== null ? `The server exited with code ${result.exitCode} before it answered.` : `The server was stopped by the signal ${result.signal ?? "unknown"} before it answered.`;
  // What it printed that is not MCP comes after what it wrote to stderr, cut shorter so it cannot push the stderr out.
  const printed = plainLines(said.noise, 150, secrets);
  return faultWithOutput("exited", message, `${said.stderr.trim()}${printed === "" ? "" : `\n${printed}`}`, secrets, "tail");
}
