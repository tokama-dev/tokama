import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { postJson, sendDelete } from "./request.js";

interface Received {
  readonly path: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => (server === undefined ? done() : server.close(() => done())));
  server = undefined;
});

type Answer = { status: number; body?: string; headers?: Record<string, string> } | undefined;

/** A local server that records each request and answers with `reply`; undefined never answers. */
async function serve(reply: (path: string | undefined) => Answer): Promise<{ url: URL; received: Received[] }> {
  const received: Received[] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ path: request.url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      const answer = reply(request.url);
      if (answer === undefined) return;
      response.writeHead(answer.status, answer.headers ?? { "content-type": "application/json" });
      response.end(answer.body ?? "");
    });
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`), received };
}

const post = (url: URL, extra: Partial<Parameters<typeof postJson>[0]> = {}) => postJson({ url, text: '{"a":1}', headers: {}, maxReplyBytes: 1024, timeoutMs: 10_000, ...extra });

describe("postJson", () => {
  it("sends the text with the caller's headers and reads the answer and the headers the caller needs", async () => {
    const { url, received } = await serve(() => ({ status: 200, body: '{"ok":true}', headers: { "content-type": "application/json", "mcp-session-id": "s1", "www-authenticate": "Bearer" } }));
    expect(await post(url, { headers: { "x-api-key": "k1" } })).toEqual({ ok: true, value: { status: 200, contentType: "application/json", sessionId: "s1", authenticate: "Bearer", text: '{"ok":true}' } });
    expect(received[0]).toMatchObject({ path: "/mcp", body: '{"a":1}', headers: { "x-api-key": "k1", "content-type": "application/json" } });
  });

  it("does not let a caller header replace the content type", async () => {
    const { url, received } = await serve(() => ({ status: 200 }));
    await post(url, { headers: { "Content-Type": "text/plain" } });
    expect(received[0]?.headers["content-type"]).toBe("application/json");
  });

  it("follows no redirect: the secret header goes to the first address only", async () => {
    const target = await serve(() => ({ status: 200, body: "{}" }));
    const first = await serve(() => ({ status: 307, headers: { location: target.url.href } }));
    expect(await post(first.url, { headers: { "x-api-key": "k1" } })).toMatchObject({ ok: true, value: { status: 307, text: "" } });
    expect(target.received).toEqual([]);
  });

  it("refuses a URL with a user name or password, and plain http to another computer, before any request", async () => {
    expect(await post(new URL("http://user:pw@127.0.0.1:1/mcp"))).toEqual({ ok: false, error: { kind: "not_allowed" } });
    expect(await post(new URL("http://mcp.example.com/mcp"))).toEqual({ ok: false, error: { kind: "not_allowed" } });
  });

  it("fails with too_large for a reply over the cap", async () => {
    const { url } = await serve(() => ({ status: 200, body: "x".repeat(5000) }));
    expect(await post(url, { maxReplyBytes: 1000 })).toEqual({ ok: false, error: { kind: "too_large" } });
  });

  it("does not read the body of a reply that is not 2xx, and cancels it", async () => {
    let read = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          read = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const fake = (() => Promise.resolve(new Response(body, { status: 500 }))) as typeof fetch;
    expect(await post(new URL("https://mcp.example.com/mcp"), { fetch: fake })).toMatchObject({ ok: true, value: { status: 500, text: "" } });
    expect(cancelled).toBe(true);
    expect(read).toBe(false);
  });

  it("says timeout when the server does not answer in time, and aborted when the caller stops", async () => {
    const { url } = await serve(() => undefined);
    expect(await post(url, { timeoutMs: 50 })).toEqual({ ok: false, error: { kind: "timeout" } });
    const stop = new AbortController();
    const pending = post(url, { signal: stop.signal });
    setTimeout(() => stop.abort(), 50);
    expect(await pending).toEqual({ ok: false, error: { kind: "aborted" } });
    stop.abort();
    expect(await post(url, { signal: stop.signal })).toEqual({ ok: false, error: { kind: "aborted" } });
  });

  it("puts no header value in a failure", async () => {
    const failing = (() => Promise.reject(new Error("boom k1-secret"))) as typeof fetch;
    const result = await post(new URL("https://mcp.example.com/mcp"), { fetch: failing, headers: { "x-api-key": "k1-secret" } });
    expect(result).toEqual({ ok: false, error: { kind: "network" } });
  });
});

describe("sendDelete", () => {
  it("sends DELETE with the headers and no body, and returns the status", async () => {
    const { url, received } = await serve(() => ({ status: 204 }));
    expect(await sendDelete({ url, headers: { "mcp-session-id": "s1" }, timeoutMs: 10_000 })).toBe(204);
    expect(received).toHaveLength(1);
    expect(received[0]?.headers).toMatchObject({ "mcp-session-id": "s1" });
    expect(received[0]?.body).toBe("");
  });

  it("sends nothing after a stop, and ends at once when the stop comes while it waits", async () => {
    const { url, received } = await serve(() => undefined);
    const stopped = new AbortController();
    stopped.abort();
    expect(await sendDelete({ url, headers: {}, timeoutMs: 10_000, signal: stopped.signal })).toBeUndefined();
    expect(received).toHaveLength(0);
    const later = new AbortController();
    const started = Date.now();
    const pending = sendDelete({ url, headers: {}, timeoutMs: 10_000, signal: later.signal });
    setTimeout(() => later.abort(), 50);
    expect(await pending).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("returns undefined for an address that is not allowed, a server that does not answer, and a network failure", async () => {
    expect(await sendDelete({ url: new URL("http://mcp.example.com/mcp"), headers: {}, timeoutMs: 1000 })).toBeUndefined();
    const { url } = await serve(() => undefined);
    expect(await sendDelete({ url, headers: {}, timeoutMs: 50 })).toBeUndefined();
    const failing = (() => Promise.reject(new Error("boom"))) as typeof fetch;
    expect(await sendDelete({ url: new URL("https://mcp.example.com/mcp"), headers: {}, timeoutMs: 1000, fetch: failing })).toBeUndefined();
  });
});
