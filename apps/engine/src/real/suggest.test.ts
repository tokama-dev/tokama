import type { WorkflowRef } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { suggestFrom } from "./suggest.js";

const refs = (...ids: string[]) => ids as WorkflowRef[];
const MANY = refs("builtin/quick-fix", "builtin/ask", "builtin/review-only");

describe("suggestFrom", () => {
  it("suggests the only workflow that can start, even for a question", () => {
    expect(suggestFrom(refs("builtin/quick-fix"), "Why is the export slow?")).toEqual({ workflowId: "builtin/quick-fix" });
    expect(suggestFrom(refs("builtin/quick-fix"), "Fix the export")).toEqual({ workflowId: "builtin/quick-fix" });
  });

  it("suggests Ask, with the reason, for a question when several can start", () => {
    expect(suggestFrom(MANY, "Why is the export slow?")).toEqual({ workflowId: "builtin/ask", reason: "question" });
  });

  it("suggests nothing for a request or when Ask cannot start", () => {
    expect(suggestFrom(MANY, "Can you add CSV export?")).toEqual({ workflowId: null });
    expect(suggestFrom(refs("builtin/quick-fix", "builtin/review-only"), "Why is the export slow?")).toEqual({ workflowId: null });
    expect(suggestFrom([], "Why is the export slow?")).toEqual({ workflowId: null });
  });
});
