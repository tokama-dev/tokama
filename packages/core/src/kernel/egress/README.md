# egress

The one place in Tokama that sends data off this machine. Lint allows `fetch` and the network
modules here and in adapters only.

`postGzipJson` posts one JSON text, gzipped (`Content-Encoding: gzip`), and nothing else: the
only headers are `Content-Type` and `Content-Encoding`, with no cookie, no auth and no id. It:

- takes HTTPS URLs only; plain HTTP only to the loopback address, for local test servers;
- refuses a URL with a user name or password;
- refuses a text larger than the caller's limit before anything is sent;
- treats a redirect as a failure and never follows it;
- ends the whole exchange, reply included, after the caller's timeout (on the injected `Clock`);
- reads at most 4 KB of the reply, and counts only a 2xx reply carrying `{ "id": "..." }` as success
  (with the `accepted` and `dropped` counts when the receiver gives them), or with `expect: "ok"`,
  for a request that stores nothing, `{ "ok": true }`.

`sendDelete` (`request.ts`) ends an MCP session: `DELETE` with the caller's headers and no body, returns the status or `undefined`; it never fails the caller.

`postJson` (`request.ts`) is the second function: it sends one JSON text to a server the person set up
(an MCP server over HTTP) with the caller's own headers, secret ones included, and returns the status, the
`content-type`, `mcp-session-id` and `www-authenticate` headers and the reply text. It has the same
destination rules (HTTPS, loopback HTTP, no user name or password in the URL, no redirect followed), ends the
whole exchange after the caller's timeout, and reads at most the caller's cap of reply bytes. A status other
than 2xx is a reply the caller reads, not a failure; its body is not read. No header value is ever put in a failure.

Every failure of `postGzipJson` comes back as a value (`too_large`, `not_allowed`, `timeout`, `network`, `status`,
`bad_reply`). Of the server's own text only a 4xx reply's `{ "error": "..." }` is passed on, as one
line of plain text cut to 200 characters.
