import { describe, expect, it } from "vitest";
import { PLAIN_PROBLEM, SHELL_OFF_WARNING } from "./args.js";
import { codexCliAdapter } from "./adapter.js";

describe("codexCliAdapter.plainProblem", () => {
  it("is the reason a call that must answer from its prompt alone cannot run, in words a person reads", () => {
    expect(codexCliAdapter.plainProblem).toBe(PLAIN_PROBLEM);
    expect(PLAIN_PROBLEM).toBe("Helpers can't run on Codex CLI yet: it always gives the model a shell.");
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
