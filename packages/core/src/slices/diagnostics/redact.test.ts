import { describe, expect, it } from "vitest";
import { MAX_STACK_CHARS, MAX_STACK_LINES } from "../../kernel/schemas/index.js";
import { cleanStack, describeThrown, fingerprint, nameOfStack, redactAssignments, redactText, stackWithoutMessage } from "./redact.js";
import { FORBIDDEN, SENTINEL, SENTINEL_CONTEXT, sentinelStack } from "./testing.js";

const none = { codeRoots: [], paths: [], repoNames: [] };

function expectClean(text: string): void {
  for (const fragment of FORBIDDEN) expect(text, `"${fragment}" survived in:\n${text}`).not.toContain(fragment);
}

describe("redactText", () => {
  it("removes every sentinel from a stack", () => {
    const redacted = redactText(sentinelStack(), SENTINEL_CONTEXT);
    expectClean(redacted);
    expect(redacted).toMatch(/^Error: cannot open <path>/);
    expect(redacted).toContain("<email>");
    expect(redacted).toContain("<url>");
    expect(redacted).toContain("<repo>");
    expect(redacted).toContain("<user>");
    // The message is cut before the pattern pass; what is left is still useful: the error class,
    // Tokama's own frames and Node's.
    const cleaned = cleanStack(sentinelStack(), SENTINEL_CONTEXT);
    expectClean(cleaned);
    // Frames of the user's code (a path, a repo's file) go with their function names.
    expect(cleaned).toBe("Error\n    at run (<app>/apps/engine/dist/engine.js:120:17)\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)");
  });

  it("removes paths, emails, URLs and tokens with no context at all", () => {
    const text = [
      "/var/lib/northwind/orders-api/db.sqlite",
      "~/northwind/notes.md",
      SENTINEL.email,
      SENTINEL.url,
      SENTINEL.anthropic,
      SENTINEL.github,
      SENTINEL.githubPat,
      SENTINEL.aws,
      SENTINEL.jwt,
      SENTINEL.hex,
      SENTINEL.base64,
      SENTINEL.windowsPath,
      "\\\\fileserver\\northwind\\orders-api",
      SENTINEL.relativePath,
      SENTINEL.password,
      `Authorization: Bearer ${"x".repeat(10)}northwind`,
    ].join("\n");
    const cleaned = redactText(text, none);
    for (const fragment of ["northwind", "orders-api", "jane", "hunter2", "SENTINEL", "billing", "secret-invoice", "AKIA", "eyJ", "5e47a1c0ffee", "U0VOVElO", "Tr0ub4dor"]) {
      expect(cleaned, cleaned).not.toContain(fragment);
    }
  });

  it("catches a home folder with a space in it as one path", () => {
    expect(redactText(`at x (${SENTINEL.spacedHome}/Code/app.js:1:2)`, SENTINEL_CONTEXT)).toBe("at x (<path>:1:2)");
  });

  it("replaces repo names as words only, case-insensitive", () => {
    const context = { ...none, repoNames: ["orders-api"] };
    expect(redactText("repo Orders-API failed; myorders-api stays a word", context)).toBe("repo <repo> failed; myorders-api stays a word");
  });

  it("keeps a code root's own built files, and only those", () => {
    const context = { ...none, codeRoots: ["/opt/tokama/"] };
    expect(redactText("at a (/opt/tokama/dist/main/index.js:1:1)", context)).toBe("at a (<app>/dist/main/index.js:1:1)");
    expect(redactText("at a (file:///opt/tokama/node_modules/zod/v4/index.js:1:1)", context)).toBe("at a (<app>/node_modules/zod/v4/index.js:1:1)");
    expect(redactText("at a (/opt/tokama/repos/orders-api/x.ts:1:1)", context)).toBe("at a (<path>:1:1)");
  });

  it("keeps an own dependency's pnpm path whole, and a NUL in the input cannot forge it", () => {
    const context = { ...none, codeRoots: ["/opt/tokama"], repoNames: ["0", "zod"] };
    expect(redactText("at x (/opt/tokama/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js:1:2)", context)).toBe("at x (<app>/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js:1:2)");
    expect(redactText("\u0000\ue000\u0000 /srv/northwind", context)).toBe("\ue000 <path>");
  });

  it("leaves ordinary words, numbers and placeholders alone", () => {
    const text = "TypeError: Cannot read properties of undefined (reading 'length') at 3 of 10";
    expect(redactText(text, none)).toBe(text);
    expect(redactText("<path> <url> <token>", { ...none, repoNames: ["path", "url"] })).toBe("<path> <url> <token>");
  });

  it("does not take a sibling folder for a known one", () => {
    const context = { ...none, paths: ["/Users/jdoe", "/Users/jdoe/src/api"] };
    expect(redactText("ENOENT, open '/Users/jdoe/src/api-gateway/customers/acme-contract.ts'", context)).toBe("ENOENT, open '<path>'");
    expect(redactText("at x (/Users/jdoe/src/api.old/acme.ts:1:2)", context)).toBe("at x (<path>:1:2)");
  });

  it("removes paths and emails in any script", () => {
    for (const text of ["cannot read src/客户合同.ts", "Kundé/Rechnung-Müller.ts", "客户合同/报价单.ts", "mail jürgen.müller@kanzlei-müller.de"]) {
      const cleaned = redactText(text, none);
      for (const fragment of ["客户", "报价", "Rechnung", "Kundé", "jürgen", "kanzlei"]) expect(cleaned, cleaned).not.toContain(fragment);
    }
  });

  it("removes secrets in quotes and JSON", () => {
    expect(redactText(`{"password":"hunter2","api_key":"abcd1234"}`, none)).toBe(`{"password":"<token>","api_key":"<token>"}`);
    expect(redactText("token: 'abc123secret'", none)).toBe("token: '<token>'");
  });

  it("removes values whose key names a secret, and long keys after =", () => {
    const cases: [string, string][] = [
      ["DB_PASSWORD=hunter2", "DB_PASSWORD=<token>"],
      [`{"client_secret":"zzz","refresh_token":"r1"}`, `{"client_secret":"<token>","refresh_token":"<token>"}`],
      ["STRIPE_KEY=rk_live_51HabcdefghijklmnopqrstuvWXYZ0123", "STRIPE_KEY=<token>"],
      ["GOOGLE_API_KEY=AIzaSyA1b2c3d4e5f6g7h8i9j0kLmNoPqRsTuV", "GOOGLE_API_KEY=<token>"],
      ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY", "AWS_SECRET_ACCESS_KEY=<token>"],
      [`"password":"p@ss w0rd"`, `"password":"<token>"`],
      ["--api-key=AbCdEf and GITHUB_TOKEN=abcd1234 private_key: 'x y'", "--api-key=<token> and GITHUB_TOKEN=<token> private_key: '<token>'"],
      ["credentials = s3cr3t", "credentials = <token>"],
    ];
    for (const [input, expected] of cases) expect(redactText(input, none)).toBe(expected);
    for (const fragment of ["hunter2", "zzz", "r1\"", "rk_live", "AIza", "wJalr", "p@ss", "w0rd", "s3cr3t"]) {
      expect(cases.map(([input]) => redactText(input, none)).join("\n")).not.toContain(fragment);
    }
  });

  it("stays fast on long runs of secret-looking keys", () => {
    const started = performance.now();
    redactText("password=".repeat(3500), none);
    redactText(`${"a".repeat(31_000)}@`, none);
    redactText(`${"secret_".repeat(4000)}x`, none);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("stays fast on long runs of sk- and eyJ- repeats", () => {
    for (const unit of ["sk-", "eyJ-", "sk-a", "eyJ.", "eyJabcdefgh."]) {
      const started = performance.now();
      redactText(unit.repeat(Math.ceil(30_000 / unit.length)), none);
      expect(performance.now() - started, unit).toBeLessThan(100);
    }
  });

  it("hides shapes only the kernel list knows", () => {
    expect(redactText("key AIzaSyA1b2c3d4e5f6g7h8i9j0kLmNoPqRsTuV and npm_abcdefghijklmnopqrstuvwxyz0123456789 end", none)).toBe("key <token> and <token> end");
    expect(redactText("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----", none)).toBe("<token>");
  });

  it("hides each token shape it hid before, with the same marker", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const cases: [string, string][] = [
      ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", "sk-ant-api03-abcdefghijklm"],
      [`ghp_${"a1B2c3D4e5F6g7H8i9J0".repeat(2)}`, "ghp_a1B2"],
      ["github_pat_11ABCDEFG0abcdefghij_klmnopqrstuvwxyz", "github_pat_11"],
      ["glpat-abcdefghij0123456789", "glpat-"],
      ["xoxb-123456789012-abcdef", "xoxb-"],
      ["AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7"],
      [jwt, "eyJhbGci"],
    ];
    for (const [secret, fragment] of cases) {
      const cleaned = redactText(`failed with ${secret} twice`, none);
      expect(cleaned, cleaned).toBe("failed with <token> twice");
      expect(cleaned).not.toContain(fragment);
    }
    expect(redactText("key sk-abcdefghijklmnopqrst end", none)).toBe("key <token> end");
    expect(redactText("OPENAI=sk-abcdefghijklmnopqrst end", none)).toBe("OPENAI=<token> end");
    expect(redactText("key x-sk-abcdefghij0123456789 end", none)).toBe("key x-<token> end");
    expect(redactText("sent Bearer abcdefgh12345678", none)).toBe("sent Bearer <token>");
    expect(redactText("Basic dXNlcjpwYXNzd29yZA== and token abcdefgh12", none)).toBe("Basic <token> and token <token>");
  });

  it("removes paths after a placeholder, and never keeps a path that climbs out of a code root", () => {
    expect(redactText("<path>/acme/secret.ts and cmd >/Volumes/Acme/out.txt", none)).toBe("<path> and cmd ><path>");
    expect(redactText("at a (/opt/tokama/dist/../../../work/acme-corp/orders.js:1:1)", { ...none, codeRoots: ["/opt/tokama"] })).toBe("at a (<path>:1:1)");
  });

  it("stays fast on long runs that look like emails or URLs", () => {
    const started = performance.now();
    redactText("a.".repeat(16_000), none);
    redactText("a+".repeat(16_000), none);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("is idempotent, so entries can be cleaned again when read", () => {
    const once = cleanStack(sentinelStack(), SENTINEL_CONTEXT);
    expect(cleanStack(once, SENTINEL_CONTEXT)).toBe(once);
  });
});

describe("cleanStack", () => {
  it("caps lines and characters", () => {
    const many = Array.from({ length: 100 }, (_, i) => `    at f${i} (node:internal/util:${i}:1)`).join("\n");
    expect(cleanStack(many, none).split("\n")).toHaveLength(MAX_STACK_LINES);
    expect(cleanStack("x".repeat(50_000), none).length).toBeLessThanOrEqual(MAX_STACK_CHARS);
  });

  it("drops a secret that the input cut splits, since the output is far shorter", () => {
    const stack = `${"y ".repeat(15_999)}${SENTINEL.github}`;
    expect(cleanStack(stack, none)).not.toContain("ghp_");
  });

  // The message of an error can hold a private word that no pattern knows: only the name is kept.
  it("keeps the error's name and its frames, never its message", () => {
    const stack = "TypeError: cannot read the invoice of Contoso-Quarterly\n    at pay (<app>/dist/pay.js:1:1)";
    expect(cleanStack(stack, none)).toBe("TypeError\n    at pay (<app>/dist/pay.js:1:1)");
  });

  it("drops the lines of a message that spans several, and any line that is not a frame", () => {
    const stack = ["Error: first line of the message", "second line: Contoso-Quarterly", "  third line", "    at a (node:internal/fs:1:1)", "something after the frames", "    at b (node:internal/net:2:2)"].join("\n");
    expect(cleanStack(stack, none)).toBe("Error\n    at a (node:internal/fs:1:1)\n    at b (node:internal/net:2:2)");
  });

  it("cuts the message of each cause too", () => {
    const stack = "Error: outer Contoso\n    at a (node:fs:1:1)\nCaused by: RangeError [ERR_OUT_OF_RANGE]: inner Contoso\n    at b (node:net:1:1)\nCaused by: just some text Contoso\n    at c (node:os:1:1)";
    const cleaned = cleanStack(stack, none);
    expect(cleaned).not.toContain("Contoso");
    expect(cleaned.split("\n").filter((line) => !line.startsWith(" "))).toEqual(["Error", "Caused by: RangeError", "Caused by: Error"]);
  });

  it("takes a first line that is not an error class as `Error`, and a bare word is not a name", () => {
    expect(cleanStack("hunter2\n    at a (node:fs:1:1)", none)).toBe("Error\n    at a (node:fs:1:1)");
    expect(cleanStack("NonError: Contoso", none)).toBe("NonError");
    expect(cleanStack("Contoso: a message", none)).toBe("Error");
  });

  it("keeps only frames that point into Tokama's own code, Node or a native function", () => {
    const context = { codeRoots: ["/opt/tokama"], paths: ["/home/jane"], repoNames: [] };
    const stack = [
      "TypeError: boom",
      "    at run (/opt/tokama/apps/engine/dist/engine.js:120:17)",
      "    at async Engine.tick (/opt/tokama/apps/engine/dist/engine.js:61:5)",
      "    at new Promise (<anonymous>)",
      "    at Array.map (native)",
      "    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
      "    at node:internal/main/run_main_module:36:49",
      "    at NorthwindBillingService.charge (/home/jane/orders/billing.js:3:9)",
      "    at charge (/srv/other/x.js:3:9)",
      "    at async Promise.all (index 0)",
      "    at eval (eval at charge (/home/jane/x.js:1:1), <anonymous>:1:1)",
    ].join("\n");
    expect(cleanStack(stack, context).split("\n")).toEqual([
      "TypeError",
      "    at run (<app>/apps/engine/dist/engine.js:120:17)",
      "    at async Engine.tick (<app>/apps/engine/dist/engine.js:61:5)",
      "    at new Promise (<anonymous>)",
      "    at Array.map (native)",
      "    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
      "    at node:internal/main/run_main_module:36:49",
    ]);
  });

  it("drops a forged frame whose name or place is text", () => {
    const stack = ["Error: x", "    at Northwind-refund-policy-text (native)", "    at Northwind.refund (<anonymous>)", "    at x (node:Northwind-secret)", "    at x (<app>/Northwind)", "    at Array.map (<anonymous>)"].join("\n");
    expect(cleanStack(stack, none)).toBe("Error\n    at Array.map (<anonymous>)");
  });

  it("drops a frame whose node: place holds free words, and keeps the places Node has", () => {
    const stack = [
      "Error: x",
      "    at a (node:northwind/refund-policy)",
      "    at b (node:internal/northwind/refund-policy)",
      "    at c (node:fs/northwind)",
      "    at d (node:internal/modules/cjs/loader:1554:14)",
      "    at e (node:fs/promises:10:2)",
      "    at f (node:events:508:28)",
      "    at g (node:internal/validators:1:1)",
      "    at h (node:internal/stream_base_commons:1:1)",
      "    at i (node:internal/buffer:1:1)",
      "    at j (node:util/types:1:1)",
      "    at k (node:assert/strict:1:1)",
      "    at l (node:test:1:1)",
    ].join("\n");
    expect(cleanStack(stack, none).split("\n").map((line) => line.trim())).toEqual([
      "Error",
      ...["d (node:internal/modules/cjs/loader:1554:14)", "e (node:fs/promises:10:2)", "f (node:events:508:28)", "g (node:internal/validators:1:1)", "h (node:internal/stream_base_commons:1:1)", "i (node:internal/buffer:1:1)", "j (node:util/types:1:1)", "k (node:assert/strict:1:1)", "l (node:test:1:1)"].map((frame) => `at ${frame}`),
    ]);
  });

  it("keeps a frame in every module this Node has, and in an Electron init bundle", () => {
    // A name a new Node adds fails here, not silently in a report.
    const ids = process.getBuiltinModule("node:module").builtinModules.map((id) => id.replace(/^node:/, ""));
    expect(ids.length).toBeGreaterThan(50);
    // One id at a time, because the stack is capped in lines.
    for (const id of ids) expect(cleanStack(`Error: x\n    at f (node:${id}:1:1)`, none), id).toBe(`Error\n    at f (node:${id}:1:1)`);
    expect(cleanStack("Error: x\n    at g (node:electron/js2c/browser_init:2:12345)\n    at h (node:internal/readline/emitKeypressEvents:1:1)", none)).toBe("Error\n    at g (node:electron/js2c/browser_init:2:12345)\n    at h (node:internal/readline/emitKeypressEvents:1:1)");
  });

  it("drops a line of a message that only looks like a frame", () => {
    const stack = ["Error: first", "    at the CANARYOFFICE we keep the keys", "    at NorthwindBillingService.charge (<path>)", "    at a (node:internal/fs:1:1)"].join("\n");
    expect(cleanStack(stack, none)).toBe("Error\n    at a (node:internal/fs:1:1)");
  });

  it("keeps a stack that starts with frames", () => {
    expect(cleanStack("    at a (node:fs:1:1)\nsecret message", none)).toBe("    at a (node:fs:1:1)");
  });
});

describe("fingerprint", () => {
  it("is stable across line numbers and messages, and differs between failures", () => {
    const a = "TypeError: x of /a is undefined\n    at f (<app>/dist/a.js:10:5)\n    at g (<app>/dist/b.js:2:1)";
    const b = "TypeError: x of /b is undefined\n    at f (<app>/dist/a.js:11:9)\n    at g (<app>/dist/b.js:3:1)";
    const c = "TypeError: x\n    at h (<app>/dist/a.js:10:5)";
    expect(fingerprint("TypeError", a)).toBe(fingerprint("TypeError", b));
    expect(fingerprint("TypeError", a)).not.toBe(fingerprint("TypeError", c));
    expect(fingerprint("TypeError", a)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint("Error", "Error: failed after 3 tries")).toBe(fingerprint("Error", "Error: failed after 4 tries"));
  });

  // Known vector: the first 16 hex characters of SHA-256 over the name and the basis lines. Stored
  // entries are grouped by it, so the format must not change.
  it("is the first 16 hex characters of the SHA-256 of the name and the basis", () => {
    expect(fingerprint("Error", "Error: failed after 3 tries")).toBe("d5447af590597333");
  });
});

describe("describeThrown", () => {
  it("takes an Error's name, stack and cause", () => {
    const error = new TypeError("outer", { cause: new Error("inner") });
    const described = describeThrown(error);
    expect(described.name).toBe("TypeError");
    expect(described.stack).toMatch(/^TypeError\n/);
    expect(described.stack).toContain("Caused by: Error\n");
    expect(described.stack).not.toContain("outer");
    expect(described.stack).not.toContain("inner");
  });

  it("takes the message out of the stack, so a line in the shape of a frame inside it is not kept", () => {
    const forged = new Error("text\n    at Secret (node:fs:1:1)", { cause: new Error("more\n    at Hidden (node:fs:2:2)") });
    const { stack } = describeThrown(forged);
    expect(stack).not.toContain("Secret");
    expect(stack).not.toContain("Hidden");
    expect(describeThrown("a\n    at Secret (node:fs:1:1)").stack).toBe("NonError: a");
    expect(describeThrown(new Error("m", { cause: "c\n    at Hidden (node:fs:2:2)" })).stack).toContain("Caused by: c");
    expect(stackWithoutMessage("Error [ERR_X]: m\n    at a", "m")).toBe("Error [ERR_X]\n    at a");
    expect(stackWithoutMessage("Error: m", "")).toBe("Error: m");
    expect(stackWithoutMessage("Error: other", "m")).toBe("Error: other");
  });

  it("describes values that are not Errors, and odd names", () => {
    expect(describeThrown("text")).toEqual({ name: "NonError", stack: "NonError: text" });
    const unprintable = { toString: () => { throw new Error("no"); } };
    expect(describeThrown(unprintable).stack).toBe("NonError: (unprintable value)");
    const odd = new Error("m");
    odd.name = "has spaces /Users/x";
    expect(describeThrown(odd).name).toBe("Error");
  });

  it("reads the name of a reported stack", () => {
    expect(nameOfStack("RangeError: too big\n    at x")).toBe("RangeError");
    expect(nameOfStack("something odd happened")).toBe("Error");
    expect(nameOfStack("TypeError [ERR_X]: y\norders_api: boom")).toBe("Error");
  });
});

describe("redactAssignments", () => {
  // The quadratic pattern this function replaced.
  const OLD =
    /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential)[A-Za-z0-9_.-]*["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s'",;})]+)/gi;
  const old = (text: string) =>
    text.replace(OLD, (_match, key: string, value: string) => {
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
      return `${key}${quote}<token>${quote}`;
    });

  const samples = [
    "DB_PASSWORD=hunter2 next",
    '{"client_secret":"abc def","name":"x"}',
    "--api-key=abc123 --verbose",
    "curl -H 'Authorization: Bearer abc' x",
    "name=value other=thing",
    "a=token=secret",
    "a=b=password=c",
    "token= ,",
    "token=",
    "token: 'unterminated",
    'secret = "two words" tail',
    "x.y-z_AUTH :  v1;rest",
    "PASSWORD=a,PASSWD=b;SECRET=c",
    "key=(token=abc)",
    "a=a=a=a=auth=z",
    "multi\nline: secret=\n  value",
    "ApiKey=1 API_KEY=2 api-key=3 accessKey=4 access_key=5 private-key=6 CREDENTIALS=7",
    "",
  ];

  it("hides what the old pattern hid, on samples", () => {
    for (const sample of samples) expect(redactAssignments(sample), sample).toBe(old(sample));
  });

  it("hides what the old pattern hid, on generated mixes", () => {
    const parts = ["token", "a", "secret_", "-", ".", "=", ":", " ", "\n", "\t", " ", '"', "'", "x1", "auth", ",", ";", ")", "}", "é", "key", "Password", "api_key"];
    let seed = 7;
    // The high bits of a power-of-two LCG; its low bits repeat with a short period.
    const next = (): number => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 8;
    for (let run = 0; run < 3000; run++) {
      let text = "";
      for (let n = next() % 14; n >= 0; n--) text += parts[next() % parts.length];
      expect(redactAssignments(text), JSON.stringify(text)).toBe(old(text));
    }
  });

  it("stays fast on a full-size run of a secret word", () => {
    for (const unit of ["authtoken", "auth", "secret_", "--token-", "apikey-", "a=", "token=a="]) {
      const text = unit.repeat(Math.ceil(128_000 / unit.length)).slice(0, 128_000);
      // The best of three runs, so a pause of the garbage collector does not fail a linear pass.
      let took = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = performance.now();
        redactAssignments(text);
        took = Math.min(took, performance.now() - start);
      }
      expect(took, `${unit}: ${took.toFixed(1)} ms`).toBeLessThan(250);
    }
  });
});
