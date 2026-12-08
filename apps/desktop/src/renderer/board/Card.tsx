// One flat kanban card: the repos with the privacy label, a status line, the
// title, the engine's one mono line (a done or failed card shows its facts instead) and the agent. A card that works right now has a breathing dot
// before "working" or "checking" and a thin light along its top edge; cards that wait or ended are
// still, with a mark and words (an ended one with its time and total). The card is a native
// button, so Enter and Space select it as a click does. Engine text is rendered as React text only.
import type { AgentSummary, ItemRecord } from "@tokama/core";
import { PRIVACY } from "../drawer/describe.js";
import { prLine } from "../drawer/finish-view.js";
import { openQuestions, questionKey } from "../drawer/answer-view.js";
import { cardStatus, NO_REPO_WORD, rowAgent } from "../model.js";
import { AnswerButton } from "../ui/AnswerButton.js";
import { Button } from "../ui/Button.js";
import { LiveDot } from "../ui/LiveDot.js";
import { AgentChip } from "../ui/agent.js";
import { Facts } from "../ui/Facts.js";
import { factsOf } from "../../shared/item-facts.js";

export interface CardProps {
  readonly item: ItemRecord;
  readonly agents: readonly AgentSummary[];
  readonly selected: boolean;
  readonly onSelect: (itemId: string) => void;
  /** For an ended card's day or clock time. */
  readonly now: number;
  /**
   * A card that waits for you opens the item's full view (with the questions for "Answer N →") in place of the drawer.
   * Without it the card selects, and has no such button.
   */
  readonly onOpenFull?: ((itemId: string, answer?: boolean) => void) | undefined;
}

export function Card({ item, agents, selected, onSelect, now, onOpenFull }: CardProps) {
  const questions = onOpenFull === undefined ? 0 : openQuestions(item);
  const open = (itemId: string): void => (item.state === "needs_you" && onOpenFull !== undefined ? onOpenFull(itemId) : onSelect(itemId));
  const card = <CardButton item={item} agents={agents} selected={selected} onSelect={open} now={now} />;
  if (onOpenFull === undefined) return card;
  // A button cannot sit inside the card's button: the two are siblings, the answer button over the card's foot. The wrapper is
  // always there, so the button showing later never remounts the card (a focused card keeps its focus).
  return (
    <div className="card-wrap">
      {card}
      {questions > 0 && <AnswerButton size="sm" className="card-answer" count={questions} context={item.title} pulseKey={questionKey(item)} onClick={() => onOpenFull(item.id, true)} />}
    </div>
  );
}

function CardButton({ item, agents, selected, onSelect, now }: Omit<CardProps, "onOpenFull">) {
  const status = cardStatus(item, now);
  const agent = rowAgent(item, agents);
  // Until a Merge, a pull request or a discard has ended it, a done card and a failed card say what
  // was measured in place of the engine's line (which names the commit). A refused or running action ends nothing.
  const finish = item.finish;
  // A card whose pull request is open, closed or merged says so with its mark and word, in place of the engine's line.
  const pullRequest = finish?.pullRequest === undefined ? undefined : prLine(finish.pullRequest);
  const facts = finish !== undefined && (finish.merged !== undefined || finish.pullRequest !== undefined || finish.worktreeRemoved) ? [] : factsOf(item);
  return (
    <Button variant="plain" className="card" data-item-id={item.id} data-state={item.state} data-live={status?.live === true} aria-current={selected ? "true" : undefined} onClick={() => onSelect(item.id)}>
      {status?.live === true && <span className="card-edge" aria-hidden="true" />}
      <span className="card-meta">
        {item.repoIds.length > 0 ? <span className="ellipsis mono">{item.repoIds.join(", ")}</span> : <span className="ellipsis">{NO_REPO_WORD}</span>}
        <span className="card-privacy">{item.commitByItself === true ? `${PRIVACY[item.privacy]} · commits by itself` : PRIVACY[item.privacy]}</span>
      </span>
      {status?.live === true && (
        <span className="card-flag card-working">
          <LiveDot />
          {status.word}
        </span>
      )}
      {status?.live === false && (
        <span className="card-flag ellipsis" data-tone={status.mark.tone} title={status.text}>
          <span aria-hidden="true">{status.mark.symbol}</span>
          <span className="visually-hidden">{status.mark.word}: </span> {status.text}
        </span>
      )}
      <span className="card-title">{item.title}</span>
      {facts.length > 0 ? (
        <Facts facts={facts} className="card-line" />
      ) : pullRequest !== undefined ? (
        <span className="card-line mono">
          <span className="mark" data-tone={pullRequest.mark.tone} aria-hidden="true">
            {pullRequest.mark.symbol}
          </span>{" "}
          {pullRequest.text}
        </span>
      ) : (
        item.cardLine !== undefined && <span className="card-line mono">{item.cardLine}</span>
      )}
      {agent && (
        <AgentChip agent={agent} className="card-agent" />
      )}
    </Button>
  );
}
