import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProcessRunner, RunRequest, RunResult } from "../../../kernel/process/index.js";
import { codexModels, MODELS_OUTPUT_CAP, parseCodexModels } from "./models.js";

// Trimmed from `codex debug models --bundled` of Codex CLI 0.172.0: five models, two of them hidden, out of priority order.
const FIXTURE = readFileSync(join(import.meta.dirname, "testing", "fixtures", "debug-models.json"), "utf8").trim();
const ARGV = "codex --no-daemon debug models --bundled --disable daemon_auto_start";

const finished = (extra: Partial<Extract<RunResult, { kind: "finished" }>> = {}): RunResult => ({ kind: "finished", pid: 2, exitCode: 0, signal: null, timedOut: false, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0, ...extra });

/** A runner that prints `out` (split into lines) and ends with `result`; records the requests. */
function fakeRunner(out: string, result: RunResult = finished()): ProcessRunner & { requests: RunRequest[] } {
  const requests: RunRequest[] = [];
  return {
    requests,
    run: async (request) => {
      requests.push(request);
      for (const line of out.split("\n")) request.stdout?.onLine?.(line);
      return result;
    },
  };
}

describe("parseCodexModels", () => {
  it("keeps the shown models, best priority first, and offers the first as the default", () => {
    expect(parseCodexModels(FIXTURE)).toEqual({
      models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" }, { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }],
      defaultModel: "gpt-6.2-sol",
      tiers: { strong: "gpt-6.2-astra", standard: "gpt-6.2-sol" },
    });
  });

  describe("tiers", () => {
    const list = (...slugs: string[]) => JSON.stringify({ models: slugs.map((slug, index) => ({ slug, visibility: "list", priority: index + 1 })) });

    it("maps strong to the first model ending in -astra, standard to the default and light to the first ending in -luna", () => {
      expect(parseCodexModels(list("gpt-7-sol", "gpt-7-astra", "gpt-6.2-astra", "gpt-6-luna", "gpt-5-luna"))).toMatchObject({ tiers: { strong: "gpt-7-astra", standard: "gpt-7-sol", light: "gpt-6-luna" } });
    });

    it("leaves out a tier that no model matches, and keeps standard", () => {
      expect(parseCodexModels(list("gpt-7-sol", "gpt-7-terra"))).toMatchObject({ tiers: { standard: "gpt-7-sol" } });
      expect(parseCodexModels(list("gpt-7-sol", "gpt-7-terra"))).not.toHaveProperty("tiers.strong");
      expect(parseCodexModels(list("gpt-7-sol", "gpt-7-terra"))).not.toHaveProperty("tiers.light");
    });

    it("matches the ending of the name, not a part of it, and ignores a hidden model", () => {
      const text = JSON.stringify({ models: [{ slug: "gpt-7-sol", visibility: "list", priority: 1 }, { slug: "astra-gpt-7", visibility: "list", priority: 2 }, { slug: "gpt-7-luna-preview", visibility: "list", priority: 3 }, { slug: "gpt-7-astra", visibility: "hide", priority: 4 }] });
      expect(parseCodexModels(text)).toMatchObject({ tiers: { standard: "gpt-7-sol" } });
      expect(parseCodexModels(text)).not.toHaveProperty("tiers.strong");
      expect(parseCodexModels(text)).not.toHaveProperty("tiers.light");
    });

    it("gives no tiers, and no throw, for a list that is empty or cannot be read", () => {
      expect(parseCodexModels(`{"models":[]}`)).not.toHaveProperty("tiers");
      expect(parseCodexModels("not json")).not.toHaveProperty("tiers");
    });
  });

  it("leaves the hidden models out", () => {
    const result = parseCodexModels(FIXTURE);
    expect(JSON.stringify(result)).not.toContain("daybreak");
    expect(JSON.stringify(result)).not.toContain("auto-review");
  });

  it("leaves out a model name an agent file would refuse, and a repeated one", () => {
    const text = JSON.stringify({ models: [{ slug: "two words", visibility: "list", priority: 1 }, { slug: "-flag", visibility: "list", priority: 2 }, { slug: ".hidden", visibility: "list", priority: 2 }, { slug: "a#b", visibility: "list", priority: 2 }, { slug: "ok", visibility: "list", priority: 3 }, { slug: "ok", visibility: "list", priority: 4 }] });
    expect(parseCodexModels(text)).toEqual({ models: [{ id: "ok" }], defaultModel: "ok", tiers: { standard: "ok" } });
  });

  it.each([["not json"], ["[]"], [`{"models":"x"}`], [`{"models":[{"visibility":"list"}]}`], [""]])("says it could not read %j, and does not throw", (text) => {
    expect(parseCodexModels(text)).toEqual({ problem: expect.stringContaining("could not read the model list") });
  });

  it("says so when no model is shown", () => {
    expect(parseCodexModels(`{"models":[{"slug":"x","visibility":"hide","priority":1}]}`)).toEqual({ problem: expect.stringContaining("lists no models") });
  });
});

describe("codexModels", () => {
  it("runs the bundled list with the no-daemon words, in a folder that is not a repo, with a time limit", async () => {
    const runner = fakeRunner(FIXTURE);
    const result = await codexModels({ runner });
    expect(result).toMatchObject({ defaultModel: "gpt-6.2-sol" });
    const [request] = runner.requests;
    expect(request?.command).toEqual({ argv: ARGV.split(" ") });
    expect(request?.timeoutMs).toBe(10_000);
    expect(request?.stdin).toBeUndefined();
  });

  it("uses the command it is given", async () => {
    const runner = fakeRunner(FIXTURE);
    await codexModels({ runner, command: ["/opt/bin/codex"] });
    expect(runner.requests[0]?.command).toEqual({ argv: ["/opt/bin/codex", ...ARGV.split(" ").slice(1)] });
  });

  it("gives a problem when the CLI does not start", async () => {
    const runner = fakeRunner("", { kind: "not-started", reason: "spawn-error", message: "ENOENT" });
    expect(await codexModels({ runner })).toEqual({ problem: expect.stringContaining("could not read") });
  });

  it("gives a problem when the call exits with an error", async () => {
    expect(await codexModels({ runner: fakeRunner(FIXTURE, finished({ exitCode: 2 })) })).toEqual({ problem: expect.stringContaining("could not read") });
  });

  it("gives a problem when the call does not answer in time", async () => {
    const result = await codexModels({ runner: fakeRunner("", finished({ exitCode: null, signal: "SIGTERM", timedOut: true })) });
    expect(result).toEqual({ problem: expect.stringContaining("in time") });
  });

  it("stops reading at the output cap and gives a problem", async () => {
    let lines = 0;
    const runner: ProcessRunner = {
      run: async (request) => {
        // The real runner stops the call when the callback throws and rejects the run.
        const line = "x".repeat(1024 * 1024);
        for (lines = 0; lines < 10; lines++) request.stdout?.onLine?.(line);
        return finished();
      },
    };
    expect(await codexModels({ runner })).toEqual({ problem: expect.stringContaining("could not read") });
    // The fourth line takes the total over 4 MB, so the callback throws on it.
    expect(lines).toBe(Math.floor(MODELS_OUTPUT_CAP / (1024 * 1024 + 1)));
  });

  it("gives a problem, never a throw, when the runner fails", async () => {
    const runner: ProcessRunner = { run: () => Promise.reject(new Error("boom")) };
    expect(await codexModels({ runner })).toEqual({ problem: expect.stringContaining("could not read") });
  });
});
