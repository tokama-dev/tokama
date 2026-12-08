import type { Decision } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { questionView, withSuggestion } from "./question-view.js";

const decision = (asks: Partial<NonNullable<Decision["asks"]>> = {}): Pick<Decision, "asks"> => ({
  asks: { questions: [{ title: "Which parser?", type: "pick", options: ["lib", "tools"], picks: [] }], moreQuestions: 0, session: "same", round: 1, ...asks },
});
const step = { name: "Fix", runs: 0, maxAttempts: 3 };

describe("questionView", () => {
  it("is none for a decision without a question", () => {
    expect(questionView({}, step, "Builder")).toBeUndefined();
  });

  it("titles the card with the agent, says what Send does in the same session, and that no attempt was used", () => {
    expect(questionView(decision(), step, "Builder")).toEqual({
      title: "Builder asks before it goes on",
      questions: ["Which parser?"],
      options: ["lib", "tools"],
      moreQuestions: undefined,
      count: undefined,
      countNote: undefined,
      then: "Fix runs again with your answer, in the same session",
      attempts: "a question does not use one up · 0 of 3 used",
      send: "Send to Builder",
      replyLabel: "Your reply to Builder",
      end: "End without answering",
    });
  });

  it("an attempt that changed nothing has its own words: no question, no suggestions, a note, and ending without a change", () => {
    expect(questionView({ kind: "nothing_changed" }, step, "Builder")).toEqual({
      title: "Builder changed nothing",
      questions: [],
      options: [],
      moreQuestions: undefined,
      count: undefined,
      countNote: undefined,
      then: "Fix runs again with your note.",
      attempts: "an attempt that changed nothing does not use one up · 0 of 3 used",
      send: "Send to Builder",
      replyLabel: "Your note to Builder",
      end: "End without a change",
    });
  });

  it("says a new session gets the question and the answer, and counts the questions left out", () => {
    const view = questionView(decision({ session: "new", moreQuestions: 2 }), step, "Builder");
    expect(view?.then).toBe("Fix runs again in a new session. Builder gets its question and your answer.");
    expect(view?.moreQuestions).toBe("2 more questions were left out");
    expect(questionView(decision({ moreQuestions: 1 }), step, "Builder")?.moreQuestions).toBe("1 more question was left out");
  });

  it("lists several questions and suggests answers only for one pick or multi question", () => {
    const several = questionView(decision({ questions: [{ title: "A?", type: "pick", options: ["x"], picks: [] }, { title: "B?", type: "text", options: [], picks: [] }] }), step, "Builder");
    expect(several?.questions).toEqual(["A?", "B?"]);
    expect(several?.options).toEqual([]);
    expect(questionView(decision({ questions: [{ title: "A?", type: "text", options: ["Rotterdam"], picks: [0] }] }), step, "Builder")?.options).toEqual([]);
  });

  it("shows how often the agent asked from the third question in a step, and not before", () => {
    expect(questionView(decision({ round: 2 }), step, "Builder")?.count).toBeUndefined();
    const third = questionView(decision({ round: 3 }), step, "Builder");
    expect(third?.count).toBe("Builder has asked 3 times in this step");
    expect(third?.countNote).toContain("questions use up no attempt");
    expect(questionView(decision({ round: 4 }), step, "Builder")?.count).toBe("Builder has asked 4 times in this step");
  });

  it("names an agent and a step that the record does not describe in plain words", () => {
    const view = questionView(decision(), undefined, undefined);
    expect(view?.title).toBe("The agent asks before it goes on");
    expect(view?.then).toBe("The step runs again with your answer, in the same session");
    expect(view?.attempts).toBe("a question does not use one up · 0 used");
  });
});

describe("withSuggestion", () => {
  it("replaces a box the engineer has not typed in, also one an earlier click filled", () => {
    expect(withSuggestion("", false, "lib")).toBe("lib");
    expect(withSuggestion("lib", false, "tools")).toBe("tools");
  });

  it("adds to a box the engineer typed in", () => {
    expect(withSuggestion("Keep the tests.  ", true, "Use lib.")).toBe("Keep the tests. Use lib.");
  });

  it("replaces a typed box that is only blank, and never goes past the engine's limit", () => {
    expect(withSuggestion("  \n", true, "lib")).toBe("lib");
    expect(withSuggestion("x".repeat(1999), true, "abcdef")).toHaveLength(2000);
  });
});
