/** What a person types to update Claude Code. */
export const UPDATE_COMMAND = "claude update";

/** The leading `major.minor.patch` of `claude --version` output, e.g. `2.1.332` from `2.1.332 (Claude Code)`. */
export function parseVersion(out: string): string | undefined {
  return /^\d+\.\d+\.\d+/.exec(out.trim())?.[0];
}
