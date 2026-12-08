// The line under a plan's Approve while answers you gave wait to go with it, wherever Approve shows (the drawer, the
// full view's bar, the Needs you row). It reads the answers kept for the item's decision. When they are too long for
// one note, it says so and Approve waits (`useAnswersOver`).
import type { ItemRecord } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { questionKey } from "./answer-view.js";
import { answersOver, pendingAnswers, useKeptAnswers } from "./wizard.js";

type Waiting = Pick<ItemRecord, "id" | "state" | "decision" | "steps">;

const TEXT = {
  review: "Review answers",
  go: (count: number) => (count === 1 ? "Your 1 answer goes with Approve." : `Your ${count} answers go with Approve.`),
  over: (chars: number) => `Your answers are ${chars} ${chars === 1 ? "character" : "characters"} too long to send.`,
};

/** How many characters the kept answers are over the limit of one note; 0 when they fit. Approve waits while it is above 0. */
export function useAnswersOver(item: Waiting): number {
  return answersOver(item, useKeptAnswers(item.decision === undefined ? undefined : questionKey(item)));
}

export function AnswersGo({ item, onReview }: { readonly item: Waiting; readonly onReview?: (() => void) | undefined }) {
  const answers = useKeptAnswers(item.decision === undefined ? undefined : questionKey(item));
  const pending = pendingAnswers(item, answers);
  if (pending.changes === 0) return null;
  const over = answersOver(item, answers);
  return (
    <p className="needs-you-why" role="status">
      {over > 0 ? TEXT.over(over) : TEXT.go(pending.changes)}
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
