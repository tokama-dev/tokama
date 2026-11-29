// The amber "!" an agent carries when it may edit files and runs on Codex CLI: Codex CLI can't limit
// commands to a list, so the agent can run any command inside the worktree. One place holds the
// words. `CodexNote` is the button with its tooltip (hover, keyboard focus or click; a click keeps
// it open until Escape or a click elsewhere). `CodexMark` is the same mark as plain text, for a spot
// inside a button, where a second button is not allowed. `CodexLine` is the one-line form for a
// tooltip that already names the agent's tool.
import type { AiCliId } from "@tokama/core";
import { useEffect, useId, useRef } from "react";
import { Tooltip } from "./Tooltip.js";
import { useEscapeDismiss, useTip } from "./useTip.js";

export const CODEX_NOTE = {
  title: "Codex CLI can’t limit commands to a list",
  body: (agent: string) => `When ${agent} edits code on Codex CLI, it can run any command, and the command can read files outside the worktree. Tokama can’t hold it to a list of allowed commands, as it does on Claude Code.`,
  same: "This is how Codex CLI works, not a Tokama limit. It is the same when you run Codex CLI outside Tokama.",
  enforced: "What Tokama still enforces:",
  keeps: ["Files change only inside the item’s worktree and a temp folder.", "No network for any command.", "You review the change before it is merged."],
  short: "Runs any command and can read files outside the worktree. It writes only inside the worktree and a temp folder, and its commands have no network.",  label: "Codex CLI runs any command and can read files outside the worktree. Why?",
} as const;

/** Whether an agent carries the "!": it may edit, and it runs on Codex CLI. A read-only agent runs in Codex's read-only sandbox. */
export const showsCodexNote = (cliId: AiCliId | undefined, edit: boolean): boolean => cliId === "codex-cli" && edit;

/** The "!" as text inside a button or a line; its words are for screen readers and the hover title. */
export function CodexMark() {
  return (
    <span className="cx-mark" role="img" aria-label={CODEX_NOTE.short} title={CODEX_NOTE.short}>
      !
    </span>
  );
}

/** The short sentence under an agent's tooltip. */
export function CodexLine() {
  return (
    <p className="cx-line">
      <span className="cx-mark" aria-hidden="true">
        !
      </span>
      <span>{CODEX_NOTE.short}</span>
    </p>
  );
}

/** The "!" button with its tooltip. `agent` is the agent's name, said in the tooltip. */
export function CodexNote({ agent }: { readonly agent: string }) {
  const tip = useTip(undefined);
  const { open, pinned, triggers, togglePin, unpin, dismiss } = tip;
  const id = useId();
  const anchor = `--codex-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  const wrapper = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  // Escape closes it first, before a drawer or dialog around it handles the key, and gives the focus back to the "!".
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
    <span ref={wrapper} className="cx-note" {...triggers}>
      <button ref={button} type="button" className="cx-bang" aria-expanded={open} aria-describedby={open ? id : undefined} aria-label={CODEX_NOTE.label} style={{ anchorName: anchor }} onClick={togglePin}>
        !
      </button>
      {open && (
        <Tooltip id={id} anchor={anchor} className="cx-tip">
          <b>{CODEX_NOTE.title}</b>
          <span>{CODEX_NOTE.body(agent)}</span>
          <span className="cx-quiet">{CODEX_NOTE.same}</span>
          <span className="cx-quiet cx-enforced">{CODEX_NOTE.enforced}</span>
          <ul className="cx-keep" aria-label={CODEX_NOTE.enforced}>
            {CODEX_NOTE.keeps.map((line) => (
              <li key={line}>
                <span aria-hidden="true">✓</span>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </Tooltip>
      )}
    </span>
  );
}
