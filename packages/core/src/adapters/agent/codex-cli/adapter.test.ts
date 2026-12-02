import { describe, expect, it } from "vitest";
import { SHELL_OFF_WARNING } from "./args.js";
import { codexCliAdapter } from "./adapter.js";

describe("codexCliAdapter", () => {
  it("has no reason a call that must answer from its prompt alone (a helper) cannot run: it can", () => {
    expect("plainProblem" in codexCliAdapter).toBe(false);
  });

  it("says the shell cannot be turned off, for the engine to warn about such an agent", () => {
    expect(codexCliAdapter.shellOffWarning).toBe(SHELL_OFF_WARNING);
    expect("shellOffProblem" in codexCliAdapter).toBe(false);
  });

  it("has no limits check any more: the adapter takes every combination of limits", () => {
    expect("limitsProblem" in codexCliAdapter).toBe(false);
    expect("healthProblemStopsOnlyCommands" in codexCliAdapter).toBe(false);
  });

  it("names the person's own config as its own setup", () => {
    expect(codexCliAdapter.ownSetupPaths).toEqual(["~/.codex/config.toml"]);
  });
});
