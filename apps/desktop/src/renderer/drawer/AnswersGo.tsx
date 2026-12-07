// The line under a plan's Approve while answers you gave wait to go with it, wherever Approve shows (the drawer, the
// full view's bar, the Needs you row). It reads the answers kept for the item's decision.
import type { ItemRecord } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { questionKey } from "./answer-view.js";
import { pendingAnswers, useKeptAnswers } from "./wizard.js";

const TEXT = {
  review: "Review answers",
  go: (count: number) => (count === 1 ? "Your 1 answer goes with Approve." : `Your ${count} answers go with Approve.`),
};

export function AnswersGo({ item, onReview }: { readonly item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">; readonly onReview?: (() => void) | undefined }) {
  const answers = useKeptAnswers(item.decision === undefined ? undefined : questionKey(item));
  const pending = pendingAnswers(item, answers);
  if (pending.changes === 0) return null;
  return (
    <p className="needs-you-why" role="status">
      {TEXT.go(pending.changes)}
      {onReview !== undefined && (
        <>
          {" "}
          <Button variant="link" onClick={onReview}>
            {TEXT.review}
          </Button>
        </>
      )}
    </p>
  );
}
