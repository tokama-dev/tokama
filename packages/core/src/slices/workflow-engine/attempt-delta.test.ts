import { describe, expect, it } from "vitest";
import type { DiffEntry } from "../../kernel/git/index.js";
import { DIFF_LIMITS, AttemptDeltaSchema } from "../../kernel/schemas/index.js";
import { deltaOf } from "./attempt-delta.js";

const text = (path: string, added: number, removed: number): DiffEntry => ({ status: "M", path, added, removed });
const binary = (path: string): DiffEntry => ({ status: "M", path, added: null, removed: null });

describe("deltaOf", () => {
  it("adds up the files and lines of the entries", () => {
    expect(deltaOf([text("a.ts", 5, 2), text("b.ts", 2, 1)])).toEqual({ files: 2, added: 7, removed: 3 });
  });

  it("no entry is 0 files and 0 lines: nothing changed since the attempt before", () => {
    expect(deltaOf([])).toEqual({ files: 0, added: 0, removed: 0 });
  });

  it("binary files only has no line counts and says so, never 0 lines", () => {
    const delta = deltaOf([binary("logo.png"), binary("hero.png")]);
    expect(delta).toEqual({ files: 2, unreadable: "binary_only" });
    expect(AttemptDeltaSchema.safeParse(delta).success).toBe(true);
  });

  it("binary files among text files count as files and add no lines", () => {
    expect(deltaOf([text("a.ts", 3, 0), binary("logo.png")])).toEqual({ files: 2, added: 3, removed: 0 });
  });

  it("more files than Tokama shows has no line counts and says so", () => {
    const many = Array.from({ length: DIFF_LIMITS.files + 1 }, (_, index) => text(`f${index}.ts`, 1, 1));
    expect(deltaOf(many)).toEqual({ files: DIFF_LIMITS.files + 1, unreadable: "too_large" });
  });
});
