import { describe, expect, it } from "vitest";
import type { ProcessRunner, RunResult } from "../../kernel/process/index.js";
import { pullRequestState, readPullRequestState } from "./pull-request.js";

describe("pullRequestState", () => {
  it("maps what gh printed (state, then whether it was merged) to open, closed or merged", () => {
    expect(pullRequestState("open false")).toBe("open");
    expect(pullRequestState("closed false")).toBe("closed");
    expect(pullRequestState("closed true")).toBe("merged");
    expect(pullRequestState("closed true\n")).toBe("merged");
  });

  it("says nothing for an answer that is not one of the three, so the last known state stays", () => {
    for (const out of ["", "open true", "draft false", "merged", "OPEN false", "null null", "gh: Not Found (HTTP 404)"]) expect(pullRequestState(out), out).toBeUndefined();
  });
});

describe("readPullRequestState", () => {
  const repo = { host: "github.com", owner: "acme", name: "orders-api" };
  const finished = (exitCode: number, timedOut = false): RunResult => ({ kind: "finished", pid: 1, exitCode, signal: null, timedOut, aborted: false, startedAt: 0, endedAt: 0, durationMs: 0 });
  /** Prints a valid state on stdout, whatever the exit code, so that the code's own rule is what the test sees. */
  const runnerThat = (result: RunResult, seen: { argv: string[]; timeoutMs: number | undefined }[] = []): ProcessRunner => ({
    run: async (request) => {
      seen.push({ argv: "argv" in request.command ? [...request.command.argv] : [], timeoutMs: request.timeoutMs });
      if (result.kind === "finished") request.stdout?.onLine?.("closed true");
      return result;
    },
  });

  it("asks for the one pull request on the repo's host, with a short timeout", async () => {
    const seen: { argv: string[]; timeoutMs: number | undefined }[] = [];
    expect(await readPullRequestState({ runner: runnerThat(finished(0), seen) }, { repo, number: 7 })).toBe("merged");
    expect(seen).toEqual([{ argv: ["gh", "api", "--hostname", "github.com", "--method", "GET", "repos/acme/orders-api/pulls/7", "--jq", '.state + " " + (.merged | tostring)'], timeoutMs: 20_000 }]);
  });

  it("says nothing when gh fails (logged out, offline) or is missing", async () => {
    expect(await readPullRequestState({ runner: runnerThat(finished(4)) }, { repo, number: 7 })).toBeUndefined();
    expect(await readPullRequestState({ runner: runnerThat({ kind: "not-started", reason: "spawn-error", message: "ENOENT" }) }, { repo, number: 7 })).toBeUndefined();
  });

  it("says nothing after a timeout, even when gh stopped with a code and had printed a state", async () => {
    expect(await readPullRequestState({ runner: runnerThat(finished(143, true)) }, { repo, number: 7 })).toBeUndefined();
    expect(await readPullRequestState({ runner: runnerThat(finished(0, true)) }, { repo, number: 7 })).toBeUndefined();
  });

  it("reads the exit code before the text: a valid state on stdout with a non-zero exit code records nothing", async () => {
    expect(await readPullRequestState({ runner: runnerThat(finished(1)) }, { repo, number: 7 })).toBeUndefined();
  });
});
