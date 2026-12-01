import type { Flag, FlagKind } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { flagCount, flagLabel, flagNamed, flagsView, FLAGS_SHOWN, moreFlags, raisesRisk, raisingText, scanNotes } from "./flag-words.js";

/** Every kind, in the engine's order; the record makes a new kind fail typecheck here until it is listed. */
const ALL: Record<FlagKind, true> = {
  checks_off: true,
  tests_deleted: true,
  new_packages: true,
  ci: true,
  tests_skipped: true,
  deps_manifest_only: true,
  deps_lockfile_only: true,
  deps: true,
  tests_edited: true,
  snapshots: true,
  test_config: true,
  tokama_files: true,
  git_attributes: true,
  migrations: true,
  infrastructure: true,
  secrets: true,
  sign_in: true,
  outside_plan: true,
};
const KINDS = Object.keys(ALL) as FlagKind[];

const flag = (kind: FlagKind, count = 1, paths: string[] = ["a.ts"], more = 0, names?: string[]): Flag => ({ kind, count, paths, more, ...(names !== undefined && { names }) });

describe("the words of a flag", () => {
  it("gives every kind a label and a count in its own unit", () => {
    for (const kind of KINDS) {
      expect(flagLabel(kind)).not.toBe("");
      expect(flagCount(flag(kind, 2))).toMatch(/^2 (lines|files|packages)$/);
    }
    expect(flagCount(flag("checks_off", 2))).toBe("2 lines");
    expect(flagCount(flag("tests_edited", 1))).toBe("1 file");
    expect(flagCount(flag("new_packages", 1))).toBe("1 package");
  });

  it("marks only the six flags the engine rates as raising the risk", () => {
    expect(KINDS.filter(raisesRisk).sort()).toEqual(["checks_off", "ci", "git_attributes", "new_packages", "tests_deleted", "tests_skipped"]);
    expect(flagLabel("git_attributes")).toBe("Git attributes changed");
  });

  it("names three paths and counts the rest, files past the carried ones included", () => {
    expect(flagNamed(flag("deps", 2, ["package.json", "pnpm-lock.yaml"]))).toEqual({ items: ["package.json", "pnpm-lock.yaml"], more: 0 });
    expect(flagNamed(flag("tests_edited", 25, ["1", "2", "3", "4", "5"], 20))).toEqual({ items: ["1", "2", "3"], more: 22 });
  });

  it("names new packages by name and version", () => {
    expect(flagNamed(flag("new_packages", 5, ["package.json"], 0, ["a 1.0.0", "b 2.0.0", "c 3.0.0", "d 4.0.0", "e 5.0.0"]))).toEqual({ items: ["a 1.0.0", "b 2.0.0", "c 3.0.0"], more: 2 });
    // A manifest that named no package still shows the file.
    expect(flagNamed(flag("new_packages", 1, ["package.json"]))).toEqual({ items: ["package.json"], more: 0 });
  });
});

describe("a list of flags", () => {
  it("is undefined when the change has no flags recorded, and empty when it has none", () => {
    expect(flagsView(undefined)).toBeUndefined();
    expect(flagsView({ files: 2 })).toBeUndefined();
    expect(flagsView({ files: 2, flags: [] })).toEqual({ all: [], shown: [], more: 0, raising: 0, total: 0, notes: [] });
  });

  it("puts the flags that raise the risk first and keeps six", () => {
    const all = ["tests_edited", "snapshots", "ci", "outside_plan", "checks_off", "migrations", "secrets", "new_packages"].map((kind) => flag(kind as FlagKind));
    const view = flagsView({ files: 9, flags: all })!;
    expect(view.shown.map((shown) => shown.kind)).toEqual(["ci", "checks_off", "new_packages", "tests_edited", "snapshots", "outside_plan"]);
    expect(view).toMatchObject({ more: 8 - FLAGS_SHOWN, raising: 3, total: 8 });
    expect(flagsView({ files: 9, flags: all }, 3)!.shown).toHaveLength(3);
    expect(moreFlags(1)).toBe("1 more flag");
    expect(moreFlags(3)).toBe("3 more flags");
  });

  it("says what was not scanned, so an empty list never reads as all clear", () => {
    expect(scanNotes({})).toEqual([]);
    expect(scanNotes({ linesScanned: true, packagesScanned: true })).toEqual([]);
    expect(scanNotes({ linesScanned: false })).toEqual(["Lines not all scanned: checks switched off and tests skipped may be missing. Flags about files are complete."]);
    expect(scanNotes({ packagesScanned: false })).toEqual(["Packages not all scanned: new packages may be missing."]);
    expect(flagsView({ files: 4, flags: [], linesScanned: false, packagesScanned: false })!.notes).toHaveLength(2);
  });

  it("never words a missing outside-plan flag as a fact about the plan", () => {
    const words = [flagLabel("outside_plan"), ...scanNotes({ linesScanned: false })].join(" ");
    expect(words).not.toMatch(/in the plan|all files/i);
  });
});

describe("the risk phrase", () => {
  it("lists the raising flags in words and leaves the others out", () => {
    expect(raisingText({ flags: [flag("checks_off", 2), flag("new_packages", 1), flag("tests_edited")] })).toBe("checks switched off and a new package");
    expect(raisingText({ flags: [flag("new_packages", 2), flag("ci"), flag("tests_deleted")] })).toBe("new packages, CI files changed, and tests deleted");
    expect(raisingText({ flags: [flag("git_attributes")] })).toBe("Git attributes changed");
    expect(raisingText({ flags: [flag("tests_skipped", 2)] })).toBe("tests skipped");
  });

  it("falls back to a plain phrase when no flag raises the risk", () => {
    expect(raisingText({ flags: [flag("tests_edited")] })).toBe("flagged changes");
    expect(raisingText(undefined)).toBe("flagged changes");
  });
});
