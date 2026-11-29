import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ITEM_EVENT_SCHEMA_VERSION, parseItemEvent } from "../../kernel/schemas/index.js";
import { upgradeLegacyItemEvent } from "../../kernel/schemas/legacy-item-log.js";
import { readLog } from "./log.js";
import { BUILD, created, events, HOST, ITEM, T0 } from "./testing/events.js";

// An `item_created` line as a development build wrote it, before "template" became "workflow".
const legacyLine = () => {
  const { workflowRef, workflow, ...rest } = created() as ReturnType<typeof created> & { workflowRef: string; workflow: unknown };
  return { ...rest, templateRef: workflowRef, template: workflow, schemaVersion: ITEM_EVENT_SCHEMA_VERSION, itemId: ITEM, seq: 0, hostId: HOST, at: T0 };
};

describe("an item log written with the old template keys", () => {
  it("is read as the same event as one written with the new keys", () => {
    const [current] = events([created()]);
    const read = parseItemEvent(legacyLine());
    expect(read.ok).toBe(true);
    expect(read.ok && read.value).toEqual(current);
  });

  it("is rejected when the old and the new key are both there", () => {
    const [current] = events([created()]);
    expect(parseItemEvent({ ...legacyLine(), workflowRef: (current as { workflowRef: string }).workflowRef }).ok).toBe(false);
  });

  it("leaves the other events and a line without old keys as they are", () => {
    const step = { type: "step_started", stepId: BUILD };
    expect(upgradeLegacyItemEvent(step)).toBe(step);
    const [current] = events([created()]);
    expect(upgradeLegacyItemEvent(current)).toBe(current);
    expect(upgradeLegacyItemEvent("text")).toBe("text");
  });

  it("is read from the file of the log", () => {
    const file = join(mkdtempSync(join(tmpdir(), "tokama-legacy-log-")), "events.jsonl");
    writeFileSync(file, `${JSON.stringify(legacyLine())}\n`);
    const log = readLog(file);
    expect(log.ok && log.value.events.map((event) => event.type)).toEqual(["item_created"]);
    expect(log.ok && log.value.events[0]).toMatchObject({ workflowRef: "orders-api/quick-fix" });
  });
});
