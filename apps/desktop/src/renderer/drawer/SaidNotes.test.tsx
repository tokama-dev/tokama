// @vitest-environment happy-dom
import type { Said } from "@tokama/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findingsView, reviewView } from "../../shared/said-summary.js";
import { InShort, SaidLine } from "./SaidBlock.js";
import { FindingsParts, NotesFold, ReviewSummary } from "./SaidNotes.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const $ = (selector: string) => container.querySelector(selector);
const $$ = (selector: string) => [...container.querySelectorAll(selector)] as HTMLElement[];
const show = (element: React.ReactElement) => act(async () => root.render(element));

describe("FindingsParts", () => {
  it("evidence with its places in the mono font, and the next step", async () => {
    const view = findingsView({ evidence: [{ where: "src/a.ts:30", what: "the list query already returns a cursor" }, { what: "no test" }], moreEvidence: 2, next: "Remove the filter." })!;
    await show(<FindingsParts view={view} />);
    expect($$(".sn-label").map((el) => el.textContent)).toEqual(["Evidence· 4where · what it shows", "Next step"]);
    expect($$(".sn-row").map((el) => el.textContent)).toEqual(["src/a.ts:30the list query already returns a cursor", "no test"]);
    expect($(".sn-where")?.className).toContain("mono");
    expect($(".sn-more")?.textContent).toBe("+2 more in the write-up");
    expect($(".sn-next")?.textContent).toBe("Remove the filter.");
  });

  it("a marked line leads with a symbol and its words, a count of each kind sits by the label, and a line with no mark is drawn as before", async () => {
    const view = findingsView({
      evidence: [
        { where: "src/tax/calculator.ts:41", what: "region.code is read with no null check", check: "checked" },
        { where: "src/tax/rates.ts:9", what: "the rate table has no entry for the region", check: "again" },
        { where: "incident notes, 12 Nov", what: "the same error, closed as a data fix", check: "earlier" },
        { where: "the prod database", what: "no access to it", check: "not" },
        { where: "src/b.ts:2", what: "no mark here" },
        { what: "checked again", check: "again" },
      ],
      moreEvidence: 0,
      checks: { checked: 1, again: 2, earlier: 1, not: 1 },
    })!;
    await show(<FindingsParts view={view} />);
    expect($(".sn-label")?.textContent).toBe("Evidence· 6where · what it shows1 checked · 2 checked again · 1 from earlier notes · 1 not checked");
    const rows = $$(".sn-row");
    expect(rows.map((el) => el.querySelector(".sn-mk")?.textContent ?? null)).toEqual(["✓checked", "✓checked again", "from earlier notes", "○not checked", null, "✓checked again"]);
    expect(rows.map((el) => el.querySelector(".sn-mk")?.getAttribute("data-check") ?? null)).toEqual(["checked", "again", "earlier", "not", null, "again"]);
    // Each mark is its symbol and its words: the words are visible text, the symbol is hidden from screen readers.
    expect(rows[0]!.querySelector(".sn-mk .mark")?.getAttribute("aria-hidden")).toBe("true");
    expect(rows[2]!.querySelector(".sn-mk svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(rows[4]!.className).toBe("sn-row");
    expect(rows[4]!.textContent).toBe("src/b.ts:2no mark here");
    expect(rows[0]!.querySelector(".sn-where")?.textContent).toBe("src/tax/calculator.ts:41");
  });

  it("the count covers the lines that are only counted too, so it adds up to the number in the label", async () => {
    const view = findingsView({ evidence: Array.from({ length: 5 }, (_, i) => ({ what: `w${i}`, check: "again" as const })), moreEvidence: 3, checks: { checked: 0, again: 5, earlier: 0, not: 3 } })!;
    await show(<FindingsParts view={view} />);
    expect($(".sn-label")?.textContent).toBe("Evidence· 8where · what it shows5 checked again · 3 not checked");
    expect($(".sn-more")?.textContent).toBe("+3 more in the write-up");
  });

  it("no count when no line has a mark", async () => {
    await show(<FindingsParts view={findingsView({ evidence: [{ what: "it streams" }], moreEvidence: 0 })!} />);
    expect($(".sn-checks")).toBeNull();
  });

  it("evidence without a next step shows no next-step part and no placeholder for it", async () => {
    await show(<FindingsParts view={findingsView({ evidence: [{ what: "it streams" }], moreEvidence: 0 })!} />);
    expect($(".sn-next")).toBeNull();
    expect($(".sn-grey")).toBeNull();
    expect(container.textContent).not.toContain("No next step");
  });

  it("a row with no place has no cell for it, and its words take the row", async () => {
    await show(<FindingsParts view={findingsView({ evidence: [{ what: "no test" }, { where: "a.ts:1", what: "w" }], moreEvidence: 0 })!} />);
    const [alone, placed] = $$(".sn-row");
    expect(alone!.children).toHaveLength(1);
    expect(alone!.querySelector(".sn-what")?.hasAttribute("data-alone")).toBe(true);
    expect(placed!.children).toHaveLength(2);
    expect(placed!.querySelector(".sn-what")?.hasAttribute("data-alone")).toBe(false);
  });

  it("agent text is text: no element comes out of it", async () => {
    const view = findingsView({ evidence: [{ where: "<img src=x onerror=alert(1)>", what: "<b>bold</b> <script>alert(1)</script>" }], moreEvidence: 0, next: "<i>next</i>" })!;
    await show(<FindingsParts view={view} />);
    expect($("img, b, script, i")).toBeNull();
    expect($(".sn-where")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect($(".sn-next")?.textContent).toBe("<i>next</i>");
  });
});

describe("SaidLine and InShort show the engine's plain words as they are", () => {
  // The engine has removed bold marks and backticks already: globs keep their single stars, HTML stays characters.
  const plain = { source: "headline", headline: "Updated src/*.ts and lib/*.ts <b>x</b>", points: ["Removed *.orig files"], morePoints: 0, bodyBytes: 10 } as Said;

  it("in Builder says", async () => {
    await show(<SaidLine said={plain} agent="Builder" />);
    expect($(".said-headline")?.textContent).toBe("Updated src/*.ts and lib/*.ts <b>x</b>");
    expect($(".said-headline b, .said-headline em")).toBeNull();
  });

  it("in In short", async () => {
    await show(<InShort said={plain} />);
    expect($(".said-headline")?.textContent).toBe("Updated src/*.ts and lib/*.ts <b>x</b>");
    expect($(".said-points")?.textContent).toBe("Removed *.orig files");
    expect($("em")).toBeNull();
  });
});

describe("InShort", () => {
  it("shows the evidence and next step under the points, for the reader", async () => {
    const said: Said = { source: "headline", headline: "The cause.", points: ["Unsure: x"], morePoints: 0, bodyBytes: 10, findings: { evidence: [{ where: "a.ts:1", what: "w" }], moreEvidence: 0, next: "Fix it." } };
    await show(<InShort said={said} />);
    expect($$(".sn-row")).toHaveLength(1);
    expect($(".sn-next")?.textContent).toBe("Fix it.");
  });

  it("an old record shows what it showed", async () => {
    await show(<InShort said={{ source: "headline", headline: "The cause.", points: [], morePoints: 0, bodyBytes: 10 }} />);
    expect($(".said-short")).not.toBeNull();
    expect($(".sn-findings")).toBeNull();
  });
});

describe("ReviewSummary and NotesFold", () => {
  const view = reviewView({ mustFix: [{ where: "a.ts:3", what: "<b>leaks</b>" }], moreMustFix: 1 }, "changes")!;

  it("shows the verdict, the rows and the count of those only counted, with the notes behind a closed line that opens", async () => {
    const onToggle = vi.fn();
    await show(<ReviewSummary view={view} agent="Reviewer" headline="Needs work." next="Build" notes={<p className="notes">All of it</p>} notesFacts="1.8 KB" notesOpen={false} onToggleNotes={onToggle} />);
    expect($(".sn-verdict")?.textContent).toBe("✕Changes needed · 2 must-fix");
    expect($(".sn-verdict")?.getAttribute("data-tone")).toBe("changes");
    expect($(".sn-label")?.textContent).toBe("Must fix· 2");
    expect($(".sn-more")?.textContent).toBe("+1 more in the notes");
    expect($(".sn-row b")).toBeNull();
    expect($(".notes")).toBeNull();
    expect($(".plan-fold-name")?.textContent).toBe("Other notes");
    expect($(".plan-fold-facts")?.textContent).toBe("1.8 KB");
    await act(async () => ($(".plan-fold-line") as HTMLElement).click());
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("an open fold shows its notes", async () => {
    await show(<NotesFold name="All notes" facts={undefined} open onToggle={() => undefined}><p className="notes">All of it</p></NotesFold>);
    expect($(".notes")?.textContent).toBe("All of it");
    expect($(".plan-fold-facts")).toBeNull();
  });
});
