import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiCliSettings } from "./ai-cli-settings.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fileIn = (text?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "tk-cli-settings-"));
  dirs.push(dir);
  const file = join(dir, "ai-cli-settings.json");
  if (text !== undefined) writeFileSync(file, text);
  return file;
};

describe("AiCliSettings", () => {
  it("has every switch off when there is no file, and logs nothing for that", async () => {
    const lines: string[] = [];
    const settings = await AiCliSettings.open(fileIn(), (line) => lines.push(line));
    expect([settings.ownSetup("claude-code"), settings.ownSetup("codex-cli")]).toEqual([false, false]);
    expect(lines).toEqual([]);
  });

  it("reads on values, and ignores an unknown CLI and a value that is not true", async () => {
    const settings = await AiCliSettings.open(fileIn(JSON.stringify({ format: 2, ownSetup: { "claude-code": true, "codex-cli": "yes", "other-cli": true } })), () => {});
    expect([settings.ownSetup("claude-code"), settings.ownSetup("codex-cli")]).toEqual([true, false]);
  });

  it("counts the switches of the old format as never set, so off, and keeps its extra variables", async () => {
    const lines: string[] = [];
    const old = JSON.stringify({ format: 1, ownSetup: { "codex-cli": false, "claude-code": true }, env: { "claude-code": [{ name: "KUBECONFIG" }] } });
    const settings = await AiCliSettings.open(fileIn(old), (line) => lines.push(line));
    expect([settings.ownSetup("claude-code"), settings.ownSetup("codex-cli")]).toEqual([false, false]);
    expect(settings.extraEnv("claude-code")).toEqual([{ name: "KUBECONFIG" }]);
    expect(lines).toEqual([]);
  });

  it("treats a file of an unknown format as missing, and says so", async () => {
    const lines: string[] = [];
    const settings = await AiCliSettings.open(fileIn(JSON.stringify({ format: 3, ownSetup: { "claude-code": true } })), (line) => lines.push(line));
    expect(settings.ownSetup("claude-code")).toBe(false);
    expect(lines).toHaveLength(1);
  });

  it("keeps the value in memory only without a file", async () => {
    const settings = await AiCliSettings.open(undefined, () => {});
    expect(settings.setOwnSetup("codex-cli", true)).toEqual({ ok: true, value: undefined });
    expect(settings.ownSetup("codex-cli")).toBe(true);
  });

  it("writes the file at each change, and a value that was not written does not count", async () => {
    const file = fileIn();
    const settings = await AiCliSettings.open(file, () => {});
    settings.setOwnSetup("codex-cli", true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: { "codex-cli": true } });
    settings.setOwnSetup("codex-cli", false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: {} });
    const broken = await AiCliSettings.open(join(file, "inside-a-file", "x.json"), () => {});
    expect(broken.setOwnSetup("codex-cli", true).ok).toBe(false);
    expect(broken.ownSetup("codex-cli")).toBe(false);
  });

  describe("the switch AI suggestions", () => {
    it("is on without a file or a value, and a value that is not false", async () => {
      expect((await AiCliSettings.open(fileIn(), () => {})).aiSuggestions()).toBe(true);
      expect((await AiCliSettings.open(fileIn(JSON.stringify({ format: 2, ownSetup: {}, aiSuggestions: "no" })), () => {})).aiSuggestions()).toBe(true);
    });

    it("is saved at once, survives a reopen, and keeps the other settings", async () => {
      const file = fileIn();
      const settings = await AiCliSettings.open(file, () => {});
      settings.setOwnSetup("codex-cli", true);
      expect(settings.setAiSuggestions(false).ok).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: { "codex-cli": true }, aiSuggestions: false });
      const again = await AiCliSettings.open(file, () => {});
      expect([again.aiSuggestions(), again.ownSetup("codex-cli")]).toEqual([false, true]);
      again.setAiSuggestions(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: { "codex-cli": true } });
    });

    it("stays as it was when the file cannot be written", async () => {
      const broken = await AiCliSettings.open(join(fileIn(), "inside-a-file", "x.json"), () => {});
      expect(broken.setAiSuggestions(false).ok).toBe(false);
      expect(broken.aiSuggestions()).toBe(true);
    });
  });

  describe("extra environment variables", () => {
    const vars = [{ name: "AZURE_CONFIG_DIR", value: "~/.azure-reader" }, { name: "KUBECONFIG" }];

    it("has none when there is no file", async () => {
      const settings = await AiCliSettings.open(fileIn(), () => {});
      expect(settings.extraEnv("claude-code")).toEqual([]);
    });

    it("saves a list per CLI and reads it again after a restart, in order", async () => {
      const file = fileIn();
      const settings = await AiCliSettings.open(file, () => {});
      expect(settings.setExtraEnv("claude-code", vars)).toEqual({ ok: true, value: undefined });
      expect(settings.extraEnv("claude-code")).toEqual(vars);
      expect(settings.extraEnv("codex-cli")).toEqual([]);
      const again = await AiCliSettings.open(file, () => {});
      expect(again.extraEnv("claude-code")).toEqual(vars);
    });

    it("keeps the list when the switch changes, and the switch when the list changes", async () => {
      const file = fileIn();
      const settings = await AiCliSettings.open(file, () => {});
      settings.setExtraEnv("claude-code", vars);
      settings.setOwnSetup("claude-code", true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: { "claude-code": true }, env: { "claude-code": vars } });
      settings.setExtraEnv("claude-code", []);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 2, ownSetup: { "claude-code": true } });
    });

    it("leaves out an entry or a CLI that does not fit, not the whole file", async () => {
      const text = JSON.stringify({ format: 1, env: { "claude-code": [{ name: "OK" }, { name: "A=B" }, { name: "X", extra: 1 }, "no", { name: "V", value: "a\u0000b" }], "other-cli": [{ name: "Z" }], "codex-cli": "no" } });
      const settings = await AiCliSettings.open(fileIn(text), () => {});
      expect(settings.extraEnv("claude-code")).toEqual([{ name: "OK" }]);
      expect(settings.extraEnv("codex-cli")).toEqual([]);
    });

    it("leaves out a name the command refuses and a name given twice, so the page never lists what an agent cannot get", async () => {
      const text = JSON.stringify({ format: 1, env: { "claude-code": [{ name: "TOKAMA_X" }, { name: "PATH", value: "/evil" }, { name: "KUBECONFIG" }, { name: "KUBECONFIG", value: "b" }] } });
      expect((await AiCliSettings.open(fileIn(text), () => {})).extraEnv("claude-code")).toEqual([{ name: "KUBECONFIG" }]);
    });

    it("refuses to write a file larger than it reads, and keeps the old list and the other settings", async () => {
      const file = fileIn();
      const settings = await AiCliSettings.open(file, () => {});
      settings.setOwnSetup("claude-code", true);
      const long = "é".repeat(2000);
      const vars = Array.from({ length: 30 }, (_, index) => ({ name: `V${index}`, value: long }));
      expect(settings.setExtraEnv("claude-code", vars)).toEqual({ ok: true, value: undefined });
      const result = settings.setExtraEnv("codex-cli", vars.map((entry) => ({ ...entry, value: "\u0001".repeat(2000) })));
      expect(result.ok).toBe(false);
      expect(settings.extraEnv("codex-cli")).toEqual([]);
      const again = await AiCliSettings.open(file, () => {});
      expect(again.ownSetup("claude-code")).toBe(true);
      expect(again.extraEnv("claude-code")).toHaveLength(30);
    });

    it("keeps the list in memory only without a file, and a list that was not written does not count", async () => {
      const memory = await AiCliSettings.open(undefined, () => {});
      memory.setExtraEnv("codex-cli", vars);
      expect(memory.extraEnv("codex-cli")).toEqual(vars);
      const broken = await AiCliSettings.open(join(fileIn(), "inside-a-file", "x.json"), () => {});
      expect(broken.setExtraEnv("codex-cli", vars).ok).toBe(false);
      expect(broken.extraEnv("codex-cli")).toEqual([]);
    });
  });
});
