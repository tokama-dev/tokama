import { useCallback, useMemo, useState } from "react";

/** The tree rows that are open, by key (a key names its AI tool). Kept above the Insights page so it outlives leaving it. */
export interface OpenRows {
  readonly open: ReadonlySet<string>;
  readonly toggle: (key: string) => void;
}

export function useOpenRows(): OpenRows {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((key: string) => {
    setOpen((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  return useMemo(() => ({ open, toggle }), [open, toggle]);
}
