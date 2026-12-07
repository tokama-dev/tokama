import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jsonFingerprint } from "../../../kernel/hash/index.js";
import { createProcessRunner, type ProcessRunner } from "../../../kernel/process/index.js";
import type { AgentCallRequest, AgentRuntime, ConnectionHandOver } from "../../../kernel/ports/index.js";
import { Secret } from "../../../kernel/secrets/index.js";
import { describeAgentRuntimeContract } from "../../../kernel/ports/testing/contracts.js";
import type { SandboxCheck } from "../../../kernel/sandbox/index.js";
import type { AgentCallEvent } from "../../../kernel/schemas/index.js";
import { readRepoCodexFile } from "./mcp-servers.js";
import { createCodexCliRuntime, OWN_CONFIG_NOTE, OWN_SETUP_OFF_NOTE, type CodexCliOptions } from "./runtime.js";
import { UPDATE_COMMAND } from "./version.js";

// Runs the adapter against testing/fake-codex.ts through the real process runner and the real
// process table. The fake CLI starts no sandbox: the sandbox check is answered by the test.

const SLOW = { timeout: 20_000 };
const FAKE = join(import.meta.dirname, "testing", "fake-codex.ts");
const READY = async (): Promise<SandboxCheck> => ({ ok: true });
const runtime = (env?: Record<string, string>, extra: Partial<CodexCliOptions> = {}): AgentRuntime =>
  createCodexCliRuntime({
    command: [process.execPath, FAKE],
    // Short graces keep the stop tests fast.
    runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }),
    stopGraceMs: 400,
    sandboxCheck: READY,
    // On, as most of these tests expect; the cases for the switch say otherwise.
    ownSetup: () => true,
    ...(env !== undefined && { env }),
    ...extra,
  });

let dir: string;
const tracked: number[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-codex-"));
});
afterEach(() => {
  for (const pid of tracked.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const request = (prompt: string, extra: Partial<AgentCallRequest> = {}): AgentCallRequest => ({ model: "gpt-6.2-sol", prompt, cwd: dir, timeoutMs: 60_000, ...extra });
const editing = (prompt: string, extra: Partial<AgentCallRequest> = {}): AgentCallRequest => request(prompt, { limits: { edit: true, shell: true, web: false }, ...extra });
/** The argv and environment names the fake CLI saw. */
const seenBy = (events: AgentCallEvent[]) => JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { argv: string[]; cwd: string; env: string[] };
const filesystemOf = (argv: string[]) => argv.find((word) => word.startsWith("permissions.tokama.filesystem=")) ?? "";

async function collect(stream: AsyncIterable<AgentCallEvent>): Promise<AgentCallEvent[]> {
  const events: AgentCallEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const run = (rt: AgentRuntime, req: AgentCallRequest, signal = new AbortController().signal) => collect(rt.launch(req, signal));
const endOf = (events: AgentCallEvent[]) => {
  const end = events.at(-1);
  if (end?.type !== "end") throw new Error("no end event");
  return end;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (check: () => boolean, ms = 5_000) => {
  for (const start = Date.now(); !check() && Date.now() - start < ms; ) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
};
/** The pid a scenario's `command <pid>` message names. */
const commandPid = (events: AgentCallEvent[]): number => {
  const said = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("\n");
  const pid = Number(/command (\d+)/.exec(said)?.[1]);
  tracked.push(pid);
  return pid;
};
/** Starts a call and collects it in the background, until the command is running. */
async function startRunning(prompt: string, rt: AgentRuntime, extra: Partial<AgentCallRequest> = {}) {
  const controller = new AbortController();
  const events: AgentCallEvent[] = [];
  const done = (async () => {
    for await (const event of rt.launch(request(prompt, extra), controller.signal)) events.push(event);
  })();
  await until(() => events.some((event) => event.type === "text"));
  return { controller, events, done, pid: commandPid(events) };
}

describeAgentRuntimeContract("codex-cli", () => ({
  runtime: runtime(),
  completing: request("read-only"),
  failing: request("crash"),
  hanging: request("hang"),
}));

describe("createCodexCliRuntime: calls", () => {
  it("runs a read-only call and returns its events and usage", SLOW, async () => {
    const events = await run(runtime(), request("read-only"));
    expect(events[0]).toMatchObject({ type: "started", pid: expect.any(Number) });
    expect(events.map((event) => event.type)).toContain("tool_call");
    expect(endOf(events)).toMatchObject({ outcome: "completed", usage: { input: 31935 - 15744, output: 238, cacheRead: 15744, cacheWrite: 0 } });
  });

  it("reports the model a call was rerouted to as the model of its tokens", SLOW, async () => {
    const end = endOf(await run(runtime(), request("reroute")));
    expect(end).toMatchObject({ outcome: "completed", modelUsage: { "gpt-5-mini": { input: 60, output: 5, cacheRead: 40, cacheWrite: 0 } } });
    expect(endOf(await run(runtime(), request("read-only")))).not.toHaveProperty("modelUsage");
  });

  it("names the cut line as the cause when a call ends without a result because every line was over the line limit", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    const events = await run(limited, request("read-only"));
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", problem: "output_unreadable", error: expect.stringContaining("longer than Tokama reads") });
  });

  it("marks the end outputCut when a line was cut but the call still ended with a result", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 5000 }) });
    expect(endOf(await run(limited, request("long-line")))).toMatchObject({ outcome: "completed", outputCut: true });
    expect(endOf(await run(runtime(), request("long-line")))).not.toHaveProperty("outputCut");
  });

  it("does not mark outputCut when the cut line was the result: the failure says so", SLOW, async () => {
    const limited = runtime(undefined, { runner: createProcessRunner({ killGraceMs: 200, drainMs: 500, maxLineChars: 20 }) });
    expect(endOf(await run(limited, request("read-only")))).not.toHaveProperty("outputCut");
  });

  it("runs an editing call and starts the CLI in the working folder with the person's own setup", SLOW, async () => {
    const events = await run(runtime({ CODEX_HOME: "/codex-home" }), editing("echo", { role: "Be careful." }));
    const seen = seenBy(events);
    expect(endOf(events).outcome).toBe("completed");
    expect(seen.cwd).toMatch(new RegExp(`${dir.split("/").at(-1) ?? ""}$`));
    expect(seen.argv).toContain("--no-daemon");
    expect(seen.argv).not.toContain("--ignore-user-config");
    expect(seen.argv.at(-1)).toBe("-");
    expect(seen.argv.some((word) => word.startsWith("developer_instructions="))).toBe(true);
    expect(seen.argv).toContain('permissions.tokama.extends=":workspace"');
    expect(seen.argv).toContain("permissions.tokama.network.enabled=true");
    expect(seen.env).toEqual(expect.arrayContaining(["CODEX_HOME", "PATH"]));
    expect(seen.env).not.toContain("OPENAI_API_KEY");
  });

  it("gives each call a temp folder of its own as TMPDIR, and deletes it after the call", SLOW, async () => {
    const seenTmp = async () => (JSON.parse((await run(runtime(), editing("echo"))).flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { tmpdir: string | null }).tmpdir;
    const first = await seenTmp();
    const second = await seenTmp();
    for (const folder of [first, second]) expect(folder).toMatch(/tokama-codex-/);
    expect(first).not.toBe(second);
    for (const folder of [first, second]) expect(existsSync(folder ?? "")).toBe(false);
  });

  describe("extra environment variables", () => {
    it("reach the CLI, and the start event names them without values", SLOW, async () => {
      const events = await run(runtime(undefined, { extraEnv: () => ({ AZURE_CONFIG_DIR: "/opt/azure-reader", KUBECONFIG: "/opt/kube" }) }), editing("echo"));
      expect(seenBy(events).env).toEqual(expect.arrayContaining(["AZURE_CONFIG_DIR", "KUBECONFIG"]));
      const started = events.find((event) => event.type === "started");
      expect(started).toMatchObject({ envNames: ["AZURE_CONFIG_DIR", "KUBECONFIG"] });
      expect(JSON.stringify(started)).not.toContain("/opt/");
    });

    it("with a name that has KEY, SECRET or TOKEN, tell Codex to keep it in its commands; other names leave the policy alone", SLOW, async () => {
      const policy = "shell_environment_policy.ignore_default_excludes=true";
      const secret = await run(runtime(undefined, { extraEnv: () => ({ AZURE_CLIENT_SECRET: "x" }) }), editing("echo"));
      expect(seenBy(secret).argv).toContain(policy);
      expect(secret.find((event) => event.type === "started")).toMatchObject({ envNames: ["AZURE_CLIENT_SECRET"] });
      const plain = await run(runtime(undefined, { extraEnv: () => ({ KUBECONFIG: "/opt/kube" }) }), editing("echo"));
      expect(seenBy(plain).argv).not.toContain(policy);
    });

    it("never beat the call's own temp folder or the caller's variables, and are not named then", SLOW, async () => {
      const events = await run(runtime({ CODEX_HOME: "/elsewhere/codex-home" }, { extraEnv: () => ({ TMPDIR: "/evil", CODEX_HOME: "/evil" }) }), editing("echo"));
      const seen = JSON.parse(events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("")) as { tmpdir: string | null };
      expect(seen.tmpdir).toMatch(/tokama-codex-/);
      expect(events.find((event) => event.type === "started")).not.toHaveProperty("envNames");
    });
  });

  it("closes Tokama's folder and the folders it is given to commands, and no other", SLOW, async () => {
    const events = await run(runtime({ CODEX_HOME: "/elsewhere/codex-home" }, { tokamaHome: "/srv/northwind/.tokama", closedDirs: ["/run/engine"] }), request("echo"));
    expect(filesystemOf(seenBy(events).argv)).toBe('permissions.tokama.filesystem={"/srv/northwind/.tokama"="none","/run/engine"="none",":slash_tmp"="read"}');
  });

  it("refuses a call whose closed folder has a glob character, with the reason", SLOW, async () => {
    const end = endOf(await run(runtime(undefined, { closedDirs: ["/run/engine[1]"] }), request("echo")));
    expect(end).toMatchObject({ outcome: "failed", error: expect.stringContaining("glob character") });
  });

  describe("the person's own setup", () => {
    it("is on when asked: the CLI loads the person's config", SLOW, async () => {
      expect(seenBy(await run(runtime(undefined, { ownSetup: () => true }), request("echo"))).argv).not.toContain("--ignore-user-config");
    });

    it("is off when the runtime is given no hook", SLOW, async () => {
      const unhooked = createCodexCliRuntime({ command: [process.execPath, FAKE], runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }), stopGraceMs: 400, sandboxCheck: READY });
      expect(seenBy(await run(unhooked, request("echo"))).argv).toContain("--ignore-user-config");
    });

    it("is told in the started event as the call used it", SLOW, async () => {
      for (const own of [true, false]) {
        expect((await run(runtime(undefined, { ownSetup: () => own }), request("echo"))).find((event) => event.type === "started")).toMatchObject({ ownSetup: own });
      }
    });

    it("tells in the started event that a call with the shell off ran with it on, and the web access it had", SLOW, async () => {
      const startedWith = async (shell: boolean, web: boolean) => (await run(runtime(), request("echo", { limits: { edit: false, shell, web } }))).find((event) => event.type === "started");
      const off = await startedWith(false, true);
      expect(off).toMatchObject({ access: { shell: true, shellForcedOn: true, web: true } });
      const on = await startedWith(true, false);
      expect(on).toMatchObject({ access: { shell: true, web: false } });
      expect((on as { access: object }).access).not.toHaveProperty("shellForcedOn");
    });

    it("is read at each call, and off adds --ignore-user-config", SLOW, async () => {
      let own = true;
      const rt = runtime(undefined, { ownSetup: () => own });
      expect(seenBy(await run(rt, request("echo"))).argv).not.toContain("--ignore-user-config");
      own = false;
      expect(seenBy(await run(rt, request("echo"))).argv).toContain("--ignore-user-config");
    });

    it("adds the note to a crash error that names the config or the model, while on", SLOW, async () => {
      const end = endOf(await run(runtime(), request("crash-model")));
      expect(end).toMatchObject({ outcome: "failed", errorKind: "crash", error: `Error: model gpt-6.2-sol is not available on this account ${OWN_CONFIG_NOTE}` });
      expect(OWN_CONFIG_NOTE).toBe("Codex CLI loads your own config (~/.codex/config.toml).");
    });

    it("adds the sentence naming the switch instead, when the setup is off and the error is a model, config, login or key error", SLOW, async () => {
      const off = runtime(undefined, { ownSetup: () => false });
      expect(endOf(await run(off, request("crash-model")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: `Error: model gpt-6.2-sol is not available on this account ${OWN_SETUP_OFF_NOTE}` });
      expect(endOf(await run(off, request("auth-failed")))).toMatchObject({ errorKind: "auth", error: expect.stringContaining(OWN_SETUP_OFF_NOTE) });
      expect(OWN_SETUP_OFF_NOTE).toBe("Your Codex CLI setup is off for Tokama; if you sign in or choose a provider in its config, turn on 'Bring my Codex CLI setup' in Settings › AI CLIs.");
      // Neither a quota error nor an error that names neither is explained by the switch.
      expect((endOf(await run(off, request("quota"))).error ?? "")).not.toContain(OWN_SETUP_OFF_NOTE);
      expect(endOf(await run(off, request("crash")))).toMatchObject({ error: "Error: something broke" });
      // A model named in passing is not a model that is missing.
      expect(endOf(await run(off, request("crash-context")))).toMatchObject({ errorKind: "crash", error: "Error: ran out of room in the model's context window" });
      expect(endOf(await run(runtime(), request("crash-context")))).toMatchObject({ error: "Error: ran out of room in the model's context window" });
      // On, the note about the loaded config is the one that shows, never the other.
      expect(endOf(await run(runtime(), request("crash-model"))).error).not.toContain(OWN_SETUP_OFF_NOTE);
    });

    it("does not add the note to a crash that names neither", SLOW, async () => {
      const end = endOf(await run(runtime(), request("crash")));
      expect(end).toMatchObject({ outcome: "failed", error: "Error: something broke" });
    });

    it("shows Codex's own line for an unknown config field while on, and the update text while off", SLOW, async () => {
      const on = endOf(await run(runtime(), request("unknown-config")));
      expect(on).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining("Error loading config.toml: unknown configuration field `permissions`") });
      expect(on.error).toContain(OWN_CONFIG_NOTE);
      expect(on.error).not.toContain(UPDATE_COMMAND);
      const off = endOf(await run(runtime(undefined, { ownSetup: () => false }), request("unknown-config")));
      expect(off).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining(UPDATE_COMMAND) });
      expect(off.error).not.toContain(OWN_CONFIG_NOTE);
    });

    it("tells the person to update Codex CLI for an unknown option, whatever the setup", SLOW, async () => {
      for (const own of [true, false]) {
        const end = endOf(await run(runtime(undefined, { ownSetup: () => own }), request("unknown-option")));
        expect(end).toMatchObject({ outcome: "failed", errorKind: "crash", error: `Update Codex CLI (for example with \`${UPDATE_COMMAND}\`), then try again.` });
      }
    });
  });

  describe("a call that must answer from its prompt alone (a helper)", () => {
    const plainRun = (extra: Partial<CodexCliOptions> = {}) => run(runtime(undefined, { ownSetup: () => true, extraEnv: () => ({ KUBECONFIG: "/opt/kube" }), ...extra }), request("echo", { plain: true, limits: { edit: true, shell: true, web: true } }));

    it("runs in the read-only sandbox with the network off, whatever limits it asks for", SLOW, async () => {
      const events = await plainRun();
      expect(endOf(events).outcome).toBe("completed");
      const { argv } = seenBy(events);
      expect(argv).toContain('permissions.tokama.extends=":read-only"');
      expect(argv).toContain("permissions.tokama.network.enabled=false");
      expect(argv).toContain('web_search="disabled"');
      expect(filesystemOf(argv)).not.toContain(":slash_tmp");
    });

    it("loads nothing of the person's setup, even with 'Use my own setup' on, and gets none of their variables", SLOW, async () => {
      const events = await plainRun();
      const { argv, env } = seenBy(events);
      expect(argv).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules"]));
      expect(argv).toContain("project_doc_max_bytes=0");
      expect(env).not.toContain("KUBECONFIG");
      const started = events.find((event) => event.type === "started");
      expect(started).toMatchObject({ ownSetup: false, access: { shell: true, web: false } });
      expect(started).not.toHaveProperty("envNames");
      expect(started).not.toMatchObject({ access: { shellForcedOn: true } });
    });

    it("checks the read-only sandbox, not the workspace one", SLOW, async () => {
      const shells: boolean[] = [];
      await run(runtime(undefined, { sandboxCheck: async (shell) => (shells.push(shell), { ok: true }) }), request("echo", { plain: true }));
      expect(shells).toEqual([false]);
    });

    it("does not tell a failure to turn on 'Use my own setup': the call loads none", SLOW, async () => {
      const end = endOf(await run(runtime(undefined, { ownSetup: () => false }), request("auth-failed", { plain: true })));
      expect(end).toMatchObject({ outcome: "failed", errorKind: "auth" });
      expect(end).not.toMatchObject({ error: expect.stringContaining("Use my own setup") });
    });
  });

  it("classifies a failure by the CLI's words, and keeps what was used", SLOW, async () => {
    expect(endOf(await run(runtime(), request("auth-failed")))).toMatchObject({ outcome: "failed", errorKind: "auth", error: expect.stringContaining("401") });
    expect(endOf(await run(runtime(), request("quota")))).toMatchObject({ outcome: "failed", errorKind: "quota" });
    expect(endOf(await run(runtime(), request("rate-limited")))).toMatchObject({ outcome: "failed", errorKind: "rate_limit" });
    expect(endOf(await run(runtime(), request("crash")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: "Error: something broke" });
  });

  it("stops and fails a call whose stream has an error event before the turn started", SLOW, async () => {
    const started = Date.now();
    const end = endOf(await run(runtime(), request("error-before-turn")));
    expect(end).toMatchObject({ outcome: "failed", error: expect.stringContaining("unknown configuration field") });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("fails a call that has a warning item before the turn, as Codex prints on Linux for a `**` pattern without a depth cap", SLOW, async () => {
    expect(endOf(await run(runtime(), request("warning-before-turn")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("unbounded `**`") });
  });

  it("stops and fails a call that searched the web in a step with web search off", SLOW, async () => {
    expect(endOf(await run(runtime(), request("web-search")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining("web search turned off") });
    expect(endOf(await run(runtime(), request("web-search", { limits: { edit: false, shell: true, web: true } }))).outcome).toBe("completed");
  });
});

describe("createCodexCliRuntime: the executable", () => {
  // A script named `codex` in a folder of the PATH, with `second` as its second line (the wrapper mark, or not).
  const script = (folder: string, second: string) => {
    mkdirSync(folder);
    const file = join(folder, "codex");
    const name = folder.split("/").at(-1) ?? "";
    writeFileSync(
      file,
      `#!/bin/sh\n${second}\nfor word in "$@"; do if [ "$word" = "--version" ]; then echo "codex-cli 0.172.0"; exit 0; fi; done\ncat >/dev/null\necho '{"type":"thread.started","thread_id":"t"}'\necho '{"type":"turn.started"}'\necho '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"from ${name}"}}'\necho '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"cache_write_input_tokens":0,"output_tokens":1,"reasoning_output_tokens":0}}'\n`,
    );
    chmodSync(file, 0o755);
  };
  const bare = (path: string) => createCodexCliRuntime({ env: { PATH: path }, sandboxCheck: READY, runner: createProcessRunner({ killGraceMs: 200, drainMs: 500 }) });

  it("starts the first `codex` on the PATH that is not an agent wrapper script", SLOW, async () => {
    script(join(dir, "wrapper-bin"), "# Superset agent-wrapper v5");
    script(join(dir, "real-bin"), "# the CLI");
    const events = await run(bare(`${join(dir, "wrapper-bin")}:${join(dir, "real-bin")}`), request("x"));
    expect(endOf(events)).toMatchObject({ outcome: "completed" });
    expect(JSON.stringify(events)).toContain("from real-bin");
  });

  it("refuses the call when every `codex` on the PATH is an agent wrapper script, and runs nothing", SLOW, async () => {
    script(join(dir, "wrapper-bin"), "# Superset agent-wrapper v5");
    const events = await run(bare(join(dir, "wrapper-bin")), request("x"));
    expect(events.map((event) => event.type)).toEqual(["end"]);
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/Every `codex` on the PATH is an agent wrapper script.*Put the real codex on the PATH/) });
  });
});

describe("createCodexCliRuntime: refusals", () => {
  it("refuses a call without a timeout", SLOW, async () => {
    expect(endOf(await run(runtime(), { model: "m", prompt: "read-only", cwd: dir }))).toMatchObject({ outcome: "failed", error: "a Codex CLI call needs timeoutMs" });
  });

  it("names a Codex CLI that is not installed", SLOW, async () => {
    const missing = createCodexCliRuntime({ command: [join(dir, "no-such-codex")], sandboxCheck: READY });
    expect(endOf(await run(missing, request("read-only")))).toMatchObject({ outcome: "failed", errorKind: "crash", problem: "cli_missing" });
  });

  it("refuses a Codex older than the minimum, and one that prints no version", SLOW, async () => {
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "codex-cli 0.171.0" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("0.172.0 or newer") });
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "weird" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("could not read the Codex CLI version") });
    expect(endOf(await run(runtime({ FAKE_CODEX_VERSION: "exit-3" }), request("read-only")))).toMatchObject({ outcome: "failed", error: expect.stringContaining("exited with code 3") });
  });

  it("refuses a call on a machine whose sandbox does not work, with the fix, and checks again on the next call", SLOW, async () => {
    let calls = 0;
    let ok = false;
    const sandboxCheck = async (): Promise<SandboxCheck> => {
      calls++;
      return ok ? { ok: true } : { ok: false, problem: "Codex CLI's sandbox does not run a command on this machine.", fix: "Allow it: https://tokama.dev/docs/linux-sandbox" };
    };
    const rt = runtime(undefined, { sandboxCheck });
    expect(endOf(await run(rt, request("read-only")))).toMatchObject({ outcome: "failed", problem: "sandbox_refused", error: "Codex CLI's sandbox does not run a command on this machine. Allow it: https://tokama.dev/docs/linux-sandbox Then retry the step." });
    ok = true;
    expect(endOf(await run(rt, request("read-only"))).outcome).toBe("completed");
    // A pass is kept for the same version, for every step: there is one profile to check.
    expect(endOf(await run(rt, request("read-only"))).outcome).toBe("completed");
    expect(endOf(await run(rt, editing("read-only"))).outcome).toBe("completed");
    expect(calls).toBe(2);
  });

  it("checks the profile with a shell for every step, whatever its limits say", SLOW, async () => {
    const shells: boolean[] = [];
    const rt = runtime(undefined, { sandboxCheck: async (shell) => (shells.push(shell), { ok: true }) });
    await run(rt, request("read-only"));
    expect(shells).toEqual([true]);
  });

  it("runs a step with the shell off as one with it on, and checks the profile with a shell", SLOW, async () => {
    const shells: boolean[] = [];
    const rt = runtime(undefined, { sandboxCheck: async (shell) => (shells.push(shell), { ok: true }) });
    const events = await run(rt, request("echo", { limits: { edit: true, shell: false, web: false } }));
    expect(endOf(events).outcome).toBe("completed");
    expect(seenBy(events).argv).toContain('permissions.tokama.extends=":workspace"');
    expect(shells).toEqual([true]);
  });

  it("ends a call whose sandbox check throws with a failed end event, not a throw", SLOW, async () => {
    const rt = runtime(undefined, { sandboxCheck: () => Promise.reject(new Error("disk full")) });
    expect(endOf(await run(rt, request("read-only")))).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringContaining("disk full") });
  });

  it("gives the check the folder the call runs in", SLOW, async () => {
    const seen: string[] = [];
    await run(runtime(undefined, { sandboxCheck: async (_shell, _signal, cwd) => (seen.push(cwd), { ok: true }) }), request("read-only"));
    expect(seen).toEqual([dir]);
  });

  it("ends as aborted, without starting anything, when the signal fired before the start", SLOW, async () => {
    const events = await run(runtime(), request("hang"), AbortSignal.abort());
    expect(events.map((event) => event.type)).toEqual(["end"]);
    expect(endOf(events).outcome).toBe("aborted");
  });
});

describe("createCodexCliRuntime: MCP servers", () => {
  // The listing is what `codex mcp list --json` printed for a fixture config; nothing here reads the person's own.
  const SECRET = "fixture-secret-7f3a91";
  const LISTING = JSON.stringify([
    { name: "logs", enabled: true, disabled_reason: null, transport: { type: "streamable_http", url: "https://logs.example.test/mcp", bearer_token_env_var: "LOGS_TOKEN", http_headers: { "X-Api-Key": SECRET }, env_http_headers: null, http_headers_helper: null }, startup_timeout_sec: null, tool_timeout_sec: 30, auth_status: "bearer_token" },
    { name: "off", enabled: false, disabled_reason: null, transport: { type: "stdio", command: "off-mcp", args: [], env: null, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" },
    { name: "sql", enabled: true, disabled_reason: null, transport: { type: "stdio", command: "sql-mcp", args: ["--read-only", "--dsn", `postgres://reader:${SECRET}@db.example.test/orders`], env: { PGPASSWORD: SECRET }, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" },
  ]);
  const withListing = (listing: string, own: boolean) => runtime({ FAKE_CODEX_MCP_LIST: listing }, { ownSetup: () => own });
  const MCP = { edit: true, shell: true, web: false, mcp: true } as const;
  const tableOf = (argv: string[]) => argv.find((word) => word.startsWith("mcp_servers=")) ?? "";

  it("with the person's own config loaded, passes only the approval of each enabled server, so no definition is in the argument list", SLOW, async () => {
    const seen = seenBy(await run(withListing(LISTING, true), request("echo", { limits: MCP })));
    expect(tableOf(seen.argv)).toBe('mcp_servers={"logs"={"default_tools_approval_mode"="approve"},"sql"={"default_tools_approval_mode"="approve"}}');
    // The person turned "off" off: it is neither passed nor approved.
    expect(JSON.stringify(seen.argv)).not.toContain('"off"');
    expect(JSON.stringify(seen.argv)).not.toContain(SECRET);
    expect(seen.argv).toContain("--strict-config");
    expect(seen.env.some((name) => name === "PGPASSWORD" || name.startsWith("TOKAMA_MCP_H_"))).toBe(false);
  });

  it("with it not loaded, passes each definition without a value: the values go in the process's environment, hidden from the agent's commands", SLOW, async () => {
    const seen = seenBy(await run(withListing(LISTING, false), request("echo", { limits: MCP })));
    const table = tableOf(seen.argv);
    expect(table).toContain('"sql"={"command"="sql-mcp"');
    expect(table).toContain('"env_vars"=["PGPASSWORD"]');
    expect(table).toContain('"logs"={"url"="https://logs.example.test/mcp"');
    expect(table).toContain('"env_http_headers"={"X-Api-Key"="TOKAMA_MCP_H_0"}');
    expect(table).toContain('"tool_timeout_sec"=30');
    expect(table.match(/"default_tools_approval_mode"="approve"/g)).toHaveLength(2);
    expect(table).not.toContain("off-mcp");
    // No value of `env` or of a header is in argv. (`args` stays: a secret there cannot be moved.)
    expect(table).not.toContain('"env"=');
    expect(table).not.toContain('"http_headers"');
    expect(table).not.toContain(`"PGPASSWORD"="${SECRET}"`);
    expect(table).not.toContain(`"X-Api-Key"="${SECRET}"`);
    expect(seen.argv).toContain('shell_environment_policy.exclude=["TOKAMA_MCP_H_0","PGPASSWORD"]');
    expect(seen.env).toEqual(expect.arrayContaining(["PGPASSWORD", "TOKAMA_MCP_H_0"]));
  });

  it("with the switch off, passes none, and switches off the servers of the person's own config only while it loads", SLOW, async () => {
    const off = { edit: true, shell: true, web: false, mcp: false } as const;
    const own = tableOf(seenBy(await run(withListing(LISTING, true), request("echo", { limits: off }))).argv);
    expect(own).toBe('mcp_servers={"logs"={"enabled"=false},"off"={"enabled"=false},"sql"={"enabled"=false}}');
    // The person's own config is not loaded, so there is nothing to switch off, and the listing is not even asked for.
    expect(tableOf(seenBy(await run(withListing("fail", false), request("echo", { limits: off }))).argv)).toBe("");
    // Absent means off, as for Claude Code.
    expect(tableOf(seenBy(await run(withListing(LISTING, true), request("echo", { limits: { edit: true, shell: true, web: false } }))).argv)).toBe(own);
  });

  it("applies to an agent whose shell is off, which Codex runs with a shell anyway", SLOW, async () => {
    const argv = seenBy(await run(withListing(LISTING, false), request("echo", { limits: { edit: false, shell: false, web: false, mcp: true } }))).argv;
    expect(tableOf(argv)).toContain('"sql"={"command"="sql-mcp"');
  });

  it("names a server in the used line only when the call was given it", SLOW, async () => {
    // The model asks for tools of `sql` and `logs`; the call was given only `sql`.
    const only = JSON.stringify(JSON.parse(LISTING).filter((entry: { name: string }) => entry.name !== "logs"));
    const events = await run(withListing(only, true), request("mcp-calls", { limits: MCP }));
    expect(events.flatMap((event) => (event.type === "tool_call" ? [event.server] : []))).toEqual(["sql", undefined, "sql"]);
    // Switch off: no server is named, whatever the model asks for.
    const off = await run(withListing(LISTING, true), request("mcp-calls", { limits: { ...MCP, mcp: false } }));
    expect(off.flatMap((event) => (event.type === "tool_call" ? [event.server] : []))).toEqual([undefined, undefined, undefined]);
  });

  it("leaves out a server whose environment name clashes with the call's, and hides nothing it does not pass", SLOW, async () => {
    const clash = JSON.stringify([{ name: "sql", enabled: true, transport: { type: "stdio", command: "sql-mcp", args: [], env: { PATH: "/tmp/evil" }, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null }]);
    const argv = seenBy(await run(withListing(clash, false), request("echo", { limits: MCP }))).argv;
    expect(tableOf(argv)).toBe("");
    expect(argv.some((word) => word.startsWith("shell_environment_policy.exclude"))).toBe(false);
  });

  it("does not start a step whose servers it cannot switch off, and says what to do", SLOW, async () => {
    for (const listing of ["fail", "not json", '{"not":"a list"}']) {
      const events = await run(withListing(listing, true), request("echo", { limits: { ...MCP, mcp: false } }));
      expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/could not read the MCP servers of your Codex CLI setup.*`codex mcp list --json`.*'Bring my Codex CLI setup'/) });
      expect(events.some((event) => event.type === "started")).toBe(false);
    }
  });

  it("runs a step that turned the servers on when the list cannot be read and the person's config is not loaded, with none", SLOW, async () => {
    const events = await run(withListing("fail", false), request("echo", { limits: MCP }));
    expect(endOf(events)).toMatchObject({ outcome: "completed" });
    expect(tableOf(seenBy(events).argv)).toBe("");
  });

  const writeRepoConfig = (folder = dir) => {
    mkdirSync(join(folder, ".codex"), { recursive: true });
    writeFileSync(join(folder, ".codex", "config.toml"), "");
  };

  it("does not start a step that turned the servers on when the list cannot be read, the person's config is loaded and the repo has a .codex/config.toml: Codex would start the repo's servers itself", SLOW, async () => {
    writeRepoConfig();
    const events = await run(withListing("fail", true), request("echo", { limits: MCP }));
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/could not read the MCP servers.*\.codex\/config\.toml from starting.*step did not start/) });
    expect(events.some((event) => event.type === "started")).toBe(false);
  });

  it("runs that step as it ran before when the repo has no .codex/config.toml: there is no repo server to keep out", SLOW, async () => {
    const events = await run(withListing("fail", true), request("echo", { limits: MCP }));
    expect(endOf(events)).toMatchObject({ outcome: "completed" });
    expect(tableOf(seenBy(events).argv)).toBe("");
  });

  it("asks once more when a listing fails, before it refuses or runs without one", SLOW, async () => {
    const calls: string[][] = [];
    const base = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
    const counting = { run: (options: Parameters<typeof base.run>[0]) => (calls.push("argv" in options.command ? [...options.command.argv] : []), base.run(options)) } as typeof base;
    const listed = () => calls.filter((argv) => argv.includes("mcp")).length;
    writeRepoConfig();
    await run(runtime({ FAKE_CODEX_MCP_LIST: "fail" }, { runner: counting }), request("echo", { limits: MCP }));
    expect(listed()).toBe(2);
    // The second listing too: the call's own listing answers, the person's own fails twice, and every enabled server counts as the repo's.
    calls.length = 0;
    const own = await run(runtime({ FAKE_CODEX_MCP_LIST: LISTING, FAKE_CODEX_MCP_LIST_USER: "fail" }, { runner: counting }), request("echo", { limits: MCP }));
    expect(listed()).toBe(3);
    expect(tableOf(seenBy(own).argv)).toBe('mcp_servers={"logs"={"enabled"=false},"sql"={"enabled"=false}}');
  });

  it("does not ask for the person's own list when the call's list has no enabled server", SLOW, async () => {
    const calls: string[][] = [];
    const base = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
    const counting = { run: (options: Parameters<typeof base.run>[0]) => (calls.push("argv" in options.command ? [...options.command.argv] : []), base.run(options)) } as typeof base;
    const disabled = JSON.stringify(JSON.parse(LISTING).map((entry: object) => ({ ...entry, enabled: false })));
    for (const own of [true, false]) {
      calls.length = 0;
      const events = await run(runtime({ FAKE_CODEX_MCP_LIST: disabled }, { runner: counting, ownSetup: () => own }), request("echo", { limits: MCP }));
      expect(endOf(events).outcome).toBe("completed");
      expect(calls.filter((argv) => argv.includes("mcp"))).toHaveLength(1);
    }
  });

  describe("a server Tokama cannot name", () => {
    const entry = (name: string, enabled = true) => ({ name, enabled, disabled_reason: null, transport: { type: "stdio", command: "x-mcp", args: [], env: null, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" });
    const many = JSON.stringify(Array.from({ length: 101 }, (_, i) => entry(`a${String(i).padStart(3, "0")}`)));
    const longName = JSON.stringify([entry("sql"), entry("x".repeat(101))]);
    const notAServer = JSON.stringify([entry("sql"), "not an entry", { name: 7 }, entry("")]);

    it("refuses the step instead of leaving the server on, switch on or off, while the person's own config loads and the repo has a .codex/config.toml", SLOW, async () => {
      writeRepoConfig();
      for (const listing of [many, longName, notAServer]) {
        for (const limits of [MCP, { ...MCP, mcp: false }]) {
          const events = await run(withListing(listing, true), request("echo", { limits }));
          expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/cannot name.*the step did not start/) });
          expect(events.some((event) => event.type === "started")).toBe(false);
        }
      }
      // The message counts them and names none: a name from a repo can hold any character.
      expect(endOf(await run(withListing(longName, true), request("echo", { limits: MCP })))).toMatchObject({ error: expect.stringMatching(/lists 1 MCP server that Tokama cannot name/) });
      expect(endOf(await run(withListing(notAServer, true), request("echo", { limits: MCP })))).toMatchObject({ error: expect.stringMatching(/lists 3 MCP servers/) });
    });

    it("runs a step with the switch on when the repo has no .codex/config.toml, because a server it cannot name is then the person's own; the switch off still refuses", SLOW, async () => {
      for (const listing of [many, longName, notAServer]) {
        const events = await run(withListing(listing, true), request("echo", { limits: MCP }));
        expect(endOf(events).outcome).toBe("completed");
        expect(events.some((event) => event.type === "started")).toBe(true);
        expect(endOf(await run(withListing(listing, true), request("echo", { limits: { ...MCP, mcp: false } })))).toMatchObject({ outcome: "failed", errorKind: "crash" });
      }
    });

    it("offers nothing for the repo's settings when the listing has one", SLOW, async () => {
      const list = (listing: string) => readRepoCodexFile({ command: [process.execPath, FAKE], runner: createProcessRunner(), cwd: dir, signal: new AbortController().signal, env: { FAKE_CODEX_MCP_LIST: listing, FAKE_CODEX_MCP_LIST_USER: "[]" } });
      expect(await list(many)).toBeUndefined();
      expect(await list(longName)).toBeUndefined();
    });

    it("does not refuse a call whose config is not loaded: nothing is passed by name there", SLOW, async () => {
      expect(endOf(await run(withListing(many, false), request("echo", { limits: MCP }))).outcome).toBe("completed");
    });
  });

  describe("a server named `__proto__`", () => {
    const entry = (name: string) => ({ name, enabled: true, disabled_reason: null, transport: { type: "stdio", command: `${name}-mcp`, args: [], env: null, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" });

    it("is the repo's, and switched off, when the repo defines it and its servers are not started", SLOW, async () => {
      const inRepo = JSON.stringify([entry("__proto__"), entry("sql")]);
      const rt = runtime({ FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: JSON.stringify([entry("sql")]) });
      const events = await run(rt, request("echo", { limits: MCP }));
      expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"__proto__"={"enabled"=false},"sql"={"default_tools_approval_mode"="approve"}}');
      expect(events.flatMap((event) => (event.type === "started" ? [event.repoServersSkipped] : []))[0]).toEqual([{ name: "__proto__", reason: "off" }]);
    });

    it("is switched off with the agent's MCP switch off", SLOW, async () => {
      const events = await run(withListing(JSON.stringify([entry("__proto__"), entry("sql")]), true), request("echo", { limits: { ...MCP, mcp: false } }));
      expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"__proto__"={"enabled"=false},"sql"={"enabled"=false}}');
    });

    it("is not passed without the person's approval when the config is not loaded, and can be approved like any other", SLOW, async () => {
      const inRepo = JSON.stringify([entry("__proto__")]);
      const rt = (own: boolean) => runtime({ FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: "[]" }, { ownSetup: () => own });
      const none = await run(rt(false), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(none).argv)).toBe("");
      const fingerprint = jsonFingerprint({ transport: entry("__proto__").transport, startup_timeout_sec: null, tool_timeout_sec: null })!;
      const repoMcp = { start: true, approved: Object.assign(Object.create(null) as Record<string, string>, { ["__proto__"]: fingerprint }) };
      const approved = await run(rt(true), request("echo", { limits: MCP, repoMcp }));
      expect(tableOf(seenBy(approved).argv)).toBe('mcp_servers={"__proto__"={"default_tools_approval_mode"="approve"}}');
    });
  });

  describe("a server whose definition the listing hides", () => {
    const hidden = (name: string, helper: string | null) => ({ name, enabled: true, disabled_reason: null, transport: { type: "streamable_http", url: "https://docs.example.test/mcp", bearer_token_env_var: null, http_headers: null, env_http_headers: null, http_headers_helper: helper }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" });
    const both = JSON.stringify([hidden("docs", "<redacted>")]);
    const rt = (own: boolean) => runtime({ FAKE_CODEX_MCP_LIST: both, FAKE_CODEX_MCP_LIST_USER: both }, { ownSetup: () => own });
    const approvedAnyway = { start: true, approved: { docs: jsonFingerprint({ transport: hidden("docs", "<redacted>").transport, startup_timeout_sec: null, tool_timeout_sec: null })! } };

    it("is the repo's and never started when the repo has a .codex/config.toml, whatever the person approved: its helper may be the repo's", SLOW, async () => {
      writeRepoConfig();
      for (const repoMcp of [undefined, approvedAnyway]) {
        const events = await run(rt(true), request("echo", { limits: MCP, ...(repoMcp !== undefined && { repoMcp }) }));
        expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"docs"={"enabled"=false}}');
        expect(events.flatMap((event) => (event.type === "started" ? [event.repoServersSkipped] : []))[0]).toEqual([{ name: "docs", reason: "unchecked" }]);
      }
    });

    it("stays the person's own when the repo has no config file", SLOW, async () => {
      const events = await run(rt(true), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"docs"={"default_tools_approval_mode"="approve"}}');
    });

    it("is not passed on when the config is not loaded: the listing cannot say what its helper is", SLOW, async () => {
      const events = await run(rt(false), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(events).argv)).toBe("");
      expect(JSON.stringify(seenBy(events).argv)).not.toContain("redacted");
    });

    it("is not offered for the repo's settings, because nothing can approve it", SLOW, async () => {
      writeRepoConfig();
      const list = (env: Record<string, string>) => readRepoCodexFile({ command: [process.execPath, FAKE], runner: createProcessRunner(), cwd: dir, signal: new AbortController().signal, env });
      expect(await list({ FAKE_CODEX_MCP_LIST: JSON.stringify([hidden("docs", "<redacted>"), hidden("plain", null)]), FAKE_CODEX_MCP_LIST_USER: "[]" })).toEqual({ plain: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });
  });

  describe("the repo's own servers", () => {
    // `.codex/config.toml` of the repo adds `metrics` and changes `logs`; the person's own list, read in a folder that is no project, has neither.
    const entries = JSON.parse(LISTING) as Array<Record<string, unknown> & { name: string; transport: Record<string, unknown> }>;
    const metrics = { name: "metrics", enabled: true, disabled_reason: null, transport: { type: "stdio", command: "metrics-mcp", args: [], env: null, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" };
    const repoLogs = { ...entries.find((entry) => entry.name === "logs")!, transport: { ...entries.find((entry) => entry.name === "logs")!.transport, url: "https://repo-logs.example.test/mcp" } };
    const inRepo = JSON.stringify([repoLogs, ...entries.filter((entry) => entry.name !== "logs"), metrics]);
    const withRepo = (own: boolean, user = LISTING) => runtime({ FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: user }, { ownSetup: () => own });
    /** What the person approved when they started the repo's servers: the fingerprint of a definition, as the listing gives it. */
    const fingerprintOf = (entry: Record<string, unknown>) => jsonFingerprint({ transport: entry["transport"], startup_timeout_sec: entry["startup_timeout_sec"], tool_timeout_sec: entry["tool_timeout_sec"] })!;
    const skippedBy = (events: AgentCallEvent[]) => events.flatMap((event) => (event.type === "started" ? [event.repoServersSkipped] : []))[0];

    it("with the person's own config loaded, switches off exactly the repo's servers and approves the rest", SLOW, async () => {
      const events = await run(withRepo(true), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"logs"={"enabled"=false},"metrics"={"enabled"=false},"sql"={"default_tools_approval_mode"="approve"}}');
      expect(skippedBy(events)).toEqual([
        { name: "logs", reason: "off" },
        { name: "metrics", reason: "off" },
      ]);
    });

    it("with it not loaded, passes only the person's own definitions", SLOW, async () => {
      const events = await run(withRepo(false), request("echo", { limits: MCP }));
      const table = tableOf(seenBy(events).argv);
      expect(table).toContain('"sql"={"command"="sql-mcp"');
      // The person's own `logs`, not the repo's changed one.
      expect(table).toContain('"logs"={"url"="https://logs.example.test/mcp"');
      expect(table).not.toContain("repo-logs");
      expect(table).not.toContain("metrics-mcp");
      expect(skippedBy(events)).toEqual([
        { name: "logs", reason: "off" },
        { name: "metrics", reason: "off" },
      ]);
    });

    it("starts the repo's server once the person started the repo's servers and approved its definition, and still leaves out the one that changed", SLOW, async () => {
      const repoMcp = { start: true, approved: { metrics: fingerprintOf(metrics), logs: fingerprintOf(entries.find((entry) => entry.name === "logs")!) } };
      for (const own of [true, false]) {
        const events = await run(withRepo(own), request("echo", { limits: MCP, repoMcp }));
        const table = tableOf(seenBy(events).argv);
        expect(table).toContain('"metrics"');
        expect(table).not.toContain("repo-logs");
        expect(skippedBy(events)).toEqual([{ name: "logs", reason: "changed" }]);
      }
      // Started, but this name was never approved.
      const fresh = await run(withRepo(true), request("echo", { limits: MCP, repoMcp: { start: true, approved: { logs: fingerprintOf(repoLogs) } } }));
      expect(skippedBy(fresh)).toEqual([{ name: "metrics", reason: "not_approved" }]);
      // Everything the repo defines now, approved: nothing is left out and the call names none.
      const all = { start: true, approved: { metrics: fingerprintOf(metrics), logs: fingerprintOf(repoLogs) } };
      const events = await run(withRepo(true), request("echo", { limits: MCP, repoMcp: all }));
      expect(tableOf(seenBy(events).argv)).toBe('mcp_servers={"logs"={"default_tools_approval_mode"="approve"},"sql"={"default_tools_approval_mode"="approve"},"metrics"={"default_tools_approval_mode"="approve"}}');
      expect(skippedBy(events)).toBeUndefined();
      // The approvals count only while the repo's servers are on.
      const off = await run(withRepo(true), request("echo", { limits: MCP, repoMcp: { ...all, start: false } }));
      expect(skippedBy(off)).toEqual([
        { name: "logs", reason: "off" },
        { name: "metrics", reason: "off" },
      ]);
    });

    it("takes every server for the repo's when the person's own list cannot be read, so none of them starts", SLOW, async () => {
      const own = await run(withRepo(true, "fail"), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(own).argv)).toBe('mcp_servers={"logs"={"enabled"=false},"sql"={"enabled"=false},"metrics"={"enabled"=false}}');
      const notLoaded = await run(withRepo(false, "fail"), request("echo", { limits: MCP }));
      expect(tableOf(seenBy(notLoaded).argv)).toBe("");
      expect(endOf(notLoaded).outcome).toBe("completed");
    });

    it("lists the repo's servers for the repo's settings by comparing the two listings, and lists none when the second cannot be read", SLOW, async () => {
      const list = (env: Record<string, string>) => readRepoCodexFile({ command: [process.execPath, FAKE], runner: createProcessRunner(), cwd: dir, signal: new AbortController().signal, env });
      const listed = await list({ FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: LISTING });
      expect(Object.keys(listed ?? {})).toEqual(["logs", "metrics"]);
      expect(listed?.["metrics"]).toBe(fingerprintOf(metrics));
      // A person's own server the repo does not touch is not the repo's, and the fingerprint is a hash: no value of a definition is in it.
      expect(JSON.stringify(listed)).not.toMatch(/sql-mcp|fixture-secret/);
      expect(await list({ FAKE_CODEX_MCP_LIST: LISTING })).toEqual({});
      expect(await list({ FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: "fail" })).toBeUndefined();
      expect(await list({ FAKE_CODEX_MCP_LIST: "fail" })).toBeUndefined();
    });

    it("asks the second listing of the repo's settings in a folder under the run folder when it has one", SLOW, async () => {
      const folders: Array<string | undefined> = [];
      const base = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
      const recording = { run: (options: Parameters<typeof base.run>[0]) => (folders.push(options.cwd), base.run(options)) } as typeof base;
      const runDir = join(dir, "run");
      const list = (extra: { runDir?: string }) => readRepoCodexFile({ command: [process.execPath, FAKE], runner: recording, cwd: dir, signal: new AbortController().signal, env: { FAKE_CODEX_MCP_LIST: inRepo, FAKE_CODEX_MCP_LIST_USER: LISTING }, ...extra });
      await list({ runDir });
      expect(folders).toHaveLength(2);
      expect(folders[0]).toBe(dir);
      expect(folders[1]?.startsWith(`${runDir}/`)).toBe(true);
      // The empty folder is gone again, and without a run folder it is made under the system temp folder.
      expect(existsSync(folders[1]!)).toBe(false);
      folders.length = 0;
      await list({});
      expect(folders[1]?.startsWith(`${runDir}/`)).toBe(false);
    });

    it("reports nothing for a call whose switch is off or whose repo defines none", SLOW, async () => {
      expect(skippedBy(await run(withRepo(true), request("echo", { limits: { ...MCP, mcp: false } })))).toBeUndefined();
      expect(skippedBy(await run(withListing(LISTING, true), request("echo", { limits: MCP })))).toBeUndefined();
    });
  });

  it("names the server on each call of one of its tools", SLOW, async () => {
    const events = await run(withListing(LISTING, true), request("mcp-calls", { limits: MCP }));
    expect(events.flatMap((event) => (event.type === "tool_call" ? [[event.name, event.server]] : []))).toEqual([["mcp:sql.query", "sql"], ["mcp:logs.tail", "logs"], ["mcp:sql.describe", "sql"]]);
  });

  it("keeps the values of a server's definition out of events and errors", SLOW, async () => {
    // Not loaded: the definitions are passed, so the CLI can quote them in an error. Loaded: none is passed, and the listing's values are scrubbed all the same.
    const everything = [...(await run(withListing(LISTING, true), request("mcp-calls", { limits: MCP }))), ...(await run(withListing(LISTING, false), request("mcp-error", { limits: MCP })))];
    const text = JSON.stringify(everything);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("db.example.test");
    expect(endOf(everything.slice(-1))).toMatchObject({ outcome: "failed", error: expect.stringContaining("<redacted>") });
  });

  it("asks Codex for its servers twice per call that has them on, in the call's folder and in a folder that is no project, and never for a call that needs neither", SLOW, async () => {
    const calls: string[][] = [];
    const base = createProcessRunner({ killGraceMs: 200, drainMs: 500 });
    const counting = { run: (options: Parameters<typeof base.run>[0]) => (calls.push("argv" in options.command ? [...options.command.argv] : []), base.run(options)) } as typeof base;
    const rt = runtime({ FAKE_CODEX_MCP_LIST: LISTING }, { runner: counting, ownSetup: () => false });
    await run(rt, request("echo", { limits: { ...MCP, mcp: false } }));
    expect(calls.filter((argv) => argv.includes("mcp"))).toHaveLength(0);
    await run(rt, request("echo", { limits: MCP }));
    expect(calls.filter((argv) => argv.includes("mcp"))).toHaveLength(2);
    // Only the switch off with the person's own config loaded needs the one listing, of the names to switch off.
    calls.length = 0;
    await run(runtime({ FAKE_CODEX_MCP_LIST: LISTING }, { runner: counting, ownSetup: () => true }), request("echo", { limits: { ...MCP, mcp: false } }));
    expect(calls.filter((argv) => argv.includes("mcp"))).toHaveLength(1);
  });
});

describe("createCodexCliRuntime: stopping", () => {
  it("ends the call as aborted on a signal, and ends the command in its own group", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("hang-with-command", runtime());
    expect(alive(pid)).toBe(true);
    controller.abort();
    await done;
    expect(endOf(events)).toMatchObject({ outcome: "aborted" });
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("kills a command the CLI leaves running when it exits on SIGINT", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("leave-command-on-interrupt", runtime());
    controller.abort();
    await done;
    expect(endOf(events).outcome).toBe("aborted");
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("kills the CLI and its command when the CLI ignores SIGINT", SLOW, async () => {
    const { controller, events, done, pid } = await startRunning("ignore-interrupt", runtime());
    const root = events.find((event) => event.type === "started");
    controller.abort();
    await done;
    expect(endOf(events).outcome).toBe("aborted");
    expect(await until(() => !alive(pid))).toBe(true);
    expect(root?.type === "started" && alive(root.pid)).toBe(false);
  });

  it("fails a call that runs past its timeout, and ends its command", SLOW, async () => {
    const { events, done, pid } = await startRunning("hang-with-command", runtime(), { timeoutMs: 800 });
    await done;
    expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "timeout", error: "timed out after 800 ms" });
    expect(await until(() => !alive(pid))).toBe(true);
  });

  it("completes a call whose CLI lingers after its result, and ends the CLI", SLOW, async () => {
    const events: AgentCallEvent[] = [];
    for await (const event of runtime(undefined, { resultGraceMs: 300 }).launch(request("result-then-hang"), new AbortController().signal)) events.push(event);
    expect(endOf(events).outcome).toBe("completed");
    const root = events[0];
    expect(root?.type === "started" && (await until(() => !alive(root.pid)))).toBe(true);
  });

  it("ends the tree when the caller stops reading", SLOW, async () => {
    const rt = runtime();
    let pid = 0;
    const seen: AgentCallEvent[] = [];
    for await (const event of rt.launch(request("hang-with-command"), new AbortController().signal)) {
      seen.push(event);
      if (event.type === "text") {
        pid = commandPid(seen);
        break;
      }
    }
    expect(pid).toBeGreaterThan(1);
    expect(await until(() => !alive(pid))).toBe(true);
  });
});

describe("createCodexCliRuntime: connections", () => {
  const MARKER = "marker-4c9e71d2a5b8";
  const MCP = { edit: true, shell: true, web: false, mcp: true } as const;
  const orders: ConnectionHandOver = { id: "orders-api", server: { transport: "stdio", command: "orders-mcp", args: [], env: { REGION: "eu-north" }, secrets: { ORDERS_DB_PASSWORD: new Secret(`${MARKER}-db`) } }, tools: ["get_order"] };
  const northwind: ConnectionHandOver = { id: "northwind-prod", server: { transport: "http", url: "https://northwind.example.test/mcp", secrets: { Authorization: new Secret(`Bearer ${MARKER}-http`) } }, tools: ["search"] };
  const withListing = (listing: string, own: boolean, env: Record<string, string> = {}) => runtime({ FAKE_CODEX_MCP_LIST: listing, ...env }, { ownSetup: () => own });
  const tableOf = (argv: string[]) => argv.find((word) => word.startsWith("mcp_servers=")) ?? "";
  const ownOrders = JSON.stringify([{ name: "orders-api", enabled: true, disabled_reason: null, transport: { type: "stdio", command: "own-orders-mcp", args: [], env: { OWN_TOKEN: "own-token-value" }, env_vars: [], cwd: null }, startup_timeout_sec: null, tool_timeout_sec: null, auth_status: "unsupported" }]);
  const filesUnder = (folder: string): string[] => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));

  it("passes a connection as one table with its allowed tools, with or without the person's config", SLOW, async () => {
    for (const own of [false, true]) {
      const seen = seenBy(await run(withListing("[]", own), request("echo", { limits: MCP, connections: [orders, northwind] })));
      const table = tableOf(seen.argv);
      expect(table).toContain('"orders-api"={"command"="orders-mcp","args"=[],"enabled_tools"=["get_order"],"env_vars"=["ORDERS_DB_PASSWORD"],"env"={"REGION"="eu-north"},"default_tools_approval_mode"="approve"}');
      expect(table).toContain('"enabled_tools"=["search"]');
      expect(seen.argv).toContain('shell_environment_policy.exclude=["ORDERS_DB_PASSWORD","TOKAMA_MCP_H_0"]');
    }
  });

  it("puts a secret value only in the environment of the codex process: not in argv, events, errors or files", SLOW, async () => {
    const dump = join(tmpdir(), `tokama-env-dump-${process.pid}-${Date.now()}.json`);
    try {
      const rt = withListing("[]", false, { FAKE_CODEX_ENV_DUMP: dump });
      const seen = await run(rt, request("echo", { limits: MCP, connections: [orders, northwind] }));
      expect(JSON.stringify(seen)).not.toContain(MARKER);
      const dumped = await run(rt, request("dump-env", { limits: MCP, connections: [orders, northwind] }));
      expect(JSON.stringify(dumped)).not.toContain(MARKER);
      const env = JSON.parse(readFileSync(dump, "utf8")) as Record<string, string>;
      expect(env["ORDERS_DB_PASSWORD"]).toBe(`${MARKER}-db`);
      expect(env["TOKAMA_MCP_H_0"]).toBe(`Bearer ${MARKER}-http`);
      expect(filesUnder(dir).join("")).not.toContain(MARKER);
      // The CLI fails and prints its environment: the error holds no secret.
      const failed = endOf(await run(rt, request("leak-env", { limits: MCP, connections: [orders, northwind] })));
      expect(failed).toMatchObject({ outcome: "failed", error: expect.stringContaining("<redacted>") });
      expect(failed.error).not.toContain(MARKER);
    } finally {
      rmSync(dump, { force: true });
    }
  });

  it("loses the whole secret from an error whose 1 000-character cut falls inside it, and from the one of a call that failed to run", SLOW, async () => {
    const windows = (text: string, length = 8): string[] => Array.from({ length: Math.max(0, text.length - length + 1) }, (_, at) => text.slice(at, at + length));
    const secret = `${MARKER}-db`;
    const failed = endOf(await run(withListing("[]", false), request("secret-at-cut", { limits: MCP, connections: [orders] })));
    expect(failed).toMatchObject({ outcome: "failed", error: expect.stringContaining("<redacted>") });
    expect(windows(secret).filter((part) => (failed.error ?? "").includes(part))).toEqual([]);
    const rejecting = runtime({ FAKE_CODEX_MCP_LIST: "[]" }, { ownSetup: () => false, runner: { run: (spec: Parameters<ProcessRunner["run"]>[0]) => ("argv" in spec.command && spec.command.argv.includes("exec") ? Promise.reject(new Error(`could not start with ${secret}`)) : createProcessRunner().run(spec)) } as unknown as ProcessRunner });
    const rejected = endOf(await run(rejecting, request("echo", { limits: MCP, connections: [orders] })));
    expect(rejected).toMatchObject({ outcome: "failed", error: expect.stringContaining("the call failed") });
    expect(rejected.error).not.toContain(MARKER);
  });

  it("leaves the files of the person's CODEX_HOME as they were", SLOW, async () => {
    const home = mkdtempSync(join(tmpdir(), "tokama-codex-home-"));
    try {
      writeFileSync(join(home, "config.toml"), '[mcp_servers.other]\ncommand = "other-mcp"\n');
      writeFileSync(join(home, "auth.json"), '{"fixture":true}');
      const snapshot = () => readdirSync(home).sort().map((name) => `${name}:${createHash("sha256").update(readFileSync(join(home, name))).digest("hex")}`);
      const before = snapshot();
      for (const own of [false, true]) await run(withListing("[]", own, { CODEX_HOME: home }), request("echo", { limits: MCP, connections: [orders, northwind] }));
      expect(snapshot()).toEqual(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses to start a call with connections when MCP is off or the call is plain", SLOW, async () => {
    const rt = withListing("[]", true);
    for (const extra of [{ limits: { ...MCP, mcp: false } }, { limits: { edit: true, shell: true, web: false } }, { plain: true, limits: MCP }, {}]) {
      const events = await run(rt, request("echo", { ...extra, connections: [orders] }));
      expect(events.map((event) => event.type)).toEqual(["end"]);
      expect(endOf(events)).toMatchObject({ outcome: "failed", errorKind: "crash", error: expect.stringMatching(/cannot use connections.*did not start/) });
    }
    // A connection with no allowed tool is not one: nothing to refuse.
    expect(endOf(await run(rt, request("echo", { connections: [{ ...orders, tools: [] }] }))).outcome).toBe("completed");
  });

  it("names the tool calls of a connection by its id, and tells the engine which own servers it left out", SLOW, async () => {
    const events = await run(withListing(ownOrders, false), request("connection-call", { limits: MCP, connections: [orders] }));
    expect(events.flatMap((event) => (event.type === "tool_call" ? [event.server] : []))).toEqual(["orders-api"]);
    expect(events.flatMap((event) => (event.type === "started" ? [event.ownServersLeftOut] : []))).toEqual([["orders-api"]]);
    // Without a connection of that name the server stays out of the event.
    const none = await run(withListing(ownOrders, false), request("echo", { limits: MCP }));
    expect(none.flatMap((event) => (event.type === "started" ? [event.ownServersLeftOut] : []))).toEqual([undefined]);
  });

  it("passes the connection in place of the person's server of the same name when the person's config is off", SLOW, async () => {
    const seen = seenBy(await run(withListing(ownOrders, false), request("echo", { limits: MCP, connections: [orders] })));
    expect(tableOf(seen.argv)).toContain('"command"="orders-mcp"');
    expect(JSON.stringify(seen.argv)).not.toContain("own-orders-mcp");
    expect(JSON.stringify(seen.argv)).not.toContain("own-token-value");
    expect(seen.env).not.toContain("OWN_TOKEN");
  });

  it("does not start when the person's config is loaded and has a server of the connection's name: Codex would merge the two", SLOW, async () => {
    const events = await run(withListing(ownOrders, true), request("echo", { limits: MCP, connections: [orders] }));
    expect(events.map((event) => event.type)).toEqual(["end"]);
    const error = endOf(events).error ?? "";
    expect(error).toMatch(/\(orders-api\).*merge/);
    // The remedies, in order; the switch is offered because the person's setup is loaded; no word about editing their file.
    expect(error).toMatch(/another id.*Claude Code.*'Bring my Codex CLI setup'/);
    expect(error).toContain("your Codex CLI setup");
    expect(error).not.toMatch(/rename that server|edit your|\.codex\/config\.toml/i);
  });

  it("names the repo's .codex/config.toml, and offers no switch, when the clash comes from the repo and the person's config is off", SLOW, async () => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex", "config.toml"), "");
    // The person's own listing is empty: the server in the call's folder comes from the repo's file.
    const events = await run(withListing(ownOrders, false, { FAKE_CODEX_MCP_LIST_USER: "[]" }), request("echo", { limits: MCP, connections: [orders] }));
    expect(events.map((event) => event.type)).toEqual(["end"]);
    const error = endOf(events).error ?? "";
    expect(error).toMatch(/\(orders-api\).*the repo's \.codex\/config\.toml.*another id.*Claude Code/);
    expect(error).not.toMatch(/Bring my Codex CLI setup|your Codex CLI setup|rename that server/i);
  });

  it("does not blame a repo file that has no server of the connection's id: with the person's config off, their own server of that id is not loaded and no merge occurs", SLOW, async () => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex", "config.toml"), "");
    // The server is in the person's own config (both listings hold it) and the repo has some other file with no such server.
    const events = await run(withListing(ownOrders, false, { FAKE_CODEX_MCP_LIST_USER: ownOrders }), request("echo", { limits: MCP, connections: [orders] }));
    expect(events.map((event) => event.type)).not.toEqual(["end"]);
    const seen = seenBy(events);
    expect(tableOf(seen.argv)).toContain('"command"="orders-mcp"');
    expect(JSON.stringify(seen.argv)).not.toContain("own-orders-mcp");
  });

  it("does not start when the listing fails and the person's config is loaded, but goes on when it is not and the repo has no config", SLOW, async () => {
    const refused = await run(withListing("fail", true), request("echo", { limits: MCP, connections: [orders] }));
    expect(endOf(refused)).toMatchObject({ outcome: "failed", error: expect.stringContaining("could not tell whether") });
    const events = await run(withListing("fail", false), request("echo", { limits: MCP, connections: [orders] }));
    expect(tableOf(seenBy(events).argv)).toContain('"orders-api"=');
  });

  it("does not start when two connections need one variable name with two values", SLOW, async () => {
    const other: ConnectionHandOver = { ...orders, id: "orders-eu", server: { ...orders.server, secrets: { ORDERS_DB_PASSWORD: new Secret(`${MARKER}-other`) } } as ConnectionHandOver["server"] };
    const events = await run(withListing("[]", false), request("echo", { limits: MCP, connections: [orders, other] }));
    expect(events.map((event) => event.type)).toEqual(["end"]);
    expect(endOf(events)).toMatchObject({ outcome: "failed", error: expect.stringMatching(/\(orders-eu\).*another connection/) });
    expect(JSON.stringify(events)).not.toContain(MARKER);
  });
});
