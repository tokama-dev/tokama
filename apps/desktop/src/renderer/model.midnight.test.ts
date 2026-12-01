import type { ItemRecord } from "@tokama/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_FILTER, filterCounts, groupItems, inRange, listDay, listEntries, matches, summaryOf, timeOf } from "./model.js";
import { board, itemList } from "./testing/bridge.js";
import { ITEMS } from "./testing/sample.js";

// A zone with DST (Berlin: clocks forward at 02:00 on 29 Mar 2026 and back at 03:00 on 25 Oct
// 2026), so the days mean the same on a UTC runner.
let zone: string | undefined;
beforeAll(() => {
  zone = process.env["TZ"];
  process.env["TZ"] = "Europe/Berlin";
});
afterAll(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
});

const local = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();

/** A done item that started at `start` and ended at `end`, or has no end time. */
const run = (start: number, end: number | undefined): ItemRecord => ({ ...ITEMS.done, createdAt: start, outcome: { kind: "done", ...(end !== undefined && { at: end }) } }) as ItemRecord;

describe("a run that finishes after midnight", () => {
  // Started 23:54 on 28 Mar, ended 00:06 on 29 Mar: the night the clock goes forward. Built
  // after the zone is set above: the file's own beforeAll runs before this one.
  let crossing: ItemRecord;
  let now: number;
  beforeAll(() => {
    crossing = run(local(3, 28, 23, 54), local(3, 29, 0, 6));
    now = local(3, 29, 9);
  });

  it("is in today's range and under Done once it has ended", () => {
    expect(inRange(crossing, "today", now)).toBe(true);
    expect(matches(crossing, "done", "today", now)).toBe(true);
  });

  it("is out of today's range the day after it ended, and in the 7-day range", () => {
    expect(inRange(crossing, "today", local(3, 30, 9))).toBe(false);
    expect(inRange(crossing, "7d", local(3, 30, 9))).toBe(true);
  });

  it("counts as done today in the header and the Done count", () => {
    const { counts } = board([crossing]);
    expect(counts.map((row) => row.day)).toEqual(["2026-03-29"]);
    expect(summaryOf([], counts, now)).toBe("0 live · 1 done today");
    expect(filterCounts([], counts, DEFAULT_FILTER, now).done).toBe(1);
  });

  it("is listed for the day it ended in the engine's list answer", () => {
    const all = [crossing];
    expect(itemList(all, { group: "done", since: "2026-03-29", limit: 10 }).total).toBe(1);
    expect(itemList(all, { group: "done", since: "2026-03-30", limit: 10 }).total).toBe(0);
  });

  it("goes under the day header of the day it ended, and a live item keeps its start day", () => {
    const earlier = run(local(3, 28, 9), local(3, 28, 10));
    const live = { ...ITEMS.working, createdAt: local(3, 28, 23, 54) } as ItemRecord;
    const listed = listEntries([crossing, earlier], new Map([["2026-03-29", 1], ["2026-03-28", 1]]), now);
    expect(listed.filter((entry) => entry.kind === "day").map((entry) => (entry.kind === "day" ? [entry.label, entry.count] : []))).toEqual([["Today", 1], ["Yesterday", 1]]);
    expect(listDay(live)).toBe("2026-03-28");
    expect(groupItems([earlier, crossing], { status: "done", range: "7d" }, now)[0]?.items.map((item) => item.createdAt)).toEqual([crossing.createdAt, earlier.createdAt]);
  });

  it("shows the end time on its row under Today and a date the day after; with no end time the start date", () => {
    expect(timeOf(crossing, now)).toEqual({ text: "00:06", title: "ended 00:06" });
    expect(timeOf(run(local(3, 28, 23, 54), undefined), now).text).toBe("28 Mar");
    // Next day it shows a date.
    expect(timeOf(crossing, local(3, 30, 9)).text).toBe("29 Mar");
  });

  it("works on the day the clock goes back, which has 25 hours", () => {
    const longDay = run(local(10, 24, 23, 54), local(10, 25, 0, 6));
    expect(inRange(longDay, "today", local(10, 25, 23, 30))).toBe(true);
    expect(inRange(longDay, "today", local(10, 26, 0, 10))).toBe(false);
    expect(board([longDay]).counts.map((row) => row.day)).toEqual(["2026-10-25"]);
  });

  it("falls back to the start day for a run with no end time", () => {
    const old = run(local(3, 28, 23, 54), undefined);
    expect(inRange(old, "today", now)).toBe(false);
    expect(board([old]).counts.map((row) => row.day)).toEqual(["2026-03-28"]);
  });
});
