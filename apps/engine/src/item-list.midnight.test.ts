import { type ItemRecord, localDate, parseItemRecord } from "@tokama/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boardCounts, listPage } from "./item-list.js";

// A zone with a daylight-saving change on 2026-03-29 (the clock jumps from 02:00 to 03:00) and on
// 2026-10-25 (it goes back from 03:00 to 02:00): the days below are local days of this zone.
const ZONE = "Europe/Berlin";
let savedZone: string | undefined;
beforeAll(() => {
  savedZone = process.env["TZ"];
  process.env["TZ"] = ZONE;
});
afterAll(() => {
  if (savedZone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = savedZone;
});

const at = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();
const id = (n: number) => `item_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function item(n: number, state: "done" | "failed" | "stopped", createdAt: number, endedAt: number | undefined): ItemRecord {
  const parsed = parseItemRecord({
    schemaVersion: 1,
    id: id(n),
    kind: "task",
    workflowId: "builtin/quick-fix",
    title: `Item ${n}`,
    text: "",
    repoIds: ["orders-api"],
    privacy: "local_only",
    state,
    createdAt,
    steps: [{ name: "Build", stage: "working", state: "passed", agentId: "builder", data: "none" }],
    ...(endedAt !== undefined && { outcome: { kind: state, at: endedAt } }),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return parsed.value;
}

const numbers = (ids: readonly string[]) => ids.map((value) => Number(value.slice(-12)));

describe("the work list across midnight", () => {
  it("lists a run that started on one day and ended on the next under the day it ended", () => {
    // 23:54 on 28 Mar to 00:06 on 29 Mar, the night the clock jumps forward.
    const items = [item(1, "done", at(3, 28, 23, 54), at(3, 29, 0, 6)), item(2, "done", at(3, 28, 9), at(3, 28, 10)), item(3, "failed", at(3, 28, 23, 54), at(3, 29, 0, 6))];
    expect(numbers(listPage(items, { group: "done", since: "2026-03-29", limit: 10 }).ids)).toEqual([1]);
    expect(numbers(listPage(items, { group: "failed", since: "2026-03-29", limit: 10 }).ids)).toEqual([3]);
    expect(numbers(listPage(items, { group: "done", since: "2026-03-28", limit: 10 }).ids)).toEqual([1, 2]);
    // The day after the run ended, it is out of range.
    expect(listPage(items, { group: "done", since: "2026-03-30", limit: 10 }).total).toBe(0);
  });

  it("handles a run that ends after the clock went back, on a day of 25 hours", () => {
    const items = [
      // 23:54 on 24 Oct to 00:06 on 25 Oct.
      item(1, "done", at(10, 24, 23, 54), at(10, 25, 0, 6)),
      // 01:50 on 25 Oct to the second 02:10 of that night, which comes one hour after the first.
      item(2, "done", at(10, 25, 1, 50), at(10, 25, 2, 10) + 3_600_000),
      // Ended on the 24th.
      item(3, "done", at(10, 24, 8), at(10, 24, 9)),
    ];
    expect(numbers(listPage(items, { group: "done", since: "2026-10-25", limit: 10 }).ids)).toEqual([2, 1]);
    expect(localDate(at(10, 25, 2, 10) + 3_600_000)).toBe("2026-10-25");
  });

  it("sorts by end time and counts each day header by the end day", () => {
    const items = [item(1, "done", at(3, 28, 23, 54), at(3, 29, 0, 6)), item(2, "done", at(3, 28, 9), at(3, 28, 10)), item(3, "done", at(3, 28, 23), at(3, 29, 1))];
    const first = listPage(items, { group: "done", since: "2026-03-28", limit: 2 });
    expect(numbers(first.ids)).toEqual([3, 1]);
    expect(first.days).toEqual([{ day: "2026-03-29", count: 2 }]);
    const second = listPage(items, { group: "done", since: "2026-03-28", limit: 2, before: first.nextCursor! });
    expect(numbers(second.ids)).toEqual([2]);
    expect(second.days).toEqual([{ day: "2026-03-28", count: 1 }]);
  });

  it("falls back to the start day when no end time was recorded", () => {
    const items = [item(1, "done", at(3, 28, 23, 54), undefined), item(2, "stopped", at(3, 28, 23, 54), undefined)];
    expect(listPage(items, { group: "done", since: "2026-03-29", limit: 10 }).total).toBe(0);
    expect(listPage(items, { group: "done", since: "2026-03-28", limit: 10 }).total).toBe(1);
    expect(listPage(items, { group: "stopped", since: "2026-03-28", limit: 10 }).total).toBe(1);
  });

  it("counts a run on the day it ended", () => {
    const items = [item(1, "done", at(3, 28, 23, 54), at(3, 29, 0, 6)), item(2, "failed", at(3, 28, 23, 54), at(3, 29, 0, 6)), item(3, "done", at(3, 28, 9), at(3, 28, 10))];
    const rows = boardCounts(items, "2026-03-01");
    expect(rows.map(({ day, done, failed }) => ({ day, done, failed }))).toEqual([
      { day: "2026-03-29", done: 1, failed: 1 },
      { day: "2026-03-28", done: 1, failed: 0 },
    ]);
    // An item that ended before the first day joins the null-day rows, whenever it started.
    expect(boardCounts([item(1, "done", at(2, 28, 23, 54), at(3, 1, 0, 6))], "2026-03-02").map((row) => row.day)).toEqual([null]);
    expect(boardCounts([item(1, "done", at(2, 28, 23, 54), at(3, 1, 0, 6))], "2026-03-01").map((row) => row.day)).toEqual(["2026-03-01"]);
  });
});
