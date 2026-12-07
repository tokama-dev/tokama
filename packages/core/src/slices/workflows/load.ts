// Loads every workflow on the machine: each repo's `.tokama/workflows/*.yaml`, then the built-ins.
// Files are read through the kernel's safe reads; a file that is refused or invalid becomes a list
// of problems and never hides the other workflows.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { listFiles, listFolders, readTextFileInside, type ReadFailure } from "../../kernel/fs-safe/index.js";
import { err, ok, type Result } from "../../kernel/result/index.js";
import { MAX_WORKFLOW_FILE_BYTES, RepoIdSchema, RESERVED_REPO_IDS, WorkflowIdSchema, type RepoId, type WorkflowRecord, type WorkflowRef } from "../../kernel/schemas/index.js";
import { BUILTIN_WORKFLOWS } from "./builtin.js";
import { quote } from "./quote.js";
import { lineWarning, workflowWarnings } from "./warnings.js";
import { validateWorkflow, type AgentLocation, type WorkflowProblem, type ValidateContext } from "./validate.js";

/** The folder inside a repo that holds its workflows. */
export const WORKFLOWS_DIR = ".tokama/workflows";
const BUILTIN = "builtin";
const MAX_WORKFLOW_BYTES = MAX_WORKFLOW_FILE_BYTES;
const MAX_WORKFLOW_LINES = 5_000;
const MAX_INSTRUCTION_BYTES = 64 * 1024;
const MAX_WORKFLOWS_PER_REPO = 100;
const LINK_REFUSED = "Tokama doesn't follow links in config folders";

/** The problem message for a linked file or folder; `file` is repo-relative. */
const linkRefused = (file: string): string => `${LINK_REFUSED}: ${quote(file)}`;

export interface RepoLocation {
  readonly id: string;
  /** The repo's folder on this machine. Used to read files; never stored in a record. */
  readonly path: string;
}

export interface LoadInput {
  readonly repos: readonly RepoLocation[];
  readonly agents: ReadonlyMap<string, AgentLocation>;
  /**
   * The folder of the user's own workflows, `<Tokama home>/workflows`: one folder per workflow,
   * `<id>/workflow.yaml` with its instruction files beside it. Tokama only reads it. Absent, or a
   * folder that does not exist: no personal workflows.
   */
  readonly personalDir?: string;
}

/**
 * One workflow file, loaded or not. `ref` is absent when the file name is not a valid id. `text`
 * is the file as read, absent when it could not be read.
 */
export type WorkflowLoad =
  | { readonly ok: true; readonly workflow: WorkflowRecord; readonly warnings: readonly string[]; readonly text: string }
  | {
      readonly ok: false;
      readonly text?: string;
      readonly ref?: WorkflowRef;
      /** `builtin`, or the repo id. */
      readonly origin: string;
      /** Repo-relative, e.g. `.tokama/workflows/quick-fix.yaml`; the built-in's ref for a built-in. */
      readonly file: string;
      readonly problems: readonly WorkflowProblem[];
    };

export async function loadWorkflows(input: LoadInput): Promise<WorkflowLoad[]> {
  const loads: WorkflowLoad[] = [];
  for (const repo of input.repos) loads.push(...(await loadRepo(repo, input.agents)));
  if (input.personalDir !== undefined) loads.push(...(await loadPersonalWorkflows(input.personalDir, input.agents)));
  loads.push(...(await loadBuiltins(input.agents)));
  return loads;
}

/** The folder name of the user's own workflows inside the Tokama home folder. */
export const PERSONAL_WORKFLOWS_DIR = "workflows";
/** The workflow file inside each personal workflow's folder. */
const PERSONAL_FILE = "workflow.yaml";
const PERSONAL = "personal";

/** Loads `<dir>/<id>/workflow.yaml` as `personal/<id>`; a folder that is refused or invalid becomes problems of its own. */
export async function loadPersonalWorkflows(dir: string, agents: ReadonlyMap<string, AgentLocation>): Promise<WorkflowLoad[]> {
  const fail = (file: string, problem: string, ref?: WorkflowRef): WorkflowLoad[] => [
    { ok: false, ...(ref !== undefined && { ref }), origin: PERSONAL, file, problems: [{ line: 1, message: problem }] },
  ];
  const folders = await listFolders(dir, "", { max: MAX_WORKFLOWS_PER_REPO });
  if (!folders.ok) {
    switch (folders.error.reason) {
      case "not_found":
        return [];
      case "too_many_entries":
        return fail(PERSONAL_WORKFLOWS_DIR, `The personal workflows folder has more than ${MAX_WORKFLOWS_PER_REPO} workflows.`);
      case "symlink":
      case "outside_root":
        return fail(PERSONAL_WORKFLOWS_DIR, linkRefused(PERSONAL_WORKFLOWS_DIR));
      default:
        return fail(PERSONAL_WORKFLOWS_DIR, `The personal workflows folder cannot be read (${folders.error.message}).`);
    }
  }
  const loads: WorkflowLoad[] = [];
  // A linked folder is not listed as a folder: it is named here, so it is not silently missing.
  const others = await listFiles(dir, "", { max: MAX_WORKFLOWS_PER_REPO });
  for (const name of others.ok ? others.value : []) {
    if ((await lstat(join(dir, name)).catch(() => undefined))?.isSymbolicLink() === true) loads.push(...fail(`${PERSONAL_WORKFLOWS_DIR}/${name}`, linkRefused(`${PERSONAL_WORKFLOWS_DIR}/${name}`)));
  }
  for (const id of folders.value) {
    const file = `${PERSONAL_WORKFLOWS_DIR}/${id}/${PERSONAL_FILE}`;
    if (!WorkflowIdSchema.safeParse(id).success) {
      loads.push(...fail(file, `The folder name ${quote(id)} is not a valid workflow id: use lowercase letters, digits and hyphens, such as quick-fix.`));
      continue;
    }
    const ref = `${PERSONAL}/${id}` as WorkflowRef;
    const folder = join(dir, id);
    const text = await readTextFileInside(folder, join(folder, PERSONAL_FILE), { maxBytes: MAX_WORKFLOW_BYTES, maxLines: MAX_WORKFLOW_LINES });
    if (!text.ok) {
      const message = text.error.reason === "symlink" ? linkRefused(file) : text.error.reason === "not_found" ? `The folder ${quote(`${PERSONAL_WORKFLOWS_DIR}/${id}`)} has no ${PERSONAL_FILE}.` : `The workflow ${readReason(text.error)}.`;
      loads.push(...fail(file, message, ref));
      continue;
    }
    const notes: WorkflowProblem[] = [];
    const ctx: ValidateContext = {
      ref,
      source: { kind: "personal" },
      agents,
      readInstructions: (relative) => readInstructions(folder, relative, `${PERSONAL_WORKFLOWS_DIR}/${id}`),
      onWarning: (warning) => notes.push(warning),
    };
    loads.push(toLoad(await validateWorkflow(text.value, ctx), notes, PERSONAL, file, ref, text.value));
  }
  return loads;
}

export async function loadBuiltins(agents: ReadonlyMap<string, AgentLocation>): Promise<WorkflowLoad[]> {
  const loads: WorkflowLoad[] = [];
  for (const [id, text] of BUILTIN_WORKFLOWS) {
    const ref = `${BUILTIN}/${id}` as WorkflowRef;
    const notes: WorkflowProblem[] = [];
    const result = await validateWorkflow(text, { ref, source: { kind: "builtin" }, agents, onWarning: (warning) => notes.push(warning) });
    loads.push(toLoad(result, notes, BUILTIN, ref, ref, text));
  }
  return loads;
}

async function loadRepo(repo: RepoLocation, agents: ReadonlyMap<string, AgentLocation>): Promise<WorkflowLoad[]> {
  const fail = (message: string): WorkflowLoad[] => [{ ok: false, origin: repo.id, file: WORKFLOWS_DIR, problems: [{ line: 1, message }] }];
  if (RESERVED_REPO_IDS.includes(repo.id)) return fail(`A repo cannot be named ${quote(repo.id)}: that name is reserved for Tokama's own workflows.`);
  if (!RepoIdSchema.safeParse(repo.id).success) return fail(`${quote(repo.id)} is not a valid repo id.`);
  const repoId = repo.id as RepoId;

  const dir = join(repo.path, ...WORKFLOWS_DIR.split("/"));
  // A linked .tokama or workflows folder is never listed, even one that stays inside the repo.
  const link = await firstLink(repo.path, WORKFLOWS_DIR);
  if (link !== undefined) return fail(linkRefused(link));
  const listed = await listFiles(repo.path, WORKFLOWS_DIR, { max: MAX_WORKFLOWS_PER_REPO });
  if (!listed.ok) {
    switch (listed.error.reason) {
      case "not_found":
        return [];
      case "symlink":
      case "outside_root":
        return fail(linkRefused(WORKFLOWS_DIR));
      case "too_many_entries":
        return fail(`The workflows folder has more than ${MAX_WORKFLOWS_PER_REPO} files.`);
      default:
        return fail(`The workflows folder cannot be read (${listed.error.message}).`);
    }
  }

  const loads: WorkflowLoad[] = [];
  for (const name of listed.value) {
    const file = `${WORKFLOWS_DIR}/${name}`;
    if (name.endsWith(".yml")) {
      const message = `The file ${quote(name)} ends in .yml; Tokama reads only .yaml workflows, so rename it to ${quote(`${name.slice(0, -".yml".length)}.yaml`)}.`;
      loads.push({ ok: false, origin: repoId, file, problems: [{ line: 1, message }] });
      continue;
    }
    if (!name.endsWith(".yaml")) continue;
    const id = name.slice(0, -".yaml".length);
    if (!WorkflowIdSchema.safeParse(id).success) {
      const message = `The file name ${quote(name)} is not a valid workflow id: use lowercase letters, digits and hyphens, such as quick-fix.yaml.`;
      loads.push({ ok: false, origin: repoId, file, problems: [{ line: 1, message }] });
      continue;
    }
    const ref = `${repoId}/${id}` as WorkflowRef;
    const text = await readTextFileInside(dir, join(dir, name), { maxBytes: MAX_WORKFLOW_BYTES, maxLines: MAX_WORKFLOW_LINES });
    if (!text.ok) {
      const message = text.error.reason === "symlink" ? linkRefused(file) : `The workflow ${readReason(text.error)}.`;
      loads.push({ ok: false, ref, origin: repoId, file, problems: [{ line: 1, message }] });
      continue;
    }
    const notes: WorkflowProblem[] = [];
    const ctx: ValidateContext = {
      ref,
      source: { kind: "repo", repoId, file },
      agents,
      readInstructions: (relative) => readInstructions(dir, relative),
      onWarning: (warning) => notes.push(warning),
    };
    loads.push(toLoad(await validateWorkflow(text.value, ctx), notes, repoId, file, ref, text.value));
  }
  return loads;
}

async function readInstructions(dir: string, relative: string, shown: string = WORKFLOWS_DIR): Promise<Result<string, string>> {
  // No link anywhere on the path, and inside the workflows folder before it is opened.
  const link = await firstLink(dir, relative);
  if (link !== undefined) return err(`is not read. ${linkRefused(`${shown}/${link}`)}`);
  const text = await readTextFileInside(dir, join(dir, ...relative.split("/")), { maxBytes: MAX_INSTRUCTION_BYTES });
  return text.ok ? ok(text.value) : err(readReason(text.error));
}

function readReason(failure: ReadFailure): string {
  switch (failure.reason) {
    case "not_found":
      return "does not exist";
    case "symlink":
      return `is a link, and ${LINK_REFUSED}`;
    case "not_regular_file":
      return "is not a regular file";
    case "too_large":
    case "too_many_lines":
      return `is too big (${failure.message})`;
    case "invalid_utf8":
      return "is not UTF-8 text";
    case "outside_root":
      return "is outside the workflows folder";
    default:
      return `cannot be read (${quote(failure.message)})`;
  }
}

/** The first part of `relative` (a "/" path under `base`) that is a link, or `undefined`. */
async function firstLink(base: string, relative: string): Promise<string | undefined> {
  const parts = relative.split("/");
  for (let end = 1; end <= parts.length; end++) {
    try {
      if ((await lstat(join(base, ...parts.slice(0, end)))).isSymbolicLink()) return parts.slice(0, end).join("/");
    } catch {
      // Missing: the read that follows reports it.
      return undefined;
    }
  }
  return undefined;
}

function toLoad(
  result: Result<WorkflowRecord, WorkflowProblem[]>,
  notes: readonly WorkflowProblem[],
  origin: string,
  file: string,
  ref: WorkflowRef,
  text: string,
): WorkflowLoad {
  return result.ok
    ? { ok: true, workflow: result.value, warnings: [...notes.map(lineWarning), ...workflowWarnings(result.value)], text }
    :{ ok: false, ref, origin, file, problems: result.error, text };
}
