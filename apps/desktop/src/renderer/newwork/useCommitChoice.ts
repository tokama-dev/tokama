// The New work switch "Commit by itself when the checks pass": off until the user turns it on for a
// repo, then remembered for that repo (in the desktop state) as the last choice made at Start.
import { useEffect, useState } from "react";
import type { TokamaBridge } from "../../shared/bridge.js";

export interface CommitChoice {
  /** Whether the switch is on for the chosen repo; off while no single repo is chosen. */
  readonly on: boolean;
  readonly flip: () => void;
  /** Remembers the choice for the repo; called once a start was accepted. */
  readonly remember: () => void;
}

/** `repoId` is the one chosen repo, or undefined while there is none or there are several. */
export function useCommitChoice(bridge: TokamaBridge, repoId: string | undefined): CommitChoice {
  // The repos whose last Start had the switch on.
  const [remembered, setRemembered] = useState<readonly string[]>([]);
  // A flip the user made on this form, for the repo it was made on.
  const [flipped, setFlipped] = useState<{ readonly repoId: string; readonly on: boolean } | undefined>(undefined);
  useEffect(() => {
    let live = true;
    try {
      void bridge
        .getDesktopState()
        .then((state) => live && setRemembered((now) => [...new Set([...(state.commitByItself ?? []), ...now])]))
        .catch(() => undefined);
    } catch {
      // A bridge without the desktop state: the switch starts off.
    }
    return () => {
      live = false;
    };
  }, [bridge]);
  const on = repoId === undefined ? false : flipped?.repoId === repoId ? flipped.on : remembered.includes(repoId);
  return {
    on,
    flip: () => {
      if (repoId !== undefined) setFlipped({ repoId, on: !on });
    },
    remember: () => {
      if (repoId === undefined) return;
      const next = on ? [...new Set([...remembered, repoId])] : remembered.filter((id) => id !== repoId);
      setRemembered(next);
      setFlipped(undefined);
      void bridge.saveLayout({ commitByItself: next }).catch(() => undefined);
    },
  };
}
