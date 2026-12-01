// The models an agent can name on Claude Code: its own aliases, which always mean the latest
// model of a kind. The built-in agents already use all three on the oldest version Tokama runs, so
// the list needs no call to the CLI. An agent file may still name a full model name.
import type { AiCliModelList } from "../../../kernel/ports/index.js";

export const CLAUDE_MODELS: AiCliModelList = {
  models: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "haiku", label: "Haiku" },
  ],
  defaultModel: "sonnet",
  tiers: { strong: "opus", standard: "sonnet", light: "haiku" },
};
