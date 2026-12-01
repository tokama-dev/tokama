// Tells clients that an attempt's log grew: one notice per attempt at most every 250 ms, with the
// highest line number saved so far. The first line after a quiet time goes out at once; lines
// within the next 250 ms go out as one notice when it is over. A notice carries no lines: the client
// asks for them with the `attempt_lines` query. In memory only.
import type { Clock, ItemId, TimerHandle } from "@tokama/core";

export const LINES_INTERVAL_MS = 250;

export interface LinesNotice {
  readonly itemId: ItemId;
  readonly stepIndex: number;
  readonly attempt: number;
  readonly last: number;
}

export class LinesFeed {
  private readonly pending = new Map<string, LinesNotice>();
  private readonly sentAt = new Map<string, number>();
  private readonly timers = new Map<string, TimerHandle>();
  private closed = false;

  constructor(
    private readonly clock: Clock,
    private readonly publish: (notice: LinesNotice) => void,
    private readonly intervalMs = LINES_INTERVAL_MS,
  ) {}

  /** An attempt saved line number `last`. */
  saved(notice: LinesNotice): void {
    if (this.closed) return;
    const key = `${notice.itemId}/${notice.stepIndex}/${notice.attempt}`;
    this.pending.set(key, notice);
    if (this.timers.has(key)) return;
    const wait = (this.sentAt.get(key) ?? -Infinity) + this.intervalMs - this.clock.now();
    if (wait <= 0) return this.send(key);
    this.timers.set(
      key,
      this.clock.setTimeout(() => {
        this.timers.delete(key);
        this.send(key);
      }, wait),
    );
  }

  /** Stops every pending notice, and takes no more. */
  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer);
    this.timers.clear();
    this.pending.clear();
    this.sentAt.clear();
  }

  private send(key: string): void {
    const notice = this.pending.get(key);
    this.pending.delete(key);
    if (notice === undefined) return;
    this.sentAt.set(key, this.clock.now());
    this.publish(notice);
  }
}
