import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { TreeChange } from "./git.js";
import { BatchOutputError, commitParents, forgedObjects, planMerge, planObjects, readObjects, sentinel, type ObjectReading, type ObjectRequest } from "./objects.js";

const idOf = (type: string, content: string | Buffer, algorithm: "sha1" | "sha256" = "sha1") => {
  const body = Buffer.from(content);
  return createHash(algorithm).update(`${type} ${body.length}\0`).update(body).digest("hex");
};

/** What `cat-file --batch` writes for one found object. */
const reply = (id: string, type: string, content: string | Buffer) => Buffer.concat([Buffer.from(`${id} ${type} ${Buffer.byteLength(content)}\n`), Buffer.from(content), Buffer.from("\n")]);

/** The same bytes in chunks of `size`: headers and contents split anywhere. */
async function* chunked(bytes: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

const request = (name: string, extra: Partial<ObjectRequest> = {}): ObjectRequest => ({ name, kind: "blob", path: name, ...extra });

const NONCE = "0123456789abcdef";
/** What git writes after each reply for the marker request that follows it. */
const marker = (at: number) => Buffer.from(`${sentinel(NONCE, at)} missing\n`);
/** The replies, each followed by its marker, as `cat-file --batch -z` writes them for the plan's stdin. */
const framed = (parts: Buffer[]) => Buffer.concat(parts.flatMap((part, at) => [part, marker(at)]));
/** `readObjects` over `parts`, in chunks of `size`. */
const read = (parts: Buffer[], requests: ObjectRequest[], size = 3) => readObjects(chunked(framed(parts), size), requests, NONCE);

describe("readObjects", () => {
  // Expected ids from `git hash-object`, not from this code.
  const HELLO_SHA1 = "ce013625030ba8dba906f756967f9e9ca394464a";
  const HELLO_SHA256 = "2cf8d83d9ee29543b34a87727421fdecb7e3f3a183d337639025de576db9ebb4";

  it("hashes a SHA-1 object and a SHA-256 object by the length of the id, in chunks of one byte", async () => {
    expect(idOf("blob", "hello\n")).toBe(HELLO_SHA1);
    expect(idOf("blob", "hello\n", "sha256")).toBe(HELLO_SHA256);
    for (const id of [HELLO_SHA1, HELLO_SHA256]) {
      const [reading] = await read([reply(id, "blob", "hello\n")], [request(id, { id })], 1);
      expect(reading).toMatchObject({ state: "ok", id });
    }
  });

  it("reads several objects in order, binary content included, whatever the chunk size", async () => {
    const binary = Buffer.from([0x00, 0x0a, 0xff, 0xfe, 0x0a, 0x0a]);
    const parts = [reply(idOf("blob", binary), "blob", binary), reply(idOf("blob", ""), "blob", ""), reply(idOf("blob", "x\n"), "blob", "x\n")];
    const requests = [request("a", { id: idOf("blob", binary) }), request("b", { id: idOf("blob", "") }), request("c", { id: idOf("blob", "x\n") })];
    for (const size of [1, 2, 7, 4096]) {
      const readings = await read(parts, requests, size);
      expect(readings.map((r) => r.state)).toEqual(["ok", "ok", "ok"]);
    }
  });

  it("reports content that does not hash to the id git printed", async () => {
    const id = idOf("blob", "real\n");
    const [reading] = await read([reply(id, "blob", "forged\n")], [request(id, { id })]);
    expect(reading).toMatchObject({ state: "mismatch", id });
  });

  it("reports an id other than the one asked for, even when the content matches the printed one", async () => {
    const printed = idOf("blob", "other\n");
    const [reading] = await read([reply(printed, "blob", "other\n")], [request("x", { id: idOf("blob", "asked\n") })]);
    expect(reading?.state).toBe("mismatch");
  });

  it("takes the type from the header into the hash", async () => {
    const id = idOf("blob", "same bytes");
    const [reading] = await read([reply(id, "tree", "same bytes")], [request(id, { id })]);
    expect(reading?.state).toBe("mismatch");
  });

  it("knows a missing reply by the request's own text, also when a path holds line feeds", async () => {
    const odd = "abc:dir\nwith\nbreaks/.gitattributes";
    const id = idOf("blob", "after\n");
    const readings = await read([Buffer.from(`${odd} missing\n`), reply(id, "blob", "after\n"), Buffer.from(`${id} missing\n`)], [request(odd, { optional: true }), request(id, { id }), request(id, { id })], 2);
    expect(readings.map((r) => r.state)).toEqual(["missing", "ok", "missing"]);
  });

  it("keeps the content of a request that asks for it, and only that one", async () => {
    const id = idOf("commit", "tree abc\n");
    const [first, second] = await read([reply(id, "commit", "tree abc\n"), reply(id, "commit", "tree abc\n")], [request(id, { keep: true }), request(id)]);
    expect(first?.content?.toString()).toBe("tree abc\n");
    expect(second?.content).toBeUndefined();
  });

  it("fails on output that ends early or has another shape", async () => {
    const id = idOf("blob", "hello\n");
    const whole = reply(id, "blob", "hello\n");
    const run = (bytes: Buffer) => readObjects(chunked(bytes, 4), [request(id)], NONCE);
    const good = framed([whole]);
    expect((await run(good))[0]?.state).toBe("ok");
    await expect(run(good.subarray(0, good.length - 3))).rejects.toBeInstanceOf(BatchOutputError);
    await expect(run(whole.subarray(0, 10))).rejects.toBeInstanceOf(BatchOutputError);
    await expect(run(Buffer.alloc(0))).rejects.toBeInstanceOf(BatchOutputError);
    await expect(run(Buffer.from("something else\n"))).rejects.toBeInstanceOf(BatchOutputError);
    // More output than requests, and no marker after the reply.
    await expect(run(Buffer.concat([good, whole]))).rejects.toBeInstanceOf(BatchOutputError);
    await expect(run(whole)).rejects.toBeInstanceOf(BatchOutputError);
    // A content that is not followed by a line feed.
    await expect(run(Buffer.concat([whole.subarray(0, whole.length - 1), Buffer.from("x"), marker(0)]))).rejects.toBeInstanceOf(BatchOutputError);
  });

  it("fails when the bytes after a reply are not the marker of this call, whatever the printed size says", async () => {
    // Git streams a blob with a wrong stored header in full: the header says 3 bytes, the stream holds 8, or the reverse.
    const real = idOf("blob", "seed\n");
    const long = Buffer.concat([Buffer.from(`${real} blob 3\n`), Buffer.from("seedXXXX\n")]);
    const short = Buffer.concat([Buffer.from(`${real} blob 9\n`), Buffer.from("seed\n")]);
    for (const stored of [long, short]) {
      for (const size of [1, 5, 4096]) await expect(read([stored, Buffer.from("")], [request("a"), request("b")], size)).rejects.toBeInstanceOf(BatchOutputError);
    }
    // Bytes that the agent wrote and that look like the replies to the next requests do not stand in for them.
    const next = reply(idOf("blob", "next\n"), "blob", "next\n");
    const planted = Buffer.concat([Buffer.from(`${real} blob 3\nsee\n`), next]);
    await expect(readObjects(chunked(Buffer.concat([planted, marker(0), marker(1)]), 6), [request("a"), request("b")], NONCE)).rejects.toBeInstanceOf(BatchOutputError);
    // And not the marker of another call.
    await expect(readObjects(chunked(framed([reply(real, "blob", "seed\n")]), 6), [request(real)], "another-nonce")).rejects.toBeInstanceOf(BatchOutputError);
  });

  it("keeps only the first bytes of an object that is kept, and hashes all of it", async () => {
    const big = Buffer.concat([Buffer.from("tree abc\n"), Buffer.alloc(1024 * 1024 + 1, 97)]);
    const id = idOf("commit", big);
    const [reading] = await read([reply(id, "commit", big)], [request(id, { id, keep: true })], 65536);
    expect(reading).toMatchObject({ state: "ok" });
    expect(reading?.content).toHaveLength(256);
    expect(reading?.content?.toString().startsWith("tree abc\n")).toBe(true);
  });
});

describe("readObjects with a store", () => {
  const folder = () => mkdtempSync(join(tmpdir(), "tokama-objects-test-"));
  const stored = (store: string, id: string) => inflateSync(readFileSync(join(store, id.slice(0, 2), id.slice(2))));

  it("writes a small object and a large one under their ids, as git reads them, and not one that does not hash", async () => {
    const store = folder();
    try {
      const small = "small\n";
      const large = Buffer.alloc(3 * 1024 * 1024, 98);
      const forged = idOf("blob", "real\n");
      const parts = [reply(idOf("blob", small), "blob", small), reply(idOf("blob", large), "blob", large), reply(forged, "blob", "forged\n")];
      const requests = parts.map((_, at) => request(`n${at}`));
      const readings = await readObjects(chunked(framed(parts), 64 * 1024), requests, NONCE, store);
      expect(readings.map((r) => r.state)).toEqual(["ok", "ok", "mismatch"]);
      expect(stored(store, idOf("blob", small)).toString()).toBe("blob 6\0small\n");
      expect(stored(store, idOf("blob", large)).subarray(0, 12).toString()).toBe("blob 3145728");
      expect(stored(store, idOf("blob", large))).toHaveLength(3 * 1024 * 1024 + "blob 3145728\0".length);
      expect(existsSync(join(store, forged.slice(0, 2), forged.slice(2)))).toBe(false);
      // No temp name is left behind.
      expect(readdirSync(store).filter((name) => name.startsWith("incoming-"))).toEqual([]);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("rejects, and does not wait, when a large object cannot be written", async () => {
    // A store that is a file: nothing can be created under it, whatever the user running the test is.
    const parent = folder();
    const notAFolder = join(parent, "file");
    writeFileSync(notAFolder, "x");
    try {
      const large = Buffer.alloc(8 * 1024 * 1024, 99);
      await expect(readObjects(chunked(framed([reply(idOf("blob", large), "blob", large)]), 64 * 1024), [request("a")], NONCE, notAFolder)).rejects.toThrow(/ENOTDIR/);
      // A small one too.
      await expect(readObjects(chunked(framed([reply(idOf("blob", "x\n"), "blob", "x\n")]), 64), [request("a")], NONCE, notAFolder)).rejects.toThrow(/ENOTDIR|EEXIST/);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("attributes replies held to the verified tree", () => {
  const rawId = (id: string) => Buffer.from(id, "hex");
  const treeOf = (entries: Array<[string, string, string]>) => Buffer.concat(entries.map(([mode, name, id]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), rawId(id)])));
  const attrs = "*.txt -diff\n";
  const attrsId = idOf("blob", attrs);
  const other = idOf("blob", "*.txt diff\n");
  const folderTree = treeOf([["100644", ".gitattributes", attrsId], ["100644", "a.txt", idOf("blob", "a\n")]]);
  const folderId = idOf("tree", folderTree);
  const baseCommit = "1".repeat(40);

  /** The plan of a change in folder `d`, and the readings git would give for it. */
  const plan = () => planObjects(baseCommit, "2".repeat(40), [change("d", { status: "M", oldMode: "040000", newMode: "040000", oldBlob: folderId, newBlob: "3".repeat(40) })]);
  const readingsFor = (attributes: ObjectReading["state"], id: string | undefined, treeState: ObjectReading["state"] = "ok") =>
    plan().requests.map((request, at): ObjectReading => {
      if (at === 0) return { request, state: "ok", id: baseCommit, content: Buffer.from(`tree ${"4".repeat(40)}\n`) };
      if (at === 1) return { request, state: "ok", id: "4".repeat(40), content: treeOf([]) };
      if (request.id === folderId) return { request, state: treeState, id: folderId, content: folderTree };
      if (request.attributesIn === undefined) return { request, state: "ok", ...(request.id !== undefined && { id: request.id }) };
      return request.name.startsWith(baseCommit) ? { request, state: "missing" } : { request, state: attributes, ...(id !== undefined && { id }) };
    });

  it("asks for the folder tree whole and ties the attributes request to it", () => {
    const { requests } = plan();
    const at = requests.findIndex((r) => r.id === folderId);
    expect(requests[at]).toMatchObject({ keep: "all" });
    expect(requests.find((r) => r.name === `${folderId}:.gitattributes`)).toMatchObject({ attributesIn: at, optional: true });
    expect(requests[1]).toMatchObject({ keep: "all" });
  });

  it("passes when the reply is the blob the tree names, and when neither names one", () => {
    expect(forgedObjects(readingsFor("ok", attrsId))).toEqual([]);
    const none = readingsFor("missing", undefined);
    const treeAt = none.findIndex((r) => r.request.id === folderId);
    none[treeAt] = { ...none[treeAt]!, content: treeOf([["100644", "a.txt", idOf("blob", "a\n")]]) };
    expect(forgedObjects(none)).toEqual([]);
  });

  it("reports a blob the tree names that git did not find, and one that differs", () => {
    expect(forgedObjects(readingsFor("missing", undefined))).toEqual([{ kind: "blob", id: attrsId, path: "d/.gitattributes", why: "missing" }]);
    expect(forgedObjects(readingsFor("ok", other))).toEqual([{ kind: "blob", id: attrsId, path: "d/.gitattributes", why: "mismatch" }]);
  });

  it("reports a reply when the tree names no attributes blob", () => {
    const none = readingsFor("ok", other);
    const treeAt = none.findIndex((r) => r.request.id === folderId);
    none[treeAt] = { ...none[treeAt]!, content: treeOf([["100644", "a.txt", idOf("blob", "a\n")]]) };
    expect(forgedObjects(none)).toEqual([{ kind: "blob", id: other, path: "d/.gitattributes", why: "mismatch" }]);
  });

  it("does not report the reply when the tree itself is not verified: the tree is reported", () => {
    const readings = readingsFor("missing", undefined, "mismatch");
    expect(forgedObjects(readings).map((f) => f.kind)).toEqual(["tree"]);
  });
});

const change = (path: string, extra: Partial<TreeChange> = {}): TreeChange => ({ path, status: "M", oldMode: "100644", newMode: "100644", oldBlob: "a".repeat(40), newBlob: "b".repeat(40), ...extra });

describe("planObjects", () => {
  const base = "c".repeat(40);
  const tree = "d".repeat(40);
  const names = (entries: TreeChange[]) => planObjects(base, tree, entries).requests.map((r) => r.name);
  const folder = (path: string, id: string) => change(path, { oldMode: "040000", newMode: "040000", oldBlob: id, newBlob: "9".repeat(40) });

  it("asks for the base commit, both root trees, each id of each side once, and the attributes of every folder of the base on the way, by the folder's tree id", () => {
    const plan = planObjects(
      base,
      tree,
      [change("src/lib/a.ts"), change("src/b.ts", { oldBlob: "a".repeat(40) }), folder("src", "1".repeat(40)), folder("src/lib", "2".repeat(40)), change("fresh/new.ts", { oldMode: "000000", oldBlob: null })],
      "n",
    );
    expect(plan.requests.map((r) => [r.kind, r.name])).toEqual([
      ["commit", base],
      ["tree", `${base}^{tree}`],
      ["tree", tree],
      ["blob", "a".repeat(40)],
      ["blob", "b".repeat(40)],
      ["tree", "1".repeat(40)],
      ["tree", "9".repeat(40)],
      ["tree", "2".repeat(40)],
      ["blob", `${base}:.gitattributes`],
      ["blob", `${"1".repeat(40)}:.gitattributes`],
      ["blob", `${"2".repeat(40)}:.gitattributes`],
    ]);
    // Every request that has an id says it; the marker request follows each one.
    expect(plan.requests.filter((r) => r.kind !== "commit" && r.name.length === 40).every((r) => r.id === r.name)).toBe(true);
    expect(plan.requests[0]?.id).toBe(base);
    expect(plan.requests[2]?.id).toBe(tree);
    expect(plan.stdin).toBe(plan.requests.map((r, at) => `${r.name}\0${sentinel("n", at)}\0`).join(""));
    expect(plan.requests.filter((r) => r.optional === true).map((r) => r.path)).toEqual([".gitattributes", "src/.gitattributes", "src/lib/.gitattributes"]);
  });

  it("makes a new marker for every call", () => {
    expect(planObjects(base, tree, []).nonce).not.toBe(planObjects(base, tree, []).nonce);
    expect(planObjects(base, tree, []).nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it("leaves out nested repos and the all-zero id, and takes the kind from the mode", () => {
    const added = change("new.sh", { status: "A", oldMode: "000000", oldBlob: null, newMode: "100755", newBlob: "e".repeat(40) });
    const link = change("link", { oldMode: "120000", newMode: "120000", oldBlob: "1".repeat(40), newBlob: "2".repeat(40) });
    const nested = change("inner", { oldMode: "160000", newMode: "160000", oldBlob: "3".repeat(40), newBlob: "4".repeat(40) });
    const zero = change("zero", { oldBlob: "0".repeat(40), newBlob: "0".repeat(64) });
    const plan = planObjects(base, tree, [added, link, nested, zero]);
    expect(plan.requests.filter((r) => r.id !== undefined && r.kind === "blob").map((r) => [r.kind, r.id])).toEqual([
      ["blob", "e".repeat(40)],
      ["blob", "1".repeat(40)],
      ["blob", "2".repeat(40)],
    ]);
    expect(names([nested])).not.toContain("3".repeat(40));
  });
});

describe("forgedObjects", () => {
  const commitText = (treeId: string) => `tree ${treeId}\nauthor a <a@x> 1 +0000\n\nmessage\ntree ffffffffffffffffffffffffffffffffffffffff\n`;
  const reading = (name: string, state: "ok" | "mismatch" | "missing", extra: Partial<ObjectRequest> = {}, content?: string, id = "1".repeat(40)) => ({
    request: { name, kind: "blob" as const, path: name, ...extra },
    state,
    ...(state !== "missing" && { id }),
    ...(content !== undefined && { content: Buffer.from(content) }),
  });
  const baseTree = "2".repeat(40);
  const head = [reading("c", "ok", { kind: "commit", path: "(base commit)" }, commitText(baseTree)), reading("t", "ok", { kind: "tree", path: "(base tree)", treeOf: 0 }, undefined, baseTree)];

  it("passes a clean change, also with a missing attributes file", () => {
    expect(forgedObjects([...head, reading("f", "ok"), reading("x", "missing", { optional: true })])).toEqual([]);
  });

  it("lists a mismatch and a missing object by kind, id and path; a missing optional one is not listed", () => {
    expect(forgedObjects([...head, reading("a.txt", "mismatch", { id: "5".repeat(40) }), reading("gone", "missing", { id: "6".repeat(40), kind: "tree" }), reading("attr", "missing", { optional: true })])).toEqual([
      { kind: "blob", id: "1".repeat(40), path: "a.txt", why: "mismatch" },
      { kind: "tree", id: "6".repeat(40), path: "gone", why: "missing" },
    ]);
  });

  it("holds the base tree to the tree line of the commit, not to a line in its message", () => {
    const other = [reading("c", "ok", { kind: "commit", path: "(base commit)" }, commitText("9".repeat(40))), head[1]!];
    expect(forgedObjects(other)).toEqual([{ kind: "tree", id: "9".repeat(40), path: "(base tree)", why: "mismatch" }]);
  });

  it("names the base tree by the tree line of the commit when git would not read it, and does not name it when the commit itself is forged", () => {
    const unread = [head[0]!, reading("t", "missing", { kind: "tree", path: "(base tree)", treeOf: 0 })];
    expect(forgedObjects(unread)).toEqual([{ kind: "tree", id: baseTree, path: "(base tree)", why: "mismatch" }]);
    const forgedCommit = [reading("c", "mismatch", { kind: "commit", path: "(base commit)" }, commitText(baseTree)), unread[1]!];
    expect(forgedObjects(forgedCommit)).toEqual([{ kind: "commit", id: "1".repeat(40), path: "(base commit)", why: "mismatch" }]);
  });

  it("holds the tree of each commit of a merge to that commit's own tree line", () => {
    const ours = [reading("o", "ok", { kind: "commit", path: "(new commit)" }, commitText("3".repeat(40)), "7".repeat(40)), reading("ot", "ok", { kind: "tree", path: "(new tree)", treeOf: 2 }, undefined, "3".repeat(40))];
    expect(forgedObjects([...head, ...ours])).toEqual([]);
    expect(forgedObjects([...head, ours[0]!, { ...ours[1]!, id: "4".repeat(40) }])).toEqual([{ kind: "tree", id: "3".repeat(40), path: "(new tree)", why: "mismatch" }]);
  });
});

describe("planMerge", () => {
  const base = "c".repeat(40);
  const ours = "d".repeat(40);
  const theirs = "e".repeat(40);

  it("asks for the three commits and their trees, then what each diff reads, each id once, with the trees tied to their commits", () => {
    const plan = planMerge(base, ours, theirs, [change("a.ts", { oldBlob: "1".repeat(40), newBlob: "2".repeat(40) })], [change("a.ts", { oldBlob: "1".repeat(40), newBlob: "3".repeat(40) }), change("b.ts", { oldBlob: "4".repeat(40), newBlob: "5".repeat(40) })], "n");
    expect(plan.requests.map((r) => [r.kind, r.name])).toEqual([
      ["commit", base],
      ["tree", `${base}^{tree}`],
      ["commit", ours],
      ["tree", `${ours}^{tree}`],
      ["blob", "1".repeat(40)],
      ["blob", "2".repeat(40)],
      ["blob", `${base}:.gitattributes`],
      ["commit", theirs],
      ["tree", `${theirs}^{tree}`],
      ["blob", "3".repeat(40)],
      ["blob", "4".repeat(40)],
      ["blob", "5".repeat(40)],
    ]);
    expect(plan.requests.flatMap((r, at) => (r.treeOf === undefined ? [] : [[at, r.treeOf]]))).toEqual([[1, 0], [3, 2], [8, 7]]);
    expect(plan.requests.filter((r) => r.kind === "commit").every((r) => r.id === r.name && r.keep === true)).toBe(true);
    expect(plan.stdin).toBe(plan.requests.map((r, at) => `${r.name}\0${sentinel("n", at)}\0`).join(""));
  });

  it("ties a folder's attributes request to the position of its tree, also when the other diff asked for the tree first", () => {
    const folder = (id: string) => change("d", { oldMode: "040000", newMode: "040000", oldBlob: id, newBlob: "9".repeat(40) });
    const plan = planMerge(base, ours, theirs, [], [folder("1".repeat(40))], "n");
    const at = plan.requests.findIndex((r) => r.id === "1".repeat(40));
    expect(plan.requests[at]).toMatchObject({ kind: "tree", keep: "all" });
    expect(plan.requests.find((r) => r.name === `${"1".repeat(40)}:.gitattributes`)).toMatchObject({ attributesIn: at });
  });
});

describe("commitParents", () => {
  const commitReading = (text: string, state: ObjectReading["state"] = "ok"): ObjectReading => ({ request: { name: "c", kind: "commit", path: "(new commit)", keep: true }, state, id: "1".repeat(40), content: Buffer.from(text) });
  const tree = `tree ${"2".repeat(40)}\n`;

  it("lists the parent lines at the head of the commit, in order, and stops at the first other line", () => {
    expect(commitParents(commitReading(`${tree}parent ${"3".repeat(40)}\nauthor a <a@x> 1 +0000\n\nparent ${"4".repeat(40)}\n`))).toEqual(["3".repeat(40)]);
    expect(commitParents(commitReading(`${tree}parent ${"3".repeat(40)}\nparent ${"4".repeat(40)}\nauthor a\n`))).toEqual(["3".repeat(40), "4".repeat(40)]);
    expect(commitParents(commitReading(`${tree}author a\n`))).toEqual([]);
    expect(commitParents(commitReading(`tree ${"2".repeat(64)}\nparent ${"3".repeat(64)}\nauthor a\n`))).toEqual(["3".repeat(64)]);
  });

  it("has no answer for a reading that did not hash to its id, or is not a commit", () => {
    expect(commitParents(commitReading(`${tree}parent ${"3".repeat(40)}\n`, "mismatch"))).toBeUndefined();
    expect(commitParents(undefined)).toBeUndefined();
    expect(commitParents({ ...commitReading(`${tree}parent ${"3".repeat(40)}\n`), request: { name: "b", kind: "blob", path: "x" } })).toBeUndefined();
  });
});
