// Test helpers: build item events without repeating the envelope.
import {
  ITEM_EVENT_SCHEMA_VERSION,
  parseItemEvent,
  WorkflowRecordSchema,
  type HostId,
  type ItemEvent,
  type ItemEventBody,
  type ItemId,
  type RepoId,
  type StepId,
  type WorkflowRecord,
  type WorkflowRef,
} from "../../../kernel/schemas/index.js";
import { workflowSnapshot } from "../store.js";

export const HOST = "host_0190a000-0000-7000-8000-000000000001" as HostId;
export const OTHER_HOST = "host_0190a000-0000-7000-8000-000000000002" as HostId;
export const ITEM = "item_0190a000-0000-7000-8000-00000000000a" as ItemId;
export const DECISION = "decision_0190a000-0000-7000-8000-00000000000d";
export const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);
export const BUILD = "build" as StepId;
export const REVIEW = "review" as StepId;
export const WORKFLOW_REF = "orders-api/quick-fix" as WorkflowRef;
const step = (id: string, agentId: string) => ({
  id,
  name: id,
  agentId,
  instructions: { text: `Do the ${id} step.` },
  doneWhen: "agent finishes",
  ifFailed: { action: "ask" },
  maxAttempts: 1,
  data: "none",
  sees: [],
  connections: [],
  commands: [],
});
/** A valid workflow with the steps `build` and `review`. */
export const WORKFLOW: WorkflowRecord = WorkflowRecordSchema.parse({
  schemaVersion: 2,
  ref: WORKFLOW_REF,
  id: "quick-fix",
  source: { kind: "repo", repoId: "orders-api", file: ".tokama/workflows/quick-fix.yaml" },
  name: "Quick fix",
  uses: { repos: { picked: "edit", named: [] }, connections: [], commands: [] },
  start: { needs: ["text", "repo"], askBeforeCloud: false, notify: false },
  steps: [step("build", "builder"), step("review", "reviewer")],
  finish: ["commit"],
});

export const created = (): ItemEventBody => ({
  type: "item_created",
  workflowRef: WORKFLOW_REF,
  workflow: workflowSnapshot(WORKFLOW),
  title: "Fix the checkout timeout",
  text: "Checkout times out after 30 s",
  repoIds: ["orders-api" as RepoId],
  steps: [{ id: BUILD }, { id: REVIEW }],
});

/** Wraps bodies in envelopes: seq from 0, one second apart, all from HOST unless given. */
export function events(bodies: readonly ItemEventBody[], options: { hostId?: HostId; itemId?: ItemId } = {}): ItemEvent[] {
  return bodies.map((body, seq) => {
    const parsed = parseItemEvent({
      ...body,
      schemaVersion: ITEM_EVENT_SCHEMA_VERSION,
      itemId: options.itemId ?? ITEM,
      seq,
      hostId: options.hostId ?? HOST,
      at: T0 + seq * 1000,
    });
    if (!parsed.ok) throw new Error(`bad test event ${body.type}: ${JSON.stringify(parsed.error.issues)}`);
    return parsed.value;
  });
}
