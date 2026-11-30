// "Open in your editor ↗": opens a changed file of an item (or, without a path, its folder) in the
// editor the user uses. A click opens it at once in the remembered editor; the first time, and
// whenever the editor did not start, a picker asks which one, and says what went wrong. The arrow
// beside the link opens the picker to choose another editor. The window names the file by item and
// repo-relative path and the editor by the id of a row the main process listed: never a path or a command.
import { useCallback, useEffect, useId, useState } from "react";
import type { EditorChoices, EditorOption, TokamaBridge } from "../../shared/bridge.js";
import { Button } from "./Button.js";
import { ChevronDownIcon } from "./icons.js";
import { DialogFrame, Modal } from "./Modal.js";
import { StatusMark } from "./status.js";

const TEXT = {
  link: (name: string | undefined) => `Open in ${name ?? "your editor"}`,
  another: "Open with another editor",
  title: "Open in…",
  folder: "the project folder",
  groupLabel: "Editor",
  remembers: "Tokama remembers the choice; the arrow beside the link changes it.",
  open: "Open",
  opening: "Opening",
  cancel: "Cancel",
  retry: "Choose another editor.",
  env: (via: string) => `Your editor from $${via}`,
  system: "System text editor",
  systemDetail: "opens with the text editor your system uses",
  found: "found on this computer",
  custom: "chosen by you",
  choose: "Choose an app…",
  chooseDetail: "pick any editor on this computer",
} as const;

/** The row after `id`, round to the first: the editor to try next when `id` failed. */
const nextAfter = (options: readonly EditorOption[], id: string): string => {
  const index = options.findIndex((option) => option.id === id);
  return (options[(index + 1) % options.length] ?? options[0])?.id ?? id;
};

interface Row {
  readonly head: string;
  readonly detail: string;
  /** The detail is text from the user's environment: shown as code. */
  readonly code: boolean;
}

function rowOf(option: EditorOption): Row {
  switch (option.kind) {
    case "env":
      return { head: TEXT.env(option.via ?? "EDITOR"), detail: option.label, code: true };
    case "system":
      return { head: TEXT.system, detail: TEXT.systemDetail, code: false };
    case "found":
      return { head: option.label, detail: TEXT.found, code: false };
    case "custom":
      return { head: option.label, detail: TEXT.custom, code: false };
    case "choose":
      return { head: TEXT.choose, detail: TEXT.chooseDetail, code: false };
  }
}

type Editors = Pick<TokamaBridge, "getEditors" | "openInEditor">;

export interface OpenInEditorProps {
  readonly bridge: Editors;
  readonly itemId: string;
  /** The file, relative to the repo; absent: the folder (the checkout of a merged item). */
  readonly path?: string | undefined;
  /** `button`: for a note that says a file is not drawn here. */
  readonly variant?: "link" | "button";
}

interface Picker {
  readonly selected: string;
  readonly error?: string;
  readonly busy?: boolean;
}

export function OpenInEditor({ bridge, itemId, path, variant = "link" }: OpenInEditorProps) {
  const [choices, setChoices] = useState<EditorChoices | undefined>(undefined);
  const [picker, setPicker] = useState<Picker | undefined>(undefined);
  const titleId = useId();

  const refresh = useCallback(async (): Promise<EditorChoices | undefined> => {
    const fresh = await bridge.getEditors().catch(() => undefined);
    if (fresh !== undefined) setChoices(fresh);
    return fresh;
  }, [bridge]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const request = (choice?: string) => ({ itemId, ...(path !== undefined && { path }), ...(choice !== undefined && { choice }) });

  const click = async () => {
    // The choice may have changed in another view: read it again.
    const fresh = await refresh();
    if (fresh === undefined) return;
    if (!fresh.remembered) {
      setPicker({ selected: fresh.selected });
      return;
    }
    const result = await bridge.openInEditor(request()).catch((cause: unknown) => ({ ok: false as const, message: String(cause) }));
    if (!result.ok) setPicker({ selected: nextAfter(fresh.options, fresh.selected), error: result.message });
  };

  const choose = async (choice: string) => {
    setPicker((current) => (current === undefined ? current : { selected: choice, busy: true }));
    const result = await bridge.openInEditor(request(choice)).catch((cause: unknown) => ({ ok: false as const, message: String(cause) }));
    if (result.ok) {
      setPicker(undefined);
      void refresh();
    } else if ("cancelled" in result && result.cancelled === true) {
      setPicker({ selected: choice });
    } else {
      const fresh = await refresh();
      setPicker({ selected: nextAfter(fresh?.options ?? choices?.options ?? [], choice), error: result.message });
    }
  };

  const label = TEXT.link(choices?.remembered === true ? choices.name : undefined);
  return (
    <span className="oie">
      {variant === "button" ? (
        <Button variant="secondary" size="sm" onClick={() => void click()}>
          {label}
          <span aria-hidden="true"> ↗</span>
        </Button>
      ) : (
        <Button variant="link" className="oie-link" onClick={() => void click()}>
          {label}
          <span aria-hidden="true"> ↗</span>
        </Button>
      )}
      {choices?.remembered === true && (
        <Button variant="quiet" size="icon-sm" className="oie-more" aria-label={TEXT.another} title={TEXT.another} onClick={() => setPicker({ selected: choices.selected })}>
          <ChevronDownIcon />
        </Button>
      )}
      {picker !== undefined && choices !== undefined && (
        <Modal labelledBy={titleId} onClose={() => setPicker(undefined)} className="oie-dialog">
          <DialogFrame
            titleId={titleId}
            title={TEXT.title}
            subtitle={path ?? TEXT.folder}
            onClose={() => setPicker(undefined)}
            footer={
              <>
                <Button variant="secondary" onClick={() => setPicker(undefined)}>
                  {TEXT.cancel}
                </Button>
                <Button variant="primary" disabled={picker.busy === true} onClick={() => void choose(picker.selected)}>
                  {picker.busy === true ? TEXT.opening : TEXT.open}
                </Button>
              </>
            }
          >
            {picker.error !== undefined && (
              <p className="oie-error" role="alert">
                <StatusMark status="failed" className="symbol" />
                {picker.error} {TEXT.retry}
              </p>
            )}
            <fieldset className="oie-options">
              <legend className="visually-hidden">{TEXT.groupLabel}</legend>
              {choices.options.map((option) => {
                const row = rowOf(option);
                return (
                  <label key={option.id} className="oie-option" data-selected={option.id === picker.selected || undefined}>
                    <input type="radio" name={titleId} checked={option.id === picker.selected} onChange={() => setPicker({ selected: option.id })} />
                    <span className="oie-text">
                      <span>{row.head}</span>
                      <small className={row.code ? "mono" : undefined}>{row.detail}</small>
                    </span>
                  </label>
                );
              })}
            </fieldset>
            <p className="oie-note">{TEXT.remembers}</p>
          </DialogFrame>
        </Modal>
      )}
    </span>
  );
}
