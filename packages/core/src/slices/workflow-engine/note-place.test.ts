import { describe, expect, it } from "vitest";
import type { Git } from "../../kernel/git/index.js";
import type { NoteAnswer } from "../../kernel/schemas/index.js";
import { parseWhere, placeNotes, resolveFile } from "./note-place.js";

describe("parseWhere", () => {
  it("reads a path with a line, a range, a #L line, or no line, in ticks or quotes", () => {
    expect(parseWhere("src/a.ts:42")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("`src/a.ts:42-60`")).toEqual({ path: "src/a.ts", line: 60 });
    expect(parseWhere("src/a.ts#L42")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere('"./src/a.ts"')).toEqual({ path: "src/a.ts" });
    expect(parseWhere("src/a.ts:3, src/b.ts:9")).toEqual({ path: "src/a.ts", line: 3 });
  });

  it("reads the forms compilers and agents write: a column, a sentence end, a trailing colon, :L42, square brackets", () => {
    expect(parseWhere("src/a.ts:42:7")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("src/a.ts:42.")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("src/a.ts:42:")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("src/a.ts:L42")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("[src/a.ts:42]")).toEqual({ path: "src/a.ts", line: 42 });
    expect(parseWhere("src/a.ts.")).toEqual({ path: "src/a.ts" });
  });

  it("names no place for an empty text, an absolute path or one that leaves the tree", () => {
    expect(parseWhere("")).toBeUndefined();
    expect(parseWhere("/etc/passwd:1")).toBeUndefined();
    expect(parseWhere("../outside.ts:1")).toBeUndefined();
  });
});

describe("resolveFile", () => {
  const files = ["src/orders/title.ts", "src/quotes/title.ts", "src/quotes/status.ts", "xsrc/quotes/status.ts"];
  it("takes the full path, or the one file that ends with it as whole folder names", () => {
    expect(resolveFile(files, "src/quotes/title.ts")).toBe("src/quotes/title.ts");
    expect(resolveFile(files, "quotes/status.ts")).toBeUndefined();
    expect(resolveFile(files, "orders/title.ts")).toBe("src/orders/title.ts");
  });

  it("finds no file when two end with the path, or none does", () => {
    expect(resolveFile(files, "title.ts")).toBeUndefined();
    expect(resolveFile(files, "missing.ts")).toBeUndefined();
  });
});

const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value });
const fakeGit = (blob = "one\ntwo\nthree\n"): Git =>
  ({
    lsTree: () => ok(["src/a.ts", "src/b.ts", "docs/readme.md", "lib/b.ts"]),
    diffNames: () => ok(["src/a.ts"]),
    catBlob: () => ok({ text: blob, cut: false }),
  }) as unknown as Git;
const answer = (where: string | undefined): NoteAnswer => ({ note: 1, kept: true, ...(where !== undefined && { where }), what: "shown" });

describe("placeNotes", () => {
  it("says in_change for a changed file, outside_change for another file of the tree, not_found otherwise", async () => {
    const placed = await placeNotes(fakeGit(), "/work", "base", "tree", [answer("src/a.ts:2"), answer("docs/readme.md:3"), answer("src/missing.ts:1"), answer("a.ts")]);
    expect(placed.map((a) => a.place)).toEqual(["in_change", "outside_change", "not_found", "in_change"]);
  });

  it("finds a unique ending and refuses an ending that two files share", async () => {
    const placed = await placeNotes(fakeGit(), "/work", "base", "tree", [answer("readme.md:1"), answer("b.ts:1")]);
    expect(placed.map((a) => a.place)).toEqual(["outside_change", "not_found"]);
  });

  it("checks that the line exists: the last line is there, the one after it is not", async () => {
    const placed = await placeNotes(fakeGit(), "/work", "base", "tree", [answer("src/a.ts:3"), answer("src/a.ts:4"), answer("src/a.ts:2-9")]);
    expect(placed.map((a) => a.place)).toEqual(["in_change", "not_found", "not_found"]);
  });

  it("leaves an answer with no place alone, and reads nothing for a list without one", async () => {
    const untouched = { lsTree: () => Promise.reject(new Error("no read")) } as unknown as Git;
    expect(await placeNotes(untouched, "/work", "base", "tree", [answer(undefined)])).toEqual([answer(undefined)]);
    const mixed = await placeNotes(fakeGit(), "/work", "base", "tree", [answer(undefined), answer("src/a.ts:1")]);
    expect(mixed.map((a) => a.place)).toEqual([undefined, "in_change"]);
  });

  it("for a plan says only found or not_found, and does not read the change", async () => {
    const noDiff = { ...fakeGit(), diffNames: () => Promise.reject(new Error("no read")) } as unknown as Git;
    const placed = await placeNotes(noDiff, "/work", "base", "tree", [answer("src/a.ts:2"), answer("docs/readme.md:3"), answer("src/missing.ts:1"), answer("src/a.ts:4"), answer(undefined)], true);
    expect(placed.map((a) => a.place)).toEqual(["found", "found", "not_found", "not_found", undefined]);
  });

  it("says not_found for every place when the tree cannot be listed", async () => {
    const failing = { lsTree: () => Promise.resolve({ ok: false as const, error: { message: "bad tree" } }), diffNames: () => ok([]), catBlob: () => ok({ text: "x", cut: false }) } as unknown as Git;
    expect((await placeNotes(failing, "/work", "base", "tree", [answer("src/a.ts:1")]))[0]?.place).toBe("not_found");
  });
});
