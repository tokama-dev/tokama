import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchDetached } from "./launch.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tokama-launch-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A program that writes its arguments, one per line, to `out`, then exits with `code`. */
function stub(code: number, body = ""): { readonly program: string; readonly out: string } {
  const program = join(dir, "stub");
  const out = join(dir, "args.txt");
  writeFileSync(program, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${out}"; done\n${body}\nexit ${code}\n`);
  chmodSync(program, 0o755);
  return { program, out };
}

describe("launchDetached", () => {
  it("starts the program with its arguments as they are, no shell between", async () => {
    const { program, out } = stub(0);
    const tricky = join(dir, "a file; touch pwned $(id) `id`.txt");
    expect(await launchDetached({ command: program, args: ["-w", tricky], env: {} })).toEqual({ ok: true, value: null });
    expect(readFileSync(out, "utf8")).toBe(`-w\n${tricky}\n`);
  });

  it("fails with 'command not found' for a program that is not there", async () => {
    expect(await launchDetached({ command: join(dir, "missing"), args: [], env: {} })).toEqual({ ok: false, error: { message: "command not found" } });
  });

  it("fails with the exit code of a program that ends in error within the grace period", async () => {
    const { program } = stub(3);
    expect(await launchDetached({ command: program, args: [], env: {} })).toEqual({ ok: false, error: { message: "exited with code 3" } });
  });

  it("counts a program that is still running after the grace period as started, and does not wait for it", async () => {
    const { program } = stub(0, "sleep 5");
    const began = Date.now();
    expect(await launchDetached({ command: program, args: [], env: {} }, 100)).toEqual({ ok: true, value: null });
    expect(Date.now() - began).toBeLessThan(2000);
  });
});
