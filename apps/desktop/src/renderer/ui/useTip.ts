// The open and close timing every hover tooltip shares: the pointer must rest before it opens and
// be away for a moment before it closes, so the enter and leave events a pointer sends at an
// edge never make it flicker. Focus opens it at once.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

/** How long the pointer rests on the trigger before the tooltip opens, and how long it may be away before it closes. */
export const TIP_OPEN_MS = 120;
export const TIP_CLOSE_MS = 200;

/**
 * Whether a tooltip shows. Hover opens it after a short rest and closes it after a short
 * absence; a leave and a new enter within that time change nothing. Focus opens it at once. A
 * dismissed tooltip comes back when the pointer or the focus returns. While `suppressed`, it stays
 * closed whatever the pointer does. `onShown` hears each change once.
 * A click can pin it (`togglePin`): a pinned tooltip stays open whatever the pointer and the focus
 * do, until the next toggle, `dismiss` (Escape) or `unpin` (a click elsewhere).
 */
export function useTip(onShown: ((shown: boolean) => void) | undefined, suppressed = false) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const state = useRef({ hover: false, focus: false, dismissed: false, open: false, suppressed, pinned: false });
  state.current.suppressed = suppressed;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify = useRef(onShown);
  notify.current = onShown;
  const show = useCallback((next: boolean) => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (state.current.open === next) return;
    state.current.open = next;
    setOpen(next);
    notify.current?.(next);
  }, []);
  const hold = useCallback(
    (by: "hover" | "focus", held: boolean) => {
      const s = state.current;
      s[by] = held;
      // A dismissed tooltip comes back when the pointer or the focus returns.
      if (held || (!s.hover && !s.focus)) s.dismissed = false;
      const wanted = s.pinned || ((s.hover || s.focus) && !s.dismissed && !s.suppressed);
      clearTimeout(timer.current);
      timer.current = undefined;
      if (wanted === s.open) return;
      if (wanted && (s.focus || s.pinned)) return show(true);
      timer.current = setTimeout(() => show(wanted), wanted ? TIP_OPEN_MS : TIP_CLOSE_MS);
    },
    [show],
  );
  const pin = useCallback(
    (next: boolean) => {
      const s = state.current;
      if (s.pinned === next) return;
      s.pinned = next;
      setPinned(next);
      if (next) {
        s.dismissed = false;
        show(true);
      } else {
        // Closed by the toggle: it comes back on the next hover or focus, not by itself.
        s.dismissed = true;
        show(false);
      }
    },
    [show],
  );
  const togglePin = useCallback(() => pin(!state.current.pinned), [pin]);
  const unpin = useCallback(() => pin(false), [pin]);
  const dismiss = useCallback(() => {
    state.current.dismissed = true;
    if (state.current.pinned) {
      state.current.pinned = false;
      setPinned(false);
    }
    show(false);
  }, [show]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (suppressed) show(false);
  }, [suppressed, show]);
  // The handlers for the element that holds the trigger and the tooltip: moving between the two keeps it open.
  const triggers = useMemo(
    () => ({
      onMouseEnter: () => hold("hover", true),
      onMouseLeave: () => hold("hover", false),
      onFocus: () => hold("focus", true),
      onBlur: () => hold("focus", false),
    }),
    [hold],
  );
  return { open, pinned, hold, dismiss, togglePin, unpin, triggers };
}

/**
 * The tooltip of a piece of text inside a button (a row, a card) or a heading: it shows while the pointer is
 * on that host or the keyboard focus is in it, so the text is not a tab stop of its own. Put `ref` on the
 * text; the host is its closest button, else its parent. `active` false (nothing to show) listens to nothing.
 */
export function useHostTip(active = true) {
  const ref = useRef<HTMLElement>(null);
  const { open, hold, dismiss } = useTip(undefined);
  useEscapeDismiss(open, dismiss);
  // A layout effect, so its cleanup runs before the unmount's timer cleanup and leaves no close timer behind.
  useLayoutEffect(() => {
    const host = active ? (ref.current?.closest("button") ?? ref.current?.parentElement) : null;
    if (host === null || host === undefined) return;
    // A click focuses the button, but only the keyboard's focus shows the tooltip: the pointer's own hover already did.
    let clicked = false;
    const handlers = [
      ["pointerdown", () => void (clicked = true)],
      ["mouseenter", () => hold("hover", true)],
      ["mouseleave", () => hold("hover", false)],
      ["focusin", () => hold("focus", !clicked)],
      [
        "focusout",
        () => {
          clicked = false;
          hold("focus", false);
        },
      ],
    ] as const;
    for (const [type, handler] of handlers) host.addEventListener(type, handler);
    return () => {
      for (const [type, handler] of handlers) host.removeEventListener(type, handler);
      // Nobody hears the pointer leave any more: let go, so the tooltip does not stay open or open later by itself.
      hold("hover", false);
      hold("focus", false);
    };
  }, [active, hold]);
  return { ref, open };
}

/** While a tooltip is open, Escape closes it before anything else handles the key, so an open drawer stays open. */
export function useEscapeDismiss(open: boolean, dismiss: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener("keydown", onKey, { capture: true });
    return () => document.removeEventListener("keydown", onKey, { capture: true });
  }, [open, dismiss]);
}
