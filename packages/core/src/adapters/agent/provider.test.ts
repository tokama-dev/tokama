import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeRouted } from "./claude-code/provider.js";
import { codexRouted } from "./codex-cli/provider.js";

const folders: string[] = [];
const home = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "tokama-provider-"));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("claudeRouted", () => {
  it("is false by default and with the person's setup off", () => {
    expect(claudeRouted({ env: {}, ownSetup: false })).toBe(false);
  });

  it("is true when an extra variable sets a base URL or a cloud provider", () => {
    expect(claudeRouted({ env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" }, ownSetup: false })).toBe(true);
    expect(claudeRouted({ env: { CLAUDE_CODE_USE_BEDROCK: "1" }, ownSetup: false })).toBe(true);
  });

  it("reads the env block of the person's settings only when their setup is on", () => {
    const dir = home();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } }));
    expect(claudeRouted({ env: { CLAUDE_CONFIG_DIR: dir }, ownSetup: false })).toBe(false);
    expect(claudeRouted({ env: { CLAUDE_CONFIG_DIR: dir }, ownSetup: true })).toBe(true);
  });

  it("says no for a settings file that is broken or missing", () => {
    const dir = home();
    writeFileSync(join(dir, "settings.json"), "{ not json");
    expect(claudeRouted({ env: { CLAUDE_CONFIG_DIR: dir }, ownSetup: true })).toBe(false);
    expect(claudeRouted({ env: { CLAUDE_CONFIG_DIR: join(dir, "none") }, ownSetup: true })).toBe(false);
  });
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
    mkdirSync(dir, { recursive: true });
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
