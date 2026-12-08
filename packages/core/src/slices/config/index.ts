// Public surface of the config slice.
export {
  BUILTIN_AGENT_IDS,
  BUILTIN_AGENT_TIERS,
  loadAgents,
  type Agent,
  type AgentOwner,
  type BrokenAgent,
  type LoadAgentsOptions,
  type LoadedAgents,
  type ModelDriverId,
} from "./agents.js";
export { resetAgent, setAgentLimits, setAgentTool, type AgentEditError, type AgentEditOptions, type SetAgentToolInput } from "./agents-edit.js";
export { BRANCH, DEFAULT_WORKTREE_FOLDER, MAX_BRANCH, loadRepos, type LoadReposOptions, type Repo } from "./repos.js";
export { loadRemovedRepos, REMOVED_REPOS_FILE, type RemovedRepo } from "./removed-repos.js";
export { CONFIG_FORMAT, formatProblem, type ConfigError, type ConfigProblem } from "./yaml-file.js";
export {
  addRepo,
  removeRepo,
  initRepo,
  makeFirstCommit,
  repoBranches,
  suggestRepo,
  suggestSetup,
  updateRepo,
  type AddRepoInput,
  type RepoEditError,
  type RepoEditOptions,
  type InitRepoResult,
  type RepoSuggestion,
  type UpdateRepoInput,
} from "./repos-edit.js";
