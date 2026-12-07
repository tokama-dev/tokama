// Where a Claude Code call's model requests go. By default to Anthropic. A base URL, or a switch to a
// cloud provider's own service (Bedrock, Vertex, Foundry), sends them elsewhere: then no company is named.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CLAUDE_PROVIDER = "Anthropic";

const ROUTING = /^(?:ANTHROPIC_(?:BASE_URL|BEDROCK_BASE_URL|VERTEX_BASE_URL|FOUNDRY_BASE_URL|FOUNDRY_RESOURCE)|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY))$/;
const MAX_SETTINGS_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the `env` block of the person's own `settings.json` sets one of the routing variables. A file that cannot be read says no. */
function settingsRoute(configDir: string): boolean {
  try {
    const text = readFileSync(join(configDir, "settings.json"), "utf8");
    if (text.length > MAX_SETTINGS_BYTES) return false;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && isRecord(parsed["env"]) && Object.keys(parsed["env"]).some((name) => ROUTING.test(name));
  } catch {
    return false;
  }
}

/** The call can be sent elsewhere: the extra variables, or (with the person's own setup on) their own settings, set a routing variable. */
export function claudeRouted(context: { readonly env: Readonly<Record<string, string>>; readonly ownSetup: boolean }): boolean {
  if (Object.keys(context.env).some((name) => ROUTING.test(name))) return true;
  return context.ownSetup && settingsRoute(context.env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"));
}
