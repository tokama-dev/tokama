// The sample app as `pnpm dev:sample` starts it, without TOKAMA_SAMPLE_HOME: its home and its desktop
// files are in its own engine dir, and nothing is made below `<HOME>/.tokama`, which an installed app shares.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { flow } from "./harness.js";

flow(
  "keeps a sample app's home and desktop files in its engine dir, never in the user's ~/.tokama",
  async ({ page, tmp, home }) => {
    await page.locator(".main-header h1").first().waitFor();
    const engineDir = join(tmp, "e", "sample");
    await expect.poll(() => existsSync(join(engineDir, "desktop.running"))).toBe(true);
    await expect.poll(() => existsSync(join(engineDir, "sample-home"))).toBe(true);
    expect(existsSync(join(home, ".tokama"))).toBe(false);
  },
  "sample",
  undefined,
  { sampleHome: "own" },
);
