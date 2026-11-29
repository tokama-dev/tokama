import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openableCopyFolder, openReadCopy } from "./read-copy-folder.js";

const ITEM = "item_0b9f3c1e-6a2d-4f7b-9c1a-2e3d4f5a6b7c";

let root: string;
let copy: string;

beforeEach(() => {
  // realpath: on macOS the temp folder is behind the /var -> /private/var link.
  root = realpathSync(mkdtempSync(join(tmpdir(), "tk-copy-open-")));
  copy = join(root, "wt", "0000000a", "payments-api");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, ".git"), "gitdir: /elsewhere\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("openableCopyFolder", () => {
  it("allows a real folder named for the repo that holds a worktree entry", () => {
    expect(openableCopyFolder(copy, "payments-api")).toEqual({ ok: true, path: copy });
  });

  it("refuses a folder named for another repo, a link, a file, a relative or unclean path, and a folder without a worktree entry", () => {
    expect(openableCopyFolder(copy, "orders-api")).toMatchObject({ ok: false, message: expect.stringContaining("not the copy of that repo") });
    const link = join(root, "payments-api");
    symlinkSync(copy, link);
    expect(openableCopyFolder(link, "payments-api")).toMatchObject({ ok: false, message: expect.stringContaining("it is a link") });
    const file = join(root, "file", "payments-api");
    mkdirSync(join(root, "file"));
    writeFileSync(file, "x\n");
    expect(openableCopyFolder(file, "payments-api")).toMatchObject({ ok: false, message: expect.stringContaining("not a folder") });
    expect(openableCopyFolder("wt/0000000a/payments-api", "payments-api")).toMatchObject({ ok: false });
    expect(openableCopyFolder(`${copy}/../payments-api`, "payments-api")).toMatchObject({ ok: false });
    const bare = join(root, "bare", "payments-api");
    mkdirSync(bare, { recursive: true });
    expect(openableCopyFolder(bare, "payments-api")).toMatchObject({ ok: false, message: expect.stringContaining("not there") });
    expect(openableCopyFolder(join(root, "nothing", "payments-api"), "payments-api")).toMatchObject({ ok: false });
  });

  it("refuses a worktree entry that is a link", () => {
    const odd = join(root, "odd", "payments-api");
    mkdirSync(odd, { recursive: true });
    symlinkSync("/etc/passwd", join(odd, ".git"));
    expect(openableCopyFolder(odd, "payments-api")).toMatchObject({ ok: false, message: expect.stringContaining("not a read copy") });
  });
});

describe("openReadCopy", () => {
  const reply = (path: unknown) => vi.fn(async () => ({ ok: true as const, data: { path } }));

  it("asks the engine for the copy and opens the folder it names", async () => {
    const query = reply(copy);
    const openPath = vi.fn(async () => "");
    expect(await openReadCopy({ itemId: ITEM, repoId: "payments-api" }, { query: query as never, openPath })).toEqual({ ok: true });
    expect(query).toHaveBeenCalledWith({ type: "read_copy_path", itemId: ITEM, repoId: "payments-api" });
    expect(openPath).toHaveBeenCalledWith(copy);
  });

  it("opens nothing for a bad name, an engine refusal, a path that is no copy, or a failed open", async () => {
    const openPath = vi.fn(async () => "");
    expect(await openReadCopy({ itemId: "../etc", repoId: "payments-api" }, { query: reply(copy) as never, openPath })).toEqual({ ok: false, message: "No folder was named." });
    expect(await openReadCopy(undefined, { query: reply(copy) as never, openPath })).toEqual({ ok: false, message: "No folder was named." });
    const refused = vi.fn(async () => ({ ok: false as const, error: { code: "not_found", message: "Item keeps no read copy of payments-api." } }));
    expect(await openReadCopy({ itemId: ITEM, repoId: "payments-api" }, { query: refused as never, openPath })).toEqual({ ok: false, message: "Item keeps no read copy of payments-api." });
    expect(await openReadCopy({ itemId: ITEM, repoId: "payments-api" }, { query: reply(7) as never, openPath })).toMatchObject({ ok: false });
    // The engine names some other folder: the name check comes from the repo that was asked for.
    expect(await openReadCopy({ itemId: ITEM, repoId: "inventory-service" }, { query: reply(copy) as never, openPath })).toMatchObject({ ok: false });
    expect(openPath).not.toHaveBeenCalled();
    expect(await openReadCopy({ itemId: ITEM, repoId: "payments-api" }, { query: reply(copy) as never, openPath: async () => "no app" })).toEqual({ ok: false, message: "The folder did not open: no app" });
  });
});
