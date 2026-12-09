// Sends one JSON request to a server the person set up (an MCP server over HTTP) and reads its
// reply, as text, up to a cap. The caller chooses the headers, secret ones included. Same
// destination rules as postGzipJson: HTTPS only (plain HTTP to the loopback address alone), no
// user name or password in the URL, and a redirect is never followed. Failures are values.
import { type Clock, systemClock } from "../clock/index.js";
import { err, ok, type Result } from "../result/index.js";
import { allowedUrl, causeCode } from "./post.js";

export interface RequestOptions {
  readonly url: URL;
  /** Sent as `content-type: application/json`; the caller's headers are added and may not replace it. */
  readonly text: string;
  /** Extra headers, such as an API key. Their values are never put in a failure. */
  readonly headers: Readonly<Record<string, string>>;
  /** The most bytes of the reply that are read; a longer reply is a failure. */
  readonly maxReplyBytes: number;
  /** The whole exchange, reply included, ends after this. */
  readonly timeoutMs: number;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
  /** Default: the global fetch. Tests pass their own. */
  readonly fetch?: typeof fetch;
  /** Called with the reply text read so far after each chunk; when it returns true the rest is not read (a stream the server leaves open). */
  readonly done?: (text: string) => boolean;
}

export interface RequestReply {
  readonly status: number;
  readonly contentType: string | undefined;
  /** The `mcp-session-id` header of the reply. */
  readonly sessionId: string | undefined;
  /** The `www-authenticate` header of the reply. */
  readonly authenticate: string | undefined;
  /** The reply body; empty for a status other than 2xx (it is not read). */
  readonly text: string;
}

export type RequestFailure =
  | { readonly kind: "not_allowed" }
  /** The reply is longer than `maxReplyBytes`. */
  | { readonly kind: "too_large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }
  | { readonly kind: "network"; readonly code?: string };

/** POSTs `text`. A status other than 2xx is a reply, not a failure: the caller decides what it means. */
export async function postJson(options: RequestOptions): Promise<Result<RequestReply, RequestFailure>> {
  if (!allowedUrl(options.url)) return err({ kind: "not_allowed" });
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  let timedOut = false;
  const timer = clock.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const cancel = () => controller.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    options.signal?.throwIfAborted();
    const response = await (options.fetch ?? fetch)(options.url, {
      method: "POST",
      headers: { ...Object.fromEntries(Object.entries(options.headers).filter(([name]) => name.toLowerCase() !== "content-type")), "content-type": "application/json" },
      body: options.text,
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
    });
    const head = {
      status: response.status,
      contentType: response.headers.get("content-type") ?? undefined,
      sessionId: response.headers.get("mcp-session-id") ?? undefined,
      authenticate: response.headers.get("www-authenticate") ?? undefined,
    };
    if (response.status < 200 || response.status > 299) {
      await response.body?.cancel().catch(() => {});
      return ok({ ...head, text: "" });
    }
    const text = await readCapped(response, options.maxReplyBytes, options.done);
    return text === undefined ? err({ kind: "too_large" }) : ok({ ...head, text });
  } catch (error) {
    if (timedOut) return err({ kind: "timeout" });
    if (options.signal?.aborted === true) return err({ kind: "aborted" });
    const code = causeCode(error);
    return err(code === undefined ? { kind: "network" } : { kind: "network", code });
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    clock.clearTimeout(timer);
  }
}

export interface DeleteOptions {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** When it aborts, the request ends at once (and one that is aborted already is not sent). */
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
  readonly fetch?: typeof fetch;
}

/**
 * Sends `DELETE` with no body and gives the status, or undefined when nothing came back. For ending
 * an MCP session: the caller has its answer already, so a failure here is not worth more than
 * `undefined`. The reply body is not read. Same destination rules as `postJson`.
 */
export async function sendDelete(options: DeleteOptions): Promise<number | undefined> {
  if (!allowedUrl(options.url) || options.signal?.aborted === true) return undefined;
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  const timer = clock.setTimeout(() => controller.abort(), options.timeoutMs);
  const cancel = () => controller.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const response = await (options.fetch ?? fetch)(options.url, { method: "DELETE", headers: { ...options.headers }, redirect: "manual", credentials: "omit", signal: controller.signal });
    await response.body?.cancel().catch(() => {});
    return response.status;
  } catch {
    return undefined;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    clock.clearTimeout(timer);
  }
}

/** The reply as text, or undefined when it is longer than `max` bytes. */
async function readCapped(response: Response, max: number, done: ((text: string) => boolean) | undefined): Promise<string | undefined> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    size += chunk.value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    text += decoder.decode(chunk.value, { stream: true });
    if (done?.(text) === true) {
      await reader.cancel().catch(() => {});
      return text;
    }
  }
}
