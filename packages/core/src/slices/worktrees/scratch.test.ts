import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ItemId } from "../../kernel/schemas/index.js";
import { createScratchFolder, removeScratchFolder, scratchExists, scratchPath, scratchRootOf } from "./scratch.js";

const ID = "item_01a25133-16b2-7296-9bfa-d14513cfcc93" as ItemId;

let base: string;
let root: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "tokama-scratch-")));
  root = join(base, ".tokama-scratch");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("scratchRootOf", () => {
  it("is the home folder with -scratch added, beside it, not inside it", () => {
    expect(scratchRootOf("/home/northwind-dev/.tokama")).toBe("/home/northwind-dev/.tokama-scratch");
    expect(scratchRootOf("/home/northwind-dev/.tokama/")).toBe("/home/northwind-dev/.tokama-scratch");
    expect(scratchRootOf("/home/northwind-dev/.tokama").startsWith("/home/northwind-dev/.tokama/")).toBe(false);
  });
});

describe("a scratch folder", () => {
  it("is made once with mode 0700, and a second start reuses it with what it holds", async () => {
    const made = await createScratchFolder(root, ID);
    expect(made).toEqual({ ok: true, value: scratchPath(root, ID) });
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    expect(lstatSync(scratchPath(root, ID)).mode & 0o777).toBe(0o700);
    writeFileSync(join(scratchPath(root, ID), "notes.md"), "kept\n");
    expect((await createScratchFolder(root, ID)).ok).toBe(true);
    expect(existsSync(join(scratchPath(root, ID), "notes.md"))).toBe(true);
    expect(await scratchExists(root, ID)).toBe(true);
  });

  it("is made 0700 again when something loosened it", async () => {
    await createScratchFolder(root, ID);
    const { chmodSync } = await import("node:fs");
    chmodSync(scratchPath(root, ID), 0o755);
    await createScratchFolder(root, ID);
    expect(lstatSync(scratchPath(root, ID)).mode & 0o777).toBe(0o700);
  });

  it("is removed with everything in it, and removing it twice is no error", async () => {
    await createScratchFolder(root, ID);
    mkdirSync(join(scratchPath(root, ID), "deep"));
    writeFileSync(join(scratchPath(root, ID), "deep", "x.txt"), "x");
    expect(await removeScratchFolder(root, ID)).toEqual({ ok: true, value: null });
    expect(existsSync(scratchPath(root, ID))).toBe(false);
    expect(await removeScratchFolder(root, ID)).toEqual({ ok: true, value: null });
    expect(await scratchExists(root, ID)).toBe(false);
  });

  it("is refused when a link stands in its place, and the link's target is not touched", async () => {
    const outside = join(base, "elsewhere");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    mkdirSync(root, { mode: 0o700 });
    symlinkSync(outside, scratchPath(root, ID));
    expect(await createScratchFolder(root, ID)).toMatchObject({ ok: false, error: { reason: "link" } });
    expect(await removeScratchFolder(root, ID)).toMatchObject({ ok: false, error: { reason: "link" } });
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("removes nothing when the root is a link", async () => {
    const outside = join(base, "elsewhere");
    mkdirSync(join(outside, ID), { recursive: true });
    writeFileSync(join(outside, ID, "keep.txt"), "keep");
    symlinkSync(outside, root);
    expect(await removeScratchFolder(root, ID)).toMatchObject({ ok: false, error: { reason: "link" } });
    expect(existsSync(join(outside, ID, "keep.txt"))).toBe(true);
  });

  it("is refused when a file stands in its place", async () => {
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(scratchPath(root, ID), "not a folder");
    expect(await createScratchFolder(root, ID)).toMatchObject({ ok: false, error: { reason: "not_a_folder" } });
    expect(await removeScratchFolder(root, ID)).toMatchObject({ ok: false });
  });

  it("is refused when the root is a link", async () => {
    const outside = join(base, "elsewhere");
    mkdirSync(outside);
    symlinkSync(outside, root);
    expect((await createScratchFolder(root, ID)).ok).toBe(false);
    expect(existsSync(join(outside, ID))).toBe(false);
  });

  it("takes only an item id, so no path can point out of the root", () => {
    expect(() => scratchPath(root, "../escape" as ItemId)).toThrow();
  });
});
