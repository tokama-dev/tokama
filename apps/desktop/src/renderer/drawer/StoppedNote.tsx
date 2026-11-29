// The grey line under a setup or check command on the Checks tab that says Tokama stopped what the
// command left running, with a "Why?" that opens the rule and the way out in the shared tooltip
// (hover, keyboard focus, or a click that keeps it open until Escape or a click elsewhere).
// Process names are engine text and render as React text only.
import { useEffect, useId, useRef } from "react";
import { stoppedLine } from "../format/stopped-processes.js";
import { Button } from "../ui/Button.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useEscapeDismiss, useTip } from "../ui/useTip.js";

export const STOPPED_WHY = {
  label: "Why?",
  body: "A setup or check command ends with everything it started. A build daemon it started is stopped too, also when your own terminal was using it. Start a service you want to keep outside Tokama.",
} as const;

export function StoppedNote({ count, names, textId }: { readonly count: number; readonly names: readonly string[]; readonly textId?: string | undefined }) {
  const { open, pinned, triggers, togglePin, unpin, dismiss } = useTip(undefined);
  const id = useId();
  const anchor = `--stopped-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  const wrapper = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Escape closes it first, before a drawer around it handles the key, and gives the focus back to "Why?".
  useEscapeDismiss(open, () => {
    if (wrapper.current?.contains(document.activeElement) === true) button.current?.focus();
    dismiss();
  });
  useEffect(() => {
    if (!pinned) return;
    const onPress = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || wrapper.current?.contains(event.target) !== true) unpin();
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [pinned, unpin]);
  return (
    <div className="ck-stopped">
      <span id={textId}>{stoppedLine(count, names, "command")}</span>
      <span ref={wrapper} className="ck-why" {...triggers}>
        <Button ref={button} variant="link" inline aria-expanded={open} aria-describedby={open ? id : undefined} style={{ anchorName: anchor }} onClick={togglePin}>
          {STOPPED_WHY.label}
        </Button>
        {open && (
          <Tooltip id={id} anchor={anchor} className="ck-why-tip">
            {STOPPED_WHY.body}
          </Tooltip>
        )}
      </span>
    </div>
  );
}
