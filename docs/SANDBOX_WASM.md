# Experimental WebAssembly sandbox backend

`bunc sandbox run --backend wasm` accepts the same request JSON as the
[Linux job runner](SANDBOX.md) and writes the same result bundle: `result.json`,
`stdout.bin`, `stderr.bin`, and `artifacts/`. The request's JavaScript runs in
[QuickJS](https://bellard.org/quickjs/) compiled to WebAssembly
(`quickjs-emscripten-core` 0.32.0 with the
`@jitl/quickjs-singlefile-mjs-release-sync` variant) inside the bunc process.
It needs no root, namespaces, cgroups, or OCI image. The goal is a backend-neutral contract that a browser-side or
unprivileged server-side wasm runner could implement later.

## What this is not

- **Not Bun.** The guest is a plain ECMAScript engine with a deliberately tiny
  `Bun` shim. Programs that use any other Bun, Node.js, or Web API fail.
- **Not TypeScript.** Source is evaluated as a JavaScript module; type
  annotations are syntax errors. The Linux backend runs the same source as
  `/code/main.ts`, so portable requests should be plain JavaScript.
- **Not an isolation boundary.** The engine shares the bunc process, its
  memory, and its thread. A bug in QuickJS, the Emscripten glue, the host
  bridge, or Bun's WebAssembly implementation is a compromise of the host
  process. Nothing here has been audited.
- **Not for production or multitenant use**, and not hardened against hostile
  code beyond the regression tests in `test/sandbox-wasm.test.ts`.
- **Interpreter only.** QuickJS has no JIT; CPU-heavy jobs are much slower than
  under Bun.

## Running it

It has been tested with Bun 1.4.2 on macOS arm64 and on Linux arm64 inside a
container, as a non-root user. Other platforms are untested. Windows is not
supported: the result reservation lock uses `flock` through `bun:ffi`, which
exists only on Linux and macOS.

```sh
mkdir -m 700 /absolute/results
bunc sandbox run --experimental-sandbox --backend wasm \
  --request /path/to/request.json --result-dir /absolute/results/job-001 \
  [--policy /trusted/policy.json]
```

`--environment`, `--state-root`, `--cgroup-parent`, `--layout`, and `--remove`
are refused with this backend. Without `--backend` (or with `--backend linux`)
the Linux path and its root/Linux checks are unchanged. The result parent has
the same requirements as for the Linux backend: a dedicated directory owned by
the caller that is not group- or world-writable. CLI exit codes are identical.

From Bun code, `createWasmRunner` in `src/sandbox/sdk.ts` has the same
`run(request, { signal })` shape as `createRunner`, but runs in-process:

```ts
import { createWasmRunner } from "./src/sandbox/sdk.ts";

const runner = createWasmRunner({ resultsRoot: "/absolute/results" });
const result = await runner.run({
  schemaVersion: 1,
  code: "await Bun.write('/output/answer.json', JSON.stringify({ answer: 42 }));",
});
```

See [`examples/execute/run-wasm.ts`](../examples/execute/run-wasm.ts) for a
runnable version of the failed-then-corrected example.

## Guest world

Each job gets a new engine instance with its own `WebAssembly.Memory`, runtime,
and context; nothing is shared between jobs. The source is evaluated in strict
mode as an ES module named `/code/main.js` with top-level `await`. Imports of
any kind fail: there is no module loader.

The globals are QuickJS's ECMAScript built-ins (including `Date`,
`Math.random`, `Proxy`, typed arrays, and in-guest `eval`/`Function`) plus:

| API | Behaviour |
| --- | --- |
| `console.log`, `info`, `debug` | Write to stdout |
| `console.error`, `warn` | Write to stderr |
| `Bun.file(path)` | `.text()`, `.json()`, `.bytes()`, `.arrayBuffer()`, `.exists()`, `.size`, `.name` |
| `Bun.write(path \| Bun.file(), data)` | `data` is a string, `ArrayBuffer`, or typed array; resolves to bytes written |

The shim captures the intrinsics it uses before guest code runs, so a guest
that redefines `String.prototype.charCodeAt` or similar does not change it.
Text crosses the host bridge only as UTF-8 bytes: the shim encodes strings and
decodes file contents inside the engine, where that work is bounded by the
deadline and the memory limit. The host does not rely on the shim. It accepts
console and file data only as a real `ArrayBuffer`, measured with the original
`byteLength` getter, and checks the size before copying anything out of the
engine. Console output allocates and copies only the part that fits the
remaining stdio budget, while overflow is decided from the full size, so it is
recorded even when that copy fails. A file write larger than the remaining
scratch budget fails with `ENOSPC` without a copy. File reads allocate a new
`ArrayBuffer` in the engine and check the allocation before copying; if the
engine's memory is full, the read rejects with `Error: out of memory`. If the
engine fails after that allocation succeeds, while creating the `ArrayBuffer`
object, the block can stay allocated in that job's engine until the job ends.
That memory still counts against the job's limit and is freed when the engine
is discarded. Paths are strings of at
most 4096 UTF-16 code units. Every host call first checks the deadline and
cancellation; one that is past them fails with an `InternalError`, and the job
is already recorded as `timed_out` or `cancelled`, so catching that error does
not let the guest succeed.

Console arguments are joined with spaces: strings verbatim, errors with their
stack, objects as JSON, and other values through `String`. There is no
`fetch`, `process`, `require`, `setTimeout`, `TextEncoder`, `WebAssembly`, or
environment. Text is UTF-8; unpaired surrogates become U+FFFD when written, and
reading text removes a leading UTF-8 byte order mark and replaces invalid
sequences with U+FFFD, as Bun does for UTF-8. Unlike Bun, `.text()` and
`.json()` always decode UTF-8: Bun decodes a file with a UTF-16 byte order mark
as UTF-16 (`FF FE 41 00` reads as `"A"`), while this backend returns
replacement characters and NULs for it.

The filesystem is in memory:

| Path | Access |
| --- | --- |
| `/input` | Read-only, populated from `request.inputs` |
| `/output` | Read-write; files become artifacts |
| `/work` | Read-write scratch and the base for relative paths |
| `/tmp` | Read-write scratch |

There is no `/code`, home directory, or other path. Paths are normalized on the
host; any `..` component, NUL, or backslash is refused rather than resolved.
`Bun.write` creates parent directories. Files written below `/output` must have
valid artifact paths (the request path rules, depth and byte limits) at write
time, so a hidden file such as `/output/.x` fails immediately instead of
failing collection later. Failures reject with an `Error` whose `code` is
`ENOENT`, `EISDIR`, `ENOTDIR`, `EROFS`, `EACCES`, `EINVAL`, or `ENOSPC`.

## Limits

Limits come from the same `resolveLimits` and operator policy as the Linux
backend. All of them are reported in `effectiveLimits`, but not all are enforced:

| Field | wasm backend |
| --- | --- |
| `timeoutMs` | Enforced. Wall clock from evaluation start, through the engine interrupt handler, between job batches, at every host bridge call, and once more before success is recorded. A top-level promise that can no longer settle, because no jobs are pending and there are no timers or I/O, is reported at once as `timed_out`/`DEADLINE` |
| `memoryBytes` | Enforced as the maximum size of the engine's `WebAssembly.Memory`, so it includes the engine itself |
| `stdioBytes` | Enforced. Combined retained stdout and stderr; the retained part is an exact byte prefix of what was written, which may end inside a UTF-8 sequence. Overflow stops the guest with `STDIO_LIMIT` |
| `scratchBytes`, `scratchInodes` | Enforced. Shared by `/work`, `/tmp`, and `/output`; writes beyond them fail with `ENOSPC` before data is copied |
| `artifactBytes`, `artifactFiles`, `artifactEntries`, `artifactDirectories` | Enforced when `/output` is collected (`ARTIFACT_LIMIT`, no partial list) |
| `pathDepth`, `pathBytes` | Enforced for `/output` writes and collection |
| `sourceBytes`, `inputBytes`, `inputFiles`, `requestBytes` | Enforced, with the same validation as the Linux backend |
| `setupTimeoutMs` | Enforced from admission, including reading the policy and request files, through engine instantiation and guest API setup (`setup_failed`/`SETUP_TIMEOUT`). The v1 maximum applies while the policy is read and the policy's value from then on. A file read that blocks, such as opening a FIFO, is abandoned rather than interrupted |
| `finalizationTimeoutMs` | Enforced for artifact collection, checked between filesystem operations and after the final directory sync (`COLLECTION_TIMEOUT` in `finalizationErrors`, no artifacts). Stream files are written first and are not covered; one blocked filesystem call is not interrupted |
| `cpuPeriodMicros`, `cpuQuotaMicros` | Reported, not enforced. The guest uses the bunc thread until it finishes or reaches the deadline |
| `pidsMax`, `nofile` | Reported, not enforced. The guest cannot create processes or open descriptors |

Guest recursion is limited by a 256 KiB engine stack and fails with an
`InternalError`.

The engine's own allocation limit is not used: this build cannot measure
allocation sizes. A job is classified as `resource_exhausted`/`OOM_KILL`, with
`memoryBytes` in `limitsHit`, only when the host observed a refused
linear-memory growth request as the most recent growth attempt and the job then
failed. The engine retries a refused speculative request with a smaller one, so
a later successful growth clears the observation. Guest-visible error names and
messages are never used, so a guest throwing its own
`InternalError("out of memory")` is an ordinary `failed` job. A guest that
catches an allocation failure, allocates nothing more, and later fails for
another reason is still classified as out of memory.

The host process also holds the virtual filesystem, retained output, and
artifact copies, roughly `memoryBytes + scratchBytes + inputBytes + stdioBytes`
per concurrent job. Budget for it in the process that runs the backend.

Synchronous guest code blocks the bunc process's thread until it yields or hits
the deadline. `SIGTERM`/`SIGINT` (CLI) and the SDK `AbortSignal` are observed
between engine job batches, so a busy synchronous loop is stopped by the
deadline rather than by cancellation. Run the SDK in its own process if the
caller must stay responsive.

## Results

The `JobResult` schema is unchanged and passes `validateJobResult`. Fields that
have no wasm meaning are explicit:

- `exitCode` is `0` on success and `1` for an uncaught exception, mirroring
  Bun; it is `null` for deadlines, cancellation, and resource exhaustion,
  including a diagnostic that overflows the stdio budget. The diagnostic
  (name, message, and stack) is read from the engine only up to the remaining
  stdio budget and at most 16 Ki UTF-16 code units per field.
- Reason and finalization messages are well-formed Unicode.
- If `stdout.bin` or `stderr.bin` cannot be written, the result records
  `CLEANUP_INCOMPLETE` in `finalizationErrors`, marks the stream truncated, and
  describes the bytes the file actually holds, as the Linux backend does. The
  receipt is still published.
  `signal` is always `null`.
- `metrics.cpuUsageUsec` is `null`. `metrics.memoryPeakBytes` is the final size
  of the engine's linear memory, which never shrinks.
- `cleanup` is `complete` once an engine was created and discarded, otherwise
  `not_needed`. No external resources exist to clean up.
- An artifact at the maximum `pathDepth` is collected, but the retained-result
  scan that admits the next job under the same results root has a lower depth
  limit and refuses it. The Linux backend has the same behaviour.
- Pending jobs queued before the module settles run before success. Unhandled
  promise rejections are not tracked and do not fail the job, unlike Bun.

Results identify the backend through `environmentDigest`, the SHA-256 of the
JSON form of `WASM_ENVIRONMENT_DESCRIPTOR` exported by `src/sandbox/wasm.ts`
(backend, engine and variant package versions, and a `shimRevision`). It is
also exported as `WASM_ENVIRONMENT_DIGEST`. Adding a `backend` field would
break existing strict validators, so the schema was not changed.

## Distribution

The variant embeds the WebAssembly binary in JavaScript, so `bun run build`
produces a self-contained `dist/bunc.js` and the standalone compile needs no
separate `.wasm` asset. The engine is loaded only when this backend runs. CI
runs the example request through copies of `dist/bunc.js` (with
`bun --no-install`) and the native Linux standalone binary, in a directory
with no `node_modules`, on its x64 runner. The arm64 standalone binary was checked
manually in a Linux container; the macOS standalone binary was not.
