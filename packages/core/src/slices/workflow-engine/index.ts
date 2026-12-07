// Public surface of the workflow-engine slice.
export { type AgentCallFact, blockKindOf, createRunLoop, plansWanted, stepProviders, titleFrom, type CommandError, type RunLoop, type RunLoopDeps, type StartItemInput } from "./run-loop.js";
export { attemptLimit, ROUND_TRIPS } from "./counters.js";
export { blockedMessage, blockedPairs, connectionPairs, pairKey, type BlockedPair, type ConnectionPair, type StepProvider } from "./connection-pairs.js";
export { allowedTools, blockedProblem, connectionLinesOf, connectionStartProblem, localAiOnlyIds, pairsOf, type ConnectionsForRuns, type ProviderOf, type RunConnection } from "./run-connections.js";
export { checkReadRepoIds, mayReadRepos, readFolders, type ReadRepoFacts, type ReadsRefusal } from "./reads.js";
export { itemRisk } from "./item-risk.js";
export { noteRecords } from "./notes.js";
export { createFinisher, type Finisher, type FinishDeps, type FinishError } from "./finish.js";
export { parseVerdict, VERDICT_RULE, type Verdict } from "./verdict.js";
export { explainStop, lastEnded, type Stopped } from "./explain.js";
export {
  checkLimitMinutes,
  createCheckTrialRunner,
  tidyOutput,
  trialCommandProblem,
  type CheckTrialDeps,
  type CheckTrialError,
  type CheckTrialFolder,
  type CheckTrialHooks,
  type CheckTrialRequest,
  type CheckTrialRunner,
  type PreparedCheckTrial,
} from "./check-trial.js";
export { summarizeOutput, withoutHeadlineBlock } from "./summary.js";
export { chooseHelperTarget, HELPER_CLIS, HELPER_LOCAL_ONLY, HELPER_NO_CLI, HELPER_OFF, type CliStatus, type HelperTargetChoice, type HelperTargetDeps } from "./helper-target.js";
export {
  cleanCliText,
  createHelperRunner,
  helperDisclosure,
  type HelperCallRecord,
  type HelperCommandError,
  type HelperGatherer,
  type HelperOutcome,
  type HelperRunHooks,
  type HelperRunner,
  type HelperRunnerDeps,
  type PreparedHelperRun,
} from "./helper-runner.js";
