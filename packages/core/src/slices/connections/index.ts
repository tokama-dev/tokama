// Public surface of the connections slice.
export { CONNECTIONS_FILE, CONNECTIONS_FORMAT, secretKey, secretKeys, type ConnectionEntry } from "./format.js";
export { formatProblem as formatConnectionsProblem, parseConnections, type ConnectionsFile, type ConnectionsProblem } from "./file.js";
export { applyListing, checkTicks } from "./ticks.js";
export {
  addConnection,
  connectionTarget,
  recordSentTo,
  editConnection,
  listConnections,
  loadConnections,
  removeConnection,
  secretNamesOf,
  secretStoreProblem,
  setConnectionTools,
  summariesOf,
  testConnection,
  viewById,
  viewOf,
  type ConnectionInput,
  type ConnectionsError,
  type ConnectionsOptions,
  type ConnectionView,
  type TestOptions,
} from "./service.js";
