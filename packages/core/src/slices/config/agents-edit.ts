// Changes to an agent's AI CLI, model, shell, web and MCP servers: the engine's `set_agent_tool`,
// `set_agent_limits` and `reset_agent`.
// The one file this writes is the personal agent file, `<tokama home>/agents/<id>.md`, whose path
// is built from a checked agent id here and never comes from a client. A repo's shared file is
// never written, and neither is a link, a file that does not load, or an agent whose limits the
// new CLI cannot run. The text is edited by line (only the `runs_on:` and `model:` lines, or the
// `shell:`, `web:` and `mcp:` lines, change), checked with the load rules, then written atomically with
// mode 0600 through fs-safe.
// Only the engine calls these, one at a time.
import { lstat, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../../kernel/errno/index.js";
import { readTextFile, replaceTextSync } from "../../kernel/fs-safe/index.js";
import type { AiCliAdapter } from "../../kernel/ports/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { AgentIdSchema, SAFE_MODEL_NAME } from "../../kernel/schemas/index.js";
import { type Agent, BUILTIN_AGENT_FILES, loadAgents, parseAgentFile } from "./agents.js";
import { MAX_CONFIG_BYTES } from "./read.js";
import { loadRepos } from "./repos.js";
import { formatProblem } from "./yaml-file.js";

/** Why an agent change was refused: `invalid_request` with the reason in the message, or `write_failed`. */
export interface AgentEditError {
  readonly code: "invalid_request" | "write_failed";
  readonly message: string;
}

export interface AgentEditOptions {
  /** Tokama's home folder (`~/.tokama`). */
  readonly tokamaHome: string;
  /** The AI CLIs this build can run, for the CLI to pick and what each cannot run. */
  readonly adapters: readonly Pick<AiCliAdapter, "id" | "name">[];
}

export interface SetAgentToolInput {
  readonly agentId: string;
  readonly cliId: string;
  readonly model: string;
}

/** What goes in a `model:` line without quotes: names such as `opus`, `gpt-6.2-sol`, `qwen3-coder:30b`, `org/model`. */
const SAFE_MODEL = SAFE_MODEL_NAME;
const MAX_MODEL = 100;

const FENCE = /^---[ \t]*\r?$/;
// `key: value`, the value plain or quoted, then an optional comment and the line's own end. Anything else is edited by hand.
const keyLine = (key: string) => new RegExp(`^${key}:([ \\t]*)("[^"\\n]*"|'[^'\\n]*'|[A-Za-z0-9][^\\s#]*)([ \\t]+#.*|[ \\t]*)(\\r?)$`);

const refused = (code: AgentEditError["code"], message: string): Result<never, AgentEditError> => err({ code, message });
const invalid = (message: string) => refused("invalid_request", message);

/** The file name shown in messages, relative to Tokama's home. */
const sourceOf = (id: string): string => `agents/${id}.md`;

/**
 * `text` with its `runs_on:` and `model:` lines set; every other byte stays. Undefined when the
 * front matter has no such line in the plain `key: value` form, so the engineer edits the file by hand.
 */
export function withTool(text: string, cliId: string, model: string): string | undefined {
  const lines = text.split("\n");
  if (!FENCE.test(lines[0] ?? "")) return undefined;
  const close = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (close === -1) return undefined;
  const values: Readonly<Record<string, string>> = { runs_on: cliId, model };
  for (const [key, value] of Object.entries(values)) {
    const pattern = keyLine(key);
    const at = lines.flatMap((line, index) => (index > 0 && index < close && line.startsWith(`${key}:`) ? [index] : []));
    const [index] = at;
    const match = index === undefined ? null : pattern.exec(lines[index] ?? "");
    if (at.length !== 1 || index === undefined || match === null) return undefined;
    lines[index] = `${key}:${match[1] === "" ? " " : match[1]}${value}${match[3]}${match[4]}`;
  }
  return lines.join("\n");
}

interface Located {
  readonly agent: Agent;
  /** The text to change: the personal file's, or the built-in's when there is no file yet. */
  readonly text: string;
}

/** The agent that wins its id here and the text to change, when Tokama may change it: a personal file that loads, or a built-in. */
async function locate(options: Pick<AgentEditOptions, "tokamaHome">, id: string): Promise<Result<Located, AgentEditError>> {
  const repos = await loadRepos({ tokamaHome: options.tokamaHome });
  if (!repos.ok) return invalid(`repos.yaml has problems; fix them first, so Tokama can tell whether a repo shares the agent ${id}. ${repos.error.problems.map(formatProblem).join("; ")}`);
  for (const repo of repos.value) {
    const loaded = await loadAgents({ tokamaHome: options.tokamaHome, repo });
    const shared = loaded.agents.some((agent) => agent.id === id && agent.owner.kind === "repo") || loaded.broken.some((agent) => agent.id === id && agent.owner.kind === "repo");
    if (shared) {
      return invalid(`The agent ${id} is shared by the repo ${repo.id}, in .tokama/agents/${id}.md. A personal change would replace the team's agent for you only, so Tokama doesn't make it. Change the file in the repo.`);
    }
  }
  const home = await loadAgents({ tokamaHome: options.tokamaHome });
  const broken = home.broken.find((agent) => agent.id === id);
  if (broken !== undefined) {
    return invalid(`${sourceOf(id)} doesn't load, so Tokama doesn't change it. Fix the file first. ${broken.problems.map(formatProblem).join("; ")}`);
  }
  const agent = home.agents.find((entry) => entry.id === id);
  if (agent === undefined) return invalid(`No agent has the id ${id}.`);
  if (agent.owner.kind === "builtin") {
    const text = BUILTIN_AGENT_FILES[id];
    return text === undefined ? invalid(`No agent has the id ${id}.`) : ok({ agent, text });
  }
  const linked = await linkProblem(options.tokamaHome, id);
  if (linked !== undefined) return invalid(linked);
  const read = await readTextFile(join(options.tokamaHome, sourceOf(id)), { maxBytes: MAX_CONFIG_BYTES });
  if (!read.ok) return invalid(`${sourceOf(id)} can't be read (${read.error.code ?? read.error.reason}), so Tokama doesn't change it.`);
  return ok({ agent, text: read.value });
}

/** Why Tokama does not write the personal file: the `agents` folder or the file is a link (a dotfile manager's, say). */
async function linkProblem(home: string, id: string): Promise<string | undefined> {
  for (const [path, shown] of [[join(home, "agents"), "agents"] as const, [join(home, sourceOf(id)), sourceOf(id)] as const]) {
    try {
      if ((await lstat(path)).isSymbolicLink()) return `${shown} is a link. Tokama doesn't write through links: change the file behind it by hand.`;
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") return `${shown} can't be checked (${errnoCode(error) ?? "unknown error"}), so Tokama doesn't change it.`;
    }
  }
  return undefined;
}

/**
 * Sets the AI CLI and the model of an agent in its personal file. A built-in agent gets a full
 * personal copy of its text with the two values changed. Replies with the file's name.
 */
export async function setAgentTool(options: AgentEditOptions, input: SetAgentToolInput): Promise<Result<{ readonly source: string }, AgentEditError>> {
  const parsedId = AgentIdSchema.safeParse(input.agentId);
  if (!parsedId.success) return invalid(`The agent id must be lowercase letters, digits and hyphens (at most 64).`);
  const id: string = parsedId.data;
  const adapter = options.adapters.find((candidate) => candidate.id === input.cliId);
  if (adapter === undefined) return invalid(`Tokama cannot run agents on ${input.cliId} yet.`);
  const model = input.model;
  if (model.length === 0 || model.length > MAX_MODEL || !SAFE_MODEL.test(model)) {
    return invalid(`The model must be one word of letters, digits and . _ - : / @ + (at most ${MAX_MODEL}), starting with a letter or digit.`);
  }

  const found = await locate(options, id);
  if (!found.ok) return found;
  const { agent } = found.value;
  if (agent.cliId === "ollama" || agent.drivenBy !== undefined) return invalid(`The agent ${id} runs a local model (ollama). Change its file by hand: ${sourceOf(id)}.`);

  const text = withTool(found.value.text, input.cliId, model);
  if (text === undefined) return invalid(`${sourceOf(id)} has no plain "runs_on: ..." and "model: ..." lines, so Tokama can't change it. Change the file by hand.`);
  return store(options, id, text, { ...agent, cliId: adapter.id, model });
}

export interface SetAgentLimitsInput {
  readonly agentId: string;
  /** Whether the agent runs commands; left as it is when absent. */
  readonly shell?: boolean | undefined;
  /** Whether the agent searches and opens web pages; left as it is when absent. */
  readonly web?: boolean | undefined;
  /** Whether the agent may call the person's MCP servers; left as it is when absent. */
  readonly mcp?: boolean | undefined;
}

/**
 * `text` with the `shell:`, `web:` and `mcp:` lines set to the values given; a line the file lacks is
 * added at the end of the front matter. Undefined when the front matter or an existing line is not in
 * the plain `key: value` form, so the engineer edits the file by hand.
 */
export function withLimits(text: string, limits: Omit<SetAgentLimitsInput, "agentId">): string | undefined {
  const lines = text.split("\n");
  if (!FENCE.test(lines[0] ?? "")) return undefined;
  const close = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (close === -1) return undefined;
  let end = close;
  const eol = lines[end]?.endsWith("\r") ? "\r" : "";
  for (const [key, value] of [["shell", limits.shell], ["web", limits.web], ["mcp", limits.mcp]] as const) {
    if (value === undefined) continue;
    const at = lines.flatMap((line, index) => (index > 0 && index < end && line.startsWith(`${key}:`) ? [index] : []));
    const [index] = at;
    if (at.length > 1) return undefined;
    if (index === undefined) {
      lines.splice(end, 0, `${key}: ${value}${eol}`);
      end += 1;
      continue;
    }
    const match = keyLine(key).exec(lines[index] ?? "");
    if (match === null) return undefined;
    lines[index] = `${key}:${match[1] === "" ? " " : match[1]}${value}${match[3]}${match[4]}`;
  }
  return lines.join("\n");
}

/**
 * Sets whether an agent runs commands (`shell`) and opens web pages (`web`) in its personal file. A
 * built-in agent gets a full personal copy of its text. Refused for the same agents as the tool and model.
 */
export async function setAgentLimits(options: Pick<AgentEditOptions, "tokamaHome">, input: SetAgentLimitsInput): Promise<Result<{ readonly source: string }, AgentEditError>> {
  const parsedId = AgentIdSchema.safeParse(input.agentId);
  if (!parsedId.success) return invalid(`The agent id must be lowercase letters, digits and hyphens (at most 64).`);
  const id: string = parsedId.data;
  if (input.shell === undefined && input.web === undefined && input.mcp === undefined) return invalid(`Say whether to change shell, web, MCP servers or several.`);

  const found = await locate(options, id);
  if (!found.ok) return found;
  const { agent } = found.value;
  if (agent.cliId === "ollama" || agent.drivenBy !== undefined) return invalid(`The agent ${id} runs a local model (ollama). Change its file by hand: ${sourceOf(id)}.`);

  const text = withLimits(found.value.text, input);
  if (text === undefined) return invalid(`${sourceOf(id)} has front matter that Tokama can't add "shell:", "web:" or "mcp:" lines to, so it can't change it. Change the file by hand.`);
  return store(options, id, text, { ...agent, limits: { ...agent.limits, shell: input.shell ?? agent.limits.shell, web: input.web ?? agent.limits.web, mcp: input.mcp ?? agent.limits.mcp ?? true } });
}

/**
 * Writes `text` as the personal file of agent `id` when it loads as `expected`: the agent that was
 * found with the one change asked for, so a value that breaks out of its line cannot pass.
 */
async function store(options: Pick<AgentEditOptions, "tokamaHome">, id: string, text: string, expected: Agent): Promise<Result<{ readonly source: string }, AgentEditError>> {
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) return invalid(`${sourceOf(id)} would be larger than ${MAX_CONFIG_BYTES / 1024} KB.`);
  const reloaded = parseAgentFile(text, expected.id, { kind: "personal" }, sourceOf(id));
  const same = reloaded.ok && reloaded.value.cliId === expected.cliId && reloaded.value.model === expected.model && sameAgent(reloaded.value, expected);
  if (!same) return invalid(`The change would break ${sourceOf(id)}${reloaded.ok ? "" : `: ${reloaded.error.map(formatProblem).join("; ")}`}. Change the file by hand.`);

  const agentsDir = join(options.tokamaHome, "agents");
  try {
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return refused("write_failed", `${sourceOf(id)} can't be written (${errnoCode(error) ?? "unknown error"}).`);
  }
  // A built-in has no file yet; a folder or file made since the check above may be a link.
  const linked = await linkProblem(options.tokamaHome, id);
  if (linked !== undefined) return invalid(linked);
  const written = replaceTextSync(join(agentsDir, `${id}.md`), text, 0o600);
  if (!written.ok) return refused("write_failed", `${sourceOf(id)} can't be written (${written.error.code ?? written.error.reason}).`);
  return ok({ source: sourceOf(id) });
}

/** Everything of the two agents but the CLI and the model. */
function sameAgent(a: Agent, b: Agent): boolean {
  return a.name === b.name && a.role === b.role && a.icon === b.icon && a.drivenBy === b.drivenBy && a.limits.edit === b.limits.edit && a.limits.web === b.limits.web && a.limits.shell === b.limits.shell && (a.limits.mcp ?? true) === (b.limits.mcp ?? true);
}

/** Deletes the personal file of a built-in agent, so the built-in is used again. */
export async function resetAgent(options: Pick<AgentEditOptions, "tokamaHome">, input: { readonly agentId: string }): Promise<Result<void, AgentEditError>> {
  const parsedId = AgentIdSchema.safeParse(input.agentId);
  if (!parsedId.success) return invalid(`The agent id must be lowercase letters, digits and hyphens (at most 64).`);
  const id: string = parsedId.data;
  if (BUILTIN_AGENT_FILES[id] === undefined) return invalid(`The agent ${id} is not a built-in agent, so there is nothing to go back to.`);
  const home = await loadAgents({ tokamaHome: options.tokamaHome });
  if (home.broken.some((agent) => agent.id === id)) return invalid(`${sourceOf(id)} doesn't load, so Tokama doesn't remove it. Fix or remove the file by hand.`);
  if (home.agents.find((agent) => agent.id === id)?.owner.kind !== "personal") return invalid(`The agent ${id} already uses the built-in.`);
  const linked = await linkProblem(options.tokamaHome, id);
  if (linked !== undefined) return invalid(linked);
  try {
    await unlink(join(options.tokamaHome, sourceOf(id)));
  } catch (error) {
    return refused("write_failed", `${sourceOf(id)} can't be removed (${errnoCode(error) ?? "unknown error"}).`);
  }
  return ok(undefined);
}
