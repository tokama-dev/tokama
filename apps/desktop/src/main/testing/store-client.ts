// For tests of what sends diagnostics: an engine client that answers the diagnostics queries and
// commands from a real DiagnosticsStore, so marks, the unsent filter and the sharing settings
// behave as in the engine. `calls` lists each command that came, in order.
import type { EngineClient } from "@tokama/client";
import type { DiagnosticId, DiagnosticsStore } from "@tokama/core";

type SettingsChange = Parameters<DiagnosticsStore["updateSettings"]>[0];

export interface StoreClient {
  readonly client: EngineClient;
  readonly calls: Record<string, unknown>[];
}

export function storeClient(store: DiagnosticsStore): StoreClient {
  const calls: StoreClient["calls"] = [];
  const client = {
    query: async (query: { type: string; unsent?: true; until?: number }) => {
      if (query.type === "diagnostics_settings") return { ok: true, data: store.settings() };
      if (query.type === "diagnostics_list") return { ok: true, data: store.list({ ...(query.unsent === true && { unsent: true as const }), ...(query.until !== undefined && { until: query.until }) }) };
      return { ok: false, error: { code: "not_implemented", message: query.type } };
    },
    command: async (command: { type: string; ids?: DiagnosticId[]; result?: "sent" | "refused" } & SettingsChange) => {
      calls.push({ ...command });
      switch (command.type) {
        case "diagnostics_delete":
          return { ok: true, data: { deleted: store.delete({ ids: command.ids ?? [] }) } };
        case "diagnostics_mark_sent":
          return { ok: true, data: { marked: store.markSent(command.ids ?? [], command.result ?? "sent") } };
        case "diagnostics_settings": {
          const { sharing, forget, asked, resetSupportId, includeEarlier, forgetDone, collect, crashSeen } = command;
          return { ok: true, data: store.updateSettings({ sharing, forget, asked, resetSupportId, includeEarlier, forgetDone, collect, crashSeen } as SettingsChange) };
        }
        default:
          return { ok: false, error: { code: "not_implemented", message: command.type } };
      }
    },
  };
  return { client: client as unknown as EngineClient, calls };
}
