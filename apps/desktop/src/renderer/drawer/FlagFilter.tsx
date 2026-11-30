// What the Diff tab is cut to: the chip above the files names the flag and what it counts, with
// the way back to every file. Escape does the same; an Escape in a field you type in stays with it.
import type { Flag } from "@tokama/core";
import { useEffect } from "react";
import { flagLabel, flagWhere } from "../../shared/flag-words.js";
import { Button, CloseButton } from "../ui/Button.js";
import { FlagMark } from "../ui/FlagList.js";
import { inTextField } from "./DecisionChoices.js";

const TEXT = {
  filter: "Filter",
  showAll: (files: number) => `Show all ${files} file${files === 1 ? "" : "s"}`,
  clear: "Show all files",
} as const;

export interface FlagFilterProps {
  readonly flag: Flag;
  /** The files of the whole change. */
  readonly files: number;
  readonly onClear: () => void;
}

export function FlagFilter({ flag, files, onClear }: FlagFilterProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || inTextField(event.target)) return;
      // A question or dialog that is open takes the first Escape.
      if (document.querySelector(".drawer-confirm, .finish-confirm, dialog, [aria-modal='true']") !== null) return;
      event.preventDefault();
      onClear();
    };
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, [onClear]);
  return (
    <div className="dv-filter" role="group" aria-label={TEXT.filter}>
      <span className="dv-filter-what">
        <FlagMark kind={flag.kind} />
        <span className="dv-strong">{flagLabel(flag.kind)}</span>
        <span className="dv-muted">· {flagWhere(flag)}</span>
      </span>
      <Button variant="link" onClick={onClear}>
        {TEXT.showAll(files)}
      </Button>
      <CloseButton size="inline" label={TEXT.clear} onClick={onClear} />
    </div>
  );
}
