import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TreeChange } from "./git.js";
import { BatchOutputError, forgedObjects, planObjects, readObjects, sentinel, type ObjectRequest } from "./objects.js";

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
  const head = [reading("c", "ok", { kind: "commit", path: "(base commit)" }, commitText(baseTree)), reading("t", "ok", { kind: "tree", path: "(base tree)" }, undefined, baseTree)];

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
    const unread = [head[0]!, reading("t", "missing", { kind: "tree", path: "(base tree)" })];
    expect(forgedObjects(unread)).toEqual([{ kind: "tree", id: baseTree, path: "(base tree)", why: "mismatch" }]);
    const forgedCommit = [reading("c", "mismatch", { kind: "commit", path: "(base commit)" }, commitText(baseTree)), unread[1]!];
    expect(forgedObjects(forgedCommit)).toEqual([{ kind: "commit", id: "1".repeat(40), path: "(base commit)", why: "mismatch" }]);
  });
});
