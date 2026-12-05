# Experimental unkernel sandbox backend

`bunc sandbox run --backend unkernel` accepts the same request JSON as the
[Linux job runner](SANDBOX.md) and the [wasm backend](SANDBOX_WASM.md), and
writes the same result bundle: `result.json`, `stdout.bin`, `stderr.bin`, and
`artifacts/`. Each job boots a fresh Linux kernel compiled to WebAssembly
([unkernel](https://github.com/pithings/unkernel)) inside the bunc process,
runs the request with a real linux-aarch64 Bun executable inside that guest,
copies `/output` out, and discards the kernel. It needs no root, namespaces,
cgroups, or virtualization support on the host.

## What this is not

- **Not an isolation boundary.** The guest kernel, its emulator and JIT, and
  unkernel's host side all run in the bunc process, on the calling thread. A
  bug in any of them, or in Bun's WebAssembly and JSPI implementation, is a
  compromise of the host process. Nothing here has been audited.
- **Not for production or multitenant use.** unkernel is a pre-release package
  (`0.3.0-261202-b033dc7`, pinned exactly); its behaviour and API can change.
- **Not broadly tested.** Verified with Bun 1.4.2 on macOS arm64 only. CI has an
  informative job for Linux x64 and arm64 runners that has not been confirmed to
  pass; see [Platforms](#platforms).
- **Not a drop-in for the Linux backend.** The guest is an emulated aarch64
  machine with one CPU. CPU-heavy programs run much slower than native Bun, and
  several limits are enforced differently or not at all (see [Limits](#limits)).

## Guest files

The backend never downloads anything. The operator supplies two local files:

- `--guest-image`: a root file system image as unkernel's `distro` option
  takes it. Tested only with the Debian 13 erofs image published with the pinned
  unkernel release. The image must provide `sh`, `mount`, `hostname`, `awk`,
  `grep`, `find`, GNU `tar`, `prlimit`, `setpriv`, and `env`; setup checks for
  most of them.
- `--guest-bun`: a `bun` executable for linux-aarch64 (glibc). Tested with Bun
  1.4.2. The guest always runs aarch64 code, whatever the host architecture.

Both must be regular files (symbolic links to them are followed) within size
bounds (image 1 MiB to 512 MiB and a multiple of 512 bytes; Bun 1 MiB to
256 MiB). They are read completely into memory in chunks (stopping at the setup
deadline, on cancellation, or when the other file fails), hashed, and the guest boots from those same
bytes, so the digests in the result describe exactly what ran. A missing or
invalid file is `rejected`/`ENVIRONMENT_NOT_PREPARED`, as an unprepared
environment is for the Linux backend.

The verified bytes are kept in the bunc process (at most four files, keyed by
path) and reused by later jobs while the opened file's device, inode, size,
mtime, and ctime, at nanosecond resolution, are unchanged; each job stats the
file again and any change makes it read and hash the file again. With the
tested files this keeps about 150 MiB resident between jobs. An in-place
rewrite that preserves all five values is not detected. Pass
`cacheGuestFiles: false` to `runUnkernelJob` to read and hash every time. The
cache is internal: the exported `readGuestFile` always reads the file again and
returns bytes the caller owns.

For local testing, fetch both into an ignored directory and set the
environment variables the tests and the example use:

```sh
bun scripts/unkernel-assets.ts      # fetches below .bunc-output/unkernel-assets/ and shows the variables
export BUNC_UNKERNEL_IMAGE="$(bun scripts/unkernel-assets.ts --print image)"
export BUNC_UNKERNEL_BUN="$(bun scripts/unkernel-assets.ts --print bun)"
```

`--print` writes one raw path, so the quoted command substitution never
parses it as shell code. Without options the script prints `export` lines with
single-quoted values, for reading; do not `eval` them. `--github-env` appends
the variables to `$GITHUB_ENV` (used by CI). Paths with control characters are
refused.

The script downloads the Debian image with unkernel's own `fetchDistro`, which
checks the release's size and SHA-256, and Bun's
`bun-linux-aarch64.zip` for the version in `package.json` `engines`, checked
against that release's `SHASUMS256.txt`. It does not verify Bun's signature.

## Running it

`unkernel` is an optional dependency of bunc, pinned to one version. It is
loaded only when this backend runs and is not bundled into `dist/bunc.js` or
the standalone binaries. bunc does not use Bun's package resolution for it, so
Bun never auto-installs it, and it never looks in the working directory (running
bunc from an untrusted checkout must not load that checkout's code). It loads
the package from exactly one of:

- `--unkernel-package DIR` (SDK and `runUnkernelJob`: `unkernelPackage`), an
  absolute path to the package directory that holds its `package.json`. When
  given, only this directory is used.
- Otherwise, only `<root>/node_modules/unkernel`, where `<root>` is bunc's
  installation root: the nearest ancestor of bunc's module file that has a
  `package.json` at all, and only if that manifest's `name` is `bunc`. For a
  checkout, that is the checkout's `node_modules`. No other ancestor is
  searched, so a bundle copied to `/tmp/x/` never loads `/tmp/node_modules`.
  A package manager that hoists the optional dependency out of bunc's own
  `node_modules` needs `--unkernel-package`.

`--unkernel-package` must be absolute and non-empty as given; the CLI does not
resolve it against the working directory. The package directory is resolved
with `realpath` (it may be a symbolic link, as in some installs). Its
`package.json` must be a regular file (opened without following a symbolic
link) of at most 1 MiB, name `unkernel` at exactly the pinned version, and
export `./node` as a relative `.mjs` path; that entry is resolved with
`realpath` too and must lie inside the resolved package directory before it is
imported by file URL. These steps count against the setup deadline.

Running `dist/bunc.js` from a checkout with `node_modules` works. A copy of the
bundle elsewhere needs `--unkernel-package`; a standalone binary, or a copy
without it, fails with `setup_failed`/`UNSUPPORTED_HOST`. CI checks the refusal
with and without `--no-install`, from a working directory without
`node_modules`, with an unreachable registry and an empty install cache. Tests
check that decoy packages in the working directory, in a parent of a copied
bundle, and next to a `package.json` that is not bunc's are never imported, and
that an installation root with bunc's `package.json` loads its own package.
Anyone who can write bunc's installation root, or create a `package.json`
naming bunc in the nearest ancestor directory of a copied bundle, can choose
the code that runs; install bunc where only the operator can write.


Before booting, the backend also runs unkernel's `checkSupport()`, which needs
WebAssembly JSPI; Bun 1.4.2 has it.

```sh
mkdir -m 700 /absolute/results
bunc sandbox run --experimental-sandbox --backend unkernel \
  --request /path/to/request.json --result-dir /absolute/results/job-001 \
  --guest-image /trusted/debian.erofs --guest-bun /trusted/bun-linux-aarch64/bun \
  [--policy /trusted/policy.json] [--unkernel-package /trusted/node_modules/unkernel]
```

`--environment`, `--state-root`, `--cgroup-parent`, `--layout`, and `--remove`
are refused with this backend, and `--guest-image`/`--guest-bun` are refused
with every other backend. The result parent has the same requirements as for
the other backends, and CLI exit codes are identical.

From Bun code, `createUnkernelRunner` in `src/sandbox/sdk.ts` has the same
`run(request, { signal })` shape as the other runners and runs in-process:

```ts
import { createUnkernelRunner } from "./src/sandbox/sdk.ts";

const runner = createUnkernelRunner({
  resultsRoot: "/absolute/results",
  guestImage: "/trusted/debian.erofs",
  guestBun: "/trusted/bun-linux-aarch64/bun",
});
const result = await runner.run({ schemaVersion: 1, code: "console.log(Bun.version)" });
```

See [`examples/execute/run-unkernel.ts`](../examples/execute/run-unkernel.ts).

## Guest world

Each job gets a new kernel instance with its own memory; nothing is shared
between jobs. The kernel has no network device (the guest has only `lo`), one
CPU, and three read-only host file systems served by unkernel over 9p on
vsock:

| Path | Access |
| --- | --- |
| `/code` | Read-only: `main.ts` (the request code), an empty `bunfig.toml`, an empty `node_modules/` |
| `/input` | Read-only, populated from `request.inputs` |
| `/opt/bunc/bun` | Read-only guest Bun executable |
| `/work` | Read-write scratch, the working directory |
| `/output` | Read-write scratch; files become artifacts |
| `/home/sandbox` | Read-write scratch, `HOME` |
| `/tmp`, `/var/tmp`, `/run/lock`, `/dev/shm` | Read-write scratch (shared, sticky) |

The rest of the image is the read-only distro under a root-owned overlay. As
guest root, setup mounts one tmpfs sized by the scratch limits and bind-mounts
its directories onto every location above, which covers every world-writable
directory found in the tested Debian image.

The program runs as Bun does in the Linux backend:
`/opt/bunc/bun --no-install --no-env-file --config=/code/bunfig.toml /code/main.ts`
in `/work`, as uid and gid 65532 with no supplementary groups, no capabilities,
an empty bounding set, `no_new_privs`, and a seccomp filter (below), with exactly
`PATH=/usr/local/bin:/usr/bin:/bin`, `HOME=/home/sandbox`, `TMPDIR=/tmp`,
`LANG=C.UTF-8`, and `TZ=UTC`, and hostname `bunc-job`. Its stdin is
`/dev/null` (tested: `Bun.stdin.text()` returns an empty string at once), and
bunc closes the session's stdin pipe too. The guest has no passwd
entry for uid 65532. When the main process exits, every remaining process in
the job's cgroup is killed before `/output` is collected, as the Linux backend
does.

The seccomp filter, loaded by the guest's `setpriv --seccomp-filter` and
inherited by every job process, refuses `socket(AF_VSOCK, ...)` with
`EAFNOSUPPORT` and `io_uring_setup` with `ENOSYS` (io_uring could create
sockets without `socket()`), and kills a process that makes a system call
through another architecture than aarch64. Without it, the job user could open
any number of vsock connections to unkernel's host-side listeners, such as the
9p server behind the read-only mounts, which has no connection limit; each
connection can hold up to 256 KiB of host memory, so a job could use host
memory far beyond `memoryBytes`. Guest root, which bunc uses for setup and
collection, is not filtered.

## Limits

Limits come from the same `resolveLimits` and operator policy as the other
backends. All are reported in `effectiveLimits`; enforcement differs:

| Field | unkernel backend |
| --- | --- |
| `timeoutMs` | Enforced on the host wall clock from the start of the program. At the deadline the program gets `SIGKILL` and the job cgroup is killed (`timed_out`/`DEADLINE`); `/output` is still collected. A host timer armed before any guest call stops the kernel if the program has not ended within `finalizationTimeoutMs` of the kill; `/output` is then not collected |
| `memoryBytes` | Enforced as the guest machine's whole RAM (unkernel `memoryMiB`, a fixed `WebAssembly.Memory`). The guest kernel (about 16 MiB), its page cache, the scratch tmpfs, and the program all share it, so the program gets less than `memoryBytes`. The tested image boots Bun with the 128 MiB policy minimum |
| `stdioBytes` | Enforced on the combined total: `stdout.bytes + stderr.bytes` never exceeds it, and overflow kills the job (`STDIO_LIMIT`). Each file is an exact prefix of its own stream (tested with distinct numbered lines). The interleaving of the two streams is not preserved: they are separate pipes in the guest, read by two independent host readers, so which stream's bytes fill the budget first depends on host arrival order, not on the program's write order |
| `scratchBytes`, `scratchInodes` | Enforced by the guest kernel: one tmpfs with `size` and `nr_inodes` set to these values backs every writable location, like the Linux backend's scratch mount. Writes beyond it fail with `ENOSPC` |
| `pidsMax` | Enforced by the guest kernel's pids cgroup controller on the job cgroup; `pidsMax` is added to `limitsHit` when the cgroup's `pids.events` records a refusal. Threads count, as on Linux |
| `nofile` | Enforced as `RLIMIT_NOFILE` (soft and hard) |
| `artifactBytes`, `artifactFiles`, `artifactEntries`, `artifactDirectories`, `pathDepth`, `pathBytes` | Enforced when `/output` is collected, with the same rules as the wasm backend (including refusing paths that collide case-insensitively), plus the Linux backend's refusal of symbolic links, special files, hardlinked files, and sparse files (`ARTIFACT_LIMIT` or `ARTIFACT_INVALID`, no partial list) |
| `sourceBytes`, `inputBytes`, `inputFiles`, `requestBytes` | Enforced, with the same validation as the other backends |
| `setupTimeoutMs` | Enforced from admission (after the result directory is reserved, as in the other backends) through loading unkernel, the JSPI check, reading the guest files, boot, the 9p mounts, guest setup, and starting the program (`setup_failed`/`SETUP_TIMEOUT`). Guest files are read in 4 MiB chunks and reading stops at the deadline; a single blocked read call is abandoned rather than interrupted, and then holds only its 4 MiB chunk buffer and the open file until it returns |
| `finalizationTimeoutMs` | Bounds, separately, stopping the job's remaining processes, draining output, and artifact collection (`COLLECTION_TIMEOUT`). Every host wait on a guest call has its own host timer, armed before the call; when it fires, bunc stops the kernel instead of waiting for the call (an aborted unkernel call can otherwise wait indefinitely for a guest that no longer answers, which stopping the kernel releases; tested by freezing the guest's control server). Once the stop script has seen the job cgroup report `populated 0`, earlier kill attempts and their timers are retired, so they cannot stop the kernel during collection (tested with a kill that hangs past the timer). The `/output` listing and archive are copied into host memory, then the kernel is stopped, and only then are stream files and artifacts written to the result directory, so host I/O never keeps a kernel running. Artifact writes share the collection deadline, which is checked between file system operations; as in the wasm backend, a single blocked host system call (such as a write or fsync on a stalled volume) is not interrupted. Stream files are written without a deadline |
| `cpuPeriodMicros`, `cpuQuotaMicros` | Reported, not enforced. The guest kernel has no cpu controller. The guest has one emulated CPU, which unkernel runs on the bunc thread |

### Memory and OOM

The guest has no memory cgroup controller, so there is no per-job
`memory.max`: the guest RAM size is the only memory limit. When the guest runs
out of memory, its kernel's OOM killer kills a process. The job is classified as
`resource_exhausted`/`OOM_KILL`, with `memoryBytes` in `limitsHit`, when the
guest kernel's `oom_kill` counter in `/proc/vmstat` increased during the job,
read by guest root after the job's processes are gone. Guest-visible error
messages are never used. The OOM killer may pick a process other than the
program, and any such kill counts. `metrics.memoryPeakBytes` is `null`.

The precedence matches the Linux supervisor: the first terminal decision wins.
A job that reached its deadline (or stdio budget, or was cancelled) first stays
`timed_out` (or `resource_exhausted`/`STDIO_LIMIT`, or `cancelled`) even if the
OOM counter also rose; `memoryBytes` is then still added to `limitsHit`, as on
Linux. A program verdict (`succeeded`, `PROGRAM_EXIT`, `PROGRAM_SIGNAL`)
requires both the baseline and a final `oom_kill` value from the guest kernel.
If the final value is missing for any reason (the guest's control server did not
answer, for example because the OOM killer chose it; the kernel exited or was
stopped before it was read; or the counter was absent), an OOM kill cannot be
ruled out, so a job without an earlier decision is
`runtime_failed`/`SUPERVISOR_INTERRUPTED`. `/output` is still collected if the
job's processes were confirmed stopped and the kernel still runs. Tests cover a
missing counter and a guest whose control server stops answering after the
program ends (through a test-only hook that replaces the stop script); a real
OOM kill of the control server was not reproduced.

Near its RAM limit the guest can also thrash instead: with no swap, the kernel
evicts file pages (such as the Bun executable's code) and reads them again, and
the program makes little progress until the OOM killer acts or the deadline
expires. In local testing, a 128 MiB job allocating 400 MiB was OOM-killed in
23 of 24 runs, almost always within about 0.15 s of execution (once after
0.85 s). Once it was still running after about 35 s and failed a test that
expected an OOM kill; that result was not captured, and it was presumably
stopped by its 30 s deadline, which is reported as `timed_out`/`DEADLINE`.

The host process holds, per concurrent job: the guest RAM (allocated in full
at boot), the guest image and Bun bytes, unkernel's JIT code, retained output,
and artifact copies. The example request with the 256 MiB default peaked at
about 540 MiB resident in the bunc process on macOS arm64. Twelve sequential
128 MiB jobs in one SDK process reached 1.4 to 1.8 GiB resident without growing
steadily; whether that is lazy garbage collection or a slow leak has not been
investigated.

The kernel runs on the calling thread and yields to the event loop through
JSPI, so deadlines, cancellation, and output are handled while a guest is busy.
Concurrent jobs in one process share that thread: in one test, three jobs
started together (one busy loop) each took about 1.4 s to prepare instead of
about 0.4 s alone. As with the wasm backend, jobs admitted at the same moment
under one results root can be refused with `BUSY`; use separate roots or run
jobs one at a time. Run the SDK in its own process if the caller must stay
responsive.

## Results

The `JobResult` schema is unchanged and passes `validateJobResult`:

- `exitCode` and `signal` are the guest program's exit status or terminating
  signal, named with Linux numbering (`SIGKILL` after a deadline, cancellation,
  stdio overflow, or OOM kill), as in the Linux backend.
- `metrics.cpuUsageUsec` is the job cgroup's `usage_usec`, CPU time of the
  emulated guest CPU as the guest kernel measures it, not host CPU time.
- `cleanup` is `complete` once a booted kernel was stopped, otherwise
  `not_needed`. A kernel that does not stop within 5 seconds is
  `incomplete` with `CLEANUP_INCOMPLETE`.
- A guest kernel that exits during the job (panic, trap) is
  `runtime_failed`/`SUPERVISOR_INTERRUPTED`; `/output` is not collected.
  So is a job without an earlier decision (such as `DEADLINE`) whose guest
  bunc stopped because a guest call did not answer in time; the reason message
  says which call, and `/output` is not collected.
- Setup runs the guest Bun once as guest root (`bun --version`, which must
  print a version) before the job, so a guest Bun that cannot run in the image
  (wrong architecture or missing ELF interpreter) is
  `rejected`/`ENVIRONMENT_NOT_PREPARED`, not a program failure (tested with an
  executable whose interpreter is missing). This added about 14 ms to the
  median `prepareMs` (259 to 273 ms over seven warm jobs on macOS arm64). If
  the session wrapper itself fails later, before Bun starts (for example,
  joining the job cgroup or applying the seccomp filter), that exit status is
  still reported as the program's.

Results identify the guest world through `environmentDigest`: the SHA-256 of
the JSON form of the descriptor from `unkernelEnvironmentDescriptor()` in
`src/sandbox/unkernel.ts` (backend `unkernel`, the unkernel package version,
the SHA-256 of the guest image and guest Bun bytes, and a `shimRevision` that
changes with the in-guest scripts). `unkernelEnvironmentDigest()` computes it.

## Trust notes

- Collection runs `find` and `tar` as guest root after the job's processes are
  killed, and the host parses both outputs as untrusted: the archive must match
  the listing exactly (names, order, types, and sizes) and is bounded by the
  artifact limits.
- The OOM counter, the pids counter, and `cpuUsageUsec` come from the guest
  kernel. A program that gains guest root could falsify them, or the collected
  files; no such escalation is known, but none was searched for.
- Job processes cannot create `AF_VSOCK` sockets (tested: `EAFNOSUPPORT`).
  Before the filter, a job opened 240 connections to the host's 9p listener and
  left partial frames buffered there. Their standard streams are pipes inside
  the guest that unkernel relays to the host; bunc keeps reading them past the
  stdio budget and discards the excess. Other host-reachable paths were not
  searched for systematically.
- The guest console runs a login shell as the image's default user (uid 1000).
  In testing, the job user could not open `/dev/hvc0` or `/dev/console`.

## Platforms

Verified with Bun 1.4.2 on macOS arm64 (Darwin), with the Debian image of the
pinned unkernel release and Bun 1.4.2 for linux-aarch64. Windows is not
supported (the result reservation lock needs `flock`). The CI workflow has an
`unkernel` job on the Linux x64 and arm64 runners that fetches the guest files
and runs `test/sandbox-unkernel.test.ts` and the example through the bundle; it
is marked `continue-on-error` because unkernel under Bun on Linux has not been
verified yet.

## Licensing

unkernel is `MIT AND GPL-2.0-only`: its kernel bundle contains Linux and
BusyBox under GPL-2.0. bunc does not bundle or redistribute it; it is installed
as an npm optional dependency. See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
