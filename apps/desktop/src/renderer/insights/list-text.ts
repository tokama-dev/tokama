// The words a tool's list shares between its two views: the tree of the Workflow view and the flat
// table of the Item view.
export const LIST_TEXT = {
  agent: "Agent",
  agents: "Agents",
  model: "Model",
  runs: "Runs",
  share: "Share, as a bar",
  workflowTree: "Workflow · step · item",
  more: (count: number) => `${count} more ${count === 1 ? "item" : "items"}`,
  showAll: (count: number) => `Show all ${count}`,
  showLess: "Show fewer",
} as const;
