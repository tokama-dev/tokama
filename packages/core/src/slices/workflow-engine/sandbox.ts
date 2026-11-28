import { realpathSync } from "node:fs";
import { PACKAGE_REGISTRY_HOSTS, type SandboxSpec } from "../../kernel/sandbox/index.js";

/**
 * The sandbox of a step's agent call, built here and nowhere else, from the item and never from
 * the agent's text: commands write only the item's folder and reach only the package registries.
 * `readOnlyCopies` are folders inside it that commands may read but never change (an item that
 * reads several repos: the item's own worktree too, so a command writes nothing in any repo). Each
 * is listed under its real path as well, so a link in the path cannot hide it from the sandbox.
 */
export function sandboxFor(folder: string, readOnlyCopies: readonly string[] = []): SandboxSpec {
  const readOnlyRoots = [...new Set(readOnlyCopies.flatMap((copy) => [copy, realOr(copy)]))];
  return { writableRoot: folder, readOnlyRoots, network: { allow: [...PACKAGE_REGISTRY_HOSTS], unlisted: "deny" } };
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
