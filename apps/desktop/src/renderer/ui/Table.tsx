// A small data table: a caption that names it for screen readers (and shows when `visibleCaption`
// is set), and a wrapper that scrolls sideways in a narrow place instead of squeezing the cells.
// Rows and cells are the caller's: `<thead>`, `<tbody>`, `<th scope>` and `<td>` as in HTML.
import type { ReactNode } from "react";

export interface TableProps {
  readonly caption: string;
  readonly visibleCaption?: boolean;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

export function Table({ caption, visibleCaption = false, className, children }: TableProps) {
  return (
    <div className="ui-table-wrap">
      <table className={["ui-table", className].filter(Boolean).join(" ")}>
        <caption className={visibleCaption ? "ui-table-caption" : "visually-hidden"}>{caption}</caption>
        {children}
      </table>
    </div>
  );
}
