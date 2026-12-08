// Public surface of the integrity slice.
export { baseCategory, patternCategory, type ProtectedCategory } from "./protected.js";
export { filterByFlag, readChange, readFlagText, summarizeChange, type ChangeContext } from "./change.js";
export { approvedPlanFiles } from "./flags.js";
export { risk, type RiskFacts } from "./risk.js";
export {
  protectedSet,
  sharedGitHashes,
  sharedGitSettings,
  REPLACE_REFS_LISTED,
  type GitSetting,
  type ReplaceRefs,
  tamperChanges,
  type IntegrityError,
  type ProtectedArea,
  type ProtectedFile,
  type ProtectedHashes,
  type ProtectedSet,
  type ProtectedSetInput,
  type TamperChange,
} from "./tamper.js";
