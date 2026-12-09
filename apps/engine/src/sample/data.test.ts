import { type ChangeSummary, type ItemRecord, parseItemRecord, risk } from "@tokama/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ago, dependencyDiff, ITEM_IDS, sampleChangedItems, sampleDiff, sampleFlagFiles, sampleHistory, sampleItems, sampleRepoMcp, wholeItemDiff } from "./data.js";

const MINUTE = 60_000;

describe("ago", () => {
  it("is a fixed offset before now", () => {
    const now = new Date(2026, 10, 25, 14, 0, 0).getTime();
    expect(ago(now, 30)).toBe(now - 30 * MINUTE);
    expect(ago(now, 180)).toBe(now - 180 * MINUTE);
  });
});

describe("sample items", () => {
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env["TZ"];
  });
  afterEach(() => {
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  // The same shape at any hour and in any zone, also in the first hours after midnight, where the
  // oldest items fall into yesterday. Just after 00:00 the items once came out with no time at all.
  const NOWS = [
    ["00:00", 0, 0],
    ["00:05", 0, 5],
    ["01:30", 1, 30],
    ["12:00", 12, 0],
  ] as const;
  const ZONES = ["UTC", "Europe/Amsterdam"] as const;
  const BASE_NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
  const BASE_AGES = sampleItems(BASE_NOW).map((item) => BASE_NOW - item.createdAt);

  it.each(ZONES.flatMap((zoneName) => NOWS.map(([label, hour, minute]) => [zoneName, label, hour, minute] as const)))("in %s at %s: valid, with the same ages as at noon", (zoneName, _label, hour, minute) => {
    process.env["TZ"] = zoneName;
    expect(new Date(2026, 10, 25).getTimezoneOffset()).toBe(zoneName === "UTC" ? 0 : -60);
    // The local wall-clock time of the zone, on a day without a clock change.
    const now = new Date(2026, 10, 25, hour, minute, 0).getTime();
    const items = sampleItems(now);
    expect(items.map((item) => now - item.createdAt)).toEqual(BASE_AGES);
    for (const item of items) {
      const parsed = parseItemRecord(item);
      expect(parsed.ok, `${item.id}: ${JSON.stringify(parsed.ok ? [] : parsed.error.issues)}`).toBe(true);
      expect(item.createdAt).toBeLessThan(now);
    }
    // The finished item's first step waited for approval, and said so.
    const waited = items.flatMap((item) => item.steps.map((step) => step["waitedMs"])).filter((ms): ms is number => typeof ms === "number");
    expect(waited.length).toBeGreaterThan(0);
    for (const ms of waited) expect(ms).toBeGreaterThan(0);
  });

  it("seed what the agents said, valid, in every size: points, a must-read plan and write-up, one line, first lines", () => {
    type Said = Record<string, unknown>;
    const saids = [...sampleItems(BASE_NOW).filter((item) => item.id !== ITEM_IDS.wholeItem), ...sampleHistory(BASE_NOW, 5)].flatMap((item): Said[] => {
      const parsed = parseItemRecord(item);
      expect(parsed.ok, `${item.id}: ${JSON.stringify(parsed.ok ? [] : parsed.error.issues)}`).toBe(true);
      const steps = item.steps as unknown as { attempts?: { said?: Said }[] }[];
      const found: Said[] = [];
      for (const step of steps) for (const attempt of step.attempts ?? []) if (attempt.said !== undefined) found.push(attempt.said);
      return found;
    });
    expect(saids.map((said) => said["headline"])).toHaveLength(12);
    // The plan and the plan it replaced, the plan without lines, the write-up and the two Ask answers.
    expect(saids.filter((said) => said["readMinutes"] !== undefined)).toHaveLength(6);
    // Two plans with their choices, reach and risks, and two plans whose agent left them out.
    expect(saids.filter((said) => said["plan"] !== undefined)).toHaveLength(4);
    expect(saids.filter((said) => said["source"] === "first_lines")).toHaveLength(1);
    expect(saids.filter((said) => said["source"] === "headline" && said["plan"] === undefined && said["review"] === undefined && (said["points"] as unknown[]).length === 0 && said["readMinutes"] === undefined)).toHaveLength(1);
    // A review that asked for changes with two must-fix lines; an investigation with evidence and a next step; an answer with evidence and no next step.
    expect(saids.filter((said) => (said["review"] as { mustFix: unknown[] } | undefined)?.mustFix.length === 2)).toHaveLength(1);
    const found = saids.flatMap((said) => (said["findings"] === undefined ? [] : [said["findings"] as { evidence: unknown[]; next?: string }]));
    expect(found.map((findings) => [findings.evidence.length, findings.next !== undefined]).sort()).toEqual([[2, false], [3, true], [4, true]]);
    expect(saids.filter((said) => (said["points"] as unknown[]).length === 3)).toHaveLength(1);
  });

  it("seed a change and the risk the engine's rules give it: low, high on dependencies, on flags and on a note not kept, not rated for binary files", () => {
    const rated = [...sampleItems(BASE_NOW).filter((item) => item.id !== ITEM_IDS.wholeItem), ...sampleChangedItems(BASE_NOW)].filter((item) => item["risk"] !== undefined);
    expect(rated.map((item) => (item["risk"] as { level: string }).level).sort()).toEqual(["high", "high", "high", "low", "low", "low", "not_rated"]);
    for (const item of rated) {
      const parsed = parseItemRecord(item);
      expect(parsed.ok, `${item.id}: ${JSON.stringify(parsed.ok ? [] : parsed.error.issues)}`).toBe(true);
      // The facts the engine would have stored: every check of the item passed, a second agent reviewed it when a reviewer step passed, and the notes' answers.
      const checks = item.steps.flatMap((step) => ((step.attempts ?? []) as unknown as { checks: { passed: boolean }[] }[]).flatMap((attempt) => attempt.checks));
      const reviewed = item.steps.some((step) => step["doneWhen"] === "reviewer approves" && step.state === "passed");
      const notes = (item["notes"] ?? []) as NonNullable<ItemRecord["notes"]>;
      // A note that was left out went to no agent, so nobody is asked for its line.
      const answers = notes.filter((note) => note.leftOut !== true).map((note) => (note.answers.find((slot) => slot.by === "reviewer") ?? note.answers[0])?.answer);
      const facts = {
        change: item["change"] as ChangeSummary,
        checked: checks.length > 0 && checks.every((check) => check.passed),
        lastVerdict: reviewed ? ("approve" as const) : undefined,
        secondReview: reviewed,
        lastAttempt: false,
        ...(notes.length > 0 && {
          notes: {
            notKept: notes.some((note) => note.answers.some((slot) => slot.answer?.kept === false)),
            unchecked: answers.some((answer) => answer?.place === undefined || answer.place === "not_found"),
          },
        }),
      };
      expect(risk(facts), item.id).toEqual(item["risk"]);
    }
  });

  it("seed two items with a note of yours: both agents say kept at places found (low), and a Builder that says not kept (high)", () => {
    const [kept, notKept] = [ITEM_IDS.noteKept, ITEM_IDS.noteNotKept].map((id) => {
      const parsed = parseItemRecord(sampleChangedItems(BASE_NOW).find((item) => item.id === id));
      expect(parsed.ok, JSON.stringify(parsed.ok ? [] : parsed.error.issues)).toBe(true);
      return parsed.ok ? parsed.value : undefined;
    });
    expect(kept?.risk).toEqual({ level: "low", reasons: ["small_checked_reviewed"] });
    expect(kept?.notes?.[0]?.answers.map((slot) => [slot.by, slot.answer?.kept, slot.answer?.place])).toEqual([["author", true, "in_change"], ["reviewer", true, "outside_change"]]);
    expect(notKept?.risk).toEqual({ level: "high", reasons: ["note_not_kept"] });
    expect(notKept?.notes?.[0]?.answers.map((slot) => [slot.by, slot.answer?.kept])).toEqual([["author", false], ["reviewer", true]]);
  });

  it("seed an item that ran Build three times and Review twice, valid, with each attempt's reason, SINCE line and change", () => {
    const whole = sampleItems(BASE_NOW).find((item) => item.id === ITEM_IDS.wholeItem)!;
    const parsed = parseItemRecord(whole);
    expect(parsed.ok, JSON.stringify(parsed.ok ? [] : parsed.error.issues)).toBe(true);
    if (!parsed.ok) return;
    const [plan, build, checks, review] = parsed.value.steps;
    expect(build!.attempts!.map((attempt) => [attempt.why, attempt.said?.since !== undefined, attempt.delta?.files])).toEqual([
      ["first", false, 9],
      ["checks_failed", true, 1],
      ["changes_requested", true, 2],
    ]);
    expect(plan!.attempts).toHaveLength(1);
    expect(checks!.attempts!.map((attempt) => attempt.result)).toEqual(["failed", "passed", "passed"]);
    expect(review!.attempts!.map((attempt) => attempt.result)).toEqual(["failed", "passed"]);
    // The attempts keep the order they ran in, not the order of the steps: the second review ran before the third build.
    const started = (step: typeof build, n: number) => step!.attempts![n]!.startedAt!;
    expect(started(build, 1)).toBeLessThan(started(review, 0));
    expect(started(review, 0)).toBeLessThan(started(build, 2));
  });

  it("seed a transcript size on the ended attempts of an agent, and none on check runs or running attempts", () => {
    const parsed = parseItemRecord(sampleItems(BASE_NOW).find((item) => item.id === ITEM_IDS.wholeItem)!);
    if (!parsed.ok) throw new Error("the whole-item sample is not valid");
    const [plan, build, checks] = parsed.value.steps;
    for (const attempt of [...plan!.attempts!, ...build!.attempts!]) {
      expect(attempt.transcriptSaved).toBe(true);
      expect(attempt.transcriptBytes).toBe(Math.round(((attempt.durationMs ?? 0) / 1000) * 90));
      expect(attempt.transcriptBytes).toBeGreaterThan(0);
    }
    for (const attempt of checks!.attempts!) expect(attempt).toMatchObject({ transcriptSaved: false });
    // Every ended attempt of every sample item says whether it saved a transcript; a running one has no end to say it.
    for (const item of sampleItems(BASE_NOW)) {
      const record = parseItemRecord(item);
      if (!record.ok) throw new Error(`${item.id} is not valid`);
      for (const attempt of record.value.steps.flatMap((step) => step.attempts ?? [])) {
        if (attempt.result !== undefined && attempt.durationMs !== undefined) expect(attempt.transcriptSaved, `${item.id} attempt ${attempt.attempt}`).toBeDefined();
        else expect(attempt.transcriptBytes).toBeUndefined();
      }
    }
  });

  it("seed nine changed files for the whole-item sample, as many as its card says", () => {
    const whole = sampleItems(BASE_NOW).find((item) => item.id === ITEM_IDS.wholeItem)!;
    expect(wholeItemDiff.files).toHaveLength(9);
    expect((whole["change"] as ChangeSummary).files).toBe(wholeItemDiff.files.length);
    expect((whole["change"] as ChangeSummary).added).toBe(wholeItemDiff.files.reduce((sum, file) => sum + file.added, 0));
    expect((whole["change"] as ChangeSummary).removed).toBe(wholeItemDiff.files.reduce((sum, file) => sum + file.removed, 0));
  });

  it("seed every flag on a card with paths that are in that item's diff, and in the item's own flag files", () => {
    const diffs: Record<string, { files: { path: string }[] }> = {
      [ITEM_IDS.quickChange]: sampleDiff,
      [ITEM_IDS.dependencyUpgrade]: dependencyDiff,
      [ITEM_IDS.wholeItem]: wholeItemDiff,
    };
    for (const [itemId, diff] of Object.entries(diffs)) {
      const item = [...sampleItems(BASE_NOW), ...sampleChangedItems(BASE_NOW)].find((candidate) => candidate.id === itemId)!;
      const flags = (item["change"] as ChangeSummary).flags ?? [];
      expect(flags.length, itemId).toBeGreaterThan(0);
      const paths = diff.files.map((file) => file.path);
      for (const flag of flags) {
        expect(Object.keys(sampleFlagFiles[itemId]?.[flag.kind] ?? {}).sort(), `${itemId} ${flag.kind}`).toEqual([...flag.paths].sort());
        for (const path of flag.paths) expect(paths, `${itemId} ${flag.kind}`).toContain(path);
      }
    }
  });

  it("keep their order and their offsets", () => {
    const now = new Date(2026, 10, 25, 0, 5, 0).getTime();
    expect(ago(now, 6)).toBeGreaterThan(ago(now, 41));
    expect(ago(now, 41)).toBeGreaterThan(ago(now, 180));
    expect(BASE_AGES).toContain(180 * MINUTE);
    expect(BASE_AGES).toContain(2 * MINUTE);
  });
});

describe("the sample's repo MCP servers", () => {
  it("has one repo that defines two servers, and none for the others", () => {
    expect(sampleRepoMcp("orders-api")).toEqual({ files: [".mcp.json"], servers: { sql: "sample", logs: "sample" } });
    expect(sampleRepoMcp("checkout-web")).toEqual({ files: [], servers: {} });
  });

  it("has one done item of that repo whose step started neither, and no other item that left a server out", () => {
    const parsed = sampleItems(Date.UTC(2026, 10, 25, 12, 0, 0)).map((item) => parseItemRecord(item));
    const left = parsed.flatMap((entry) => (entry.ok && entry.value.steps.some((step) => step.attempts?.some((attempt) => attempt.repoServersSkipped !== undefined)) ? [entry.value] : []));
    expect(left.map((item) => item.id)).toEqual([ITEM_IDS.finished]);
    expect(left[0]?.repoIds).toEqual(["orders-api"]);
    expect(left[0]?.steps[0]?.attempts?.[0]?.repoServersSkipped).toEqual([
      { name: "sql", reason: "off" },
      { name: "logs", reason: "off" },
    ]);
  });
});
