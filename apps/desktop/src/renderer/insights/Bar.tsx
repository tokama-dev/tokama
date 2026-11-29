// A share as a thin bar, anchored left, in the AI tool's colour on the list's scale. The bar says
// nothing the value beside it does not, so its drawing is hidden from screen readers. A tree draws
// its steps and items thinner and paler than its workflows (`level`).
export interface BarProps {
  readonly value: number;
  readonly scale: number;
  readonly colour: string;
  readonly level?: 1 | 2 | 3;
  /** The cell's role: a table's cell, or a tree grid's. */
  readonly role?: "cell" | "gridcell";
}

export function Bar({ value, scale, colour, level = 1, role = "cell" }: BarProps) {
  const width = value > 0 && scale > 0 ? Math.max(1.5, (value / scale) * 100) : 0;
  return (
    <span role={role} className="ins-bar" data-level={level}>
      {width > 0 && <span aria-hidden="true" style={{ width: `${width}%`, background: colour }} />}
    </span>
  );
}
