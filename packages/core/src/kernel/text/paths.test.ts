import { describe, expect, it } from "vitest";
import { displayPath, isNotUserDataPath, isUserDataPath, scrubPaths } from "./paths.js";

describe("displayPath", () => {
  it("writes the home folder as ~, and only a whole folder", () => {
    expect(displayPath("/Users/sam/code/orders-api", { home: "/Users/sam" })).toBe("~/code/orders-api");
    expect(displayPath("/Users/sam", { home: "/Users/sam" })).toBe("~");
    expect(displayPath("/Users/samuel/code/x", { home: "/Users/sam" })).toBe("/Users/samuel/code/x");
    expect(displayPath("/srv/repos/x", { home: "/Users/sam" })).toBe("/srv/repos/x");
  });

  it("leaves the path alone for a home of / or empty", () => {
    expect(displayPath("/x", { home: "/" })).toBe("/x");
    expect(displayPath("/x", { home: "" })).toBe("/x");
  });
});

describe("isUserDataPath", () => {
  const home = "/Users/sam";
  it("counts the home folder and the folders of other users and mounted data", () => {
    for (const path of ["~/bin/x", "~/notes/today.md", "/Users/kim/a", "/home/kim/a", "/Volumes/data/a.csv", "/mnt/share/a", "/media/usb/a", "/srv/data/a", "/root/a"]) expect(isUserDataPath(path, { home }), path).toBe(true);
  });

  it("does not count system, tool and temp folders, a bare ~, regex or ID text, or Claude Code's own result files", () => {
    for (const path of ["/usr/bin/git", "/tmp/x", "/etc/hosts", "/private/var/folders/ab/T/x", "/var/folders/ab/T/x", "/home/linuxbrew/.linuxbrew/bin/brew", "~", "/api/v1/orders", "/startHandler/", "/subscriptions/0000/rg", "/app/config", "/Users", "/Users/sam/.claude/projects/p/tool-results/o.txt", "~/.claude/projects/p/tool-results/o.txt"])
      expect(isUserDataPath(path, { home }), path).toBe(false);
    expect(isUserDataPath("/Users/sam/.claude/skills/a/SKILL.md", { home })).toBe(true);
  });
});

describe("a home folder outside the usual roots", () => {
  it("is user data, while the CLI's own files below it are not", () => {
    const home = "/var/home/sam";
    expect(isUserDataPath("/var/home/sam/notes/a.md", { home })).toBe(true);
    expect(isUserDataPath("/var/home/sam/.claude/projects/p/tool-results/o.txt", { home })).toBe(false);
    expect(isUserDataPath("/var/home/kim/a.md", { home })).toBe(false);
  });
});

describe("isNotUserDataPath", () => {
  const options = { home: "/Users/sam", temp: "/var/folders/ab/T" };
  it("is true only for a system, temp or CLI-own path", () => {
    for (const path of ["/tmp/x", "/etc/hosts", "/usr/bin/git", "/private/var/folders/ab/T/x", "/var/folders/ab/T/x", "/Users/sam/.claude/projects/p/tool-results/o.txt"]) expect(isNotUserDataPath(path, options), path).toBe(true);
  });

  it("is false for the person's data and for a path it cannot classify", () => {
    for (const path of ["/Users/sam/notes/a.md", "/work/item2/secret.md", "/notes/a.md", "/data/home/kim/a"]) expect(isNotUserDataPath(path, options), path).toBe(false);
  });
});

describe("scrubPaths", () => {
  it("replaces every occurrence of each root, the longest first", () => {
    const roots: [string, string][] = [
      ["/home/dev", "~"],
      ["/home/dev/work/repo", "."],
    ];
    expect(scrubPaths("ENOENT: /home/dev/work/repo/x and /home/dev/y, /home/dev/work/repo", { roots })).toBe("ENOENT: ./x and ~/y, .");
  });

  it("skips roots of one character or less", () => {
    expect(scrubPaths("/a/b", { roots: [["/", "<root>"], ["", "<empty>"]] })).toBe("/a/b");
  });

  it("takes any iterable of pairs, a Map included", () => {
    expect(scrubPaths("/tmp/items/i1/log", { roots: new Map([["/tmp/items", "<items folder>"], ["/tmp/items/i1", "<item folder>"]]) })).toBe("<item folder>/log");
  });
});
