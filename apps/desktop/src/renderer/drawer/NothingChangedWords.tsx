// What an attempt that changed nothing shows above its reply box: the measured fact, then the
// agent's own words (headline and points) as plain text. There is no Approve here: nothing was
// changed, so there is nothing to approve. The words are the agent's, rendered as React text only.
import type { AttemptSummary } from "@tokama/core";
import { Inline } from "../ui/Markdown.js";

const TEXT = {
  facts: "Changed: nothing · 0 files · checks not run, there is nothing to check",
  says: (agent: string) => `${agent} says`,
  saidNothing: (agent: string) => `${agent} wrote no words about it.`,
} as const;

export function NothingChangedWords({ attempt, agent }: { readonly attempt: AttemptSummary | undefined; readonly agent: string | undefined }) {
  const who = agent ?? "The agent";
  const said = attempt?.said;
  return (
    <div className="nothing-changed">
      <p className="nothing-changed-facts mono">{TEXT.facts}</p>
      {said === undefined ? (
        <p className="muted">{TEXT.saidNothing(who)}</p>
      ) : (
        <div className="nothing-changed-said">
          <p className="said-line">
            <span className="said-who">{TEXT.says(who)}</span>
            <span className="said-headline">
              <Inline text={said.headline} />
            </span>
          </p>
          {said.points.length > 0 && (
            <ul className="said-points">
              {said.points.map((point, index) => (
                <li key={index}>
                  <Inline text={point} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
