# kernel

Security and shared primitives: process, git, command policy, egress, safe file reads, secrets, machine metrics, the sandbox spec every AI CLI adapter maps onto its own sandbox, schemas, ports, and the small helpers every part shares (clock, result, hash, errno, JSON lines, text).
Each primitive exists here once. Slices and adapters use the kernel; the kernel imports neither.
The login-shell PATH reader (`process/login-path.ts`) is the one place that starts the user's shell; it reads only the PATH.
The process runner's `sweepOrphans` (`process/orphans.ts`) ends what a call left running outside its process group (a `setsid` or double-forked child). The call carries a random `TOKAMA_RUN_ID`; on Linux the sweep reads `/proc/<pid>/environ`, on macOS `ps -E`, which does not show the environment of Apple's own programs, so there the runner also reads the parent-id tree every 500 ms while the call runs. `RunFinished.orphans.left` holds the pids that survived; a child that drops the variable, or an Apple program that forked and reparented between two reads, escapes. A daemon the call started (Gradle, nx) carries the marker of the first call that started it and is stopped with that call. A sweep that cannot read the process table leaves `orphans` out, and the call is not failed.

`ports/testing/` holds the port contract suites and in-memory fakes. It is left out of the build; adapter tests import it.
