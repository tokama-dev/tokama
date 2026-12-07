import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexRouted } from "./provider.js";

const folders: string[] = [];
const home = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "tokama-provider-"));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("codexRouted", () => {
  it("is false by default", () => {
    expect(codexRouted({ env: {}, ownSetup: false })).toBe(false);
  });

  it("is true for a base URL variable", () => {
    expect(codexRouted({ env: { OPENAI_BASE_URL: "https://gateway.example.com/v1" }, ownSetup: false })).toBe(true);
  });

  it("is true when the person's config picks a model provider, and only with their setup on", () => {
    const dir = home();
    writeFileSync(join(dir, "config.toml"), 'model = "x"\nmodel_provider = "gateway"\n');
    expect(codexRouted({ env: { CODEX_HOME: dir }, ownSetup: false })).toBe(false);
    expect(codexRouted({ env: { CODEX_HOME: dir }, ownSetup: true })).toBe(true);
  });

  it("is true for a provider table, and false for a key of another table", () => {
    const dir = home();
    writeFileSync(join(dir, "config.toml"), '[model_providers.gateway]\nname = "x"\n');
    expect(codexRouted({ env: { CODEX_HOME: dir }, ownSetup: true })).toBe(true);
    writeFileSync(join(dir, "config.toml"), '[profiles.work]\nmodel_provider = "gateway"\n');
    expect(codexRouted({ env: { CODEX_HOME: dir }, ownSetup: true })).toBe(false);
  });
});
