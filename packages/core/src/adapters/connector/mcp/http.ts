// An MCP server reached by a URL (streamable HTTP). Every request goes through kernel/egress, which
// allows HTTPS (plain HTTP to this computer only), follows no redirect, and caps the reply.
import { type Clock, systemClock } from "../../../kernel/clock/index.js";
import { postJson, sendDelete, type RequestFailure, type RequestReply } from "../../../kernel/egress/index.js";
import type { ConnectorError } from "../../../kernel/ports/index.js";
import { err, ok, type Result } from "../../../kernel/result/index.js";
import type { Secret } from "../../../kernel/secrets/index.js";
import { fault, MAX_MESSAGE_BYTES, parseMessage, plain, type Message } from "./protocol.js";

/** How long ending the session may take. */
const END_SESSION_MS = 3_000;
import type { Rpc } from "./session.js";

export interface HttpServer {
  readonly url: string;
  /** Header name to value. */
  readonly secrets: Readonly<Record<string, Secret>>;
}

export interface HttpOptions {
  /** The whole conversation ends after this. */
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly clock?: Clock;
  readonly fetch?: typeof fetch;
}

/** The wait in words, as the person set it: a test that ends after 500 ms must not say 20 seconds. */
const waited = (timeoutMs: number): string => (timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} seconds`);

const failure = (problem: RequestFailure, timeoutMs: number): ConnectorError => {
  switch (problem.kind) {
    case "timeout":
      return fault("timed_out", `The server did not answer in time (${waited(timeoutMs)}).`);
    case "aborted":
      return fault("aborted", "The test was stopped.");
    case "too_large":
      return fault("too_large", "The server sent a message longer than 1 MiB.");
    case "not_allowed":
      return fault("failed", "The address is not allowed: it must be https://, or http:// for this computer.");
    case "network":
      return fault("unreachable", `The server could not be reached${problem.code === undefined ? "" : ` (${problem.code})`}.`);
  }
};

/** The messages of a text/event-stream body: each `data:` event that holds JSON. */
function eventMessages(text: string): Message[] {
  const found: Message[] = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "") continue;
    const parsed = parseMessage(data);
    if (parsed.ok) found.push(parsed.value);
  }
  return found;
}

const answers = (id: number) => (text: string): boolean => eventMessages(text).some((message) => message.id === id && message.method === undefined);

/** Runs `work` against the server, then ends the session it opened (with `DELETE`), if the server gave it an id. */
export async function withHttp<T>(server: HttpServer, options: HttpOptions, work: (rpc: Rpc) => Promise<Result<T, ConnectorError>>): Promise<Result<T, ConnectorError>> {
  const clock = options.clock ?? systemClock;
  const stop = new AbortController();
  let timedOut = false;
  const timer = clock.setTimeout(() => {
    timedOut = true;
    stop.abort();
  }, options.timeoutMs);
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const secretValues = Object.values(server.secrets);
  const secretHeaders = Object.fromEntries(Object.entries(server.secrets).map(([name, secret]) => [name, secret.reveal()]));
  let sessionId: string | undefined;
  let version: string | undefined;
  let next = 1;

  const post = async (body: Record<string, unknown>, id?: number): Promise<Result<RequestReply, ConnectorError>> => {
    const sent = await postJson({
      url: new URL(server.url),
      text: JSON.stringify({ jsonrpc: "2.0", ...body }),
      headers: {
        ...secretHeaders,
        accept: "application/json, text/event-stream",
        ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }),
        ...(version === undefined ? {} : { "mcp-protocol-version": version }),
      },
      maxReplyBytes: MAX_MESSAGE_BYTES,
      timeoutMs: options.timeoutMs,
      signal,
      clock,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(id === undefined ? {} : { done: answers(id) }),
    });
    if (!sent.ok) return err(timedOut ? failure({ kind: "timeout" }, options.timeoutMs) : failure(sent.error, options.timeoutMs));
    const reply = sent.value;
    if (reply.status >= 300 && reply.status < 400) {
      return err(fault("failed", `The server answered HTTP ${reply.status}, which sends the request to another address. Tokama does not follow redirects: use the address the server redirects to as the URL.`));
    }
    if (reply.status === 401 && reply.authenticate?.includes("resource_metadata") === true) {
      return err(fault("needs_browser_sign_in", "This server needs a browser sign-in, which Tokama does not support yet."));
    }
    if (reply.status === 401 || reply.status === 403) return err(fault("refused_sign_in", `The server refused the sign-in (HTTP ${reply.status}). Check the secrets of this connection.`));
    if (reply.status < 200 || reply.status > 299) return err(fault("not_mcp", `The server answered HTTP ${reply.status}, which is not how an MCP server answers.`));
    return ok(reply);
  };

  const rpc: Rpc = {
    request: async (method, params) => {
      const id = next++;
      const sent = await post({ id, method, params }, id);
      if (!sent.ok) return sent;
      sessionId ??= sent.value.sessionId;
      const messages = sent.value.contentType?.includes("text/event-stream") === true ? ok(eventMessages(sent.value.text)) : jsonMessages(sent.value.text);
      if (!messages.ok) return messages;
      const answer = messages.value.find((message) => message.id === id && message.method === undefined);
      if (answer === undefined) return err(fault("not_mcp", "The server did not answer the request."));
      if (answer.error !== undefined) return err(fault("failed", `The server answered with an error: ${plain(answer.error.message ?? "no message", 300, secretValues)}`));
      return ok(answer.result);
    },
    notify: async (method, params) => {
      const sent = await post({ method, ...(params === undefined ? {} : { params }) });
      return sent.ok ? ok(undefined) : sent;
    },
    agreed: (agreed) => {
      version = agreed;
    },
  };
  try {
    return await work(rpc);
  } finally {
    clock.clearTimeout(timer);
    // The server may keep the session until it is ended. Best effort: the answer is already known, and a server that refuses (405) or does not answer changes nothing.
    if (sessionId !== undefined) {
      await sendDelete({
        url: new URL(server.url),
        headers: { ...secretHeaders, "mcp-session-id": sessionId, ...(version === undefined ? {} : { "mcp-protocol-version": version }) },
        timeoutMs: END_SESSION_MS,
        clock,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
    }
  }
}

function jsonMessages(text: string): Result<Message[], ConnectorError> {
  const parsed = parseMessage(text);
  if (parsed.ok) return ok([parsed.value]);
  // A batch is an array of messages.
  try {
    const list: unknown = JSON.parse(text);
    if (Array.isArray(list)) {
      const messages = list.map((item) => parseMessage(JSON.stringify(item)));
      if (messages.every((message) => message.ok)) return ok(messages.map((message) => (message as { ok: true; value: Message }).value));
    }
  } catch {
    // not JSON: the first error stands
  }
  return parsed;
}
