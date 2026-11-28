import { describe, expect, it } from "vitest";
import { READ_ONLY } from "../../../kernel/ports/index.js";
import { COMMAND_LIST_PROBLEM, PLAIN_PROBLEM } from "./args.js";
import { codexCliAdapter } from "./adapter.js";

describe("codexCliAdapter.limitsProblem", () => {
  const problem = codexCliAdapter.limitsProblem;

  it("refuses a call that must answer from its prompt alone, with the reason a person reads", () => {
    expect(problem?.(READ_ONLY, { plain: true })).toBe(PLAIN_PROBLEM);
    expect(PLAIN_PROBLEM).toBe("Helpers can't run on Codex CLI yet: it always gives the model a shell.");
  });

  it("refuses a list of commands, plain or not, and accepts the rest", () => {
    expect(problem?.({ edit: true, commands: ["npm test:*"], web: false })).toBe(COMMAND_LIST_PROBLEM);
    expect(problem?.({ edit: true, commands: ["npm test:*"], web: false }, { plain: true })).toBe(COMMAND_LIST_PROBLEM);
    expect(problem?.(READ_ONLY)).toBeUndefined();
    expect(problem?.({ edit: true, commands: [], web: true }, { plain: false })).toBeUndefined();
  });
});
