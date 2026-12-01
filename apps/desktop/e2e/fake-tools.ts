// A PATH for the app and its engine that holds a fake `claude` and a fake `codex`, so a flow decides
// what the AI CLI checks find: missing, logged out, too old, or ready. The folder is made at every start of the
// app, inside the test's temp dir. Besides it, the PATH has only the system folders: `node` is a
// wrapper to the node that runs the tests, `git` comes from /usr/bin, and a fake `bwrap` and
// `socat` let Claude Code's sandbox check pass on Linux.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ClaudeMode = "missing" | "logged-out" | "old" | "ready";

const binOf = (tmp: string) => join(tmp, "bin");

const script = (body: string) => `#!/bin/sh\n${body}\n`;
// Shell builtins only: the PATH has no `cat` or `dirname` of its own to rely on.
const CLAUDE = script(`read -r mode < "\${0%/*}/mode"
case "$1" in
  --version)
    if [ "$mode" = old ]; then echo "2.1.290 (Claude Code)"; else echo "2.1.332 (Claude Code)"; fi ;;
  auth)
    if [ "$mode" = logged-out ]; then echo '{"loggedIn":false}'; else echo '{"loggedIn":true}'; fi ;;
  *)
    # A real run: hold the call open, so the first item stays running for a while.
    exec sleep 20 ;;
esac`);

export type CodexMode = ClaudeMode;

// The same, for `codex`: every call starts with `--no-daemon`, and the words that follow pick the answer.
// `sandbox` plays the sandbox check: it runs a read of the check's own file, and refuses anything else
// (a closed secret, an `.env` read, a write outside the folder, a network connection), as a real sandbox does.
const CODEX = script(`read -r mode < "\${0%/*}/codex-mode"
case " $* " in
  *" --version "*)
    if [ "$mode" = old ]; then echo "codex-cli 0.169.0"; else echo "codex-cli 0.172.0"; fi ;;
  *" login status "*)
    if [ "$mode" = logged-out ]; then echo "Not logged in" >&2; exit 1; fi
    echo "Logged in" ;;
  *" debug models "*)
    echo '{"models":[{"slug":"hidden-model","visibility":"hide","priority":0},{"slug":"gpt-5-codex","display_name":"GPT-5 Codex","visibility":"list","priority":1},{"slug":"gpt-5","visibility":"list","priority":2},{"slug":"gpt-5-mini","display_name":"GPT-5 mini","visibility":"list","priority":3},{"slug":"gpt-5-astra","display_name":"GPT-5 Astra","visibility":"list","priority":4}]}' ;;
  *" sandbox "*)
    while [ "$1" != "--" ]; do shift; done
    shift
    case "$2" in
      */ok.txt) read -r line < "$2"; echo "$line"; exit 0 ;;
    esac
    if [ "$1" = sh ]; then
      case "$3" in *.env*) exit 0 ;; esac
    fi
    exit 1 ;;
  *)
    # A real run: hold the call open.
    exec sleep 20 ;;
esac`);

function put(path: string, content: string): void {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/** Sets what `claude` is on the PATH of this test: not there, or there with the given state. */
export function setClaude(tmp: string, mode: ClaudeMode): void {
  const bin = binOf(tmp);
  mkdirSync(bin, { recursive: true });
  if (mode === "missing") {
    rmSync(join(bin, "claude"), { force: true });
    return;
  }
  writeFileSync(join(bin, "mode"), `${mode}\n`);
  if (!existsSync(join(bin, "claude"))) put(join(bin, "claude"), CLAUDE);
}

/** Sets what `codex` is on the PATH of this test: not there, or there with the given state. */
export function setCodex(tmp: string, mode: CodexMode): void {
  const bin = binOf(tmp);
  mkdirSync(bin, { recursive: true });
  if (mode === "missing") {
    rmSync(join(bin, "codex"), { force: true });
    return;
  }
  writeFileSync(join(bin, "codex-mode"), `${mode}\n`);
  if (!existsSync(join(bin, "codex"))) put(join(bin, "codex"), CODEX);
}

/** The environment of a flow: the fake PATH. Claude Code and Codex CLI are missing until the flow gives them a state with `setClaude` and `setCodex`. */
export function fakeToolsEnv(tmp: string): Record<string, string> {
  const bin = binOf(tmp);
  mkdirSync(bin, { recursive: true });
  put(join(bin, "node"), script(`exec "${process.execPath}" "$@"`));
  put(join(bin, "bwrap"), script("echo bubblewrap 0.9.0"));
  put(join(bin, "socat"), script("echo socat 1.8.0.0"));
  return { PATH: `${bin}:/usr/bin:/bin` };
}
