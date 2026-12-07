// Which tools an agent step may call. A person ticks them from the last listing; a Test never
// ticks anything by itself.
import { err, ok, type Result } from "../../kernel/result/index.js";
import type { ConnectionTool } from "../../kernel/schemas/index.js";

/**
 * The new listing with the old ticks: a tool that is new is unticked, and a ticked tool the
 * server no longer lists is removed from the ticks and named in `gone`.
 */
export function applyListing(ticked: readonly string[], tools: readonly ConnectionTool[]): { tools: ConnectionTool[]; ticked: string[]; gone: string[] } {
  const listed = new Set(tools.map((tool) => tool.name));
  return { tools: [...tools], ticked: ticked.filter((name) => listed.has(name)), gone: ticked.filter((name) => !listed.has(name)) };
}

/** The ticks to keep (each once, in the listing's order), or why they are refused: a name that is not in the listing. */
export function checkTicks(listed: readonly string[], ticked: readonly string[]): Result<string[], string> {
  const known = new Set(listed);
  for (const name of ticked) {
    if (!known.has(name)) return err(`'${name.replace(/[^\x20-\x7e]/g, "?").slice(0, 60)}' is not a tool of the last listing. Test the connection to list its tools again.`);
  }
  const wanted = new Set(ticked);
  return ok(listed.filter((name) => wanted.has(name)));
}
