// The read-only flow diagram of a template: Start, the steps, Finish, in one row, with a line for
// each loop. A retry, or a back to its own step, loops over that step (drawn above, limited by
// attempts); a back to an earlier step is drawn below, one level deeper per loop so the lines do
// not cross, and is limited by round trips. Pure geometry, tested without React; the component
// only draws it.
import type { TemplateStepView, TemplateView } from "@tokama/core";
import { retryWords } from "./describe.js";
import { attempts, ROUND_TRIPS } from "./limits.js";

/** The width the flow is laid out to until the pane has been measured. */
export const DEFAULT_WIDTH = 720;
/** A step box never gets narrower than this; the flow scrolls sideways instead. */
export const MIN_BOX = 100;
/** Below this a box puts the tool label under the agent's ring, over the box's full width. */
const COMPACT_BELOW = 150;
export const BOX_HEIGHT = 80;
export const COMPACT_BOX_HEIGHT = 96;
const PILL_WIDTH = 56;
const PILL_HEIGHT = 32;
const GAP = 24;
const SELF_ROOM = 52;
const BACK_ROOM = 44;
const BACK_STEP = 26;

export interface FlowNode {
  readonly key: string;
  readonly label: string;
  readonly kind: "start" | "step" | "finish";
  /** The step's id, for a step box. */
  readonly stepId?: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FlowLoop {
  readonly kind: "self" | "back";
  /** Node indexes: Start is 0, the first step 1. */
  readonly from: number;
  readonly to: number;
  readonly label: string;
  /** SVG path of the line, and of its arrow head at `to`. */
  readonly path: string;
  readonly head: string;
  /** The label's centre. */
  readonly labelX: number;
  readonly labelY: number;
}

export interface Flow {
  readonly width: number;
  readonly height: number;
  /** The top of the node row. */
  readonly top: number;
  /** The height of a step box. */
  readonly boxHeight: number;
  /** The box is too narrow to put the tool label beside the agent's name. */
  readonly compact: boolean;
  readonly nodes: readonly FlowNode[];
  /** Arrows between neighbours: from x1 to x2 at the row's middle. */
  readonly arrows: readonly { readonly x1: number; readonly x2: number; readonly y: number }[];
  readonly loops: readonly FlowLoop[];
  /** The whole diagram in words, for screen readers. */
  readonly description: string;
}


interface LoopSpec {
  readonly kind: "self" | "back";
  readonly from: number;
  readonly to: number;
  readonly label: string;
  readonly words: string;
}

function loopsOf(steps: readonly TemplateStepView[]): LoopSpec[] {
  const index = (id: string) => steps.findIndex((step) => step.id === id) + 1;
  const loops: LoopSpec[] = [];
  steps.forEach((step, i) => {
    const at = i + 1;
    const failing = step.doneWhen === "checks pass" ? "checks fail" : "fails";
    const whenFailing = step.doneWhen === "checks pass" ? "when its checks fail" : "when it fails";
    // The labels say what the table's "If it fails" cell says, after what set the loop off.
    const failedRetry = (): LoopSpec => ({ kind: "self", from: at, to: at, label: `${failing} · ${retryWords(step.ifFailed, step, steps)}`, words: `${step.name} tries again ${whenFailing}, up to ${attempts(step.maxAttempts)}` });
    // A reviewer step is decided only by its changes-requested rule; its failure rule is never drawn.
    if (step.doneWhen !== "reviewer approves") {
      if (step.ifFailed.action === "retry") {
        loops.push(failedRetry());
      } else if (step.ifFailed.action === "back") {
        const to = index(step.ifFailed.stepId);
        const target = steps[to - 1]?.name ?? step.ifFailed.stepId;
        loops.push(
          to === at
            ? failedRetry()
            : { kind: "back", from: at, to, label: `${failing} · ${retryWords(step.ifFailed, step, steps)}`, words: `${step.name} sends the work back to ${target} ${whenFailing} and runs again after it, up to ${ROUND_TRIPS} round trips, then asks you` },
        );
      }
    }
    if (step.ifChangesRequested?.action === "back") {
      const to = index(step.ifChangesRequested.stepId);
      const target = steps[to - 1]?.name ?? step.ifChangesRequested.stepId;
      const label = `changes asked · ${retryWords(step.ifChangesRequested, step, steps)}`;
      loops.push(
        to === at
          ? { kind: "self", from: at, to, label, words: `${step.name} tries again when it asks for changes, up to ${attempts(step.maxAttempts)}` }
          : { kind: "back", from: at, to, label, words: `${step.name} sends the work back to ${target} when it asks for changes and checks again after each fix, up to ${ROUND_TRIPS} round trips, then asks you` },
      );
    }
  });
  return loops;
}

/**
 * The flow laid out to `available` px: Start and Finish as small pills, the steps sharing the rest
 * of the width in boxes of one size. A box never gets narrower than MIN_BOX, so a long template is
 * wider than `available` and the page scrolls it sideways.
 */
export function flowOf(template: Pick<TemplateView, "steps">, available: number = DEFAULT_WIDTH): Flow {
  const specs = loopsOf(template.steps);
  const selfAbove = specs.some((loop) => loop.kind === "self");
  const backs = specs.filter((loop) => loop.kind === "back").length;
  const count = template.steps.length;
  const boxWidth = Math.max(MIN_BOX, Math.floor((available - 2 * PILL_WIDTH - (count + 1) * GAP) / count));
  const compact = boxWidth < COMPACT_BELOW;
  const boxHeight = compact ? COMPACT_BOX_HEIGHT : BOX_HEIGHT;
  const top = selfAbove ? SELF_ROOM : 12;
  const bottom = top + boxHeight;
  const middle = top + boxHeight / 2;
  const width = 2 * PILL_WIDTH + (count + 1) * GAP + count * boxWidth;

  const pill = (key: "start" | "finish", label: string, x: number): FlowNode => ({ key, label, kind: key, x, y: middle - PILL_HEIGHT / 2, width: PILL_WIDTH, height: PILL_HEIGHT });
  const nodes: FlowNode[] = [pill("start", "Start", 0)];
  let at = PILL_WIDTH + GAP;
  for (const step of template.steps) {
    nodes.push({ key: `step:${step.id}`, label: step.name, kind: "step", stepId: step.id, x: at, y: top, width: boxWidth, height: boxHeight });
    at += boxWidth + GAP;
  }
  nodes.push(pill("finish", "Finish", at));
  const centre = (i: number) => nodes[i]!.x + nodes[i]!.width / 2;
  const arrows = nodes.slice(1).map((next, i) => ({ x1: nodes[i]!.x + nodes[i]!.width, x2: next.x, y: middle }));

  // Shorter back lines run nearer the row and longer ones below them, so no two lines cross.
  const bySpan = specs.filter((spec) => spec.kind === "back").sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to));
  const depthOf = new Map(bySpan.map((spec, depth) => [spec, depth]));
  const loops = specs.map((spec): FlowLoop => {
    const line = { kind: spec.kind, from: spec.from, to: spec.to, label: spec.label };
    if (spec.kind === "self") {
      const c = centre(spec.from);
      const a = c + 16;
      const b = c - 16;
      const lift = top - 40;
      return {
        ...line,
        path: `M${a} ${top} C${a + 26} ${lift} ${b - 26} ${lift} ${b} ${top}`,
        head: `M${b - 5} ${top - 7} L${b} ${top} L${b + 5} ${top - 6}`,
        labelX: c,
        labelY: 10,
      };
    }
    const drop = bottom + BACK_ROOM - 10 + (depthOf.get(spec) ?? 0) * BACK_STEP;
    const fx = centre(spec.from);
    const tx = centre(spec.to);
    return {
      ...line,
      path: `M${fx} ${bottom} C${fx} ${drop} ${tx} ${drop} ${tx} ${bottom}`,
      head: `M${tx - 5} ${bottom + 7} L${tx} ${bottom} L${tx + 5} ${bottom + 7}`,
      labelX: (fx + tx) / 2,
      labelY: drop - 4,
    };
  });

  const height = bottom + (backs > 0 ? BACK_ROOM + (backs - 1) * BACK_STEP + 12 : 12);
  const path = nodes.map((node) => node.label).join(" → ");
  const description = specs.length === 0 ? `${path}. No loops.` : `${path}. Loops: ${specs.map((loop) => loop.words).join("; ")}.`;
  return { width, height, top, boxHeight, compact, nodes, arrows, loops, description };
}
