import { createProcessRunner } from "../../process/index.js";
import { parseGitVersion } from "../git.js";

// The git on PATH, read once. Real-git tests of a feature that older gits lack check it, so a run on
// an older git (the nightly bookworm job has 2.39) asserts what the engine does there.
const lines: string[] = [];
await createProcessRunner().run({ command: { argv: ["git", "--version"] }, cwd: process.cwd(), stdout: { onLine: (line) => lines.push(line) } });
const installed = parseGitVersion(lines.join("\n")) ?? { major: 0, minor: 0 };

/** Whether the git on PATH is at least `min`. */
export const gitAtLeast = (min: { major: number; minor: number }): boolean => installed.major > min.major || (installed.major === min.major && installed.minor >= min.minor);

/** The first git version that runs a hook defined in config (`hook.<name>.command`). */
export const CONFIG_HOOK_GIT_VERSION = { major: 2, minor: 54 } as const;
