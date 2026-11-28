import { describe, expect, it } from "vitest";
import { createAsyncQueue } from "./index.js";

describe("createAsyncQueue", () => {
  it("yields the items pushed before and after the read starts, in order, and ends after close", async () => {
    const queue = createAsyncQueue<number>();
    queue.push(1);
    queue.push(2);
    const read: number[] = [];
    const done = (async () => {
      for await (const item of queue) read.push(item);
    })();
    await new Promise((resolve) => setImmediate(resolve));
    queue.push(3);
    await new Promise((resolve) => setImmediate(resolve));
    expect(read).toEqual([1, 2, 3]);
    queue.push(4);
    queue.close();
    await done;
    expect(read).toEqual([1, 2, 3, 4]);
  });

  it("ends at once when it is closed empty", async () => {
    const queue = createAsyncQueue<string>();
    queue.close();
    const read: string[] = [];
    for await (const item of queue) read.push(item);
    expect(read).toEqual([]);
  });
});
