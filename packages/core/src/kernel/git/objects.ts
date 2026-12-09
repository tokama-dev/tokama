import { createHash, randomBytes, type Hash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createDeflate, deflateSync } from "node:zlib";
import type { TreeChange } from "./git.js";

// Git does not check that an object's content hashes to its id when it reads it. An agent that can
// write the shared `.git` can put other content at the path of an object, and a diff or a commit
// then reads the forged content under the real id. This file asks git for every object a diff
// reads (`cat-file --batch`) and hashes what comes back in Node, so the reading never depends on git.

export type ObjectKind = "commit" | "tree" | "blob";

/** One object to ask for, in the order of the request. */
export interface ObjectRequest {
  /** What is written on stdin: an id, or a revision such as `<commit>^{tree}` or `<commit>:<dir>/.gitattributes`. */
  readonly name: string;
  /** The id the caller expects, when `name` is one. Content that hashes to another id is a mismatch. */
  readonly id?: string;
  readonly kind: ObjectKind;
  /** What the engineer reads: a path, or a word such as "(base commit)". */
  readonly path: string;
  /** A missing object is fine (a `.gitattributes` the folder does not have). */
  readonly optional?: true;
  /** The first `KEPT_BYTES` of the content are kept (`true`), or all of it (`"all"`), for the caller to read. The whole content is still hashed. */
  readonly keep?: true | "all";
  /**
   * A `.gitattributes` asked by the revision of a folder: the position of the request for that folder's tree.
   * The reply must be the blob that the verified tree bytes name for `.gitattributes`, or nothing when they name none.
   */
  readonly attributesIn?: number;
  /** A tree asked as `<commit>^{tree}`: the position of the request for that commit. The tree must be the one on the verified commit's `tree` line. */
  readonly treeOf?: number;
}

export type ObjectState = "ok" | "mismatch" | "missing";

export interface ObjectReading {
  readonly request: ObjectRequest;
  readonly state: ObjectState;
  /** The id git printed for the object; absent when it is missing. */
  readonly id?: string;
  readonly content?: Buffer;
}

/** An object whose content does not hash to its id, or that is gone. */
export interface ForgedObject {
  readonly kind: ObjectKind;
  readonly id: string;
  readonly path: string;
  readonly why: "mismatch" | "missing";
}

/** How much of a kept object is kept: its first bytes. Only the `tree` line of a commit is read. */
export const KEPT_BYTES = 256;
const MAX_LINE = 64 * 1024;
const HEADER = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag) (\d+)$/;
const NO_ID = /^0+$/;
const FULL_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const TREE_MODE = "040000";
const SUBMODULE_MODE = "160000";

/** A hash of the blob `id` names (SHA-1 or SHA-256 by the id's length), started with the object header for a content of `size` bytes: update it with the content. */
export const blobHasher = (id: string, size: number): Hash => createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);

/** Output that is not what `cat-file --batch` writes for these requests. */
export class BatchOutputError extends Error {}

/** Reads a stream of byte chunks as lines and counted runs, whatever the chunk edges are. */
class ByteReader {
  private readonly chunks: AsyncIterator<Uint8Array>;
  private chunk: Uint8Array = new Uint8Array(0);
  private pos = 0;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.chunks = source[Symbol.asyncIterator]();
  }

  /** Whether a byte is left. */
  async more(): Promise<boolean> {
    while (this.pos >= this.chunk.length) {
      const next = await this.chunks.next();
      if (next.done === true) return false;
      this.chunk = next.value;
      this.pos = 0;
    }
    return true;
  }

  /** The text up to the next LF, without it; undefined when the stream is over. */
  async line(): Promise<string | undefined> {
    const parts: Buffer[] = [];
    let length = 0;
    for (;;) {
      if (!(await this.more())) {
        if (parts.length === 0) return undefined;
        throw new BatchOutputError("the output ends inside a line");
      }
      const lf = this.chunk.indexOf(10, this.pos);
      const end = lf === -1 ? this.chunk.length : lf;
      parts.push(Buffer.from(this.chunk.subarray(this.pos, end)));
      length += end - this.pos;
      if (length > MAX_LINE) throw new BatchOutputError("a line of the output is too long");
      this.pos = lf === -1 ? this.chunk.length : lf + 1;
      if (lf !== -1) return Buffer.concat(parts).toString("utf8");
    }
  }

  /** The next `count` bytes go to `hash` (and to `sink`); the first `keep` of them are also returned. */
  async take(count: number, hash: Hash, keep: number, sink?: LooseWriter): Promise<Buffer> {
    const kept: Buffer[] = [];
    let keptLength = 0;
    let left = count;
    while (left > 0) {
      if (!(await this.more())) throw new BatchOutputError("the output ends inside an object");
      const used = Math.min(left, this.chunk.length - this.pos);
      const part = this.chunk.subarray(this.pos, this.pos + used);
      hash.update(part);
      if (sink !== undefined) await sink.write(part);
      if (keptLength < keep) {
        const head = part.subarray(0, keep - keptLength);
        kept.push(Buffer.from(head));
        keptLength += head.length;
      }
      this.pos += used;
      left -= used;
    }
    return Buffer.concat(kept);
  }

  async lineFeed(): Promise<void> {
    if (!(await this.more()) || this.chunk[this.pos] !== 10) throw new BatchOutputError("an object is not followed by a line feed");
    this.pos++;
  }
}

/**
 * Reads the output of `cat-file --batch` for `requests`, in their order, and hashes each object.
 * Nothing is taken from a name git echoes: the replies are matched to the requests by position,
 * and a `missing` reply is recognised by the request's own text (a path may hold a line feed).
 * Throws `BatchOutputError` when the output has another shape.
 */
export async function readObjects(source: AsyncIterable<Uint8Array>, requests: readonly ObjectRequest[], nonce: string, store?: string): Promise<ObjectReading[]> {
  const reader = new ByteReader(source);
  const readings: ObjectReading[] = [];
  const kept = store === undefined ? undefined : new ObjectStore(store);
  for (const [at, request] of requests.entries()) {
    readings.push(await readOne(reader, request, kept));
    // Git streams a blob without holding it to the size in its header, so an object with a wrong stored header
    // can write more or fewer bytes than the header says. The line that follows each reply is a name only this call knows.
    const marker = await reader.line();
    if (marker !== `${sentinel(nonce, at)} missing`) throw new BatchOutputError("an object does not end where its header says");
  }
  if (await reader.more()) throw new BatchOutputError("the output has more than was asked for");
  return readings;
}

/** The name asked for after request `at`: git answers `<name> missing`, and nothing the agent wrote before the call can contain it. */
export const sentinel = (nonce: string, at: number) => `tokama-${nonce}-${at}`;

/** zlib level of the objects in the store: git reads any level; the store lives for one call, so speed counts, not size. Level 0 stores the bytes as they are. */
const STORE_LEVEL = 0;
/** An object below this size is held in memory while it is hashed and written in one piece; a larger one is streamed to its file. */
const IN_MEMORY_BYTES = 1024 * 1024;

/** One large loose object being written, from the first byte of its content on: `<type> <size>\0` and the content, deflated. */
class LooseWriter {
  private readonly deflate = createDeflate({ level: STORE_LEVEL });
  /** Settles when the file is written, or rejects with the first error of the deflate stream or the file (`pipeline` ends both streams then). */
  private readonly done: Promise<void>;

  constructor(readonly file: string) {
    this.done = pipeline(this.deflate, createWriteStream(file, { flags: "wx" }));
    this.done.catch(() => undefined);
  }

  /** Resolves when the part is taken in, which waits for the file to catch up; rejects when the file cannot be written. */
  async write(part: Uint8Array): Promise<void> {
    const wrote = new Promise<void>((resolve, reject) => this.deflate.write(part, (error) => (error ? reject(error) : resolve())));
    wrote.catch(() => undefined);
    await Promise.race([wrote, this.done]);
  }

  async end(): Promise<void> {
    this.deflate.end();
    await this.done;
  }
}

/** A folder of loose objects that were hashed, named by their ids, which git can use as its object folder. Private to one call. */
class ObjectStore {
  private readonly stored = new Set<string>();
  private readonly folders = new Set<string>();
  private count = 0;

  constructor(private readonly dir: string) {}

  has(id: string): boolean {
    return this.stored.has(id);
  }

  /** Whether an object of this size is held in memory (see `put`). */
  inMemory(length: number): boolean {
    return length < IN_MEMORY_BYTES;
  }

  /** An object that hashed to `id`, in one piece, under its id. */
  async put(id: string, type: string, content: Buffer): Promise<void> {
    const folder = join(this.dir, id.slice(0, 2));
    if (!this.folders.has(folder)) {
      await mkdir(folder, { recursive: true });
      this.folders.add(folder);
    }
    await writeFile(join(folder, id.slice(2)), deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]), { level: STORE_LEVEL }));
    this.stored.add(id);
  }

  async begin(type: string, length: number): Promise<LooseWriter> {
    const writer = new LooseWriter(join(this.dir, `incoming-${this.count++}`));
    await writer.write(Buffer.from(`${type} ${length}\0`));
    return writer;
  }

  /** The object is in the store under `id` when `keep`; a content that did not hash to its id is removed. */
  async finish(writer: LooseWriter, id: string, keep: boolean): Promise<void> {
    await writer.end();
    if (!keep) {
      await rm(writer.file, { force: true });
      return;
    }
    await mkdir(join(this.dir, id.slice(0, 2)), { recursive: true });
    await rename(writer.file, join(this.dir, id.slice(0, 2), id.slice(2)));
    this.stored.add(id);
  }
}

async function readOne(reader: ByteReader, request: ObjectRequest, store?: ObjectStore): Promise<ObjectReading> {
  const first = await reader.line();
  if (first === undefined) throw new BatchOutputError("the output ends before the last object");
  const header = HEADER.exec(first);
  if (header === null) {
    let text = first;
    const missing = `${request.name} missing`;
    while (text !== missing && missing.startsWith(`${text}\n`)) {
      const more = await reader.line();
      if (more === undefined) throw new BatchOutputError("the output ends inside a line");
      text += `\n${more}`;
    }
    if (text !== missing) throw new BatchOutputError(`unexpected reply for ${JSON.stringify(request.name.slice(0, 80))}`);
    return { request, state: "missing" };
  }
  const [, id = "", type = "", size = "0"] = header;
  const length = Number(size);
  if (!Number.isSafeInteger(length)) throw new BatchOutputError("an object size is not a number");
  const hash = createHash(id.length === 64 ? "sha256" : "sha1");
  hash.update(`${type} ${length}\0`);
  const wanted = request.keep === "all" ? Infinity : request.keep === true ? KEPT_BYTES : 0;
  // An id that is in the store already (the same object asked for by two names) is hashed again and not written again.
  const write = store !== undefined && !store.has(id);
  // A small object is held in memory and written once it hashed; a large one is streamed to a file, which is kept or removed after.
  const held = write && store.inMemory(length);
  const writer = write && !held ? await store.begin(type, length) : undefined;
  let content: Buffer;
  try {
    content = await reader.take(length, hash, held ? length : wanted, writer);
    await reader.lineFeed();
  } catch (cause) {
    if (writer !== undefined) await writer.end().catch(() => undefined);
    throw cause;
  }
  const same = hash.digest("hex") === id && (request.id === undefined || request.id === id);
  if (held && same) await store.put(id, type, content);
  if (writer !== undefined) await store!.finish(writer, id, same);
  return { request, state: same ? "ok" : "mismatch", id, ...(wanted > 0 && { content: content.subarray(0, wanted) }) };
}

/** The objects a diff from `base` to `tree` reads, and the stdin that asks for them. */
export interface ObjectPlan {
  readonly requests: readonly ObjectRequest[];
  /** The names, each followed by the name of its marker, each ended by NUL (`cat-file --batch -z`). */
  readonly stdin: string;
  /** Chosen for this call; `readObjects` needs it. */
  readonly nonce: string;
}

const kindOf = (mode: string): ObjectKind | undefined => (mode === TREE_MODE ? "tree" : mode === SUBMODULE_MODE || /^0+$/.test(mode) ? undefined : "blob");

/** What the diffs of one plan share: the requests so far, the ids and `.gitattributes` asked, and where the base tree is (-1: not asked yet). */
interface PlanState {
  readonly requests: ObjectRequest[];
  readonly asked: Set<string>;
  readonly attributes: Set<string>;
  baseTreeAt: number;
}

const newPlan = (): PlanState => ({ requests: [], asked: new Set(), attributes: new Set(), baseTreeAt: -1 });

// A revision that is not a full id (a test, a ref) has no id to expect; the plan is only ever given ids by the run loop.
const expected = (id: string): { id?: string } => (FULL_ID.test(id) ? { id } : {});

/**
 * Adds the requests for the diff `base` to `to`, from the entries of `diff-tree -r -t` (trees
 * included): the base commit and its tree (the first time only); the new side, a tree or a commit
 * (asked with its tree, which must be the one on the commit's `tree` line); every tree and blob on
 * either side, nested repos and the all-zero id left out; and the base's `.gitattributes` of each
 * folder on the way to a changed path, which the diff reads from the base (such a blob has the same
 * id on both sides, so the entries do not list it). Each id is asked once.
 */
function addDiff(state: PlanState, base: string, to: { readonly id: string; readonly commit: boolean }, entries: readonly TreeChange[]): void {
  const { requests, asked, attributes } = state;
  if (state.baseTreeAt === -1) {
    requests.push({ name: base, ...expected(base), kind: "commit", path: "(base commit)", keep: true });
    state.baseTreeAt = requests.push({ name: `${base}^{tree}`, kind: "tree", path: "(base tree)", keep: "all", treeOf: requests.length - 1 }) - 1;
  }
  if (to.commit) {
    requests.push({ name: to.id, ...expected(to.id), kind: "commit", path: "(new commit)", keep: true });
    requests.push({ name: `${to.id}^{tree}`, kind: "tree", path: "(new tree)", treeOf: requests.length - 1 });
  } else {
    requests.push({ name: to.id, ...expected(to.id), kind: "tree", path: "(new tree)" });
  }
  const add = (id: string | null, mode: string, path: string) => {
    const kind = kindOf(mode);
    if (id === null || kind === undefined || NO_ID.test(id) || asked.has(id)) return;
    asked.add(id);
    requests.push({ name: id, id, kind, path });
  };
  // The base's folders on the way to a changed path, by the id of the folder's tree on the old side (the listing has it), so no path is spelled in a name.
  const folders = new Map<string, string>();
  for (const entry of entries) {
    add(entry.oldBlob, entry.oldMode, entry.path);
    add(entry.newBlob, entry.newMode, entry.path);
    if (entry.oldMode === TREE_MODE && entry.oldBlob !== null) folders.set(entry.path, entry.oldBlob);
  }
  // The trees that name a `.gitattributes` are read whole, so that the reply for it can be held to the id they name.
  const holders = new Set(folders.values());
  requests.forEach((request, at) => {
    if (request.kind === "tree" && request.id !== undefined && holders.has(request.id)) requests[at] = { ...request, keep: "all" };
  });
  const askAttributes = (name: string, path: string, treeAt: number) => {
    if (attributes.has(name) || treeAt === -1) return;
    attributes.add(name);
    requests.push({ name, kind: "blob", path, optional: true, attributesIn: treeAt });
  };
  askAttributes(`${base}:.gitattributes`, ".gitattributes", state.baseTreeAt);
  for (const [folder, id] of folders) askAttributes(`${id}:.gitattributes`, `${folder}/.gitattributes`, requests.findIndex((request) => request.name === id && request.kind === "tree"));
}

function planOf({ requests }: PlanState, nonce: string): ObjectPlan {
  return { requests, stdin: requests.map((request, at) => `${request.name}\0${sentinel(nonce, at)}\0`).join(""), nonce };
}

/** The objects to check for the diff `base` to `tree`: see `addDiff`. */
export function planObjects(base: string, tree: string, entries: readonly TreeChange[], nonce = randomBytes(16).toString("hex")): ObjectPlan {
  const state = newPlan();
  addDiff(state, base, { id: tree, commit: false }, entries);
  return planOf(state, nonce);
}

/** The objects to check for a merge of the commits `ours` and `theirs` on `base`: the three commits and their trees, and what the diffs `base` to `ours` and `base` to `theirs` read. */
export function planMerge(base: string, ours: string, theirs: string, oursEntries: readonly TreeChange[], theirsEntries: readonly TreeChange[], nonce = randomBytes(16).toString("hex")): ObjectPlan {
  const state = newPlan();
  addDiff(state, base, { id: ours, commit: true }, oursEntries);
  addDiff(state, base, { id: theirs, commit: true }, theirsEntries);
  return planOf(state, nonce);
}

/**
 * The objects a merge wrote, by id, to hash in the folder the commit will read them from. Git does not
 * write an object that is stored already, so another content stored ahead of time under the id of a
 * merged file or tree would stay. Only the merged tree is known to be a tree: the others are asked as
 * blobs, and what git answers is held to the id alone (the kind is for the report).
 */
export function planWritten(ids: readonly string[], tree: string, nonce = randomBytes(16).toString("hex")): ObjectPlan {
  const state = newPlan();
  for (const id of ids) state.requests.push({ name: id, id, kind: id === tree ? "tree" : "blob", path: id === tree ? "(merged tree)" : "(merged object)" });
  return planOf(state, nonce);
}

/** Commits to hash by their ids, each kept whole (a commit's parent lines are all that is read). */
export function planCommits(ids: readonly string[], nonce = randomBytes(16).toString("hex")): ObjectPlan {
  const state = newPlan();
  for (const id of new Set(ids)) state.requests.push({ name: id, id, kind: "commit", path: "(commit)", keep: "all" });
  return planOf(state, nonce);
}

/** The id the bytes of a tree name for `.gitattributes` (a name is held to its exact text), or undefined when they name none. */
export function attributesIdIn(tree: Buffer, rawLength: number): string | undefined {
  let pos = 0;
  while (pos < tree.length) {
    const space = tree.indexOf(32, pos);
    const nul = space === -1 ? -1 : tree.indexOf(0, space);
    if (nul === -1 || nul + 1 + rawLength > tree.length) return undefined;
    if (tree.toString("latin1", space + 1, nul) === ".gitattributes") return tree.toString("hex", nul + 1, nul + 1 + rawLength);
    pos = nul + 1 + rawLength;
  }
  return undefined;
}

/**
 * A `.gitattributes` reply held to the verified tree of its folder: the tree names the blob git must
 * have read (or none, and git must have found none). Anything else is reported. Nothing is said when
 * the tree itself is not verified: it is reported as itself.
 */
function attributesHeld(reading: ObjectReading, tree: ObjectReading | undefined): ForgedObject | undefined {
  if (tree?.state !== "ok" || tree.content === undefined || tree.id === undefined) return undefined;
  const named = attributesIdIn(tree.content, tree.id.length / 2);
  const { request } = reading;
  if (named === undefined) return reading.state === "missing" ? undefined : { kind: "blob", id: reading.id ?? request.name, path: request.path, why: "mismatch" };
  if (reading.state === "missing") return { kind: "blob", id: named, path: request.path, why: "missing" };
  return reading.state === "ok" && reading.id === named ? undefined : { kind: "blob", id: named, path: request.path, why: "mismatch" };
}

/**
 * What is wrong with the readings: an object that does not hash to its id, one that is gone (an
 * optional one may be), and a commit whose own tree line is not the tree git resolved for it.
 */
export function forgedObjects(readings: readonly ObjectReading[]): ForgedObject[] {
  const forged: ForgedObject[] = [];
  readings.forEach((reading) => {
    const { request } = reading;
    if (request.attributesIn !== undefined) {
      const held = attributesHeld(reading, readings[request.attributesIn]);
      if (held !== undefined) forged.push(held);
      return;
    }
    if (request.treeOf !== undefined || (reading.state === "missing" && request.optional === true)) return;
    if (reading.state !== "ok") forged.push({ kind: request.kind, id: reading.id ?? request.id ?? request.name, path: request.path, why: reading.state });
  });
  // The tree of a commit is the one the verified commit names on its tree line. A forged commit is reported as itself, not twice.
  for (const tree of readings) {
    const commit = tree.request.treeOf === undefined ? undefined : readings[tree.request.treeOf];
    if (commit?.state !== "ok") continue;
    const line = /^tree ([0-9a-f]{40}|[0-9a-f]{64})\n/.exec(commit.content?.toString("latin1") ?? "")?.[1];
    // Git does not peel a commit to a tree whose content fails its hash: it answers "missing", and a tree that is gone reads the same.
    // A graft or a commit-graph file can make `^{tree}` name another tree: that does not equal the tree line either.
    if (tree.state !== "ok" || tree.id !== line) forged.push({ kind: "tree", id: line ?? tree.id ?? "", path: tree.request.path, why: "mismatch" });
  }
  return forged;
}

/**
 * The parents named on the `parent` lines of a commit that hashed to its id; undefined for any other reading.
 * Only the first `KEPT_BYTES` of the commit are kept: room for the tree line and two parent lines of either id length.
 */
export function commitParents(reading: ObjectReading | undefined): string[] | undefined {
  if (reading?.state !== "ok" || reading.request.kind !== "commit" || reading.content === undefined) return undefined;
  const parents: string[] = [];
  for (const line of reading.content.toString("latin1").split("\n").slice(1)) {
    const parent = /^parent ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(line)?.[1];
    if (parent === undefined) break;
    parents.push(parent);
  }
  return parents;
}
