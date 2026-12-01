import { describe, expect, it } from "vitest";
import { ENV_ALLOWLIST, buildEnv, refusedEnvName, resolveExtraEnv } from "./env.js";

// Ported from ai-pipeline tests/test_claude_call.py: test_env_is_allowlisted.
const LEAKS = {
  ANTHROPIC_BASE_URL: "http://x",
  CLAUDE_CODE_SESSION_ID: "s",
  CLAUDECODE: "1",
  CLAUDE_CODE_MESSAGING_SOCKET: "/s",
  CLAUDE_EFFORT: "high",
  SSH_AUTH_SOCK: "/a",
  OPENAI_API_KEY: "k",
  ANTHROPIC_API_KEY: "k",
};

describe("refusedEnvName", () => {
  it("accepts ordinary variable names", () => {
    for (const name of ["AZURE_CONFIG_DIR", "KUBECONFIG", "HTTPS_PROXY", "no_proxy", "_X1"]) expect(refusedEnvName(name)).toBeUndefined();
  });

  it("refuses Tokama's own variables, in any case", () => {
    for (const name of ["TOKAMA_RUN_ID", "TOKAMA_ENGINE_DIR", "tokama_e2e"]) expect(refusedEnvName(name)).toMatch(/Tokama's own variables/);
  });

  it("refuses the engine's own variables: the allowlist and the SSH agent", () => {
    for (const name of [...ENV_ALLOWLIST, "SSH_AUTH_SOCK"]) expect(refusedEnvName(name)).toMatch(/engine's own/);
  });

  it("refuses what is not a variable name", () => {
    for (const name of ["", "1A", "A=B", "A B", "A\nB", "A-B", "X".repeat(101)]) expect(refusedEnvName(name)).toMatch(/is not a variable name/);
  });
});

describe("resolveExtraEnv", () => {
  const parent = { KUBECONFIG: "/home/a/.kube/config", HTTPS_PROXY: "http://p", SECRET: "s" };

  it("takes a name without a value from the parent and a typed value as typed", () => {
    const { env } = resolveExtraEnv([{ name: "KUBECONFIG" }, { name: "AZURE_CONFIG_DIR", value: "/opt/azure" }], parent, "/home/a");
    expect(env).toEqual({ KUBECONFIG: "/home/a/.kube/config", AZURE_CONFIG_DIR: "/opt/azure" });
  });

  it("expands a leading ~ in a typed value, and only there", () => {
    const { env } = resolveExtraEnv([{ name: "A", value: "~/.azure-reader" }, { name: "B", value: "~" }, { name: "C", value: "x/~/y" }, { name: "D", value: "~other" }], {}, "/home/a");
    expect(env).toEqual({ A: "/home/a/.azure-reader", B: "/home/a", C: "x/~/y", D: "~other" });
  });

  it("leaves out a name the parent does not hold", () => {
    const { env } = resolveExtraEnv([{ name: "NOT_THERE" }, { name: "EMPTY", value: "" }], parent, "/home/a");
    expect(env).toEqual({ EMPTY: "" });
  });

  it("leaves out a refused name even when a hand-edited file holds it", () => {
    const { env } = resolveExtraEnv([{ name: "TOKAMA_RUN_ID", value: "x" }, { name: "PATH", value: "/evil" }, { name: "SSH_AUTH_SOCK", value: "/s" }, { name: "HTTPS_PROXY" }], parent, "/home/a");
    expect(env).toEqual({ HTTPS_PROXY: "http://p" });
  });

  it("takes only the names it is given from the parent", () => {
    expect(resolveExtraEnv([], parent, "/home/a")).toEqual({ env: {} });
  });
});

describe("buildEnv", () => {
  it("keeps only allowlisted parent variables", () => {
    const env = buildEnv({ ...LEAKS, PATH: "/bin", HOME: "/home/a", TERM: "xterm", UNSET: undefined });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/a", TERM: "xterm" });
  });

  it("allowlists exactly the documented names", () => {
    expect(ENV_ALLOWLIST).toEqual(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM"]);
  });

  it("adds explicit extra variables, which may override allowlisted ones", () => {
    const env = buildEnv(
      { ...LEAKS, PATH: "/bin" },
      { ANTHROPIC_BASE_URL: "http://local", ANTHROPIC_API_KEY: "", PATH: "/opt/bin" },
    );
    expect(env).toEqual({ PATH: "/opt/bin", ANTHROPIC_BASE_URL: "http://local", ANTHROPIC_API_KEY: "" });
  });

  it("keeps only absolute PATH entries, from the parent and from extras", () => {
    expect(buildEnv({ PATH: "/usr/bin:~/.dotnet/tools::.:bin:/opt/bin:" })).toEqual({ PATH: "/usr/bin:/opt/bin" });
    expect(buildEnv({ PATH: "/usr/bin" }, { PATH: ".:/opt/bin:node_modules/.bin" })).toEqual({ PATH: "/opt/bin" });
  });

  it("drops package-manager tool folders from PATH", () => {
    const path = [
      "/repo/node_modules/.bin",
      "/repo/apps/desktop/node_modules/.bin/",
      "/usr/local/lib/node_modules/pnpm/dist/node-gyp-bin",
      "/usr/bin",
      "/opt/node_modules/.binary",
      "/opt/node-gyp-bin-extra",
    ].join(":");
    expect(buildEnv({ PATH: path })).toEqual({ PATH: "/usr/bin:/opt/node_modules/.binary:/opt/node-gyp-bin-extra" });
    expect(buildEnv({}, { PATH: "/x/node_modules/.bin:/opt/bin" })).toEqual({ PATH: "/opt/bin" });
  });

  it("leaves PATH out rather than empty when no entry is absolute", () => {
    expect(buildEnv({ PATH: ".:~/bin:" })).toEqual({});
    expect(buildEnv({ PATH: "/usr/bin" }, { PATH: "" })).toEqual({});
  });

  it("does not change its inputs", () => {
    const parent = { PATH: "/bin", SECRET: "s" };
    const extra = { X: "1" };
    buildEnv(parent, extra);
    expect(parent).toEqual({ PATH: "/bin", SECRET: "s" });
    expect(extra).toEqual({ X: "1" });
  });
});
