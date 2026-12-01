// Text cut to a length, with `…` where text was left out. Lengths count UTF-16 units, as
// `String.length` and the schema limits do; a cut falls between graphemes, so it never splits a
// surrogate pair, a combining sequence or a joined emoji.
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const CUT_MARK = "…";

export interface CutOptions {
  /** Which end stays: `head` (the default) keeps the start, `tail` keeps the end. */
  readonly keep?: "head" | "tail";
  /** With `keep: "head"`: cut after a whole word (or path part), not in the middle of one. */
  readonly words?: boolean;
}

/** `text` as it is when it has at most `max` UTF-16 units; otherwise cut to at most `max`, the `…` mark included. */
export function cutText(text: string, max: number, options: CutOptions = {}): string {
  if (text.length <= max) return text;
  if (max < 1) return "";
  const room = Math.max(0, max - 1);
  const segments = SEGMENTER.segment(text);
  if (options.keep === "tail") {
    const from = text.length - room;
    const cluster = segments.containing(from);
    const start = cluster === undefined || cluster.index === from ? from : cluster.index + cluster.segment.length;
    return `${CUT_MARK}${text.slice(start)}`;
  }
  const end = segments.containing(room)?.index ?? room;
  const kept = options.words === true ? text.slice(0, wordEnd(text, end)).trimEnd() : text.slice(0, end);
  return `${kept}${CUT_MARK}`;
}

/**
 * Where a head cut at `end` ends so that no word is cut in two: at the last space, or just after
 * the last `/` of a path. The cut stays at `end` when it already falls between words, or when the
 * last word break leaves less than half of the text.
 */
function wordEnd(text: string, end: number): number {
  if (end >= text.length || /\s/.test(text[end]!) || /\s/.test(text[end - 1]!)) return end;
  const mark = /[\s/][^\s/]*$/.exec(text.slice(0, end));
  if (mark === null) return end;
  const at = text[mark.index] === "/" ? mark.index + 1 : mark.index;
  return at * 2 < end ? end : at;
}
