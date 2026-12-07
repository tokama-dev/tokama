// @vitest-environment happy-dom
import type { Decision, ItemRecord, Said } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPulses } from "../ui/AnswerButton.js";
import { NeedsYou } from "./DecisionCard.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  forgetPulses();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)];
const text = (selector: string) => $(selector)?.textContent;
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

const DECISION = {
  id: "decision_aaaaaaaa-0000-4000-8000-000000000001",
  kind: "plan_approval",
  stepIndex: 0,
  question: "Build it this way?",
  choices: [
    { id: "approve", label: "Approve and start Build" },
    { id: "request_changes", label: "Change the plan…" },
    { id: "stop", label: "Stop" },
  ],
} as unknown as Decision;

const said = (more: Partial<Said>): Said => ({ source: "headline", headline: "Cache the forecast for ten minutes.", points: [], morePoints: 0, bodyBytes: 400, readMinutes: 1, ...more });
const item = (attempts: { attempt: number; said: Said }[]) =>
  ({
    id: "item_1a2b3c4d-0095-4a1b-8c1d-000000000095",
    state: "needs_you",
    steps: [{ name: "Plan", stage: "working", state: "needs_you", agentId: "architect", data: "none", attempts: attempts.map((a) => ({ ...a, result: "passed", checks: [] })) }],
    decision: DECISION,
  }) as unknown as ItemRecord;

function show(record: ItemRecord, onChoose = vi.fn(), onRead = vi.fn(), full = false) {
  act(() => root.render(<NeedsYou item={record} setup={undefined} decision={DECISION} busy={false} output={undefined} full={full} changedFiles={false} onRead={onRead} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={onChoose} />));
  return { onChoose, onRead };
}

describe("the drawer's question card for a plan", () => {
  const plan = { choices: [{ open: "Cache time", picked: "ten minutes" }], moreChoices: 0, reach: [{ kind: "files" as const, value: "src/forecast.ts" }], risks: ["A stale forecast for ten minutes."], moreRisks: 0 };

  it("leads with the plan's parts and the buttons, and Full plan opens the plan", async () => {
    const { onRead } = show(item([{ attempt: 1, said: said({ plan }) }]));
    expect(text(".plan-headline")).toBe("Cache the forecast for ten minutes.");
    // The risks are not a part of the card: they are boxed beside Approve.
    expect([...container.querySelectorAll(".plan-part")]).toHaveLength(2);
    expect(text(".risks-box")).toBe("By approving you accept · 1!A stale forecast for ten minutes.");
    expect($(".said-line")).toBeNull();
    await click([...container.querySelectorAll(".btn")].find((el) => el.textContent === "Full plan →"));
    expect(onRead).toHaveBeenCalledWith(0);
  });

  it("marks the row that changed against the step's earlier plan, never against the shown attempt itself", () => {
    const before = { ...plan, choices: [{ open: "Cache time", picked: "five minutes" }] };
    show(item([{ attempt: 1, said: said({ plan: before }) }, { attempt: 2, said: said({ plan }) }]));
    expect(text(".plan-mark")).toBe("changed");
    expect(text(".plan-a")).toContain("was: five minutes");
  });

  it("a plan with no lines keeps today's card (the agent says line) and adds the grey line", () => {
    show(item([{ attempt: 1, said: said({ plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 } }) }]));
    expect(text(".said-line")).toContain("Cache the forecast for ten minutes.");
    expect(text(".plan-fallback")).toBe("Choices, reach and risks: not listed by architect. Read the plan before you approve.");
    expect($(".plan-parts")).toBeNull();
    // The first lines of a reply with no headline say so.
    show(item([{ attempt: 1, said: said({ source: "first_lines", plan: { choices: [], moreChoices: 0, reach: [], risks: [], moreRisks: 0 } }) }]));
    expect(text(".plan-fallback")).toBe("No summary from architect. Read the plan before you approve.");
  });

  it("an item from before the lines existed is exactly as before: the agent says line, no plan parts, no grey line", () => {
    show(item([{ attempt: 1, said: said({}) }]));
    expect(text(".said-line")).toContain("Cache the forecast for ten minutes.");
    expect($(".plan-parts")).toBeNull();
    expect($(".plan-fallback")).toBeNull();
  });

  it("a question that proposes finishing with the answer keeps its own card, whatever the plan holds", () => {
    const proposes = { ...DECISION, proposes: "no_change" } as Decision;
    const record = item([{ attempt: 1, said: said({ plan }) }]);
    act(() => root.render(<NeedsYou item={record} setup={undefined} decision={proposes} busy={false} output={undefined} full={false} changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} />));
    expect($(".plan-parts")).toBeNull();
    expect($(".said-line")).not.toBeNull();
  });

  it("the full view's bar is the question and its buttons: the summary is on the Output tab and in the reader", () => {
    show(item([{ attempt: 1, said: said({ plan }) }]), vi.fn(), vi.fn(), true);
    expect($(".plan-parts")).toBeNull();
    // Approve ends the row, with the risks box beside it.
    expect($$(".choices .btn").map((el) => el.textContent)).toEqual(["Change the plan…", "Stop", "Approve and start Build"]);
    expect($(".choices-approve")?.firstElementChild?.className).toBe("risks-box");
    expect($(".choices-approve")?.lastElementChild?.textContent).toBe("Approve and start Build");
    expect(text(".risks-box")).toBe("By approving you accept · 1!A stale forecast for ten minutes.");
    // The plan's headline shows once, on the Output tab: the bar neither repeats it nor says "Architect says".
    expect($(".said-line")).toBeNull();
    expect(container.textContent).not.toContain("Cache the forecast for ten minutes.");
    expect($(".answer-btn")).toBeNull();
  });

  it("the full view's risks box says when the agent listed no risk, and counts the risks the card cut", () => {
    show(item([{ attempt: 1, said: said({ plan: { ...plan, risks: [] } }) }]), vi.fn(), vi.fn(), true);
    expect(text(".risks-box")).toBe("By approving you accept · no risk listed by architect");
    show(item([{ attempt: 1, said: said({ plan: { ...plan, risks: ["One.", "Two.", "Three."], moreRisks: 1 } }) }]), vi.fn(), vi.fn(), true);
    expect(text(".risks-box")).toContain("By approving you accept · 4");
    expect($$(".risks-box li").map((el) => el.textContent)).toEqual(["!One.", "!Two.", "!Three."]);
    expect(text(".risks-box .plan-more")).toBe("+1 more in the full plan");
  });

  it("the full view's bar leads with Answer N for the Unsure choices; Approve stays, outlined", async () => {
    const unsure = { ...plan, choices: [{ open: "Source", picked: "Open-Meteo", unsure: true as const }, { open: "Units", picked: "°C" }, { open: "Day or night", picked: "the clock", unsure: true as const }] };
    const record = item([{ attempt: 1, said: said({ plan: unsure }) }]);
    const onAnswer = vi.fn();
    act(() => root.render(<NeedsYou item={{ ...record, state: "needs_you" } as ItemRecord} setup={undefined} decision={DECISION} busy={false} output={undefined} full changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} onAnswer={onAnswer} />));
    const buttons = $$(".choices .btn");
    expect(buttons.map((el) => el.textContent)).toEqual(["Answer 2→", "Change the plan…", "Stop", "Approve and start Build"]);
    expect(buttons.map((el) => el.className.match(/btn-(primary|secondary|danger)/)?.[1])).toEqual(["primary", "secondary", "secondary", "secondary"]);
    expect($(".answer-btn")?.getAttribute("data-ring")).toBe("once");
    await click($(".answer-btn"));
    expect(onAnswer).toHaveBeenCalledOnce();
  });

  it("without open questions Approve is the filled button and there is no Answer", () => {
    show(item([{ attempt: 1, said: said({ plan }) }]), vi.fn(), vi.fn(), true);
    expect($(".answer-btn")).toBeNull();
    expect($(".choices-approve .btn")?.className).toContain("btn-primary");
  });

  it("each new question starts with no change open", async () => {
    show(item([{ attempt: 1, said: said({ plan }) }]));
    await click($(".plan-change"));
    expect($(".plan-edit")).not.toBeNull();
    const next = { ...DECISION, id: "decision_aaaaaaaa-0000-4000-8000-000000000002" } as Decision;
    const record = item([{ attempt: 1, said: said({ plan }) }]);
    act(() => root.render(<NeedsYou item={record} setup={undefined} decision={next} busy={false} output={undefined} full={false} changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} />));
    expect($(".plan-edit")).toBeNull();
  });
});

describe("the drawer's card for findings that are ready", () => {
  const FINDINGS = { evidence: [{ where: "src/total.ts:12", what: "the rounding" }], moreEvidence: 0, next: "Revert the 14:02 deploy." };
  const FOUND = said({ headline: "Rounding drops cents.", findings: FINDINGS, readMinutes: undefined });
  const ANSWER = said({ headline: "Nothing failed before 14:05.", findings: { ...FINDINGS, evidence: [...FINDINGS.evidence, { where: "error log", what: "no errors" }] }, readMinutes: undefined });
  const READY = {
    id: "decision_aaaaaaaa-0000-4000-8000-000000000009",
    kind: "findings_ready",
    stepIndex: 0,
    question: "Done with these findings?",
    session: "same",
    choices: [
      { id: "findings_done", label: "Done" },
      { id: "reply", label: "Ask a follow-up…" },
      { id: "stop", label: "Stop" },
    ],
  } as unknown as Decision;
  const record = (followUps?: unknown) =>
    ({
      id: "item_1a2b3c4d-0096-4a1b-8c1d-000000000096",
      steps: [
        {
          name: "Challenge",
          stage: "review",
          state: "needs_you",
          agentId: "investigator",
          data: "none",
          attempts: [
            { attempt: 1, result: "passed", checks: [], said: FOUND },
            // The answer to a follow-up: the cause and the next step stay those of attempt 1.
            ...(followUps === undefined ? [] : [{ attempt: 2, result: "passed", checks: [], said: ANSWER, reply: { toAttempt: 1, sameSession: true, followUp: true }, }]),
          ],
        },
      ],
      decision: READY,
      ...(followUps !== undefined && { followUps }),
    }) as unknown as ItemRecord;
  const render = (item: ItemRecord, onChoose = vi.fn(), onRead = vi.fn()) => {
    act(() => root.render(<NeedsYou item={item} setup={undefined} decision={READY} busy={false} output={undefined} full={false} changedFiles={false} onRead={onRead} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={onChoose} />));
    return { onChoose, onRead };
  };
  const button = (label: string) => [...container.querySelectorAll(".btn")].find((el) => el.textContent?.startsWith(label));

  it("asks the question, puts the next step in a box under the cause, and offers Done, Ask a follow-up… and Stop", () => {
    render(record());
    expect(text(".needs-you-question")).toContain("Done with these findings?");
    expect(text(".said-line")).toContain("Rounding drops cents.");
    expect(text(".fe-next")).toContain("Revert the 14:02 deploy.");
    expect(container.innerHTML.indexOf("fe-next")).toBeGreaterThan(container.innerHTML.indexOf("said-line"));
    expect(container.innerHTML.indexOf("fe-next")).toBeLessThan(container.innerHTML.indexOf("sn-rows"));
    expect($$(".btn").map((el) => el.textContent)).toEqual(["Done", "Ask a follow-up…", "Stop", "Read the full report →"]);
    expect(button("Done")?.className).toContain("primary");
  });

  it("shows no next-step box when the agent gave none", () => {
    const bare = record();
    (bare.steps[0]!.attempts![0] as { said: Said }).said = said({ findings: { evidence: [], moreEvidence: 0 }, readMinutes: undefined });
    render(bare);
    expect(container.querySelector(".fe-next")).toBeNull();
    expect(container.textContent).not.toContain("No next step");
  });

  it("Done and Stop answer at once; Read the full report opens the step's document", async () => {
    const { onChoose, onRead } = render(record());
    await click(button("Done"));
    expect(onChoose).toHaveBeenLastCalledWith(READY, "findings_done", undefined);
    await click(button("Stop"));
    expect(onChoose).toHaveBeenLastCalledWith(READY, "stop", undefined);
    await click(button("Read the full report"));
    expect(onRead).toHaveBeenCalledWith(0);
  });

  it("Ask a follow-up… opens the reply box with the session it goes into; Send needs words, and Cancel brings the buttons back", async () => {
    const { onChoose } = render(record());
    await click(button("Ask a follow-up"));
    // With no setup, the agent's id stands in for its name.
    expect(text("label")).toBe("Your follow-up to investigator");
    expect(text(".question-then")).toBe("Challenge answers, in the same session · read-only");
    const send = [...container.querySelectorAll("button[type=submit]")][0] as HTMLButtonElement;
    expect(send.textContent).toContain("Send to investigator");
    expect(send.disabled).toBe(true);
    const box = $("textarea") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "  Did it fail before 14:05?  ");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(send);
    expect(onChoose).toHaveBeenLastCalledWith(READY, "reply", "Did it fail before 14:05?");
    await click(button("Cancel"));
    expect($("textarea")).toBeNull();
    expect(button("Done")).toBeDefined();
  });

  it("a decision for a new session says the agent gets the findings and the question", async () => {
    const fresh = { ...READY, session: "new" } as Decision;
    act(() => root.render(<NeedsYou item={record()} setup={undefined} decision={fresh} busy={false} output={undefined} full={false} changedFiles={false} onRead={undefined} onShowDiff={() => undefined} onShowChecksTab={() => undefined} onShowFlag={() => undefined} onChoose={() => undefined} />));
    await click(button("Ask a follow-up"));
    expect(text(".question-then")).toBe("Challenge answers in a new session. investigator gets the findings and your question.");
  });

  it("after an answer: the cause and the next step stay, the follow-up is listed with a new tag, and its evidence joins the list", () => {
    render(record([{ question: "Did it fail before?", answer: "Nothing failed before 14:05.", session: "same", newEvidence: [{ where: "error log", what: "no errors" }], at: 1 }]));
    expect(text(".said-line")).toContain("Rounding drops cents.");
    expect(text(".fe-next")).toContain("Revert the 14:02 deploy.");
    expect(text(".fe-label")).toBe("Follow-ups · 1");
    expect($$(".fe-qa .fe-words").map((el) => el.textContent)).toEqual(["Did it fail before?", "Nothing failed before 14:05."]);
    expect(text(".fe-qa .fe-new")).toBe("new");
    expect($$(".fe-part .fe-label").map((el) => el.textContent)).toContain("Evidence · 2");
    expect($$(".sn-what").map((el) => el.textContent)).toEqual(["the rounding", "no errors"]);
  });
});
