// Writes the workflow JSON schema to each file of `WORKFLOW_SCHEMA_FILES` in `schema/` from the
// built package, so changing the workflow format is followed by
// `pnpm build && pnpm --filter @tokama/core schema`.
// The files are checked in; a test fails when one no longer matches the format.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOW_SCHEMA_FILES, workflowJsonSchemaText } from "../dist/slices/workflows/index.js";

for (const name of WORKFLOW_SCHEMA_FILES) {
  const file = join(import.meta.dirname, "..", "schema", name);
  writeFileSync(file, workflowJsonSchemaText());
  process.stdout.write(`wrote ${file}\n`);
}
