// One workflow's kanban: Queued, one column per step of its workflow, and Done, each with a
// count. Selection lives with the caller, so the item drawer is shared with the list.
import type { AgentSummary, ItemRecord, WorkflowSummary } from "@tokama/core";
import { boardColumns } from "../model.js";
import { useFocusFollow } from "../list/useFocusFollow.js";
import { Card } from "./Card.js";

export interface BoardProps {
  /** The workflow's items that pass the status filter, finished ones as far as they are loaded. */
  readonly items: readonly ItemRecord[];
  /** Finished items that pass the filter but are not loaded: the Done column counts them too. */
  readonly notLoaded?: number;
  readonly agents: readonly AgentSummary[];
  readonly workflow: WorkflowSummary;
  readonly selectedItemId: string | undefined;
  readonly onSelect: (itemId: string) => void;
  readonly now: number;
  /** A card that waits for you opens the full view; "Answer N →" on a card with open questions does so too. */
  readonly onOpenFull?: ((itemId: string, answer?: boolean) => void) | undefined;
}

export function Board({ items, notLoaded = 0, agents, workflow, selectedItemId, onSelect, now, onOpenFull }: BoardProps) {
  const focus = useFocusFollow(selectedItemId);
  return (
    <div className="columns" onFocus={focus.onFocus} onBlur={focus.onBlur}>
      {boardColumns(items, workflow).map((column) => (
        <section key={column.key} className="column" aria-labelledby={`column-${column.key}`}>
          <h3 className="column-heading" tabIndex={-1} id={`column-${column.key}`}>
            <span className="column-name ellipsis" title={column.name}>
              {column.name}
            </span>
            <span className="column-count mono">{column.items.length + (column.key === "done" ? notLoaded : 0)}</span>
          </h3>
          {column.items.map((item) => (
            <Card key={item.id} item={item} agents={agents} selected={item.id === selectedItemId} onSelect={onSelect} now={now} onOpenFull={onOpenFull} />
          ))}
        </section>
      ))}
    </div>
  );
}
