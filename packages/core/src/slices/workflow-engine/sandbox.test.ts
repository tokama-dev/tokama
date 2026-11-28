import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSandboxSpec, PACKAGE_REGISTRY_HOSTS } from "../../kernel/sandbox/index.js";
import { sandboxFor } from "./sandbox.js";

describe("sandboxFor", () => {
  it("lets commands write the worktree and reach the package registries, and nothing else", () => {
    const worktreePath = "/home/northwind-dev/src/orders-api/.tokama/wt/item-0b9f3c1e";
    expect(sandboxFor(worktreePath)).toEqual({
      writableRoot: worktreePath,
      readOnlyRoots: [],
      network: { allow: [...PACKAGE_REGISTRY_HOSTS], unlisted: "deny" },
    });
  });

  it("closes the copies of an item that reads several repos, each under its real path too, and the spec passes the check", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tokama-sandbox-for-")));
    try {
      const real = join(root, "real");
      const folder = join(root, "link");
      mkdirSync(join(real, "orders-api"), { recursive: true });
      mkdirSync(join(real, "payments-api"));
      symlinkSync(real, folder);
      const copies = [join(folder, "orders-api"), join(folder, "payments-api")];
      const spec = sandboxFor(folder, copies);
      expect(spec.writableRoot).toBe(folder);
      expect(new Set(spec.readOnlyRoots)).toEqual(new Set([...copies, join(real, "orders-api"), join(real, "payments-api")]));
      expect(checkSandboxSpec(spec, { cwd: folder, tokamaHome: join(root, ".tokama") })).toMatchObject({ ok: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists a copy once when its path is already real, and keeps a copy that is not there yet", () => {
    expect(sandboxFor("/p", ["/p/a"]).readOnlyRoots).toEqual(["/p/a"]);
  });
});
