import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleEngine, checkBundle } from "./bundle.js";

let root: string;
let bundle: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tk-bundle-"));
  bundle = join(root, "dist");
  await bundleEngine(bundle);
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("engine bundle", () => {
  it("passes its own check and keeps the URL of the package file next to the bundle", () => {
    expect(() => checkBundle(bundle)).not.toThrow();
    const main = readFileSync(join(bundle, "main.js"), "utf8");
    expect(main).toContain('new URL("../package.json", import.meta.url)');
  });

  it("loads the whole engine: a bad option is a usage error, not a missing module", () => {
    const run = spawnSync(process.execPath, [join(bundle, "main.js"), "--bogus"], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr.startsWith("tokama-engine:")).toBe(true);
  });
});

describe("checkBundle", () => {
  const copyOf = (name: string, files: Record<string, string>) => {
    const dir = join(root, name);
    mkdirSync(dir);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return dir;
  };
  const URL_LINE = 'new URL("../package.json", import.meta.url);\n';
  const good = () => ({ "main.js": readFileSync(join(bundle, "main.js"), "utf8") });

  it("rejects an extra file", () => {
    expect(() => checkBundle(copyOf("extra", { ...good(), "chunk.js": "" }))).toThrow(/exactly main.js/);
  });

  it("rejects a lazy import", () => {
    expect(() => checkBundle(copyOf("lazy", { "main.js": `${URL_LINE}await import("x");\n` }))).toThrow(/dynamic import/);
  });

  it("rejects an import of a package that is not a Node module", () => {
    expect(() => checkBundle(copyOf("package", { "main.js": `${URL_LINE}import { z } from "zod";\n` }))).toThrow(/"zod"/);
  });

  it("rejects a require of a package that is not a Node module", () => {
    expect(() => checkBundle(copyOf("required", { "main.js": `${URL_LINE}var x = __require("zod");\n` }))).toThrow(/"zod"/);
  });

  it("rejects a main file that lost the URL of the package file", () => {
    expect(() => checkBundle(copyOf("nourl", { ...good(), "main.js": "export {};\n" }))).toThrow(/package\.json/);
  });
});
