# Experimental sandbox runner HTTP server

`bunc sandbox serve` puts one in-process sandbox runner (the
[unkernel backend](SANDBOX_UNKERNEL.md), or the [wasm backend](SANDBOX_WASM.md))
behind a small HTTP server: a caller POSTs a job request and receives the
job's result bundle as a tar archive. It keeps nothing between requests, so it
suits a platform such as Cloud Run that runs one request per instance; see
[`examples/cloud-run/`](../examples/cloud-run/README.md).

## What this is not

- **Not authenticated.** The server trusts every caller that reaches it. Put it
  behind something that authenticates, such as Cloud Run IAM
  (`--no-allow-unauthenticated`). By default it listens on `127.0.0.1` only.
- **Not an isolation boundary.** It adds nothing to the backend's isolation.
  The unkernel and wasm backends run the job inside the server process; their
  own documents say what that means. Assume that a job can do anything the
  server process can, including reading the platform's metadata server, and
  give the process an identity with no permissions.
- **Not a scheduler or queue.** One job runs at a time per process; another
  request meanwhile gets `429`. There is no retry, persistence, or job ID.
- **Not broadly tested.** The tests run the wasm backend and, with guest files,
  the unkernel backend on macOS arm64. A predecessor of this server ran on
  Cloud Run once (see the example); this code has not.

## Running it

```sh
bunc sandbox serve --experimental-sandbox --backend unkernel \
  --guest-image /trusted/debian.erofs --guest-bun /trusted/bun-linux-aarch64/bun \
  --results-dir /absolute/results [--port 8080] [--hostname 127.0.0.1] \
  [--policy /trusted/policy.json] [--unkernel-package DIR] [--allow-network]

bunc sandbox serve --experimental-sandbox --backend wasm --results-dir /absolute/results
```

The backend flags mean what they mean for `sandbox run`. `--results-dir` is a
dedicated directory (created with mode 0700 if missing); each job gets a fresh
subdirectory below it as its results root, which the server removes after the
job whatever happened. `--port` defaults to 8080 and `--hostname` to
`127.0.0.1`; a container needs `--hostname 0.0.0.0`. The Linux backend is not
offered. `SIGTERM` or `SIGINT` stops the server (see
[Cancellation](#cancellation-and-shutdown)) and exits 0.

From Bun code, `createSandboxServer` in `src/sandbox/server.ts` takes a
function that creates the runner for one job's results root:

```ts
import { createUnkernelRunner } from "./src/sandbox/sdk.ts";
import { createSandboxServer } from "./src/sandbox/server.ts";

const server = await createSandboxServer({
  resultsRoot: "/absolute/results",
  runner: resultsRoot => createUnkernelRunner({ resultsRoot, guestImage: "/trusted/debian.erofs", guestBun: "/trusted/bun" }),
  port: 8080,
  hostname: "127.0.0.1",
  // log: record => { ... },  // default: one JSON line per record on stdout
});
// ... later
await server.stop();
```

## HTTP contract (v1)

### `GET /healthz`

`200`, `text/plain`, body `ok`. It does not check the backend. On Cloud Run,
paths ending in `z` may be reserved by the platform's front end and not reach
the container; use it as a container probe there, not from outside.

### `POST /run`

The request is `Content-Type: application/json` (an optional
`charset=utf-8` parameter is accepted) with a `Content-Length`; the body is a
[job request](SANDBOX.md#request-and-limits) (`schemaVersion` 1) of at most
8 MiB, validated with bunc's own validator.

| Status | Body | When |
| --- | --- | --- |
| 200 | `application/x-tar` result bundle; header `X-Bunc-Outcome: <result.outcome>` | The backend produced a result, whatever its outcome: `succeeded`, `failed`, `timed_out`, `rejected` (for example a policy refusal), `setup_failed`, and so on |
| 400 | `{"error":"INVALID_REQUEST","message":...}` | Not UTF-8 JSON, not a valid job request (the message is the validator's), or fewer bytes than `Content-Length` |
| 411 | `{"error":"PAYLOAD_TOO_LARGE",...}` | No `Content-Length`, or a `Transfer-Encoding` (chunked bodies are refused) |
| 413 | `{"error":"PAYLOAD_TOO_LARGE",...}` | `Content-Length` above 8 MiB (refused before reading), or more bytes arrive than allowed |
| 415 | `{"error":"UNSUPPORTED_MEDIA_TYPE",...}` | Content type missing or not `application/json` |
| 429 | `{"error":"BUSY",...}`, `Retry-After: 1` | A job is already running in this process. Retrying is safe: nothing ran |
| 500 | `{"error":"INVALID_RESULT" or "INTERNAL",...}` | The runner failed, or its result directory did not hold exactly the bundle its result describes |
| 503 | `{"error":"SPAWN_FAILED" or "SUPERVISOR_INTERRUPTED",...}` | The runner could not start, or the job was interrupted without a result |
| 404, 405 | `{"error":"NOT_FOUND"}`, `{"error":"METHOD_NOT_ALLOWED"}` | Other paths and methods |

Error codes other than the HTTP-level ones (`INVALID_REQUEST`,
`PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `BUSY`) are the codes of
`SandboxInfrastructureError`, or `INTERNAL`. Error messages are fixed texts or
the request validator's message: they never include host paths, causes, or
stack traces. The server log has the detail.

The 8 MiB body cap is lower than bunc's own 16 MiB request limit. Base64
inputs near the 8 MiB decoded-input limit therefore cannot be sent; such a
request gets `413`.

### Result bundle

The archive holds exactly the files bunc wrote in the job's result directory,
named relative to it: `result.json`, `stdout.bin`, `stderr.bin`, and
`artifacts/<path>` for each collected artifact, plus directory entries
(`artifacts/`, and its subdirectories). Before archiving, the server checks
that every file is a regular file or directory, that the file set is exactly
`result.json`, the two stream files, and the artifacts that `result.json`
lists, that each listed file has the recorded size and SHA-256, and that
`result.json` is valid and is the result the runner returned; anything else is
a `500 INVALID_RESULT`.

The archive is POSIX ustar, with a pax header for a name that does not fit
(artifact paths may be up to 240 bytes). Names are relative, never absolute or
with `..`; there are no links or special files. Entries are in byte order of
their paths (so a directory precedes its contents), with mode 0644 for files
and 0755 for directories, owner 0:0, and time 0, so equal bundles give equal
archives.

The bundle is built in memory, then the result directory is removed, then the
response is sent. A v1 policy cannot raise the stdio budget (1 MiB) or the
artifact budget (16 MiB), so a bundle holds at most about 18 MiB of file data
(`MAX_BUNDLE_BYTES` in `src/sandbox/bundle.ts`, which the server also
enforces), plus tar headers.

## Cancellation and shutdown

If the client disconnects while the job runs, the server aborts the job
through the runner's `AbortSignal`, discards whatever the runner returns, and
removes the result directory (tested with a client that aborts its request).
How quickly the backend stops is the backend's: the wasm backend checks
between engine job batches, so a synchronous loop runs until its deadline.

`stop()` (and `SIGTERM`/`SIGINT` for the CLI) stops accepting requests,
aborts a running job, and waits for it; that job's client receives the bundle
with outcome `cancelled` if the backend produced one. On Cloud Run, an
instance gets `SIGTERM` and 10 seconds before it is killed.

## Logs

Each request to `/run` produces one JSON line on stdout with `severity` and
`message` (Cloud Logging reads both): the HTTP status, the outcome, phase,
reason code, exit code or signal, `limitsHit`, cleanup, artifact count,
stdout and stderr byte counts, the result's `metrics`, network usage counts
when the job used the proxy, the request and bundle sizes, and timings
(`readMs`, `runMs`, `packMs`, `totalMs`). Lines never contain the job's code,
inputs, output, artifacts, or URLs. Failure lines add the error's name and
message, which may name host paths. The server also logs start and stop.

## Limits

- One job per process; `429` otherwise. Run one request per instance (Cloud
  Run `--concurrency 1`).
- Request body: 8 MiB. Response: the bundle, as bounded above.
- The job's own limits come from the request and the operator policy, as for
  `sandbox run`.
- The server sets no request deadline of its own and disables Bun's idle
  timeout, since a job can take a minute without sending bytes (setup up to
  30 s, run up to 30 s, finalization up to 5 s under the default policy). Rely
  on the platform's request timeout.
- Leftover job directories from a crashed process are not removed at start.
  On Cloud Run `/tmp` is in memory and goes away with the instance.
