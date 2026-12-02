/** The help page the hint ends with; the desktop app turns this address into a link. */
export const LINUX_SANDBOX_DOCS_URL = "https://tokama.dev/docs/linux-sandbox";

/** Bubblewrap cannot start a sandbox at all (Ubuntu 24.04 with AppArmor's user namespace restriction). */
export const BWRAP_BLOCKED_HINT = `Ubuntu's AppArmor can stop bubblewrap from creating a user namespace. How to allow it: ${LINUX_SANDBOX_DOCS_URL}`;
