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
  it("has every switch on when there is no file, and logs nothing for that", async () => {
    const lines: string[] = [];
    const settings = await AiCliSettings.open(fileIn(), (line) => lines.push(line));
    expect([settings.ownSetup("claude-code"), settings.ownSetup("codex-cli")]).toEqual([true, true]);
    expect(lines).toEqual([]);
  });

  it("reads off values, and ignores an unknown CLI and a value that is not false", async () => {
    const settings = await AiCliSettings.open(fileIn(JSON.stringify({ format: 1, ownSetup: { "claude-code": false, "codex-cli": "no", "other-cli": false } })), () => {});
    expect([settings.ownSetup("claude-code"), settings.ownSetup("codex-cli")]).toEqual([false, true]);
  });

  it("treats a file of another format as missing, and says so", async () => {
    const lines: string[] = [];
    const settings = await AiCliSettings.open(fileIn(JSON.stringify({ format: 2, ownSetup: { "claude-code": false } })), (line) => lines.push(line));
    expect(settings.ownSetup("claude-code")).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it("keeps the value in memory only without a file", async () => {
    const settings = await AiCliSettings.open(undefined, () => {});
    expect(settings.setOwnSetup("codex-cli", false)).toEqual({ ok: true, value: undefined });
    expect(settings.ownSetup("codex-cli")).toBe(false);
  });

  it("writes the file at each change, and a value that was not written does not count", async () => {
    const file = fileIn();
    const settings = await AiCliSettings.open(file, () => {});
    settings.setOwnSetup("codex-cli", false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ format: 1, ownSetup: { "codex-cli": false } });
    const broken = await AiCliSettings.open(join(file, "inside-a-file", "x.json"), () => {});
    expect(broken.setOwnSetup("codex-cli", false).ok).toBe(false);
    expect(broken.ownSetup("codex-cli")).toBe(true);
  });
});
