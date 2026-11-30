// "Open the folder" on a read copy Tokama kept: opens the copy's folder in the system's file
// manager. The renderer names the copy by item and repo, never by a path. The main process asks
// the engine for the folder with a query its window may not send, and opens it only when it is
// a real folder (not a link) named for that repo and holding a git worktree entry, so a path that
// passes nothing else never reaches `shell.openPath`.
import type { QueryReply } from "@tokama/client";
import { parseQuery, type QueryType } from "@tokama/core";
import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";
import type { OpenResult, ReadCopyName } from "../shared/bridge.js";

export interface ReadCopyFolderDeps {
  /** Sends a query to the engine, main-only ones included. */
  readonly query: (input: unknown) => Promise<QueryReply<QueryType>>;
  /** Electron's `shell.openPath`: resolves to an error message, or "" when the folder opened. */
  readonly openPath: (path: string) => Promise<string>;
}

/** The real folder to open, or why it may not be opened. `repoId` is the validated id the folder must be named for. */
export function openableCopyFolder(path: string, repoId: string): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } {
  const refuse = (why: string) => ({ ok: false as const, message: `Tokama does not open ${basename(path) || "this folder"}: ${why}.` });
  if (!isAbsolute(path) || normalize(path) !== path) return refuse("its path is not a plain full path");
  let real: string;
  try {
    if (lstatSync(path).isSymbolicLink()) return refuse("it is a link");
    real = realpathSync(path);
    if (!lstatSync(real).isDirectory()) return refuse("it is not a folder");
    // A worktree has a `.git` file, never a link.
    const entry = lstatSync(join(real, ".git"));
    if (entry.isSymbolicLink()) return refuse("it is not a read copy");
  } catch {
    return refuse("it is not there");
  }
  if (basename(real) !== repoId) return refuse("it is not the copy of that repo");
  return { ok: true, path: real };
}

/** Opens the read copy the engine has for `{ itemId, repoId }`; `input` comes from the renderer. */
export async function openReadCopy(input: unknown, deps: ReadCopyFolderDeps): Promise<OpenResult> {
  if (typeof input !== "object" || input === null) return { ok: false, message: "No folder was named." };
  const { itemId, repoId } = input as Partial<Record<keyof ReadCopyName, unknown>>;
  const query = parseQuery({ type: "read_copy_path", itemId, repoId });
  if (!query.ok || query.value.type !== "read_copy_path") return { ok: false, message: "No folder was named." };
  const reply = await deps.query(query.value);
  if (!reply.ok) return { ok: false, message: reply.error.message };
  const path = (reply.data as { path?: unknown }).path;
  if (typeof path !== "string") return { ok: false, message: "This folder is not on this machine." };
  // The name the folder must have comes from the validated query, never from the path the engine sent.
  const checked = openableCopyFolder(path, query.value.repoId);
  if (!checked.ok) return checked;
  const failure = await deps.openPath(checked.path);
  return failure === "" ? { ok: true } : { ok: false, message: `The folder did not open: ${failure}` };
}
