// Keeps keyboard focus on an item when its row or card is replaced: an item that moves to
// another group or column is rendered anew, which would drop focus to the page. The item that
// had focus is remembered; when focus has fallen to the page after a render, it goes back to
// that item's row or card. A blur that leaves the element in place (Tab, a click elsewhere)
// forgets it. When the item is gone altogether and was in a kanban column, focus goes to the
// card that took its place there, else the one before it, else the column's heading.
import { type FocusEvent, useLayoutEffect, useRef } from "react";

export const itemElement = (itemId: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>("[data-item-id]")].find((element) => element.dataset["itemId"] === itemId);

interface Place {
  readonly column: HTMLElement;
  readonly index: number;
}

const cardsOf = (column: HTMLElement): HTMLElement[] => [...column.querySelectorAll<HTMLElement>("[data-item-id]")];

const placeOf = (element: Element | null): Place | undefined => {
  const column = element?.closest<HTMLElement>(".column") ?? undefined;
  const card = element?.closest<HTMLElement>("[data-item-id]") ?? undefined;
  return column === undefined || card === undefined ? undefined : { column, index: cardsOf(column).indexOf(card) };
};

/** The neighbour of a card that left its column. */
function neighbour({ column, index }: Place): HTMLElement | undefined {
  if (!column.isConnected) return undefined;
  const cards = cardsOf(column);
  return cards[index] ?? cards[index - 1] ?? column.querySelector<HTMLElement>(".column-heading") ?? undefined;
}

/** `reading` is the item whose drawer is open: when it is gone, focus stays where the user reads, not on a neighbour. */
export function useFocusFollow(reading?: string) {
  const focused = useRef<string | undefined>(undefined);
  const place = useRef<Place | undefined>(undefined);
  useLayoutEffect(() => {
    if (focused.current === undefined) return;
    if (document.activeElement === document.body || document.activeElement === null) {
      const same = itemElement(focused.current);
      if (same !== undefined) same.focus();
      else if (place.current !== undefined && focused.current !== reading) neighbour(place.current)?.focus();
    } else place.current = placeOf(document.activeElement) ?? place.current;
  });
  return {
    onFocus: (event: FocusEvent<HTMLElement>) => {
      focused.current = (event.target as HTMLElement).closest<HTMLElement>("[data-item-id]")?.dataset["itemId"];
      place.current = placeOf(event.target as HTMLElement);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (event.target.isConnected) focused.current = undefined;
    },
  };
}
