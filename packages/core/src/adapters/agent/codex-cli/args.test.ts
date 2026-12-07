import { describe, expect, it } from "vitest";
import type { AgentCallRequest, ToolLimits } from "../../../kernel/ports/index.js";
import { buildArgs, forbiddenIn, profileOverrides, SHELL_OFF_WARNING } from "./args.js";

const request = (extra: Partial<AgentCallRequest> = {}): AgentCallRequest => ({ model: "gpt-6.2-sol", prompt: "p", cwd: "/work/repo", ...extra });
const argv = (extra: Partial<AgentCallRequest> = {}, options = {}): string[] => {
  const built = buildArgs(request(extra), options);
  if (!built.ok) throw new Error(built.error);
  return built.value;
};
/** The value of the `-c` override named `key`. */
const setting = (args: readonly string[], key: string): string | undefined => {
  const at = args.findIndex((word, i) => args[i - 1] === "-c" && word.startsWith(`${key}=`));
  return at < 0 ? undefined : args[at]?.slice(key.length + 1);
};

const FULL: ToolLimits = { edit: true, shell: true, web: true };
const NONE: ToolLimits = { edit: false, shell: false, web: false };

describe("buildArgs", () => {
  it("builds the exact argv of an editing step with a shell and the web, with the person's own setup", () => {
    expect(argv({ limits: FULL }, { tokamaHome: "/home/northwind-dev/.tokama", closedDirs: ["/run/engine"] })).toEqual([
      "--no-daemon",
      "exec",
      "--disable",
      "daemon_auto_start",
      "--disable",
      "multi_agent",
      "--disable",
      "network_proxy",
      "--ephemeral",
      "--skip-git-repo-check",
      "--strict-config",
      "--json",
      "--cd=/work/repo",
      "--model=gpt-6.2-sol",
      "-c",
      'approval_policy="never"',
      "-c",
      'approvals_reviewer="user"',
      "-c",
      'default_permissions="tokama"',
      "-c",
      'permissions.tokama.extends=":workspace"',
      "-c",
      'permissions.tokama.filesystem={"/home/northwind-dev/.tokama"="none","/run/engine"="none",":slash_tmp"="read"}',
      "-c",
      "permissions.tokama.network.enabled=true",
      "-c",
      'web_search="live"',
      "-",
    ]);
  });

  it("gives a step with the shell off the same argv as one with it on: Codex CLI cannot take its shell away", () => {
    for (const limits of [NONE, { edit: true, shell: false, web: true }, { edit: false, shell: false, web: true }]) {
      const off = argv({ limits });
      expect(off).toEqual(argv({ limits: { ...limits, shell: true } }));
      expect(setting(off, "permissions.tokama.extends")).toBe('":workspace"');
      expect(setting(off, "permissions.tokama.network.enabled")).toBe("true");
    }
    expect(argv()).toEqual(argv({ limits: { edit: false, shell: true, web: false } }));
    expect(SHELL_OFF_WARNING).toBe("Codex CLI can't turn its shell off. This agent will run with shell on.");
  });

  it("follows the web limit, and the shell on gives the workspace profile with the network", () => {
    const shellOnly = argv({ limits: { edit: false, shell: true, web: false } });
    expect(setting(shellOnly, "permissions.tokama.extends")).toBe('":workspace"');
    expect(setting(shellOnly, "permissions.tokama.network.enabled")).toBe("true");
    expect(setting(shellOnly, "web_search")).toBe('"disabled"');
    const withWeb = argv({ limits: { edit: true, shell: true, web: true } });
    expect(setting(withWeb, "web_search")).toBe('"live"');
  });

  it("drops the setup flags and settings of the old launch", () => {
    const args = argv({ limits: FULL });
    for (const flag of ["--ignore-rules", "--ignore-user-config"]) expect(args).not.toContain(flag);
    const disabled = args.flatMap((word, i) => (args[i - 1] === "--disable" ? [word] : []));
    expect(disabled).toEqual(["daemon_auto_start", "multi_agent", "network_proxy"]);
    for (const key of ["project_doc_max_bytes", "allow_login_shell"]) expect(setting(args, key)).toBeUndefined();
    const filesystem = setting(args, "permissions.tokama.filesystem") ?? "";
    expect(filesystem).not.toContain("~/.ssh");
    expect(filesystem).not.toContain("*.env");
    expect(filesystem).not.toContain(":workspace_roots");
    // `/tmp` is read-only: the engine's temp files are there on Linux, and only the call's own TMPDIR is writable.
    expect(filesystem).toContain('":slash_tmp"="read"');
  });

  it("leaves /tmp to the profile of a step without a shell, which has no write access to it anyway", () => {
    const profile = profileOverrides({ shell: false }, { tokamaHome: "/home/u/.tokama" });
    if (!profile.ok) throw new Error("not built");
    expect(setting(profile.value, "permissions.tokama.filesystem")).toBe('{"/home/u/.tokama"="none"}');
  });

  it("keeps names with KEY, SECRET or TOKEN in the commands' environment only when asked", () => {
    expect(argv({ limits: FULL })).not.toContain("shell_environment_policy.ignore_default_excludes=true");
    expect(argv({ limits: FULL }, { keepSecretNames: false })).not.toContain("shell_environment_policy.ignore_default_excludes=true");
    expect(argv({ limits: FULL }, { keepSecretNames: true })).toContain("shell_environment_policy.ignore_default_excludes=true");
  });

  it("adds --ignore-user-config only when the person's own setup is off", () => {
    expect(argv({ limits: FULL })).not.toContain("--ignore-user-config");
    expect(argv({ limits: FULL }, { ownSetup: true })).not.toContain("--ignore-user-config");
    const off = argv({ limits: FULL }, { ownSetup: false });
    expect(off).toContain("--ignore-user-config");
    // The flag sits with the other headless flags, before the model and the permission settings.
    expect(off.indexOf("--ignore-user-config")).toBeLessThan(off.indexOf("--model=gpt-6.2-sol"));
    expect(off).not.toContain("--ignore-rules");
  });

  it("closes Tokama's folder and the given folders once each, even when a path is listed twice", () => {
    const args = argv({}, { tokamaHome: "/home/u/.tokama", closedDirs: ["/run/engine", "/home/u/.tokama", "~/.ssh"] });
    const filesystem = setting(args, "permissions.tokama.filesystem") ?? "";
    expect(filesystem).toBe('{"/home/u/.tokama"="none","/run/engine"="none","~/.ssh"="none",":slash_tmp"="read"}');
  });

  it("runs in a scratch folder beside the closed home folder, outside a git repo, and never closes the scratch folder", () => {
    const args = argv({ cwd: "/home/u/.tokama-scratch/item_a" }, { tokamaHome: "/home/u/.tokama" });
    expect(setting(args, "permissions.tokama.filesystem")).toBe('{"/home/u/.tokama"="none",":slash_tmp"="read"}');
    expect(args).toContain("--cd=/home/u/.tokama-scratch/item_a");
    // A folder that is no git repo is the working folder of an item with no repo.
    expect(args).toContain("--skip-git-repo-check");
  });

  it("closes ~/.tokama by default", () => {
    expect(setting(argv(), "permissions.tokama.filesystem")).toBe('{"~/.tokama"="none",":slash_tmp"="read"}');
  });

  it("refuses a closed folder with a glob character, which Codex would read as a pattern", () => {
    for (const closedDirs of [["/run/engine[1]"], ["/run/en*gine"], ["/run/engine?"], ["/run/{a,b}"]]) {
      expect(buildArgs(request(), { closedDirs })).toEqual({ ok: false, error: expect.stringContaining("glob character") });
    }
    expect(buildArgs(request(), { tokamaHome: "/home/u/{x}/.tokama" }).ok).toBe(false);
  });

  it("refuses a closed folder that is not absolute", () => {
    expect(buildArgs(request(), { closedDirs: ["relative/dir"] })).toEqual({ ok: false, error: expect.stringContaining("not an absolute path") });
    expect(buildArgs(request(), { tokamaHome: "tokama" }).ok).toBe(false);
  });

  it("passes the role as developer instructions, escaped, as one argument", () => {
    const role = 'Review "carefully".\nNever -s or --trust';
    const args = argv({ role });
    expect(setting(args, "developer_instructions")).toBe('"Review \\"carefully\\".\\nNever -s or --trust"');
    expect(args.filter((word) => word.startsWith("developer_instructions="))).toHaveLength(1);
    expect(setting(argv(), "developer_instructions")).toBeUndefined();
    expect(setting(argv({ role: "" }), "developer_instructions")).toBeUndefined();
  });

  it("refuses a role it cannot write", () => {
    expect(buildArgs(request({ role: "x\ud800" })).ok).toBe(false);
  });

  it("refuses a model name that could be read as a flag", () => {
    expect(buildArgs(request({ model: "--dangerously-bypass-approvals-and-sandbox" })).ok).toBe(false);
    expect(buildArgs(request({ model: "" })).ok).toBe(false);
    expect(argv({ model: "gpt-6.2-sol" })).toContain("--model=gpt-6.2-sol");
  });

  describe("a call that must answer from its prompt alone (a helper)", () => {
    const plain = (extra: Partial<AgentCallRequest> = {}, options = {}) => argv({ plain: true, ...extra }, { tokamaHome: "/home/northwind-dev/.tokama", ...options });

    it("builds the exact argv: read-only profile, no network, no web, none of the person's setup", () => {
      expect(plain()).toEqual([
        "--no-daemon",
        "exec",
        "--disable",
        "daemon_auto_start",
        "--disable",
        "multi_agent",
        "--disable",
        "network_proxy",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "hooks",
        "--disable",
        "plugins",
        "--disable",
        "apps",
        "--ephemeral",
        "--skip-git-repo-check",
        "--strict-config",
        "--json",
        "--cd=/work/repo",
        "--model=gpt-6.2-sol",
        "-c",
        'approval_policy="never"',
        "-c",
        'approvals_reviewer="user"',
        "-c",
        'default_permissions="tokama"',
        "-c",
        'permissions.tokama.extends=":read-only"',
        "-c",
        'permissions.tokama.filesystem={"/home/northwind-dev/.tokama"="none"}',
        "-c",
        "permissions.tokama.network.enabled=false",
        "-c",
        'web_search="disabled"',
        "-c",
        "project_doc_max_bytes=0",
        "-",
      ]);
    });

    it("ignores the limits asked for, the person's own setup and the secret-name option", () => {
      const asked = plain({ limits: { edit: true, shell: true, web: true } }, { ownSetup: true, keepSecretNames: true });
      expect(asked).toEqual(plain());
      expect(asked).toContain("--ignore-user-config");
      expect(setting(asked, "permissions.tokama.network.enabled")).toBe("false");
      expect(asked).not.toContain("shell_environment_policy.ignore_default_excludes=true");
    });

    it("passes no flag or setting that no call ever passes", () => {
      expect(forbiddenIn(plain())).toBeUndefined();
    });

    it("leaves a call that is not plain as it was", () => {
      expect(argv({ plain: false })).toEqual(argv());
      expect(setting(argv({ plain: false }), "permissions.tokama.extends")).toBe('":workspace"');
    });
  });
});

describe("what no call ever passes", () => {
  const FORBIDDEN_FLAGS = ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--approve-for-me", "--trust", "--add-dir", "--yolo", "--full-auto", "-s", "--sandbox", "-a", "--ask-for-approval", "-p", "--profile"];

  const limitsList: ToolLimits[] = [];
  for (const edit of [false, true]) for (const web of [false, true]) limitsList.push({ edit, shell: true, web });
  const roles = [undefined, "", "plain role", "mentions --dangerously-bypass-approvals-and-sandbox, -s danger-full-access and sandbox_mode"];

  it("never has a forbidden flag, a second sandbox, a trusted folder or danger-full-access in any call", () => {
    let calls = 0;
    for (const limits of limitsList) {
      for (const role of roles) {
        for (const ownSetup of [true, false]) {
          const args = argv({ limits, ...(role !== undefined && { role }) }, { closedDirs: ["/run/engine"], ownSetup });
          calls++;
          for (const [i, word] of args.entries()) {
            // The role is a value of `-c developer_instructions=...`; it is text, never a flag.
            if (word.startsWith("developer_instructions=")) continue;
            expect(FORBIDDEN_FLAGS).not.toContain(word.split("=")[0]);
            expect(word).not.toMatch(/^--dangerously/);
            expect(word).not.toContain("danger-full-access");
            if (args[i - 1] === "-c") expect(word).not.toMatch(/^(?:sandbox_mode|sandbox_workspace_write|projects|trust_level|profile)\b/);
          }
          // Every override is a `-c` followed by exactly its value.
          expect(args.filter((word) => word === "-c").length).toBe(args.filter((word, i) => args[i - 1] === "-c" && /^[a-z_.]+=/.test(word)).length);
          expect(forbiddenIn(args)).toBeUndefined();
        }
      }
    }
    expect(calls).toBe(4 * 4 * 2);
  });

  it("has a guard behind the argument groups that names any forbidden flag or setting in an argv", () => {
    for (const flag of FORBIDDEN_FLAGS) expect(forbiddenIn(["--no-daemon", "exec", flag, "-"])).toBe(flag);
    expect(forbiddenIn(["exec", "--model=x", "--trust=true"])).toBe("--trust");
    expect(forbiddenIn(["exec", "--dangerously-anything"])).toBe("--dangerously-anything");
    expect(forbiddenIn(["exec", "-c", 'sandbox_mode="danger-full-access"'])).toBe("sandbox_mode");
    expect(forbiddenIn(["exec", "-c", 'projects."/work".trust_level="trusted"'])).toBe("projects.\"/work\".trust_level");
    expect(forbiddenIn(["exec", "-c", "sandbox_workspace_write.network_access=true"])).toBe("sandbox_workspace_write.network_access");
    expect(forbiddenIn(["exec", "-c", 'developer_instructions="say --trust"', "-"])).toBeUndefined();
    // Every spelling Codex reads for an override, a trimmed key, a config profile, another permission profile, a short flag with its value.
    expect(forbiddenIn(["exec", '--config=sandbox_mode="danger-full-access"'])).toBe("sandbox_mode");
    expect(forbiddenIn(["exec", '-csandbox_mode="danger-full-access"'])).toBe("sandbox_mode");
    expect(forbiddenIn(["exec", "--config", ' sandbox_mode = "x"'])).toBe("sandbox_mode");
    expect(forbiddenIn(["exec", "-c", 'profile="work"'])).toBe("profile");
    expect(forbiddenIn(["exec", "-c", 'default_permissions=":danger-full-access"'])).toBe("default_permissions");
    expect(forbiddenIn(["exec", "-c", 'default_permissions="tokama"'])).toBeUndefined();
    expect(forbiddenIn(["exec", "-c", 'permissions.tokama.extends=":danger-full-access"'])).toBe("permissions.tokama.extends");
    expect(forbiddenIn(["exec", "-c", 'permissions.other.extends=""'])).toBe("permissions.other.extends");
    expect(forbiddenIn(["exec", "-c", 'permissions.tokama.filesystem={":root"="write"}'])).toBe("permissions.tokama.filesystem");
    expect(forbiddenIn(["exec", "-c", 'permissions.tokama.filesystem={"~"="read","~/.ssh"="none"}'])).toBe("permissions.tokama.filesystem");
    expect(forbiddenIn(["exec", "-c", 'permissions.tokama.filesystem={"/run/tmp/x"="write","~/.ssh"="none"}'])).toBeUndefined();
    expect(forbiddenIn(["exec", "-sdanger-full-access"])).toBe("-sdanger-full-access");
    expect(forbiddenIn(["exec", "-pwork"])).toBe("-pwork");
  });

  it("accepts network.enabled in both values, since a step with a shell has the network", () => {
    expect(forbiddenIn(["exec", "-c", "permissions.tokama.network.enabled=true"])).toBeUndefined();
    expect(forbiddenIn(["exec", "-c", "permissions.tokama.network.enabled=false"])).toBeUndefined();
    expect(forbiddenIn(["exec", "-c", 'permissions.tokama.extends=":workspace"', "-c", "permissions.tokama.network.enabled=true"])).toBeUndefined();
  });
});

describe("profileOverrides", () => {
  it("is the permission part of the call, to run a command under the same rules", () => {
    const shell = profileOverrides({ shell: true });
    const noShell = profileOverrides({ shell: false });
    if (!shell.ok || !noShell.ok) throw new Error("not built");
    expect(setting(noShell.value, "permissions.tokama.extends")).toBe('":read-only"');
    expect(setting(noShell.value, "permissions.tokama.network.enabled")).toBe("false");
    expect(setting(shell.value, "permissions.tokama.extends")).toBe('":workspace"');
    expect(setting(shell.value, "permissions.tokama.network.enabled")).toBe("true");
    expect(setting(shell.value, "default_permissions")).toBe('"tokama"');
    const full = argv({ limits: { edit: true, shell: true, web: false } });
    for (const word of shell.value) expect(full).toContain(word);
  });

  it("closes the same folders as the call", () => {
    const options = { tokamaHome: "/home/u/.tokama", closedDirs: ["/run/engine"] };
    const profile = profileOverrides({ shell: true }, options);
    if (!profile.ok) throw new Error("not built");
    expect(setting(profile.value, "permissions.tokama.filesystem")).toBe('{"/home/u/.tokama"="none","/run/engine"="none",":slash_tmp"="read"}');
  });
});
