// The only place where adapters are wired to slices. One line per adapter.
export { claudeCodeAdapter } from "./adapters/agent/claude-code/index.js";
export { codexCliAdapter } from "./adapters/agent/codex-cli/index.js";
export { createMcpConnector } from "./adapters/connector/mcp/index.js";
