import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { manualClock } from "../clock/index.js";
import { RawOutputFile } from "./raw-file.js";

let dir: string;
let path: string;
let fd: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-raw-file-"));
  path = join(dir, "out.log");
  fd = openSync(path, "w");
});
afterEach(() => {
  try {
    closeSync(fd);
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true });
});

const text = () => readFileSync(path, "utf8");

describe("RawOutputFile", () => {
  it("writes output under the cap as it arrives, with no mark", () => {
    const clock = manualClock();
    const file = new RawOutputFile(fd, clock, 10, 10);
    file.write(Buffer.from("abcde"));
    file.write(Buffer.from("fghij"));
    expect(text()).toBe("abcdefghij");
    file.flush();
    expect(text()).toBe("abcdefghij");
    expect(file.cut).toBe(false);
  });

  it("keeps the start and the end of output over the cap and marks the cut", () => {
    const file = new RawOutputFile(fd, manualClock(), 4, 8);
    for (const part of ["0123", "4567", "89ab", "cdef", "ghij", "klmn"]) file.write(Buffer.from(part));
    file.flush();
    expect(file.cut).toBe(true);
    expect(text()).toBe("0123\n[... 12 bytes of output cut by Tokama ...]\nghijklmn");
  });

  it("splits a chunk at the end of the head and drops only whole old chunks", () => {
    const file = new RawOutputFile(fd, manualClock(), 3, 4);
    file.write(Buffer.from("abcdefgh"));
    file.write(Buffer.from("ij"));
    file.flush();
    expect(text()).toBe("abcdefghij");
    expect(file.cut).toBe(false);
    file.write(Buffer.from("klmn"));
    file.flush();
    expect(file.cut).toBe(true);
    expect(text()).toBe("abc\n[... 7 bytes of output cut by Tokama ...]\nklmn");
  });

  it("writes the tail to the file while output continues, at most once a second", () => {
    const clock = manualClock();
    const file = new RawOutputFile(fd, clock, 2, 4);
    file.write(Buffer.from("abcd"));
    expect(text()).toBe("ab");
    clock.advance(999);
    expect(text()).toBe("ab");
    clock.advance(1);
    expect(text()).toBe("abcd");
    file.write(Buffer.from("ef"));
    clock.advance(1_000);
    expect(text()).toBe("abcdef");
    expect(statSync(path).size).toBe(6);
  });

  it("handles a million small chunks quickly and keeps the real end", () => {
    const file = new RawOutputFile(fd, manualClock(), 1024, 64 * 1024);
    for (let i = 0; i < 1_000_000; i++) file.write(Buffer.from(String(i).padStart(7, "0") + "\n"));
    file.flush();
    expect(statSync(path).size).toBeLessThan(1024 + 64 * 1024 + 100);
    expect(text().endsWith("0999999\n")).toBe(true);
    expect(text().startsWith("0000000\n")).toBe(true);
  });

  it("reports a write error of the delayed tail write", () => {
    const clock = manualClock();
    const file = new RawOutputFile(fd, clock, 1, 2);
    const errors: unknown[] = [];
    file.onError = (error) => errors.push(error);
    file.write(Buffer.from("abc"));
    closeSync(fd);
    clock.advance(1_000);
    expect(errors).toHaveLength(1);
  });

  it("releases dropped chunks", () => {
    const file = new RawOutputFile(fd, manualClock(), 1, 8);
    for (let i = 0; i < 100; i++) file.write(Buffer.alloc(4, "a"));
    const tail = (file as unknown as { tail: Buffer[]; first: number }).tail;
    const first = (file as unknown as { first: number }).first;
    expect(first).toBeGreaterThan(90);
    expect(tail.slice(0, first).every((chunk) => chunk.length === 0)).toBe(true);
  });

  it("does not leave a timer after the final flush", () => {
    const clock = manualClock();
    const file = new RawOutputFile(fd, clock, 1, 2);
    const errors: unknown[] = [];
    file.onError = (error) => errors.push(error);
    file.write(Buffer.from("abc"));
    file.flush();
    file.close();
    const before = text();
    clock.advance(5_000);
    expect(text()).toBe(before);
    expect(errors).toEqual([]);
  });
});
