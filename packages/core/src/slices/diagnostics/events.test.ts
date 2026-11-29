import { describe, expect, it } from "vitest";
import { AgentCallErrorKindSchema, AgentCallReasonSchema, ItemEndReasonSchema, ModelLabelSchema, RunFailureSchema, WorkflowEventRefSchema } from "../../kernel/schemas/index.js";
import { basedOn, type CallEnd, type CallProblem, callReason, callResult, type GuardStop, type KnownWorkflow, modelLabel, PUBLIC_LOCAL_MODELS, reposRange, runFailureReason, stepRef, workflowEventRef } from "./events.js";

const GUARD_STOPS: GuardStop[] = ["turn_cap", "repeat_limit", "idle", "silent", "tool_silent", "timeout"];
const PROBLEMS: CallProblem[] = ["sandbox_refused", "cli_missing", "output_unreadable"];

describe("callReason", () => {
  it("says ok for a call that completed, even when a guard fired as it ended", () => {
    expect(callReason({ outcome: "completed" })).toBe("ok");
    expect(callReason({ outcome: "completed", guardStop: "timeout" })).toBe("ok");
  });

  it("names the guard that stopped a call, whether the stream ended aborted or failed", () => {
    const expected: Record<GuardStop, string> = { turn_cap: "turn_cap", repeat_limit: "loop_guard", idle: "loop_guard", silent: "silent", tool_silent: "tool_silent", timeout: "timeout" };
    for (const guardStop of GUARD_STOPS) {
      expect(callReason({ outcome: "aborted", guardStop })).toBe(expected[guardStop]);
      expect(callReason({ outcome: "failed", guardStop, errorKind: "crash" })).toBe(expected[guardStop]);
    }
  });

  it("tells a stop by the user from a restart of the engine, and takes any other abort as the user's", () => {
    expect(callReason({ outcome: "aborted", abortedBy: "engine_restart" })).toBe("engine_restart");
    expect(callReason({ outcome: "aborted", abortedBy: "user" })).toBe("user_stopped");
    expect(callReason({ outcome: "aborted" })).toBe("user_stopped");
  });

  it("maps each error kind of a failed call to its own reason", () => {
    for (const errorKind of AgentCallErrorKindSchema.options) expect(callReason({ outcome: "failed", errorKind })).toBe(errorKind);
  });

  it("names the problem of a failed call, over its error kind, and says other when nothing is known", () => {
    for (const problem of PROBLEMS) expect(callReason({ outcome: "failed", problem, errorKind: "crash" })).toBe(problem);
    expect(callReason({ outcome: "failed" })).toBe("other");
  });

  it("can give every reason the schema lists, and only those", () => {
    const ends: CallEnd[] = [
      { outcome: "completed" },
      { outcome: "aborted" },
      { outcome: "aborted", abortedBy: "engine_restart" },
      { outcome: "failed" },
      ...GUARD_STOPS.map((guardStop): CallEnd => ({ outcome: "aborted", guardStop })),
      ...AgentCallErrorKindSchema.options.map((errorKind): CallEnd => ({ outcome: "failed", errorKind })),
      ...PROBLEMS.map((problem): CallEnd => ({ outcome: "failed", problem })),
    ];
    const reasons = new Set(ends.map(callReason));
    expect([...reasons].sort()).toEqual([...AgentCallReasonSchema.options].sort());
  });
});

describe("callResult", () => {
  it("is finished for ok, stopped for a guard, the user and a restart, and failed for the rest", () => {
    expect(callResult("ok")).toBe("finished");
    for (const reason of ["loop_guard", "silent", "tool_silent", "turn_cap", "timeout", "user_stopped", "engine_restart"] as const) expect(callResult(reason)).toBe("stopped");
    for (const reason of ["quota", "rate_limit", "auth", "crash", "sandbox_refused", "cli_missing", "output_unreadable", "other"] as const) expect(callResult(reason)).toBe("failed");
  });

  it("answers for every reason", () => {
    for (const reason of AgentCallReasonSchema.options) expect(["finished", "stopped", "failed"]).toContain(callResult(reason));
  });
});

describe("runFailureReason", () => {
  it("gives each run failure the reason of the same name, and the schema takes it as an item's end", () => {
    for (const failure of RunFailureSchema.options) {
      expect(runFailureReason(failure)).toBe(failure);
      expect(ItemEndReasonSchema.safeParse(failure).success).toBe(true);
    }
  });

  it("names what a crash was when the problem is known, and ignores a problem on any other failure", () => {
    for (const problem of ["sandbox_refused", "cli_missing", "output_unreadable"] as const) {
      expect(runFailureReason("crash", problem)).toBe(problem);
      expect(ItemEndReasonSchema.safeParse(runFailureReason("crash", problem)).success).toBe(true);
      expect(runFailureReason("quota", problem)).toBe("quota");
    }
    expect(runFailureReason("crash")).toBe("crash");
  });
});

describe("ItemEndReasonSchema", () => {
  it("holds every call reason but ok, and the two reasons only an item has", () => {
    expect(ItemEndReasonSchema.options).toEqual([...AgentCallReasonSchema.options.filter((reason) => reason !== "ok"), "checks_failed", "setup_failed"]);
  });
});

describe("modelLabel", () => {
  it("keeps the names of cloud models that start with a public prefix", () => {
    for (const model of ["claude-sonnet-5-5", "claude-opus-4-5-20251101", "us.anthropic.claude-sonnet-4-5-v1", "eu.anthropic.claude-haiku-4-5", "apac.anthropic.claude-opus-4", "global.anthropic.claude-sonnet-5", "gpt-5", "gpt-4o-mini", "o1", "o3-mini", "o9-preview", "codex-mini-latest", "claude-3-5-sonnet-20241022", "claude-3-haiku", "gpt-5-codex", "gpt-4.1-2025-04-14", "o1-preview", "gpt-5.1-codex-max", "us.anthropic.claude-sonnet-4-5-v1:0"]) {
      expect(modelLabel("claude-code", model)).toBe(model);
      expect(modelLabel("codex-cli", model)).toBe(model);
    }
  });

  it("keeps the aliases agent files use for a Claude model", () => {
    for (const model of ["sonnet", "opus", "haiku", "fable"]) expect(modelLabel("claude-code", model)).toBe(model);
    expect(modelLabel("claude-code", "sonnet-orders")).toBe("custom");
    expect(modelLabel("ollama", "sonnet")).toBe("custom");
  });

  it("makes anything else custom, and never lets a name the user chose through", () => {
    for (const model of ["gpt-4o-northwind-prod", "claude-acme-litellm-alias", "o3-orders-team", "codex-mini-contoso", "us.anthropic.claude-northwind-ft", "claude-sonnet-northwind", "gpt-5-contoso", "northwind-finetune", "claude", "claude-", "Claude-Opus", "o0", "o10", "o1x", "orders-model", "gpt", "my claude-model", "claude-orders-api/billing", "claude-opus-4-5[1m]", "claude-3:ft-acme", "gpt-4o:ft:acme::abc", "us.anthropic.claude-sonnet-4-5-v1:x", "arn:aws:bedrock:us-east-1:1:inference-profile/us.anthropic.claude-x", "xx.anthropic.claude-sonnet", `claude-${"x".repeat(60)}`, "https://x.example/claude-1"]) {
      expect(modelLabel("claude-code", model)).toBe("custom");
    }
  });

  it("is null when there is no model", () => {
    expect(modelLabel("claude-code", undefined)).toBeNull();
    expect(modelLabel("ollama", null)).toBeNull();
    expect(modelLabel("codex-cli", "")).toBeNull();
  });

  it("keeps a local model only from the public list, and a tag only when it is a size or a quantization", () => {
    expect(modelLabel("ollama", "llama3")).toBe("llama3");
    expect(modelLabel("ollama", "qwen2.5-coder:7b-instruct-q4_k_m")).toBe("qwen2.5-coder:7b-instruct-q4_k_m");
    expect(modelLabel("ollama", "llama3.1:70b")).toBe("llama3.1:70b");
    expect(modelLabel("ollama", "gemma3:latest")).toBe("gemma3:latest");
    expect(modelLabel("ollama", "northwind-secret")).toBe("custom");
    expect(modelLabel("ollama", "hf.co/acme/private-model:q4")).toBe("custom");
    // A cloud name on a local tool is not a public local model.
    expect(modelLabel("ollama", "claude-sonnet-5-5")).toBe("custom");
  });

  it("does not send the tag of a public model that the user named", () => {
    for (const model of ["llama3:q4_acme_corp", "llama3:q1_nort_hwin-q2_dpro_d-q3_orde_rs", "llama3:northwind-secret", "llama3:7b-northwind", "llama3:orders-api", "llama3:", "llama3:7b:extra", "mistral:Q4_K_M-contoso"]) {
      const label = modelLabel("ollama", model);
      expect(label === "custom" || label === model.split(":")[0]).toBe(true);
      expect(label).not.toMatch(/northwind|orders|contoso|acme|nort/i);
    }
  });

  it("sends the base name when a public tag is longer than a label can be", () => {
    expect(modelLabel("ollama", "deepseek-coder-v2:16b-instruct-q4_k_m-fp16-thinking-latest-chat-text-base")).toBe("deepseek-coder-v2");
  });

  it("makes labels the schema takes", () => {
    for (const label of [modelLabel("claude-code", "claude-sonnet-5-5"), modelLabel("ollama", "llama3:8b"), modelLabel("ollama", "other")]) {
      expect(ModelLabelSchema.safeParse(label).success).toBe(true);
    }
    for (const base of PUBLIC_LOCAL_MODELS) expect(ModelLabelSchema.safeParse(modelLabel("ollama", base)).success).toBe(true);
  });
});

const KNOWN: KnownWorkflow[] = [
  { id: "quick-fix", version: "3f9a1c7e", steps: [{ id: "build", agentId: "builder" }, { id: "review", agentId: "reviewer" }] },
  { id: "investigate", version: "0a1b2c3d", steps: [{ id: "look", agentId: "investigator" }] },
];
const codeOf = (ref: string) => `code-of-${ref}`;

describe("workflowEventRef", () => {
  it("names a built-in workflow by its id and version, and nothing else", () => {
    const ref = workflowEventRef({ ref: "builtin/quick-fix", builtin: true, id: "quick-fix", steps: KNOWN[0]!.steps }, KNOWN, codeOf);
    expect(ref).toEqual({ kind: "builtin", id: "quick-fix", version: "3f9a1c7e" });
  });

  it("names the version the item started with, not the shipped one, when the item recorded it", () => {
    const ref = workflowEventRef({ ref: "builtin/quick-fix", builtin: true, id: "quick-fix", version: "0badc0de", steps: KNOWN[0]!.steps }, KNOWN, codeOf);
    expect(ref).toEqual({ kind: "builtin", id: "quick-fix", version: "0badc0de" });
  });

  it("makes the user's own workflow a code and the built-in one it was copied from, and never its name", () => {
    const ref = workflowEventRef({ ref: "orders-api/our-secret-flow", builtin: false, id: "our-secret-flow", steps: KNOWN[0]!.steps }, KNOWN, (r) => (r === "orders-api/our-secret-flow" ? "0123456789abcdef" : "x"));
    expect(ref).toEqual({ kind: "custom", code: "0123456789abcdef", basedOn: "quick-fix" });
    expect(JSON.stringify(ref)).not.toMatch(/secret|orders/);
    expect(WorkflowEventRefSchema.safeParse(ref).success).toBe(true);
  });

  it("treats a built-in workflow that is not known as custom, so an unknown id is never named", () => {
    expect(workflowEventRef({ ref: "builtin/new-one", builtin: true, id: "new-one", steps: [] }, KNOWN, () => "0123456789abcdef")).toEqual({ kind: "custom", code: "0123456789abcdef", basedOn: null });
  });

  it("makes a workflow named like a built-in one, but not shipped, custom", () => {
    expect(workflowEventRef({ ref: "orders-api/quick-fix", builtin: false, id: "quick-fix", steps: [{ id: "x", agentId: "mine" }] }, KNOWN, () => "0123456789abcdef")).toMatchObject({ kind: "custom", basedOn: null });
  });
});

describe("basedOn", () => {
  it("needs the same step ids and agents in the same order", () => {
    expect(basedOn(KNOWN[0]!.steps, KNOWN)).toBe("quick-fix");
    expect(basedOn([...KNOWN[0]!.steps].reverse(), KNOWN)).toBeNull();
    expect(basedOn(KNOWN[0]!.steps.slice(0, 1), KNOWN)).toBeNull();
    expect(basedOn([{ id: "build", agentId: "builder" }, { id: "review", agentId: "mine" }], KNOWN)).toBeNull();
    expect(basedOn([], KNOWN)).toBeNull();
  });
});

describe("stepRef", () => {
  const builtinAgents = new Set(["planner", "builder", "reviewer"]);

  const shipped = { kind: "builtin", id: "quick-fix", version: "0123abcd" } as const;
  const own = { kind: "custom", code: "0123456789abcdef", basedOn: null } as const;

  it("gives a built-in workflow's step id and a built-in agent's id, counting steps from 1", () => {
    expect(stepRef(shipped, { id: "build", agentId: "builder" }, 1, 3, builtinAgents)).toEqual({ id: "build", index: 2, of: 3, role: "builder" });
  });

  it("gives no step id in the user's own workflow, and `custom` for an agent the user made", () => {
    expect(stepRef(own, { id: "our-secret-step", agentId: "builder" }, 0, 1, builtinAgents)).toEqual({ id: null, index: 1, of: 1, role: "builder" });
    expect(stepRef(shipped, { id: "build", agentId: "our-secret-agent" }, 0, 1, builtinAgents)).toEqual({ id: "build", index: 1, of: 1, role: "custom" });
  });

  it("follows workflowEventRef: a workflow marked built-in that is not on the shipped list gets no step id", () => {
    const ref = workflowEventRef({ ref: "r/x", builtin: true, id: "not-shipped", steps: [] }, KNOWN, () => "0123456789abcdef");
    expect(stepRef(ref, { id: "our-secret-step", agentId: "builder" }, 0, 1, builtinAgents).id).toBeNull();
  });
});

describe("reposRange", () => {
  it("is a range", () => {
    expect([0, 1, 2, 5, 6, 40].map(reposRange)).toEqual(["0", "1", "2-5", "2-5", "6+", "6+"]);
  });
});
