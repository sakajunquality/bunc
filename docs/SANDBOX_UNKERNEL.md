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
  [--policy /trusted/policy.json] [--unkernel-package /trusted/node_modules/unkernel] \
  [--allow-network]
```

`--environment`, `--state-root`, `--cgroup-parent`, `--layout`, and `--remove`
are refused with this backend, and `--guest-image`/`--guest-bun`/`--allow-network`
are refused with every other backend. `--allow-network` (SDK: `allowNetwork`)
lets requests use the experimental [network proxy](#network-proxy). The result parent has the same requirements as for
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

To take jobs over HTTP, one at a time, see the experimental
[sandbox runner HTTP server](SANDBOX_SERVER.md) (`bunc sandbox serve --backend
unkernel`) and its [Cloud Run example](../examples/cloud-run/README.md).

## Guest world

Each job gets a new kernel instance with its own memory; nothing is shared
between jobs. The kernel has no network device (the guest has only `lo`), one
CPU, no serial port unless the request uses the [network proxy](#network-proxy)
(setup fails if one exists without it), and three read-only host file systems
served by unkernel over 9p on vsock:

| Path | Access |
| --- | --- |
| `/code` | Read-only: `main.ts` (the request code), an empty `bunfig.toml`, an empty `node_modules/` |
| `/input` | Read-only, populated from `request.inputs` |
| `/opt/bunc/bun` | Read-only guest Bun executable |
| `/opt/bunc/network-shim.mjs`, `/opt/bunc/network.json` | Read-only, only for jobs with `network`: the fetch shim and its limits |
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

## Network proxy

Experimental and off by default. A request may ask for outbound HTTPS with a
`network` field; the guest still gets no network interface. Requests are sent
as framed messages over one guest serial port to a proxy in the bunc process
(`src/sandbox/network.ts`), which checks each one and makes the HTTPS request
itself. Without `network` in the request, the job runs exactly as before: no
serial port, Bun's own `fetch` (which fails: there is no route), and
`AF_VSOCK` refused.

The operator must opt in: without `--allow-network` (SDK and `runUnkernelJob`:
`allowNetwork: true`), a request with `network` is `rejected`/`POLICY_DENIED`.
The opt-in is all or nothing; the operator policy has no network settings, so
an operator who enables it accepts any allowlist a request names. The Linux
and wasm backends reject `network` (`rejected`/`INVALID_REQUEST`) instead of
ignoring it.

```json
{
  "schemaVersion": 1,
  "code": "const r = await fetch('https://api.example.com/v1/items'); console.log(r.status, (await r.json()).length);",
  "network": {
    "mode": "proxy",
    "allow": ["api.example.com", "*.cdn.example.net"],
    "maxRequests": 8,
    "maxResponseBytes": 2097152
  }
}
```

| Field | Default | Maximum | Meaning |
| --- | --- | --- | --- |
| `mode` | | | Must be `"proxy"` |
| `allow` | | 32 entries | Host names (`api.example.com`) or subdomain wildcards (`*.example.com`, which matches `a.example.com` and `a.b.example.com` but not `example.com`). Entries are IDNA-converted to ASCII and lowercased. IP addresses, single-label names (`localhost`), ports, trailing dots, and wildcards over fewer than two labels (`*.com`) are refused. bunc does not know public suffixes: `*.co.uk` is accepted |
| `maxRequests` | 16 | 256 | Upstream requests for the whole job; every redirect hop counts |
| `maxRequestBytes` | 64 KiB | 1 MiB | Request body bytes per request |
| `maxResponseBytes` | 1 MiB | 8 MiB | Response body bytes per upstream response, as received |
| `requestTimeoutMs` | 10,000 | 60,000 | Wall time per request, from admission to the last body byte, redirects included |
| `maxConcurrent` | 2 | 4 | Requests in progress at once |

Unknown fields and values out of range make the request `rejected`/`INVALID_REQUEST`.

### Transport

The channel is one kwserial port, `/dev/ttyACM0`, which unkernel creates only
when bunc passes it a serial backend (only for jobs with `network`). Setup, as
guest root, makes the device `root:65532` mode `0660` and puts it in raw mode;
the job runs as uid and gid 65532, and no other guest process does. Each guest open of
the port, until its last close, is one session on the host.

A custom guest image needs `stty` (coreutils) for jobs with `network`: setup
uses it to put the device in raw mode and fails the job (`setup_failed`)
without it. Jobs without `network` do not need it.

vsock was not used. The seccomp filter can see only the arguments of
`socket()`; `connect()` takes a pointer to its address, which a classic BPF
filter cannot read, so the filter cannot limit which vsock port a job
connects to. Allowing `AF_VSOCK` would again expose every host-side vsock
listener, including the 9p servers behind the read-only mounts that motivated
the filter (see [Trust notes](#trust-notes)), and unkernel's host commands
(`commands`) use vsock too. A 9p file used as a channel was not used either:
the guest caches 9p metadata for up to a second. A serial port needs no
seccomp change: `AF_VSOCK` stays refused with or without `network` (tested).
unkernel's serial host flow-controls the port in both directions: it asks bunc
for more bytes for the guest only while less than 64 KiB is unread there, and
passes guest writes to bunc one at a time.

### Guest side

bunc writes a small shim to `/opt/bunc/network-shim.mjs` (read-only) and runs
Bun with `--preload` for it. The shim replaces `globalThis.fetch` with a
function that sends each request (method, URL, headers, buffered body) as one
frame and returns a real `Response` whose body streams as frames arrive. It
opens the device only while requests are in progress, so the program exits as
usual. `data:`, `blob:`, and `file:` URLs go to Bun's own `fetch`. The shim is
a convenience, not a control: every check below is made on the host, and the
job may write to the device directly.

Supported: `fetch` with the methods below, request headers, a request body of
any type `Request` accepts (read completely first; reading stops with
`request_too_large` as soon as it passes `maxRequestBytes`, so an endless
stream is not buffered; streamed request bodies are buffered, not streamed),
`AbortSignal` (the request is cancelled on the host too, and a request still
waiting for one of the shim's `maxConcurrent` slots fails at once), `redirect: "follow"`, `"manual"`
(returns the 3xx response itself), and `"error"`, a streamed response body,
and `gzip`/`deflate` response decoding when the server uses it anyway (not
tested). Errors
are `TypeError("fetch failed: ...")` with `cause.reason` set to the reason
recorded in the result (for example `host_not_allowed`).

Not supported (these fail as they do without `network`): `Bun.fetch` and every
other networking API (`node:http`, `node:https`, `node:net`, `node:tls`,
`Bun.connect`, `WebSocket`, `EventSource`, raw sockets, UDP, DNS lookups in
the guest), Bun's `fetch` extensions (`proxy`, `unix`, `tls`, `verbose`),
cookies (there is no cookie jar; `Cookie` headers set by the program are
sent), HTTP/2, request trailers, upgrades, and `Expect: 100-continue`.

### What the host enforces

For each request, in this order, before anything is sent upstream:

- **Concurrency**: at most `maxConcurrent` requests in progress
  (`concurrency_limit`). A cancelled request frees its slot at once.
- **Method**: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`
  (`method`; `CONNECT` and `TRACE` are refused).
- **Headers**: at most 64 headers and 16 KiB; names must be HTTP tokens and
  values must not contain CR, LF, or NUL (`header`). `Host`, `Connection`,
  `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`,
  `Content-Length`, `Expect`, `Accept-Encoding`, `HTTP2-Settings`, and every
  `Proxy-*` header are removed; bunc sets `Host`, `Content-Length`,
  `Accept-Encoding: identity`, and `Connection: close` itself.
- **Body**: at most `maxRequestBytes` (`request_too_large`); none for `GET`
  and `HEAD`.
- **URL**, parsed with the WHATWG URL parser (which applies IDNA, lowercases
  the host, and turns numeric host forms such as `0x7f.1` or `2130706433` into
  IPv4 literals): `https:` only (`scheme`), port 443 only (`port`), no user
  name or password (`credentials`), no IPv4 or IPv6 literal (`ip_literal`),
  and a host name that matches `allow` exactly or as a subdomain of a
  wildcard entry (`host_not_allowed`).
- **Count**: at most `maxRequests` upstream requests per job
  (`request_limit`), counted before DNS resolution.
- **DNS**, resolved on the host with the system resolver (`getaddrinfo`, IPv4
  addresses only, all of them). At most `maxConcurrent` lookups run at once
  per job, and a lookup keeps its slot until it settles, even when its
  request was cancelled or timed out, or its job ended (an OS lookup cannot be
  interrupted). Across all jobs in one bunc process at most 16 lookups may be
  unsettled; when that is reached, a new lookup fails at once
  (`lookup_limit`) instead of queueing, so a long-lived SDK process cannot
  pile up hung lookups. Every address
  must be IPv4 (`address_not_ipv4`) and public (`address_not_public`).
  **IPv6 upstreams are refused** until they can be tested: a NAT64 network may
  use its own translation prefix (RFC 6052), so a public-looking IPv6 address
  can lead to a private IPv4 one, which a static table cannot detect. The
  IPv6 classification below is kept as a second check. Refused IPv4 addresses
  are unspecified, loopback, RFC 1918 private, CGNAT (100.64/10, which
  includes 100.100.100.200), link-local (169.254/16, which includes
  169.254.169.254), multicast, documentation, benchmarking, and reserved IPv4
  ranges; the IPv6 classifier also refuses unspecified, loopback, unique-local (fc00::/7, which
  includes fd00:ec2::254), link-local, site-local, multicast, documentation,
  Teredo and other 2001::/23 assignments, discard, anything outside
  2000::/3, and IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64
  (64:ff9b::/96, 64:ff9b:1::/48), and 6to4 (2002::/16) forms of refused IPv4
  addresses. A failed lookup is `dns`.
- **Connection**: TCP to the first vetted address only, port 443, then TLS
  1.2 or later with SNI set to the host name and the certificate verified
  against that name and Bun's default CA store (`tls` on failure). Resolving
  once and connecting to that address prevents DNS rebinding between the
  check and the connection. No proxy environment variable is consulted.
- **Redirects** (with `redirect: "follow"`): 301, 302, 303, 307, and 308 with a
  `Location` are followed by bunc, at most 5 hops (`redirect_limit`). Every
  hop goes through the URL, count, DNS, and TLS checks again, so a redirect to
  a private address or another host is refused like a direct request. 303,
  and 301/302 after `POST`, become `GET` without a body; `Authorization` and
  `Cookie` are dropped when the origin changes.
- **Response**: HTTP/1.1 (or 1.0) only; malformed responses are
  `upstream_protocol`, and so is any `Transfer-Encoding` other than exactly
  `chunked` (such as `gzip, chunked`), which bunc would otherwise have to decode. The response head may be at most 64 KiB (strictly, also when the last chunk
  read ends it). A chunked body is complete only at the empty line that ends
  its trailer section (trailers are read, up to 64 KiB, and dropped); an
  upstream that closes before it is `upstream_protocol`. The body is
  capped at `maxResponseBytes` while it streams: a larger `Content-Length` fails
  before any body byte is sent, and a chunked or unframed body fails when it
  passes the cap (`response_too_large`; the guest may have received a prefix,
  and its body stream then errors). Hop-by-hop response headers are removed.
- **Time**: `requestTimeoutMs` per request (`timeout`). When the program ends,
  for any reason, the proxy is closed and every request in progress is aborted
  (`job_ended`); when bunc stops the job (deadline, cancellation, output
  limit), that happens before it kills the job's processes.

Host resources per job are bounded: one frame from the guest is at most
32 KiB of head plus `maxRequestBytes` and is collected in one growable buffer
(memory proportional to the bytes held, however small the guest's writes;
tested with a maximum-size frame written one byte at a time), a larger declared frame ends the
session (`protocol`), and so does a session with more than `maxConcurrent + 4`
requests open at once. Frames queued for the guest are kept under 128 KiB for
responses (further heads and body bytes wait, which also stops reading from
upstream, and they also wait while they would not fit under 192 KiB); final
frames (end and error) skip that wait, but no frame may take the queue past
192 KiB: a guest that stops reading while it keeps sending
requests, each refused at once, loses the session (`protocol`) instead
(tested). A broken session's input and output, including frames already
queued, are dropped until the guest closes the port. At most `maxConcurrent` host DNS lookups run at once.

### Network results

A job with `network` has a `network` object in `result.json` (validated by
`validateJobResult`; jobs without it have no such field): `mode`, the
normalized `allow` list, the effective `limits`, and counters: `requests`
(upstream requests started, each hop counted), `responses` (upstream response
heads received), `requestBytes` (body bytes the upstream connection accepted,
counted whether or not a response followed) and `responseBytes` (body bytes
received upstream), and `denied` and `failed`, which count refusals and
failures by the reason names above (`denied`: `scheme`, `port`,
`credentials`, `ip_literal`, `host_not_allowed`, `method`, `header`,
`request_too_large`, `request_limit`, `concurrency_limit`,
`address_not_public`, `address_not_ipv4`, `redirect_limit`, `redirect_invalid`, `protocol`;
`failed`: `dns`, `lookup_limit`, `connect`, `tls`, `timeout`, `upstream_protocol`,
`response_too_large`, `cancelled`, `job_ended`). It records no URLs, host
names beyond the allowlist, headers, or bodies. The validator also refuses
records that the proxy cannot produce: more responses than requests, more
requests than `maxRequests`, duplicate allowlist entries, or byte counts above
the per-request caps. Older bunc versions reject a result with this field.

### What this does not provide

- **Not an isolation boundary**, like the rest of this backend. The proxy
  parses guest frames and upstream HTTP responses in the bunc process.
- **Not a data-loss control.** A job can send anything it can compute to an
  allowed host, in URLs, headers, or bodies, and the request comes from the
  host's network address.
- **Name-based only.** The allowlist names hosts; whoever controls DNS for an
  allowed name chooses the (public) address. Only the address classes above
  are refused; a public address inside the host's own network (for example a
  firewall rule that trusts the host) is reachable if an allowed name resolves
  to it.
- **Host resolver.** DNS goes to the host's resolver and reveals which allowed
  names were looked up. A lookup that hangs is abandoned by its request at the
  request's timeout, not interrupted; it keeps one of the job's `maxConcurrent`
  lookup slots and one of the process's 16 until it settles, so hung lookups
  can stall later requests of the job until they time out, and make other
  jobs' lookups fail with `lookup_limit`.
- **Not tested**: the TLS minimum version and
  Linux hosts. The automated tests use a local server with a test CA and
  test-only resolver, address, and port overrides that are not reachable from
  a request; a public host was tried once by hand (a `GET` of
  `https://example.com/` through `dist/bunc.js` with `--allow-network`).

Tests: unit tests in `test/sandbox-network.test.ts` (address classification
including mapped and encoded forms, URL and allowlist checks, contract and
result validation, header filtering, other backends' refusal, and the proxy
against a local HTTPS server: redirects re-checked per hop, every cap,
certificate checks, cancellation, framing violations, the queue ceiling
against a guest that never reads, lookup slots held by cancelled requests,
IPv6 answers, `Transfer-Encoding` handling, the process-wide lookup cap, a
frame written one byte at a time, the strict response head cap, chunked
trailer sections, a large head waiting for room, and a broken session's
queue) and guest tests in
`test/sandbox-unkernel.test.ts` (without `network`: no serial port, Bun's own
`fetch` fails, `AF_VSOCK` refused; with it: allowed hosts, refused hosts,
schemes, IP literals, private answers and redirects to them, the response and
request-count caps, cancellation, concurrency, a malformed frame, an abort
while waiting for a shim slot, an endless request body, repeated cancel and
reopen, a job stopped at its deadline with a request in progress, and
`AF_VSOCK` still refused; the operator opt-in is tested without guest
files). The order of closing the proxy and killing the job on a stop is not
observed by a test. Verified on macOS arm64 with Bun 1.4.4 on the host
and Bun 1.4.2 in the guest.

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

Jobs that use the [network proxy](#network-proxy) also have a `network`
object; see [Network results](#network-results).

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
- Job processes cannot create `AF_VSOCK` sockets (tested: `EAFNOSUPPORT`, with
  and without the network proxy).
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
