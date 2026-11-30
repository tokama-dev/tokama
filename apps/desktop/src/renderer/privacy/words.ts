// The words of the sharing question. The window cannot import values from the core package, so
// the pinned text of list version 1 is repeated here; words.test.ts holds it equal to the core's.
import { NOT_PUBLIC, SUPPORT_EMAIL } from "../ui/SupportMail.js";

export const QUESTION = {
  title: "Share usage and diagnostics with Tokama?",
  intro: "This helps us see what works and fix what breaks. The data goes to Tokama’s own server, run by Tokama’s maker. Tokama works the same with either answer.",
  sharedLabel: "What is shared",
  shared: [
    "Which features you use, and how often.",
    "How agent runs end: finished or stopped and why, how long, token counts, and which AI tool, model and workflow step ran.",
    "Errors and crashes of Tokama itself, with paths and names removed.",
    "The app version, your system (for example macOS 15 or Ubuntu 24.04), your hardware as ranges, how setup went (which AI tools, git and the sandbox were found, number of repos as a range), and a random support id for this install.",
  ],
  neverLabel: "Never shared",
  never: "Your code, task texts, chats, agent answers, file paths, repo and branch names.",
  closing:
    "Entries are sent by themselves while Tokama runs, and are kept 90 days. We open the entries of this install only when you send us its support id with a problem report. You can turn sharing off, or delete what was sent, at any time in Settings › Privacy.",
  privacyLink: "Privacy notice · tokama.dev/privacy",
  dontShare: "Don’t share",
  share: "Share",
  updateNote: "Until now nothing was sent unless you pressed Send. That stays so unless you choose Share.",
} as const;

/** Not part of the list the user agrees to: the dialog's own labels and the line after the answer. */
export const CHROME = {
  /** Under the closing text: where to send the support id, and not to post it. */
  reportLine: `To report a problem, send your support id to ${SUPPORT_EMAIL}. ${NOT_PUBLIC}`,
  /** The ✕ means Don't share, and says so. */
  close: "Close. Nothing is shared.",
  privacyHref: "https://tokama.dev/privacy/",
  lineShare: "Sharing is on. You can turn it off in Settings › Privacy.",
  lineDontShare: "Nothing is shared. You can turn it on in Settings › Privacy.",
} as const;

/** How long the line after the answer stays, in ms. */
export const LINE_MS = 8000;
