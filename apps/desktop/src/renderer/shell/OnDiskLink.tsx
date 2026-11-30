// The header's words for stopped items that still have files on disk: "■ 2 stopped, still on disk".
// A quiet inline button; it shows the group (see MainArea). The grey ■ is paired
// with the word "stopped", and a tooltip says what is left on disk.
import { type CSSProperties, useId } from "react";
import { Button } from "../ui/Button.js";
import { markOf } from "../ui/status.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useHostTip } from "../ui/useTip.js";

const TEXT = {
  words: (count: number) => `${count} stopped, still on disk`,
  tip: (count: number) => `${count} stopped ${count === 1 ? "item still has" : "items still have"} a worktree, a branch or a read copy on disk. Show ${count === 1 ? "it" : "them"}.`,
} as const;

export function OnDiskLink({ count, onShow }: { readonly count: number; readonly onShow: () => void }) {
  const { ref, open } = useHostTip();
  const anchor = `--on-disk-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const mark = markOf("stopped");
  return (
    <>
      <Button variant="quiet" inline className="summary-on-disk" onClick={onShow}>
        <span ref={ref} style={{ anchorName: anchor } as CSSProperties}>
          <span aria-hidden="true">{mark.symbol}</span> {TEXT.words(count)}
        </span>
      </Button>
      {open && (
        <Tooltip id={`${anchor.slice(2)}-tip`} anchor={anchor} decorative>
          {TEXT.tip(count)}
        </Tooltip>
      )}
    </>
  );
}
