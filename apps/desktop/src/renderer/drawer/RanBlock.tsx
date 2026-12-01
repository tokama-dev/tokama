// "What ran" under the result card: one measured line counted from the item's log lines (commands,
// files changed, questions, errors) and a link that opens the Log tab. It follows "How it got here".
import type { ItemRecord } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { notCountedOf, ranText, sumRan } from "./log-view.js";

const TEXT = {
  label: "What ran",
  measured: "Tokama measured",
  open: "Open the log →",
} as const;

export function RanBlock({ item, onOpenLog }: { readonly item: Pick<ItemRecord, "steps">; readonly onOpenLog: () => void }) {
  const attempts = item.steps.flatMap((step) => step.attempts ?? []);
  const ran = sumRan(attempts);
  const line = ran === undefined ? undefined : ranText(ran, notCountedOf(attempts));
  if (line === undefined) return null;
  return (
    <section className="how" aria-label={TEXT.label}>
      <div className="how-head">
        <h3 className="rc-label">{TEXT.label}</h3>
        <span className="how-measured">{TEXT.measured}</span>
      </div>
      <p className="how-line">
        {line} ·{" "}
        <Button variant="link" onClick={onOpenLog}>
          {TEXT.open}
        </Button>
      </p>
    </section>
  );
}
