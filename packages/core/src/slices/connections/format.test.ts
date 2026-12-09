import { describe, expect, it } from "vitest";
import { ConnectionIdSchema } from "../../kernel/schemas/index.js";
import { parseConnections } from "./file.js";
import { credentialInValueWarning, secretKey, secretKeys, secretLookingProblem } from "./format.js";
import { applyListing, checkTicks } from "./ticks.js";

describe("secretKey", () => {
  it("derives a key the secret store accepts, with a prefix that keeps variables and headers apart", () => {
    expect(secretKey("env", "API_KEY")).toBe("e-api-key");
    expect(secretKey("header", "X-Api-Key")).toBe("h-x-api-key");
    for (const key of [secretKey("env", "A".repeat(60)), secretKey("header", "Z".repeat(60))]) expect(ConnectionIdSchema.safeParse(key).success).toBe(true);
  });

  it("refuses two names of one connection that give one key, and a name that cannot be a variable or header", () => {
    expect(secretKeys("env", ["API_KEY", "api_key"]).ok).toBe(false);
    expect(secretKeys("env", ["API_KEY", "API__KEY"]).ok).toBe(true);
    expect(secretKeys("header", ["X-Api-Key", "x-api-key"]).ok).toBe(false);
    expect(secretKeys("env", ["_PRIVATE"]).ok).toBe(false);
    expect(secretKeys("env", ["BAD-NAME"]).ok).toBe(false);
    expect(secretKeys("header", ["Bad_Name"]).ok).toBe(false);
  });
});

describe("secretLookingProblem", () => {
  it.each(["PGPASSWORD", "MYSQL_PWD", "DATABASE_URL", "DB_URL", "GITHUB_PAT", "GITLAB_PAT", "DB_PASS", "SMTP_PASSWD", "DB_PASSWORD", "API_KEY", "AUTH_TOKEN", "CLIENT_SECRET"])("refuses %s as a plain variable", (name) => {
    expect(secretLookingProblem(name, "environment variable")).toContain("List it as a secret");
  });

  it.each([
    "LOG_LEVEL", "PGSSLMODE", "PGHOST", "PGUSER", "PGPASSFILE", "PGSERVICE", "PATH", "PATTERN", "PATCH_MODE", "BASE_PATH", "HOME_URL", "TOKENIZERS_PARALLELISM", "DB_HOST", "DB_CONNECTION_TIMEOUT",
    "DB_CONNECTION", "MYSQL_CONNECTION", "ODBC_DSN", "ORACLE_DSN", "SENTRY_DSN", "PASSWORDLESS", "PASSWORDLESS_LOGIN", "PAT_EXPIRY", "DYNAMODB_URL", "KAFKA_BROKER_URL", "MQTT_BROKER_URL", "INFLUXDB_URL",
    "RABBITMQ_URL", "AMQP_URL", "REDIS_URL", "MONGODB_URI",
  ])("lets %s pass", (name) => {
    expect(secretLookingProblem(name, "environment variable")).toBeUndefined();
  });

  it("does not tell a URL parameter to be listed as a secret, which a URL cannot do", () => {
    const problem = secretLookingProblem("api_key", "URL parameter");
    expect(problem).toContain("'api_key'");
    expect(problem).not.toContain("List it as a secret");
    expect(problem).toContain("header");
  });
});

describe("credentialInValueWarning", () => {
  it.each(["postgresql://app:example@db.local/orders", "https://app:example@orders.local/x", "amqp://u:p@broker.local:5672", "redis://:secretpw@cache.local:6379/0"])("warns for %s", (value) => {
    expect(credentialInValueWarning("argument", value)).toBeDefined();
  });

  it.each(["postgresql://db.local/orders", "https://orders.local/x?next=a@b", "app:example@db.local", "https://orders.local:8080/a@b"])("is quiet for %s", (value) => {
    expect(credentialInValueWarning("argument", value)).toBeUndefined();
  });
});

describe("ticks", () => {
  it("leaves a new tool unticked and reports a ticked tool that is gone", () => {
    const result = applyListing(["a", "b"], [{ name: "a", description: "" }, { name: "c", description: "" }], ["a", "b"]);
    expect(result.ticked).toEqual(["a"]);
    expect(result.gone).toEqual(["b"]);
    expect(result.added).toEqual(["c"]);
  });

  it("calls no tool new when there was no listing before", () => {
    expect(applyListing([], [{ name: "a", description: "" }], undefined).added).toEqual([]);
  });

  it("refuses a name that is not listed and keeps the listing's order", () => {
    expect(checkTicks(["a", "b", "c"], ["c", "a", "c"])).toEqual({ ok: true, value: ["a", "c"] });
    expect(checkTicks(["a"], ["z"]).ok).toBe(false);
  });
});

describe("parseConnections", () => {
  const file = (entry: string) => `format: 1\nconnections:\n  - id: orders-db\n    name: Orders\n${entry}`;

  it("accepts a stdio and an http connection", () => {
    const text = `format: 1\nconnections:\n  - id: a\n    name: A\n    transport: stdio\n    command: orders-mcp\n    secret_env: [API_KEY]\n  - id: b\n    name: B\n    transport: http\n    url: http://localhost:8080/mcp\n    secret_headers: [X-Api-Key]\n`;
    expect(parseConnections(text).ok).toBe(true);
  });

  it.each([
    ["a field of the other transport", "    transport: stdio\n    command: x\n    url: https://a.example.com\n", "isn't a known field"],
    ["a ticked tool that is not listed", "    transport: stdio\n    command: x\n    ticked: [query]\n", "not in tools"],
    ["a secret name listed as plain env too", "    transport: stdio\n    command: x\n    env:\n      FOO: x\n    secret_env: [FOO]\n", "secret only"],
    ["a header Tokama sets itself", "    transport: http\n    url: https://a.example.com\n    secret_headers: [Content-Type]\n", "sets the header"],
    ["a URL with a secret-looking parameter", "    transport: http\n    url: https://a.example.com/mcp?api_key=1\n", "looks like a secret"],
  ])("refuses %s", (_label, entry, words) => {
    const parsed = parseConnections(file(entry));
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error.map((problem) => problem.message).join(" ")).toContain(words);
  });

  it("names the connection and the field when a plain variable looks like a secret", () => {
    const parsed = parseConnections(file("    transport: stdio\n    command: x\n    env:\n      PGPASSWORD: x\n"));
    expect(!parsed.ok && parsed.error.map((problem) => problem.message).join(" ")).toMatch(/Connection 'orders-db', field 'env': .*PGPASSWORD/);
  });

  it("loads a harmless name that only looks like a credential or a connection string", () => {
    const parsed = parseConnections(file("    transport: stdio\n    command: x\n    env:\n      DB_CONNECTION: mysql\n      SENTRY_DSN: https://abc@o1.ingest.example.com/1\n      PAT_EXPIRY: soon\n"));
    expect(parsed.ok).toBe(true);
  });

  it("refuses a repeated id and a format it does not know", () => {
    expect(parseConnections("format: 2\nconnections: []\n").ok).toBe(false);
    const twice = "format: 1\nconnections:\n  - {id: a, name: A, transport: stdio, command: x}\n  - {id: a, name: A, transport: stdio, command: x}\n";
    expect(parseConnections(twice).ok).toBe(false);
  });
});
