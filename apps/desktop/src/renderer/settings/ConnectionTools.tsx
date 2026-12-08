// The tools of a connection: one row per tool with a tick box, the server's own description and
// the hint "reads only" when the server gives it. Tool names and descriptions come from the
// server: they are React text only, never HTML or Markdown.
import type { ConnectionTool } from "@tokama/core";
import { Button } from "../ui/Button.js";
import { Pill } from "../ui/Pill.js";
import { Table } from "../ui/Table.js";
import { readOnlyTools, tickedCount } from "./connectionsModel.js";

const TEXT = {
  heading: "Tools agents may call",
  hint: "Nothing is ticked on a new connection. An agent gets only the ticked tools. A tool that changes something is never called by an agent: Tokama calls it itself, after your OK.",
  tickReads: "Tick the ones the server says only read",
  none: "No tool is listed yet. Test the connection to list its tools.",
  caption: "Tools of this connection",
  tool: "Tool",
  description: "The server’s own description",
  says: "Server says",
  readsOnly: "reads only",
  noHint: "–",
  isNew: "new",
  call: (name: string) => `Agents may call ${name}`,
} as const;

export interface ConnectionToolsProps {
  readonly tools: readonly ConnectionTool[];
  readonly ticked: ReadonlySet<string>;
  /** Tools that the last Test found and the one before did not list. */
  readonly added: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (ticked: ReadonlySet<string>) => void;
}

export function ConnectionTools({ tools, ticked, added, disabled, onChange }: ConnectionToolsProps) {
  const flip = (name: string) => {
    const next = new Set(ticked);
    if (!next.delete(name)) next.add(name);
    onChange(next);
  };
  const reads = readOnlyTools(tools);
  return (
    <div className="cx-field" role="group" aria-labelledby="cx-tools-heading">
      <div className="cx-tools-head">
        <h3 id="cx-tools-heading">{TEXT.heading}</h3>
        {tools.length > 0 && <span className="cx-muted">{tickedCount(tools.filter((tool) => ticked.has(tool.name)).length, tools.length)}</span>}
        {reads.length > 0 && !disabled && (
          <Button variant="link" className="cx-push" onClick={() => onChange(new Set([...ticked, ...reads]))}>
            {TEXT.tickReads}
          </Button>
        )}
      </div>
      <p className="cx-hint">{TEXT.hint}</p>
      {tools.length === 0 ? (
        <p className="cx-note-line">{TEXT.none}</p>
      ) : (
        <Table caption={TEXT.caption}>
          <thead>
            <tr>
              <th scope="col">
                <span className="visually-hidden">Ticked</span>
              </th>
              <th scope="col">{TEXT.tool}</th>
              <th scope="col">{TEXT.description}</th>
              <th scope="col">{TEXT.says}</th>
            </tr>
          </thead>
          <tbody>
            {tools.map((tool) => (
              <tr key={tool.name}>
                <td className="cx-tick">
                  <input type="checkbox" checked={ticked.has(tool.name)} disabled={disabled} aria-label={TEXT.call(tool.name)} onChange={() => flip(tool.name)} />
                </td>
                <td className="mono cx-tool-name">
                  {tool.name}
                  {added.includes(tool.name) && (
                    <>
                      {" "}
                      <Pill>{TEXT.isNew}</Pill>
                    </>
                  )}
                </td>
                <td className="cx-tool-text">{tool.description}</td>
                <td className="cx-muted">{tool.readHint === true ? TEXT.readsOnly : TEXT.noHint}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  );
}
