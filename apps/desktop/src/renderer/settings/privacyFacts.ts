// What Tokama sends and where, as data: the groups and rows of Settings > Privacy, and the
// numbers and hosts their words name. The window cannot import values from the core package or the
// main process, so the facts are repeated here and privacyFacts.test.ts holds each one equal to
// the code that does the sending. A new outgoing call gets its row here in the same change; the
// guard test in the main process fails until it does.

/** The host the updater asks for the update file; the download itself comes from GitHub Releases. */
export const UPDATE_FEED_HOST = "updates.tokama.dev";
/** The host of Tokama's own server: usage and diagnostics entries, and Send all. */
export const DIAGNOSTICS_HOST = "api.tokama.dev";
/** The first update check after start, then the check that repeats. */
export const UPDATE_FIRST_CHECK_MS = 30_000;
export const UPDATE_EVERY_MS = 6 * 60 * 60_000;
/** While sharing is on, entries go by themselves this often. */
export const SHARING_SEND_EVERY_MS = 30 * 60_000;
/** The receiver keeps entries this long. */
export const RECEIVER_KEEPS_DAYS = 90;
/** Plan limits are asked for at most this often, while Insights or the usage tip is open. */
export const PLAN_REQUEST_EVERY_MS = 5 * 60_000;

/** A span of time in words: "30 seconds", "6 hours", "5 minutes". */
export function span(ms: number): string {
  const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? "" : "s"}`;
  if (ms % (60 * 60_000) === 0) return unit(ms / (60 * 60_000), "hour");
  if (ms % 60_000 === 0) return unit(ms / 60_000, "minute");
  return unit(ms / 1000, "second");
}

/** What Usage and diagnostics sends while sharing is on: with the support id. */
export const SHARED_SENT = "Feature counts, how agent runs end (AI tool and version, model, workflow, step, result and reason, time, token counts), errors and crashes of Tokama with paths and names removed, the app version, your system, and your support id.";
/** The same row while sharing is off: Send all sends the entries with no id. */
export const UNSHARED_SENT = "Feature counts, how agent runs end (AI tool and version, model, workflow, step, result and reason, time, token counts), errors and crashes of Tokama with paths and names removed, the app version, your system.";
/** The "when" line of the same row while sharing is off. */
export const UNSHARED_WHEN = "Sharing is off. Entries go only when you press Send all on Diagnostics.";
export const EVERY_ENTRY = "Every entry is on the Diagnostics page, exactly as sent.";

export type GroupId ="tokama" | "ai_tool" | "git_host" | "commands";

export type RowId = "updates" | "diagnostics" | "agent_calls" | "helpers" | "plan_limits" | "agent_web" | "login_ai" | "login_git" | "push_pr" | "agent_commands" | "repo_commands";

/** One part of "Goes to": a host in the code font, or plain words. */
export type GoesPart = { readonly host: string } | { readonly text: string } | { readonly example: string };

export interface Row {
  readonly id: RowId;
  readonly name: string;
  /** "By itself" or "only when you ..." is always said. Text between backticks shows in the code font. */
  readonly when: string;
  readonly goes: readonly GoesPart[];
  /** Under the destination, in the muted tone. */
  readonly goesNote?: string;
  readonly sent: string;
}

export interface Group {
  readonly id: GroupId;
  readonly title: string;
  readonly rows: readonly Row[];
}

export const GROUPS: readonly Group[] = [
  {
    id: "tokama",
    title: "Sent to Tokama's servers",
    rows: [
      {
        id: "updates",
        name: "Update checks",
        when: `By itself: ${span(UPDATE_FIRST_CHECK_MS)} after start, then every ${span(UPDATE_EVERY_MS)}. Also when you press Check now.`,
        goes: [{ host: UPDATE_FEED_HOST }],
        goesNote: "The download itself comes from GitHub Releases.",
        sent: "A request for the update file for your system (macOS or Linux), with a random install id that stays the same for this install (the updater adds it). Like any web request, it shows your IP address.",
      },
      {
        id: "diagnostics",
        name: "Usage and diagnostics",
        when: `By itself while sharing is on: about every ${span(SHARING_SEND_EVERY_MS)} while Tokama runs.`,
        goes: [{ host: DIAGNOSTICS_HOST }],
        goesNote: `Tokama’s own server. Kept ${RECEIVER_KEEPS_DAYS} days.`,
        // What is sent differs with the switch: SHARED_SENT while sharing is on, UNSHARED_SENT otherwise.
        sent: UNSHARED_SENT,
      },
    ],
  },
  {
    id: "ai_tool",
    title: "Sent to the AI tool you set up",
    rows: [
      {
        id: "agent_calls",
        name: "Agent calls",
        when: "When a step of your workflow runs.",
        goes: [{ text: "The AI tool of that step, for example Claude Code." }],
        goesNote: "With your own login.",
        sent: "What the step's data rule allows: your task text, the code the agent reads, diffs and check results. A step with the rule \"none\" sends nothing.",
      },
      {
        id: "helpers",
        name: "AI suggestions",
        when: "Only when you click a button marked \"with AI\". Today: Suggest with AI, in Add repo.",
        goes: [{ text: "The AI tool you set up, for example Claude Code." }],
        sent: "The file names of that repo and its build files (for example `package.json`). No other file contents.",
      },
      {
        id: "plan_limits",
        name: "Plan limits",
        when: `By itself, while Insights or the usage tip is open, at most every ${span(PLAN_REQUEST_EVERY_MS)}.`,
        goes: [{ text: "Claude Code" }],
        sent: "The question \"how much of my plan is used?\", through the tool's own login. No code and no text of yours.",
      },
      {
        id: "agent_web",
        name: "Web lookups by an agent",
        when: "When an agent searches the web or opens a page. On for every agent unless its file says `web: false`.",
        goes: [{ text: "The AI tool's web search, and any page the agent opens." }],
        sent: "The search words and the page address. A page can hold text that tries to steer the agent.",
      },
      {
        id: "login_ai",
        name: "Login check",
        when: "By itself, when Tokama checks your setup: it asks each AI tool you set up (Claude Code, Codex CLI) whether you are logged in.",
        goes: [{ text: "Claude Code, Codex CLI" }],
        goesNote: "Asked on this computer; the tool may contact its own service.",
        sent: "The question \"am I logged in?\". No code and no text of yours.",
      },
    ],
  },
  {
    id: "git_host",
    title: "Sent to your git host",
    rows: [
      {
        id: "login_git",
        name: "Login check",
        when: "By itself, when Tokama checks your setup: it asks gh whether you are logged in.",
        goes: [{ host: "github.com" }],
        goesNote: "Contacted by gh, with your own gh login.",
        sent: "The question \"am I logged in?\". No repo, no code.",
      },
      {
        id: "push_pr",
        name: "Push and pull requests",
        when: "Only when you choose Push or Open PR on Finish, and when you open an item that has a pull request: Tokama then reads the state of that pull request (open, closed or merged).",
        goes: [{ text: "The remote of that repo, for example" }, { example: "git.northwind.example" }],
        goesNote: "With your own git and gh login.",
        sent: "The branch with the item's commits. For a pull request also its title and text. The task text is not part of the pull request. For the state read: the repo and the number of the pull request, nothing else. Not for repos set to Local AI only.",
      },
    ],
  },
  {
    id: "commands",
    title: "Reached by commands that run during your work",
    rows: [
      {
        id: "agent_commands",
        name: "Commands an agent runs",
        when: "When an agent runs a command during a step, for example `npm ci` or `curl`.",
        goes: [{ text: "Any address, with your access." }],
        sent: "Whatever the command sends. Tokama does not limit it and does not record it. It is the same as running the AI CLI yourself in that folder.",
      },
      {
        id: "repo_commands",
        name: "Checks and setup commands",
        when: "When Tokama runs the setup command and the checks you set for a repo.",
        goes: [{ text: "Any address the command calls." }],
        goesNote: "They run as you, with your normal network.",
        sent: "Whatever the command sends, for example package names to a registry, or a test that calls a service. Tokama does not limit or record it.",
      },
    ],
  },
];

/** What is never sent to Tokama. */
export const NEVER_SENT: readonly string[] = [
  "Your code and the content of your repos.",
  "Your task texts and chats.",
  "Agent answers and results.",
  "File paths, repo and branch names, commit messages and remote addresses.",
  "The text of errors from your own code and your checks.",
];
/** What an agent can read: it runs with the person's access; what is refused is a guard against plain commands, not a wall. */
export const AGENT_READ = {
  title: "What an agent can read.",
  text: "An agent runs with your access. It can read any file you can read, not only the repo. Tokama does not promise that it cannot.",
  closed: "Claude's file tools and plain commands are refused in Tokama's own folder,",
  folder: "~/.tokama",
  after: "A script can get around that. Tokama itself merges, pushes and opens pull requests only when you click: its engine refuses these commands unless the Tokama app signed them. Agents' plain commit, push and pull-request commands are refused, and pushes from an item's folder fail. A script that runs git itself, edits Tokama's files on disk (repos.yaml, agent and workflow files) or starts its own engine is not stopped.",
} as const;
export const BROWSER_NOTE ="A link you click (docs, release notes) opens in your browser, on tokama.dev.";

/** "The full list": the same words as the question at first start, with the detail. */
export const FULL_LIST = {
  sentLabel: "Sent while sharing is on",
  sent: [
    "Your support id, and which version of this list you agreed to.",
    "App and engine version; your system and its version; processor family, memory and graphics as ranges.",
    "The AI tools found on this computer and their versions; whether git was found; the number of repos as a range.",
    "Feature counts per day, for example “started a task: 6”.",
    "For each agent run: AI tool and version, model, workflow, step and agent role, attempt, how it ended and why, time, turns and token counts.",
    "For each item: how it ended, how long, how many attempts, how many checks failed.",
    "Errors, warnings and crashes of Tokama itself. An error has a stack with paths, names, addresses and keys replaced by placeholders such as `<path>`.",
  ],
  keptOutLabel: "How names are kept out",
  keptOut: [
    "A workflow that ships with Tokama is sent by its name and version, for example `quick-change` 3.",
    "A workflow of your own is sent as a short code made from it on this computer. The code cannot be turned back into the workflow, and its name and text are not sent.",
    "An item is sent as a short code too, so its runs can be put together. No title.",
    "A model you named yourself on a local AI is sent as “custom”.",
    "Your IP address reaches the server with the request, as with any web request. It is not saved.",
  ],
} as const;
