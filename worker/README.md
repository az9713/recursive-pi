# Recursive Pi worker

Build the pinned Linux image with `docker build -t recursive-pi-worker:1 worker`. Run checks with `node --experimental-strip-types worker/test.ts`. Docker Desktop with a working Linux engine is required; there is no host execution fallback.

`DockerWorker.create` starts a new container with binary or UTF-8 fixtures in a size-limited tmpfs workspace. The caller must `dispose()` it in a `finally` block. Shell and Python run unprivileged, with no network, host mounts, socket, or supplied credentials. Calls are serialized and background user processes are killed at command completion. Output, time, memory, processes, scratch space, file counts and snapshot sizes are limited. `snapshot()` rejects links and special files. `runHook` copies the snapshot into a separate worker owned by root and executes the hook as an unprivileged user; hook writes fail. `runAuthorTests` also uses a new disposable worker.

Python source is a program, receives JSON on standard input, and returns its result through stdout. Author tests are Python code appended to the implementation in a fresh interpreter. Caller-owned contract validation and grading are separate from these primitives. Treat execution errors and resource exhaustion as failures; never pass host secrets as input. Docker isolation is a defense boundary, not a replacement for a dedicated hostile-code platform.
