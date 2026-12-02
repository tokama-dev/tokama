# sandbox

What an AI CLI's own sandbox reports about this machine. Tokama builds no sandbox of its own: the CLI's sandbox (Codex CLI's) is the CLI's, and its adapter checks it.

- `SandboxCheck`: the answer of such a check, `ok`, or a `problem` sentence with an optional `fix`.
- `BWRAP_BLOCKED_HINT` and `LINUX_SANDBOX_DOCS_URL`: the fix text for Ubuntu's AppArmor stopping bubblewrap from creating a user namespace, and the help page it ends with (the desktop app turns that address into a link).
