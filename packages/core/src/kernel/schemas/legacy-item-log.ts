// Item logs written by development builds before "template" became "workflow" start with an
// `item_created` event that carries `templateRef` and `template`. They are read as `workflowRef`
// and `workflow`; every new event is written with the new keys, so the old ones never come back.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The event with the old keys of `item_created` renamed; any other input is returned as it is. */
export function upgradeLegacyItemEvent(input: unknown): unknown {
  if (!isRecord(input) || input["type"] !== "item_created") return input;
  const { templateRef, template, ...rest } = input;
  // A key of each kind at once is not an old log: the schema rejects it.
  if ((templateRef === undefined && template === undefined) || "workflowRef" in rest || "workflow" in rest) return input;
  return { ...rest, ...(templateRef !== undefined ? { workflowRef: templateRef } : {}), ...(template !== undefined ? { workflow: template } : {}) };
}
