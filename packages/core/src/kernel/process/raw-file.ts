import { closeSync, ftruncateSync, writeSync } from "node:fs";
import type { Clock, TimerHandle } from "../clock/index.js";

const NOTHING = Buffer.alloc(0);

/** How long the file may lag behind the tail of a capped output. */
const TAIL_FLUSH_MS = 1_000;

/**
 * One output file with a size cap. The first `headBytes` go to the file as they arrive. Later
 * bytes only replace the oldest of the last `tailBytes`, which are kept in memory and written
 * after a one-line mark that says how much was cut, at most once a second and at the end. So the
 * file stays near `headBytes + tailBytes`, and its end is always the real end of the output.
 * A chunk may keep up to one chunk more than `tailBytes`, and a cut may split a line or a character.
 */
export class RawOutputFile {
  private headWritten = 0;
  /** Chunks of the tail; those before `first` are already dropped. */
  private tail: Buffer[] = [];
  private first = 0;
  private tailLength = 0;
  private cutBytes = 0;
  private timer: TimerHandle | undefined;
  private closed = false;
  /** Called with a write error that happens outside a `write` call (the delayed tail write). */
  onError: (error: unknown) => void = () => {};

  constructor(
    private readonly fd: number,
    private readonly clock: Clock,
    private readonly headBytes: number,
    private readonly tailBytes: number,
  ) {}

  /** True once output was dropped. */
  get cut(): boolean {
    return this.cutBytes > 0;
  }

  write(chunk: Buffer): void {
    if (this.tail.length === 0 && this.headWritten + chunk.length <= this.headBytes) {
      writeAt(this.fd, chunk, this.headWritten);
      this.headWritten += chunk.length;
      return;
    }
    let rest = chunk;
    if (this.tail.length === 0 && this.headWritten < this.headBytes) {
      const room = this.headBytes - this.headWritten;
      writeAt(this.fd, chunk.subarray(0, room), this.headWritten);
      this.headWritten += room;
      rest = chunk.subarray(room);
    }
    this.tail.push(rest);
    this.tailLength += rest.length;
    // Drop whole old chunks while the rest still holds the last `tailBytes`.
    while (this.tail.length - this.first > 1 && this.tailLength - this.tail[this.first]!.length >= this.tailBytes) {
      const old = this.tail[this.first]!;
      // Release the memory now; the slot itself goes at the next compaction.
      this.tail[this.first++] = NOTHING;
      this.tailLength -= old.length;
      this.cutBytes += old.length;
    }
    // Moving a start index is cheap; `shift()` would copy the whole array for every small chunk.
    if (this.first > 1024 && this.first * 2 > this.tail.length) {
      this.tail = this.tail.slice(this.first);
      this.first = 0;
    }
    if (this.timer === undefined && !this.closed) {
      this.timer = this.clock.setTimeout(() => {
        this.timer = undefined;
        try {
          this.flush();
        } catch (error) {
          this.onError(error);
        }
      }, TAIL_FLUSH_MS);
    }
  }

  /** Writes the mark and the tail. Without a cut or a tail there is nothing to write. */
  flush(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.tailLength === 0) return;
    const mark = Buffer.from(this.cutBytes > 0 ? `\n[... ${this.cutBytes} bytes of output cut by Tokama ...]\n` : "");
    const body = Buffer.concat(this.tail.slice(this.first));
    writeAt(this.fd, mark, this.headWritten);
    writeAt(this.fd, body, this.headWritten + mark.length);
    ftruncateSync(this.fd, this.headWritten + mark.length + body.length);
  }

  close(): void {
    this.closed = true;
    closeSync(this.fd);
  }
}

function writeAt(fd: number, data: Buffer, position: number): void {
  let done = 0;
  while (done < data.length) done += writeSync(fd, data, done, data.length - done, position + done);
}
