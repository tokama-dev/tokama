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

  it("does not leave a timer after the final flush", () => {
    const clock = manualClock();
    const file = new RawOutputFile(fd, clock, 1, 2);
    file.write(Buffer.from("abc"));
    file.flush();
    file.close();
    const before = text();
    clock.advance(5_000);
    expect(text()).toBe(before);
  });
});
