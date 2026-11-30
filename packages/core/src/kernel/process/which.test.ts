import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findCli, findOnPath } from "./which.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, number>): string {
  const dir = mkdtempSync(join(tmpdir(), "tk-which-"));
  dirs.push(dir);
  for (const [name, mode] of Object.entries(files)) {
    writeFileSync(join(dir, name), "#!/bin/sh\n");
    chmodSync(join(dir, name), mode);
  }
  return dir;
}

describe("findOnPath", () => {
  it("returns the first runnable match in PATH order", () => {
    const first = folder({ claude: 0o755 });
    const second = folder({ claude: 0o755 });
    expect(findOnPath("claude", { PATH: `${first}:${second}` })).toBe(join(first, "claude"));
  });

  it("skips a file without an execute bit and a folder of the same name", () => {
    const plain = folder({ claude: 0o644 });
    const real = folder({ claude: 0o755 });
    const withDir = folder({});
    mkdirSync(join(withDir, "claude"));
    expect(findOnPath("claude", { PATH: `${plain}:${withDir}:${real}` })).toBe(join(real, "claude"));
  });

  it("follows a link to a runnable file", () => {
    const target = folder({ real: 0o755 });
    const links = folder({});
    symlinkSync(join(target, "real"), join(links, "claude"));
    expect(findOnPath("claude", { PATH: links })).toBe(join(links, "claude"));
  });

  it("looks only on the PATH the runner passes: relative entries do not count", () => {
    const dir = folder({ claude: 0o755 });
    expect(findOnPath("claude", { PATH: `.:${dir.slice(1)}:` })).toBeUndefined();
  });

  it("finds nothing without a PATH, for an empty name or for a name with a slash", () => {
    const dir = folder({ claude: 0o755 });
    expect(findOnPath("claude", {})).toBeUndefined();
    expect(findOnPath("", { PATH: dir })).toBeUndefined();
    expect(findOnPath("../claude", { PATH: dir })).toBeUndefined();
  });

  describe("with skipWrappers", () => {
    const wrapped = (marker: string): string => {
      const dir = folder({});
      writeFileSync(join(dir, "claude"), `#!/bin/bash\n${marker}\n# the rest\n`);
      chmodSync(join(dir, "claude"), 0o755);
      return dir;
    };

    it("passes over a script that marks itself as an agent wrapper, for the next match", () => {
      const wrapper = wrapped("# Superset agent-wrapper v5");
      const real = folder({ claude: 0o755 });
      expect(findOnPath("claude", { PATH: `${wrapper}:${real}` })).toBe(join(wrapper, "claude"));
      expect(findOnPath("claude", { PATH: `${wrapper}:${real}` }, { skipWrappers: true })).toBe(join(real, "claude"));
    });

    it("finds nothing when only wrappers are on the PATH", () => {
      expect(findOnPath("claude", { PATH: wrapped("# Paradev agent-wrapper v6") }, { skipWrappers: true })).toBeUndefined();
    });

    it("keeps a script that does not carry the mark, and a binary", () => {
      const script = wrapped("# a launcher");
      const binary = folder({});
      writeFileSync(join(binary, "claude"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 1, 2]));
      chmodSync(join(binary, "claude"), 0o755);
      expect(findOnPath("claude", { PATH: script }, { skipWrappers: true })).toBe(join(script, "claude"));
      expect(findOnPath("claude", { PATH: binary }, { skipWrappers: true })).toBe(join(binary, "claude"));
    });

    it("does not take a mark further down the file for the wrapper's own", () => {
      const dir = folder({});
      writeFileSync(join(dir, "claude"), "#!/bin/sh\n# one\n# two\n# agent-wrapper in the fourth line\n");
      chmodSync(join(dir, "claude"), 0o755);
      expect(findOnPath("claude", { PATH: dir }, { skipWrappers: true })).toBe(join(dir, "claude"));
    });
  });
});

describe("findCli", () => {
  const wrapper = (): string => {
    const dir = folder({});
    writeFileSync(join(dir, "claude"), "#!/bin/sh\n# Superset agent-wrapper v5\n");
    chmodSync(join(dir, "claude"), 0o755);
    return dir;
  };

  it("gives the first match that is not a wrapper", () => {
    const real = folder({ claude: 0o755 });
    expect(findCli("claude", { PATH: `${wrapper()}:${real}` })).toEqual({ file: join(real, "claude") });
  });

  it("gives the bare name when nothing is on the PATH, so the start fails as a missing CLI", () => {
    expect(findCli("claude", { PATH: folder({}) })).toEqual({ file: "claude" });
  });

  it("gives a problem, not the bare name, when every match is a wrapper", () => {
    const dir = wrapper();
    const found = findCli("claude", { PATH: dir });
    expect(found).toEqual({ problem: expect.stringContaining(`Every \`claude\` on the PATH is an agent wrapper script (the first is ${join(dir, "claude")})`) });
  });
});
