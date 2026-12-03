// The MCP servers block of the repo dialog: which servers the repo's own files define (names only,
// as text), one switch that starts them for this repo, and, while it is on, the servers that are new
// or changed since the person turned it on, each with "Start it too". The dialog saves the switch with
// the rest of the form. A repo that defines no server has no block.
import type { RepoMcpServers } from "@tokama/core";
import { Fragment, useEffect, useId, useRef } from "react";
import { Button } from "../ui/Button.js";
import { markOf, StatusMark } from "../ui/status.js";
import { Switch } from "../ui/Switch.js";
import { nameList, type ShownName, serverCount, serversText } from "./mcp-view.js";

const TEXT = {
  label: "MCP servers",
  defines: (count: number) => `This repo defines ${serversText(count)}: `,
  inFiles: "· in ",
  and: " and ",
  more: (rest: number) => ` and ${rest} more`,
  start: (count: number) => `Start ${count === 1 ? "it" : "them"} for this repo`,
  hintOff: "Off: steps in this repo start only your own MCP servers. A server of the repo is a command or an address from the repo’s files; once started it runs on this machine with your access.",
  hintOn: "On: a step in this repo also starts these servers, when its agent has MCP servers on (Settings › Agents).",
  hintChanged: (started: string, waiting: string) => `On for ${started}. Save after “Start it too” to start ${waiting} as well.`,
  hintAllChanged: (waiting: string) => `On, but none of the servers you started is left unchanged. Save after “Start it too” to start ${waiting}.`,
  changedSince: "New or changed since you turned this on: ",
  notStarted: " · not started · ",
  startItToo: "Start it too",
  startThemToo: "Start them too",
  willStart: "Will start when you save: ",
} as const;

/** One server name as text: cut after 24 characters, the whole name on hover and for a screen reader. */
function Name({ name }: { readonly name: ShownName }) {
  return (
    <span className="mono" title={name.cut ? name.full : undefined}>
      {name.cut ? (
        <>
          <span aria-hidden="true">{name.text}</span>
          <span className="visually-hidden">{name.full}</span>
        </>
      ) : (
        name.text
      )}
    </span>
  );
}

/** Up to four names, then "and N more". */
function Names({ names, more = 0 }: { readonly names: readonly string[]; readonly more?: number }) {
  const { shown, rest } = nameList(names, more);
  return (
    <>
      {shown.map((name, index) => (
        <Fragment key={index}>
          {index > 0 && ", "}
          <Name name={name} />
        </Fragment>
      ))}
      {rest > 0 && TEXT.more(rest)}
    </>
  );
}

/** The names as one phrase of text, for a hint. */
const phrase = (names: readonly string[]): string => {
  const { shown, rest } = nameList(names);
  const texts = shown.map((name) => name.text);
  return rest > 0 ? `${texts.join(", ")} and ${rest} more` : texts.length > 1 ? `${texts.slice(0, -1).join(", ")} and ${texts.at(-1)}` : (texts[0] ?? "");
};

export interface McpFieldProps {
  /** What the repo's files define and what is stored. Shown only when it names a server. */
  readonly info: RepoMcpServers;
  /** The switch, as the form holds it now. */
  readonly on: boolean;
  readonly onFlip: () => void;
  /** Names the person chose to start too, not saved yet. */
  readonly startToo: readonly string[];
  readonly onStartToo: (names: readonly string[]) => void;
  /** Open with the switch focused, as the link on a result card does. */
  readonly focus?: boolean;
}

export function McpField({ info, on, onFlip, startToo, onStartToo, focus = false }: McpFieldProps) {
  const labelId = useId();
  const switchBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus) switchBox.current?.querySelector<HTMLElement>("[role=switch]")?.focus();
  }, [focus]);
  const count = serverCount(info);
  if (count === 0) return null;
  // Only while the servers are started, and until the form says otherwise: a switch turned off here forgets what was approved.
  const waiting = on && info.start ? info.changed.filter((name) => !startToo.includes(name)) : [];
  const chosen = on && info.start ? info.changed.filter((name) => startToo.includes(name)) : [];
  const started = info.names.filter((name) => !info.changed.includes(name));
  const hint = !on ? TEXT.hintOff : waiting.length === 0 ? TEXT.hintOn : started.length > 0 ? TEXT.hintChanged(phrase(started), phrase(waiting)) : TEXT.hintAllChanged(phrase(waiting));
  return (
    <div className="repo-field rd-mcp" role="group" aria-labelledby={labelId}>
      <span id={labelId} className="rd-label">
        {TEXT.label}
      </span>
      <span className="rd-mcp-line">
        {TEXT.defines(count)}
        <Names names={info.names} more={info.more} />{" "}
        <span className="rd-dim">
          {TEXT.inFiles}
          {info.files.map((file, index) => (
            <Fragment key={file}>
              {index > 0 && TEXT.and}
              <span className="mono">{file}</span>
            </Fragment>
          ))}
        </span>
      </span>
      {waiting.length > 0 && (
        <span className="rd-mcp-point">
          <StatusMark status={markOf("warning")} word="spoken" />{" "}
          <span>
            {TEXT.changedSince}
            <Names names={waiting} />
            {TEXT.notStarted}
            <Button variant="link" inline onClick={() => onStartToo([...startToo, ...waiting])}>
              {waiting.length === 1 ? TEXT.startItToo : TEXT.startThemToo}
            </Button>
          </span>
        </span>
      )}
      {chosen.length > 0 && (
        <span className="rd-mcp-point rd-dim">
          {TEXT.willStart}
          <Names names={chosen} />
        </span>
      )}
      <div ref={switchBox}>
        <Switch label={TEXT.start(count)} on={on} onFlip={onFlip} />
      </div>
      <span className="repo-hint">{hint}</span>
    </div>
  );
}
