// The diagnostics entries, the settings (the collect switch and the sharing answer), the sharing info
// and the sender's status, loaded when the page opens and again on a diagnostics_changed or
// setup_changed event. While the page is open the sender's status is read again every few seconds:
// a send by itself makes no engine event when it starts or fails. Also whether a crash entry waits,
// for the rail's mark.
import type { DiagnosticsSettings } from "@tokama/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionState, DiagnosticsItem, SharingInfo, SharingStatus, TokamaBridge } from "../../shared/bridge.js";

/** How often the page reads the sender's status while it is open. A read of the main process's own state, not a call out. */
export const STATUS_EVERY_MS = 10_000;
const IDLE: SharingStatus = { sending: false };

export type DiagnosticsState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "loaded"; readonly items: readonly DiagnosticsItem[]; readonly collect: boolean | undefined; readonly settings: DiagnosticsSettings | undefined; readonly info: SharingInfo | undefined; readonly sender: SharingStatus };

/** `reload` resolves once the list it asked for is shown (or failed). */
export function useDiagnostics(bridge: TokamaBridge, connection: ConnectionState): { readonly state: DiagnosticsState; readonly reload: () => Promise<void> } {
  const [state, setState] = useState<DiagnosticsState>({ status: "loading" });
  // Loads can overlap; only the one started last is shown.
  const latest = useRef(0);
  const connected = connection.status === "connected";
  const reload = useCallback(async () => {
    const load = ++latest.current;
    const next: DiagnosticsState = await Promise.all([bridge.loadDiagnostics(), bridge.query({ type: "diagnostics_settings" }), bridge.getSharing().catch(() => undefined), bridge.getSharingStatus().catch(() => IDLE)])
      .then(
        ([loaded, settings, info, sender]): DiagnosticsState =>
          loaded.ok ? { status: "loaded", items: loaded.items, collect: settings.ok ? settings.data.collect : undefined, settings: settings.ok ? settings.data : undefined, info, sender } : { status: "failed" },
      )
      .catch((): DiagnosticsState => ({ status: "failed" }));
    if (load === latest.current) setState(next);
  }, [bridge]);
  // The sender's status alone, without a new list.
  useEffect(() => {
    if (!connected) return;
    let current = true;
    const timer = setInterval(() => {
      void bridge.getSharingStatus().then(
        (sender) => current && setState((was) => (was.status === "loaded" && (was.sender.sending !== sender.sending || JSON.stringify(was.sender.failing) !== JSON.stringify(sender.failing)) ? { ...was, sender } : was)),
        () => undefined,
      );
    }, STATUS_EVERY_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [bridge, connected]);
  useEffect(() => bridge.onEvent(({ event }) => (event.type === "diagnostics_changed" || event.type === "setup_changed") && connected && void reload()), [bridge, connected, reload]);
  useEffect(() => {
    if (connected) void reload();
    // Unmounting or losing the engine drops a load still on its way.
    return () => {
      latest.current++;
    };
  }, [connected, reload]);
  return { state, reload };
}

/**
 * Whether a crash entry waits to be sent or deleted, for the rail's mark on Settings; false without an
 * engine. A kept entry counts also while collecting is off: it still waits for the user's answer.
 */
export function useDiagnosticsWaiting(bridge: TokamaBridge, connection: ConnectionState): boolean {
  const [waiting, setWaiting] = useState(false);
  const [reloads, setReloads] = useState(0);
  const connected = connection.status === "connected";
  useEffect(() => bridge.onEvent(({ event }) => event.type === "diagnostics_changed" && setReloads((n) => n + 1)), [bridge]);
  useEffect(() => {
    if (!connected) return setWaiting(false);
    let current = true;
    // While sharing is on the crash entry goes by itself, so nothing waits for an answer; entries a send took are not waiting either.
    bridge
      .query({ type: "diagnostics_settings" })
      .then(async (settings) => (settings.ok && settings.data.sharing.answer === "share" ? false : bridge.query({ type: "diagnostics_list", types: ["crash"], unsent: true, limit: 1 }).then((reply) => reply.ok && reply.data.entries.length > 0)))
      .then((value) => current && setWaiting(value))
      .catch(() => current && setWaiting(false));
    return () => {
      current = false;
    };
  }, [bridge, connected, reloads]);
  return waiting;
}
