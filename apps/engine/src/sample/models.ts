// The sample mode's model lists, fixed: sample mode starts no AI CLI.
import type { ModelsOf } from "../ai-clis.js";

export const sampleModels: ModelsOf = (adapter) =>
  Promise.resolve(
    adapter.id === "codex-cli"
      ? {
          models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { id: "gpt-6.2-astra", label: "GPT-6.2-Astra" }, { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }],
          defaultModel: "gpt-6.2-sol",
          tiers: { strong: "gpt-6.2-astra", standard: "gpt-6.2-sol" },
        }
      : { models: [{ id: "opus", label: "Opus" }, { id: "sonnet", label: "Sonnet" }, { id: "haiku", label: "Haiku" }], defaultModel: "sonnet", tiers: { strong: "opus", standard: "sonnet", light: "haiku" } },
  );
