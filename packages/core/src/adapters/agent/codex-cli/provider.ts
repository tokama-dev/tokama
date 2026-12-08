// Where a Codex CLI call's model requests go. By default to OpenAI. A base URL variable, or a model
// provider in the person's own config, sends them elsewhere: then no company is named.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CODEX_PROVIDER = "OpenAI";

const ROUTING_VARIABLE = /^(?:OPENAI_BASE_URL|OPENAI_API_BASE)$/;
// Top-level keys of config.toml, before the first table, that change where the model calls go.
const ROUTING_KEY = /^\s*(?:model_provider|openai_base_url|chatgpt_base_url)\s*=/;
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Whether the person's `config.toml` picks a model provider or a base URL at its top level, or defines a provider table. A file that cannot be read says no. */
function configRoute(codexHome: string): boolean {
  try {
    const text = readFileSync(join(codexHome, "config.toml"), "utf8");
    if (text.length > MAX_CONFIG_BYTES) return false;
    let topLevel = true;
    for (const line of text.split("\n")) {
      if (/^\s*\[/.test(line)) {
        topLevel = false;
        if (/^\s*\[\s*model_providers\b/.test(line)) return true;
      } else if (topLevel && ROUTING_KEY.test(line)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** The call can be sent elsewhere: the extra variables, or (with the person's own setup on) their own config, name another provider. */
export function codexRouted(context: { readonly env: Readonly<Record<string, string>>; readonly ownSetup: boolean }): boolean {
  if (Object.keys(context.env).some((name) => ROUTING_VARIABLE.test(name))) return true;
  return context.ownSetup && configRoute(context.env["CODEX_HOME"] ?? join(homedir(), ".codex"));
}
