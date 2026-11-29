import { defineConfig } from "vitest/config";

// The UI flow tests: each test starts its own Electron app on its own sample engine, so they run
// one after another. Slow by nature, so they stay out of `pnpm test` and `pnpm test:all`.
export default defineConfig({
  root: import.meta.dirname,
  test: {
    globalSetup: ["./global-setup.ts"],
    include: ["*.e2e.ts"],
    fileParallelism: false,
    // A flow's own 90 s, plus the closes: a flow that restarts waits up to 2 x 25 s for an Electron
    // process to end after its quit (harness.ts), and the engine stop takes up to 10 s.
    testTimeout: 150_000,
    hookTimeout: 60_000,
    // A poll waits for the state it names. The default stops after 1 s, and the app saves desktop.json
    // 400 ms after its last change, so a poll on that file can run out on a busy machine.
    expect: { poll: { timeout: 15_000 } },
  },
});
