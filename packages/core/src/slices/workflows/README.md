# workflows

The workflow file format (`.tokama/workflows/<id>.yaml` in a repo), loading, validation and the built-in workflows.
Turns each file into a `WorkflowRecord` (kernel/schemas) referred to as `<repo>/<id>` or `builtin/<id>`, or into problems in plain words with line numbers.
Reads files only through kernel/fs-safe and never follows a symlinked file or folder; instruction files must stay inside the workflows folder.
Must not run workflows, start agents or know where agents come from: the caller passes each agent's id and whether it runs in the cloud.
