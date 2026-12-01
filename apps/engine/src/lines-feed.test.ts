import { type ItemId, manualClock } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { type LinesNotice, LinesFeed } from "./lines-feed.js";

const ITEM = "item_01JDZ0000000000000000000AA" as ItemId;
const notice = (last: number, attempt = 1): LinesNotice => ({ itemId: ITEM, stepIndex: 0, attempt, last });

function feed() {
  const clock = manualClock(10_000);
  const sent: LinesNotice[] = [];
  return { clock, sent, feed: new LinesFeed(clock, (entry) => sent.push(entry)) };
}

describe("lines feed", () => {
  it("sends the first line at once and at most one notice every 250 ms after it, with the latest line number", () => {
    const { clock, sent, feed: lines } = feed();
    lines.saved(notice(1));
    expect(sent.map((s) => s.last)).toEqual([1]);
    clock.advance(100);
    lines.saved(notice(2));
    clock.advance(100);
    lines.saved(notice(3));
    expect(sent).toHaveLength(1);
    clock.advance(49);
    expect(sent).toHaveLength(1);
    clock.advance(1);
    expect(sent.map((s) => s.last)).toEqual([1, 3]);
    // A line long after the last notice goes out at once again.
    clock.advance(5_000);
    lines.saved(notice(4));
    expect(sent.map((s) => s.last)).toEqual([1, 3, 4]);
  });

  it("counts each attempt on its own", () => {
    const { sent, feed: lines } = feed();
    lines.saved(notice(1, 1));
    lines.saved(notice(1, 2));
    expect(sent.map((s) => s.attempt)).toEqual([1, 2]);
  });

  it("sends nothing after close, and drops a notice that waits", () => {
    const { clock, sent, feed: lines } = feed();
    lines.saved(notice(1));
    lines.saved(notice(2));
    lines.close();
    clock.advance(1_000);
    lines.saved(notice(3));
    expect(sent.map((s) => s.last)).toEqual([1]);
  });
});
