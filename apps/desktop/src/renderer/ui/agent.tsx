// Who runs a step, as the board shows it everywhere: its name, in grey, or in the agent's colour where
// the screen says who works (the first three agents get a colour by the order they were added; later
// ones and Tokama itself stay neutral). The colour only ever tints the name's text. An agent is its own
// icon and its name; the AI tool it runs on is a separate thing, marked by a neutral monogram.
import type { AiCliId } from "@tokama/core";
import { type CSSProperties, type ReactNode, useId } from "react";
import { backendOf } from "../brand/backends/index.js";
import { Tooltip } from "./Tooltip.js";
import { useEscapeDismiss, useHostTip, useTip } from "./useTip.js";

/** 1, 2 or 3 for the first three agents; "neutral" for later ones, unknown ones and Tokama. */
export type AgentHue = 1 | 2 | 3 | "neutral";

/** The colour of an agent by its place in the setup's agent list. */
export function agentHue(agentId: string | undefined, agents: readonly { readonly id: string }[]): AgentHue {
  const index = agentId === undefined ? -1 : agents.findIndex((agent) => agent.id === agentId);
  return index >= 0 && index < 3 ? ((index + 1) as 1 | 2 | 3) : "neutral";
}

export interface AgentNameProps {
  readonly name: string;
  readonly hue: AgentHue;
  /** Tint the name with the agent's colour; grey (the surrounding text) by default. */
  readonly coloured?: boolean;
}

/** An agent's name as text: nothing else, so it reads well in a sentence or a line of facts. */
export function AgentName({ name, hue, coloured = false }: AgentNameProps) {
  return (
    <span className="agent-name" data-agent={coloured ? hue : undefined}>
      {name}
    </span>
  );
}

/**
 * The icon of an AI tool: its official icon, or its neutral monogram when it has none (Ollama). It marks
 * the tool only, never an agent.
 * `named` gives the mark the tool's name for assistive tech and as a hover title, because the mark then
 * stands alone; leave it off when the name stands next to it. `hoverName` false keeps the accessible name
 * but drops the title, for a mark inside something that opens its own tooltip.
 * `size` is in px and stays below the app's own mark (22px in the rail).
 */
export function BackendMark({ cliId, named = false, hoverName = named, size = 12 }: { readonly cliId: AiCliId; readonly named?: boolean; readonly hoverName?: boolean; readonly size?: 12 | 16 | 20 }) {
  const { name, monogram, iconUrl, iconScale } = backendOf(cliId);
  if (iconUrl !== undefined) {
    // A file with wide clear space is drawn in a larger box and pulled back with a negative margin, so the row keeps its height.
    const box = Math.round(size * iconScale);
    const style = box === size ? undefined : ({ "--bm-pad": `${(size - box) / 2}px` } as CSSProperties);
    return <img className="backend-mark" src={iconUrl} alt={named ? name : ""} title={hoverName ? name : undefined} width={box} height={box} style={style} />;
  }
  return named ? (
    <span className="backend-mono mono" role="img" aria-label={name} title={hoverName ? name : undefined}>
      {monogram}
    </span>
  ) : (
    <span className="backend-mono mono" aria-hidden="true">
      {monogram}
    </span>
  );
}

/** How a tool's icon says its name: in its own tooltip, in the tooltip of the button around it, in a plain `title`, or only to assistive tech. */
export type ToolTipMode = "own" | "host" | "title" | "none";

/**
 * An AI tool beside other text: its official icon alone, with the name in the shared tooltip and as the
 * accessible name. `own` makes the icon a tab stop that opens the tooltip on hover and focus; `host` opens it
 * with the button that holds the icon (a list row); `title` is for a mark inside a tooltip; `none` is for
 * a mark inside a button whose own tooltip already names the tool. A tool without an icon (Ollama) keeps its
 * monogram and writes its name.
 */
export function ToolMark({ cliId, size = 12, tip = "own" }: { readonly cliId: AiCliId; readonly size?: 12 | 16 | 20; readonly tip?: ToolTipMode }) {
  const { name, iconUrl } = backendOf(cliId);
  const own = useTip(undefined);
  useEscapeDismiss(own.open, own.dismiss);
  const host = useHostTip(tip === "host" && iconUrl !== undefined);
  const id = useId();
  const anchor = `--tool-${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  if (iconUrl === undefined) {
    return (
      <>
        <BackendMark cliId={cliId} size={size} /> {name}
      </>
    );
  }
  if (tip === "title" || tip === "none") return <BackendMark cliId={cliId} size={size} named hoverName={tip === "title"} />;
  const open = tip === "own" ? own.open : host.open;
  return (
    <>
      <span ref={host.ref} className="tool-mark" role="img" aria-label={name} tabIndex={tip === "own" ? 0 : undefined} style={{ anchorName: anchor } as CSSProperties} {...(tip === "own" ? own.triggers : {})}>
        <BackendMark cliId={cliId} size={size} named hoverName={false} />
      </span>
      {open && (
        <Tooltip id={id} anchor={anchor} className="tool-mark-tip" decorative>
          {name}
        </Tooltip>
      )}
    </>
  );
}

export interface AgentChipProps {
  readonly agent: { readonly name: string; readonly hue: AgentHue };
  /** The screen's class for the chip's place in its row. */
  readonly className?: string | undefined;
  /** Cut a long name with an ellipsis instead of wrapping. */
  readonly ellipsis?: boolean;
  /** Tint the name with the agent's colour. */
  readonly coloured?: boolean;
  /** What follows the name. */
  readonly children?: ReactNode;
}

/** The agent's name, then anything the screen adds. */
export function AgentChip({ agent, className, ellipsis = false, coloured = false, children }: AgentChipProps) {
  const name = <AgentName name={agent.name} hue={agent.hue} coloured={coloured} />;
  return (
    <span className={["agent-chip", className].filter(Boolean).join(" ")}>
      {ellipsis ? <span className="ellipsis">{name}</span> : name}
      {children}
    </span>
  );
}
