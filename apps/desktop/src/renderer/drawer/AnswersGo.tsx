// The line under a plan's Approve while answers you gave wait to go with it, wherever Approve shows (the drawer, the
// full view's bar, the Needs you row). It reads the answers kept for the item's decision. When they are too long for
// one note, it says so and Approve waits (`useAnswersOver`).
import type { ItemRecord } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { questionKey } from "./answer-view.js";
import { answersOver, doubtChanges, pendingAnswers, useKeptAnswers } from "./wizard.js";

type Waiting = Pick<ItemRecord, "id" | "state" | "decision" | "steps">;

const TEXT = {
  review: "Review answers",
  go: (count: number) => (count === 1 ? "Your 1 answer goes with Approve." : `Your ${count} answers go with Approve.`),
  doubts: (count: number) => (count === 1 ? "Your 1 answer changes what Builder did. Send it to Builder before you commit." : `Your ${count} answers change what Builder did. Send them to Builder before you commit.`),
  over: (chars: number) => `Your answers are ${chars} ${chars === 1 ? "character" : "characters"} too long to send.`,
};

/** How many characters the kept answers are over the limit of one note; 0 when they fit. Approve waits while it is above 0. */
export function useAnswersOver(item: Waiting): number {
  const answers = useKeptAnswers(item.decision === undefined ? undefined : questionKey(item));
  // Answers that differ from a Builder's pick cannot go with a commit: Approve waits like it does for a note that is too long.
  return answersOver(item, answers) + doubtChanges(item, answers);
}

export function AnswersGo({ item, onReview }: { readonly item: Waiting; readonly onReview?: (() => void) | undefined }) {
  const answers = useKeptAnswers(item.decision === undefined ? undefined : questionKey(item));
  const doubts = doubtChanges(item, answers);
  if (doubts > 0) {
    return (
      <p className="needs-you-why" role="status">
        {TEXT.doubts(doubts)}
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
