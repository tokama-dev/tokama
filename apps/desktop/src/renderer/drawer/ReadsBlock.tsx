// The repos an item reads, while it runs: a line per repo with its part, the branch and commit that
// are read, and what is sent where. The repo names, branches and commits come from the item's
// record and render as React text only.
import type { ItemRecord, Setup } from "@tokama/core";
import { shortCommit } from "../../shared/item-reads.js";
import { readerOf } from "../newwork/needs.js";
import { markOf } from "../ui/status.js";

const TEXT = {
  label: "Reads",
  repos: (count: number) => `${count} repos`,
  readOnly: "read-only · nothing is written",
  main: "main repo",
  also: "also read",
  cloud: (backend: string) => `code the agent reads → ${backend}`,
  local: "code the agent reads stays on this computer",
  note: "Each repo is read as it was at that commit when the item started. Later commits and uncommitted work are not read.",
} as const;

export function ReadsBlock({ item, setup }: { readonly item: ItemRecord; readonly setup: Setup | undefined }) {
  const reads = item.reads;
  if (reads === undefined) return null;
  const reader = readerOf(item, setup?.agents ?? []);
  const sent = reader === undefined || reader.cloud ? TEXT.cloud(reader?.backend ?? "a cloud agent") : TEXT.local;
  return (
    <section className="reads" aria-label={TEXT.label}>
      <h3 className="reads-head">
        <span>
          {TEXT.label} · {TEXT.repos(reads.length)}
        </span>
        <span className="reads-ro">{TEXT.readOnly}</span>
      </h3>
      <ul className="reads-list">
        {reads.map((read) => (
          <li key={read.repoId} className="reads-item">
            <span className="reads-line">
              <code className="mono reads-name">{read.repoId}</code>
              <span className="reads-part">{read.role === "main" ? TEXT.main : TEXT.also}</span>
              {read.branch !== undefined && (
                <span className="mono reads-at">
                  {read.branch}
                  {read.commit !== undefined && ` · ${shortCommit(read.commit)}`}
                </span>
              )}
            </span>
            <span className="reads-sent">
              {reader?.cloud !== false && (
                <span aria-hidden="true" className="reads-mark">
                  {markOf("pull_request").symbol}{" "}
                </span>
              )}
              {sent}
            </span>
          </li>
        ))}
      </ul>
      <p className="reads-note">{TEXT.note}</p>
    </section>
  );
}
