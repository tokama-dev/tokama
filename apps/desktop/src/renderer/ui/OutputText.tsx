// The text a command printed, in a <pre>. Tokama marks where it cut a line with a line of its own
// in square brackets; that line is drawn in the muted colour so the real output stands out. The
// words say what was cut, so the colour only quiets it. Everything is React text, never HTML.
import { type ComponentProps, Fragment } from "react";

/** The size a line is given in the note: "96 KB" or "9.2 MB". */
const SIZE = String.raw`\d+(?:\.\d)? (?:KB|MB)`;

/** Exactly the two bracket lines Tokama writes in the place of a cut line: when it stopped reading one, and when it shows only the end of one. */
const CUT_NOTE = new RegExp(
  String.raw`^\[(?:This line was longer than Tokama reads \(\d+ Mi characters\)\. Its first 2,000 characters follow; the rest was not read\.|One line here is ${SIZE} long, more than Tokama shows\. Its last 2,000 characters follow\. Open the file for all of it\.)\]$`,
);

/** Whether this whole line is one of Tokama's notes about a cut line. */
export const isCutNote = (line: string): boolean => CUT_NOTE.test(line);

export function OutputText({ text, ...pre }: { readonly text: string } & Omit<ComponentProps<"pre">, "children">) {
  const lines = text.split("\n");
  return (
    <pre {...pre}>
      {lines.map((line, at) => (
        <Fragment key={at}>
          {isCutNote(line) ? <span className="out-note">{line}</span> : line}
          {at < lines.length - 1 ? "\n" : ""}
        </Fragment>
      ))}
    </pre>
  );
}
