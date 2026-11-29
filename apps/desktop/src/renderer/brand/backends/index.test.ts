import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BACKEND_IDS, backendOf } from "./index.js";

describe("backendOf", () => {
  it("gives each CLI a name, a short name and a neutral monogram", () => {
    expect(backendOf("claude-code")).toEqual({ name: "Claude Code", shortName: "Claude Code", monogram: "CC" });
    expect(backendOf("codex-cli")).toEqual({ name: "Codex CLI", shortName: "Codex", monogram: "CX" });
    expect(backendOf("ollama")).toEqual({ name: "Ollama", shortName: "Ollama", monogram: "OL" });
  });

  it("lists every CLI once, so the names come from this one place", () => {
    expect([...BACKEND_IDS].sort()).toEqual(["claude-code", "codex-cli", "ollama"]);
  });
});

describe("the folder", () => {
  it("holds no company logo: tools are names and monograms", () => {
    expect(readdirSync(import.meta.dirname).filter((file) => file.endsWith(".svg"))).toEqual([]);
  });
});
