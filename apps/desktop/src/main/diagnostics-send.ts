// The Diagnostics page's load, Send all and Save as file. Load reads every waiting entry from the
// engine and keeps the text it gives the renderer for each; Send all and Save as file put out
// exactly those texts, for the ids the renderer names, and nothing else. The renderer can choose
// which of the shown entries, never the text, the URL or the headers. Send all is the manual send
// of a user who does not share: batches of mode "manual", with no support id and no list version.
// Electron only as types (the save dialog is passed in), so it is tested with a fake client and a
// local server.
// eslint-disable-next-line no-restricted-imports -- Save as file writes where the user chose in the save dialog, as a plain write, like any app.
import { writeFile } from "node:fs/promises";
import type { EngineClient } from "@tokama/client";
import { type Clock, type DiagnosticId, DiagnosticIdSchema, diagnosticsBody, entryText, eventsBatchText, postGzipJson, systemClock, utcDay } from "@tokama/core";
import type { SaveDialogOptions, SaveDialogReturnValue } from "electron";
import type { DiagnosticsLoad, DiagnosticsSaveResult, DiagnosticsSendResult } from "../shared/bridge.js";
import { BATCH_LIMIT_BYTES, failureReason, headerBytes, listPages, newBatchId, POST_TIMEOUT_MS, splitBatches } from "./event-batches.js";
import type { TelemetryUrls } from "./policy.js";
import { answerIsShare, manualSendable } from "./sharing-rules.js";

/** The most ids diagnostics_delete takes in one command. */
const DELETE_CHUNK = 1000;

/** More ids than a full store can hold. */
const MAX_IDS = 20_000;

export interface DiagnosticsServiceOptions {
  /** The connected client, or undefined when there is none. */
  readonly client: () => EngineClient | undefined;
  /** Undefined: this build sends nowhere (a development build without a local test server). */
  readonly urls: TelemetryUrls | undefined;
  /** Shows the save dialog and writes the text; "cancelled" when the user closed the dialog. */
  readonly saveFile: (text: string) => Promise<"saved" | "cancelled" | "failed">;
  readonly clock?: Clock;
  /** Default: postGzipJson. */
  readonly post?: typeof postGzipJson;
}

export interface DiagnosticsService {
  load(): Promise<DiagnosticsLoad>;
  send(ids: unknown): Promise<DiagnosticsSendResult>;
  save(ids: unknown): Promise<DiagnosticsSaveResult>;
}

export function diagnosticsService(options: DiagnosticsServiceOptions): DiagnosticsService {
  /** The texts of the last load, by id, in the order shown. */
  let shown = new Map<DiagnosticId, string>();
  let sending = false;
  /** Loads can overlap; only the one started last sets `shown`. */
  let loads = 0;

  /** The shown texts of the given ids, in the order shown; undefined for input that is not a list of ids. */
  const pick = (input: unknown): { ids: DiagnosticId[]; texts: string[] } | undefined => {
    if (!Array.isArray(input) || input.length > MAX_IDS || !input.every((id) => DiagnosticIdSchema.safeParse(id).success)) return undefined;
    const wanted = new Set<unknown>(input);
    const ids = [...shown.keys()].filter((id) => wanted.has(id));
    return { ids, texts: ids.map((id) => shown.get(id) as string) };
  };

  return {
    load: async () => {
      const client = options.client();
      if (client === undefined) return { ok: false, reason: "not_connected" };
      const load = ++loads;
      const listing = await listPages(client);
      if (listing === undefined) return { ok: false, reason: "unavailable" };
      const items = listing.entries.map((entry) => {
        const mark = listing.marks[entry.id];
        return { entry, text: entryText(entry), ...(mark !== undefined && { mark }) };
      });
      if (load === loads) shown = new Map(items.map((item) => [item.entry.id, item.text]));
      return { ok: true, items };
    },
    send: async (input) => {
      const asked = pick(input);
      if (sending) return { ok: false, reason: "busy", count: asked?.ids.length ?? 0 };
      if (asked === undefined || asked.ids.length === 0) return { ok: false, reason: "nothing", count: 0 };
      const client = options.client();
      if (client === undefined) return { ok: false, reason: "not_connected", count: asked.ids.length };
      if (options.urls === undefined) return { ok: false, reason: "no_receiver", count: asked.ids.length };
      const url = options.urls.events;
      const clock = options.clock ?? systemClock;
      sending = true;
      try {
        // The same entries go out by themselves under the support id while the answer is Share:
        // a copy with no id would tie a report id to it.
        const settings = await client.query({ type: "diagnostics_settings" });
        if (!settings.ok) return { ok: false, reason: "not_connected", count: asked.ids.length };
        if (answerIsShare(settings.data)) return { ok: false, reason: "sharing_on", count: asked.ids.length };
        // Only what is still waiting: an entry cleared since the page loaded is not sent, nor one a shared batch took.
        const listing = await listPages(client);
        if (listing === undefined) return { ok: false, reason: "not_connected", count: asked.ids.length };
        const still = new Set(manualSendable(listing.entries, listing.marks).map((entry) => entry.id));
        const ids = asked.ids.filter((id) => still.has(id));
        const total = ids.length;
        if (total === 0) return { ok: false, reason: "nothing", count: 0 };
        const reports: string[] = [];
        let sent = 0;
        let kept = 0;
        const facts = { machine: listing.machine, clis: listing.clis };
        const overhead = headerBytes({ mode: "manual", batchId: newBatchId(), sentAt: clock.now(), ...facts });
        for (const batch of splitBatches(ids.map((id) => ({ id, text: shown.get(id) as string })), overhead)) {
          // Read again before each post: an answer of Share during a long send must stop the rest.
          const now = await client.query({ type: "diagnostics_settings" });
          if (!now.ok) return { ok: false, reason: "not_connected", count: total - sent };
          if (answerIsShare(now.data)) return { ok: false, reason: "sharing_on", count: total - sent };
          const body = eventsBatchText({ mode: "manual", batchId: newBatchId(), sentAt: clock.now(), ...facts }, batch.map((item) => item.text));
          const posted = await (options.post ?? postGzipJson)({ url, text: body, maxBytes: BATCH_LIMIT_BYTES, timeoutMs: POST_TIMEOUT_MS, ...(options.clock !== undefined && { clock: options.clock }) });
          if (!posted.ok) {
            const reason = failureReason(posted.error);
            const detail = reason === "rejected" && posted.error.kind === "status" ? posted.error.reason : undefined;
            const count = total - sent;
            return detail === undefined ? { ok: false, reason, count } : { ok: false, reason, count, detail };
          }
          reports.push(posted.value.id);
          sent += batch.length;
          // Stored: remove exactly what was sent; entries recorded since stay. A delete that fails
          // leaves its entries listed and says so; a later Send all sends them again, and the
          // receiver ignores the copies.
          const batchIds = batch.map((item) => item.id);
          for (let start = 0; start < batchIds.length; start += DELETE_CHUNK) {
            const chunk = batchIds.slice(start, start + DELETE_CHUNK);
            const deleted = await client.command({ type: "diagnostics_delete", ids: chunk }).catch(() => undefined);
            if (deleted?.ok === true) for (const id of chunk) shown.delete(id);
            else kept += chunk.length;
          }
        }
        return kept === 0 ? { ok: true, sent, reports } : { ok: true, sent, kept, reports };
      } finally {
        sending = false;
      }
    },
    save: async (input) => {
      const picked = pick(input);
      if (picked === undefined || picked.ids.length === 0) return { ok: false, reason: "nothing" };
      const saved = await options.saveFile(diagnosticsBody(picked.texts));
      return saved === "saved" ? { ok: true } : { ok: false, reason: saved };
    },
  };
}

/**
 * Save as file: the system save dialog, then the text as it is. "failed" when it could not be
 * written; the reason stays in the main process's output.
 */
export async function saveToFile(
  text: string,
  show: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>,
  today: Date,
  write: (path: string, text: string) => Promise<void> = (path, data) => writeFile(path, data, { mode: 0o600 }),
): Promise<"saved" | "cancelled" | "failed"> {
  const day = utcDay(today.getTime());
  const result = await show({ title: "Save diagnostics", defaultPath: `tokama-diagnostics-${day}.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
  if (result.canceled || result.filePath === undefined || result.filePath === "") return "cancelled";
  try {
    await write(result.filePath, text);
    return "saved";
  } catch (error) {
    console.error("could not save diagnostics:", error);
    return "failed";
  }
}
