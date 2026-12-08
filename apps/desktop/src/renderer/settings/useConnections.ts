// The connections the engine lists, loaded when the page opens and again after a setup change or a retry.
import type { ConnectionsResult, Setup } from "@tokama/core";
import { useEffect, useState } from "react";
import type { ConnectionState, TokamaBridge } from "../../shared/bridge.js";

export type ConnectionsState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "loaded"; readonly data: ConnectionsResult };

/** `setup` is only a signal: a new one means connections or workflows changed, so the list is read again. */
export function useConnections(bridge: TokamaBridge, connection: ConnectionState, setup: Setup | undefined): { readonly state: ConnectionsState; readonly reload: () => void } {
  const [state, setState] = useState<ConnectionsState>({ status: "loading" });
  const [reloads, setReloads] = useState(0);
  const connected = connection.status === "connected";
  useEffect(() => {
    if (!connected) return;
    let current = true;
    bridge
      .query({ type: "connections" })
      .then((reply) => current && setState(reply.ok ? { status: "loaded", data: reply.data } : { status: "failed", message: reply.error.message }))
      .catch((error: unknown) => current && setState({ status: "failed", message: String(error) }));
    return () => {
      current = false;
    };
  }, [bridge, connected, setup, reloads]);
  return {
    state,
    // Read again and keep what is on screen until the answer arrives: the page saved itself.
    reload: () => setReloads((count) => count + 1),
  };
}
