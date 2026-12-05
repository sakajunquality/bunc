import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Unkernel from "unkernel/node";
import { name as BUNC_PACKAGE_NAME } from "../../package.json";
import { createEmptyJobResult, SandboxError, type JobRequest, type JobResult, type Outcome, type ReasonCode } from "./contract.ts";
import { DEFAULT_SANDBOX_POLICY, resolveLimits, type EffectiveLimits } from "./policy.ts";
import { decodeJobFiles } from "./files.ts";
import { ensureStreamFiles, publishResult, reserveResultDirectory, resultReservation } from "./results.ts";
import { admitJob, BoundedOutput, checkArtifactSet, collectionError, digestJSON, message, sha256, writeArtifactSet, writeStreamFiles } from "./backend.ts";
import { NetworkProxy, type NetworkTestHooks } from "./network.ts";
import { NETWORK_SHIM_SOURCE } from "./network-shim.ts";

/** The exact `unkernel` release this backend was written and tested against. */
export const UNKERNEL_VERSION = "0.3.0-261202-b033dc7";
/**
 * Must change whenever the guest layout, the in-guest setup or run scripts,
 * or the limit semantics of this backend change.
 */
export const UNKERNEL_SHIM_REVISION = "bunc-unkernel-shim-6";

/** Accepted sizes of the operator-supplied guest files, which are read into memory per job. */
export const GUEST_IMAGE_BYTES = Object.freeze({ min: 1024 * 1024, max: 512 * 1024 * 1024 });
export const GUEST_BUN_BYTES = Object.freeze({ min: 1024 * 1024, max: 256 * 1024 * 1024 });

const MiB = 1024 * 1024;
const GUEST_UID = 65532;
const JOB_CGROUP = "/sys/fs/cgroup/bunc-job";
const LISTING_MAX_BYTES = 8 * MiB;
const KERNEL_STOP_MS = 5_000;
// Per regular file in a pax archive: an extended header block, its records
// (one block for paths within the artifact path limit), the ustar header, and
// data padding. Plus the end-of-archive blocks and GNU tar's record padding.
const TAR_FILE_OVERHEAD = 4 * 512, TAR_ARCHIVE_OVERHEAD = 64 * 1024;
// Kernel numbers of the generic Linux signals (aarch64 uses these).
const LINUX_SIGNALS = ["", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"] as const;

export interface UnkernelEnvironmentDescriptor {
  schemaVersion: 1;
  backend: "unkernel";
  engine: string;
  guestImageSha256: string;
  guestBunSha256: string;
  shimRevision: string;
}

/** Identity of the guest world: unkernel release, guest image, guest Bun, and this shim. */
export function unkernelEnvironmentDescriptor(digests: { guestImage: string; guestBun: string }): Readonly<UnkernelEnvironmentDescriptor> {
  for (const value of [digests.guestImage, digests.guestBun]) if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new TypeError("guest digests must be sha256:<hex>");
  return Object.freeze({ schemaVersion: 1, backend: "unkernel", engine: `unkernel@${UNKERNEL_VERSION}`, guestImageSha256: digests.guestImage, guestBunSha256: digests.guestBun, shimRevision: UNKERNEL_SHIM_REVISION });
}

/** The `environmentDigest` a result carries for these guest files. */
export function unkernelEnvironmentDigest(digests: { guestImage: string; guestBun: string }): string {
  return digestJSON(unkernelEnvironmentDescriptor(digests));
}

export interface RunUnkernelJobOptions {
  /** A request file path (CLI) or an already parsed request (SDK). */
  request: string | JobRequest;
  /** Optional operator policy file. */
  policy?: string;
  resultDir: string;
  /** Local guest root file system image (erofs or ext4, as unkernel's `distro`). */
  guestImage: string;
  /** Local `bun` executable for linux-aarch64 (glibc, matching the guest image). */
  guestBun: string;
  /**
   * Reuse verified guest file bytes across jobs in this process while the
   * files' identity (device, inode, size, mtime, ctime) is unchanged. Default true.
   */
  cacheGuestFiles?: boolean;
  /**
   * Absolute path of the `unkernel` package directory (the one holding its
   * `package.json`). When given, only this directory is used. Default:
   * `node_modules/unkernel` in bunc's own installation root (the nearest
   * ancestor of bunc's module with a `package.json`, if that names bunc).
   */
  unkernelPackage?: string;
  /**
   * Operator opt-in for requests that ask for the experimental network
   * proxy (`request.network`). Default false: such requests are
   * `rejected`/`POLICY_DENIED`.
   */
  allowNetwork?: boolean;
  signal?: AbortSignal;
}

type UnkernelModule = typeof Unkernel;

const MANIFEST_MAX_BYTES = MiB;

/** Read a package manifest: a regular file (not a symbolic link) of at most 1 MiB. Undefined if absent. */
async function readManifest(path: string, checkAborted: () => void): Promise<string | undefined> {
  checkAborted();
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR") return undefined;
    throw new Error(`cannot open ${path}: ${message(error)}`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
    if (info.size > MANIFEST_MAX_BYTES) throw new Error(`${path} is larger than ${MANIFEST_MAX_BYTES} bytes`);
    const bytes = new Uint8Array(info.size + 1);
    let offset = 0;
    for (;;) {
      checkAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > MANIFEST_MAX_BYTES || offset === bytes.byteLength) throw new Error(`${path} grew while it was read`);
    }
    return new TextDecoder().decode(bytes.subarray(0, offset));
  } finally { await handle.close(); }
}

/** Parse a manifest read by `readManifest`; undefined if it is not JSON. */
function parseManifest(text: string): { name?: unknown; version?: unknown; exports?: Record<string, unknown> } | undefined {
  try { const value = JSON.parse(text); return value && typeof value === "object" ? value : undefined; }
  catch { return undefined; }
}

/**
 * The package directory to use when the operator names none: only
 * `<root>/node_modules/unkernel`, where `<root>` is bunc's own installation
 * root. That is the nearest ancestor of bunc's module file that has a
 * `package.json` at all, and only if that manifest's name is bunc's. Nothing
 * else is searched: not the working directory, not further ancestors. A copy
 * of the bundle outside a bunc installation has no root and needs an
 * explicit package directory.
 */
async function defaultUnkernelPackage(checkAborted: () => void): Promise<string | undefined> {
  let directory: string;
  try { if (!import.meta.url.startsWith("file:")) return undefined; directory = dirname(fileURLToPath(import.meta.url)); }
  catch { return undefined; }
  for (directory = resolvePath(directory); ; directory = dirname(directory)) {
    const text = await readManifest(join(directory, "package.json"), checkAborted);
    if (text !== undefined) return parseManifest(text)?.name === BUNC_PACKAGE_NAME ? join(directory, "node_modules", "unkernel") : undefined;
    if (dirname(directory) === directory) return undefined;
  }
}

/** Whether `path` is `directory` itself or inside it. */
const within = (directory: string, path: string) => path === directory || path.startsWith(directory.endsWith(sep) ? directory : directory + sep);

/**
 * Load the optional package from disk without Bun's package resolution, so a
 * missing package is never auto-installed and bundlers leave it out. The
 * package directory is `packageDirectory` when the operator gives one (and
 * only that), otherwise `node_modules/unkernel` in bunc's own installation
 * root. Its `package.json` must name exactly the tested version; the `./node`
 * entry it exports must resolve, after symbolic links, inside the package
 * directory, and is imported by file URL.
 */
async function loadUnkernel(packageDirectory: string | undefined, signal: AbortSignal): Promise<UnkernelModule> {
  const missing = (detail: string) => new SandboxError("UNSUPPORTED_HOST", `The unkernel backend needs the optional "unkernel@${UNKERNEL_VERSION}" package, either in node_modules of bunc's own installation or named with --unkernel-package (SDK: unkernelPackage); ${detail} (standalone binaries and detached bundles do not include it)`);
  const checkAborted = () => { if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new SandboxError("SETUP_TIMEOUT", "Sandbox setup was aborted"); };
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) { if (signal.aborted || error instanceof SandboxError) throw error; throw missing(message(error)); }
  };
  if (packageDirectory !== undefined && (!packageDirectory || !isAbsolute(packageDirectory) || packageDirectory.includes("\0"))) throw missing(`the package directory must be an absolute path: ${JSON.stringify(packageDirectory)}`);
  const named = packageDirectory ?? await guard(() => defaultUnkernelPackage(checkAborted));
  if (named === undefined) throw missing("it is not installed next to bunc");
  let directory: string;
  try { directory = await realpath(named); }
  catch (error) {
    if (packageDirectory === undefined) throw missing(`it is not installed (${named})`);
    throw missing(`cannot open the package directory ${named}: ${message(error)}`);
  }
  const text = await guard(() => readManifest(join(directory, "package.json"), checkAborted));
  if (text === undefined) throw missing(`${directory}/package.json does not exist`);
  const manifest = parseManifest(text);
  if (!manifest) throw missing(`${directory}/package.json is not a JSON object`);
  if (manifest.name !== "unkernel") throw missing(`${directory}/package.json does not describe unkernel`);
  if (manifest.version !== UNKERNEL_VERSION) throw new SandboxError("UNSUPPORTED_HOST", `The unkernel backend is tested only with unkernel@${UNKERNEL_VERSION}; found ${String(manifest.version)} at ${directory}`);
  const target = manifest.exports?.["./node"];
  const entry = typeof target === "string" ? target : (target as { default?: unknown } | undefined)?.default;
  if (typeof entry !== "string" || !/^\.\/[A-Za-z0-9_./-]+\.mjs$/.test(entry) || entry.split("/").includes("..")) throw missing(`${directory}/package.json has no usable "./node" export`);
  let entryPath: string;
  try { entryPath = await realpath(join(directory, entry)); }
  catch (error) { throw missing(`cannot open its "./node" entry: ${message(error)}`); }
  if (!within(directory, entryPath)) throw missing(`its "./node" entry resolves outside the package directory: ${entryPath}`);
  checkAborted();
  try { return await import(pathToFileURL(entryPath).href) as UnkernelModule; }
  catch (error) { throw missing(`it cannot load from ${directory}: ${message(error)}`); }
}

let support: Promise<Unkernel.SupportReport> | undefined;

const READ_CHUNK_BYTES = 4 * MiB;
const GUEST_FILE_CACHE_ENTRIES = 4;

export interface GuestFile { bytes: Uint8Array; sha256: string }
/**
 * Verified guest files of this process, keyed by path. An entry is reused only
 * while the opened file's device, inode, size, mtime, and ctime (nanoseconds)
 * all match; any change reads and hashes the file again.
 */
const guestFileCache = new Map<string, { identity: string; file: GuestFile }>();

/**
 * Read a whole operator-supplied guest file so the digest covers exactly the
 * bytes used. Reads are chunked and stop when `signal` aborts. The caller owns
 * the returned bytes; the process-wide cache that jobs use is not exposed.
 */
export function readGuestFile(path: string, label: string, bounds: { min: number; max: number }, options: { signal?: AbortSignal } = {}): Promise<GuestFile> {
  return loadGuestFile(path, label, bounds, { signal: options.signal, cache: false });
}

/**
 * Testing only, not a supported interface: the cached read that jobs use.
 * @internal
 */
export function loadGuestFileForTesting(path: string, bounds: { min: number; max: number }, cache: boolean): Promise<GuestFile> {
  return loadGuestFile(path, "guest file", bounds, { cache });
}

/**
 * Like `readGuestFile`, optionally through the cache. A cached result is
 * shared by every job that uses it, so callers must treat its bytes as
 * read-only (jobs only hand them to read-only guest devices and mounts).
 */
async function loadGuestFile(path: string, label: string, bounds: { min: number; max: number }, options: { signal?: AbortSignal; cache: boolean }): Promise<GuestFile> {
  const stopped = () => { if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new SandboxError("SETUP_TIMEOUT", "Sandbox setup was aborted"); };
  stopped();
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `Cannot open the ${label} ${path}: ${message(error)}`); }
  // The whole-file buffer is reachable only through `target`, which an abort
  // clears: a read call that stays blocked after setup gave up then retains
  // only its chunk buffer, not the file-sized allocation.
  const target: { bytes?: Uint8Array } = {};
  const release = () => { target.bytes = undefined; };
  options.signal?.addEventListener("abort", release, { once: true });
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The ${label} must be a regular file: ${path}`);
    if (info.size < BigInt(bounds.min) || info.size > BigInt(bounds.max)) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The ${label} must be between ${bounds.min} and ${bounds.max} bytes: ${path} has ${info.size}`);
    const identity = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
    const cached = options.cache ? guestFileCache.get(path) : undefined;
    if (cached?.identity === identity) return cached.file;
    stopped();
    const size = Number(info.size);
    target.bytes = new Uint8Array(size);
    const chunk = new Uint8Array(Math.min(READ_CHUNK_BYTES, size));
    let offset = 0;
    while (offset < size) {
      stopped();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.byteLength, size - offset), offset);
      stopped();
      if (bytesRead === 0) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The ${label} shrank while it was read: ${path}`);
      target.bytes!.set(chunk.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
    if ((await handle.read(new Uint8Array(1), 0, 1, offset)).bytesRead !== 0) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The ${label} grew while it was read: ${path}`);
    const after = await handle.stat({ bigint: true });
    if ([after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs].join(":") !== identity) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The ${label} changed while it was read: ${path}`);
    stopped();
    const bytes = target.bytes!;
    const file = { bytes, sha256: sha256(bytes) };
    if (options.cache) {
      guestFileCache.delete(path);
      guestFileCache.set(path, { identity, file });
      while (guestFileCache.size > GUEST_FILE_CACHE_ENTRIES) guestFileCache.delete(guestFileCache.keys().next().value!);
    }
    return file;
  } finally {
    options.signal?.removeEventListener("abort", release);
    release();
    await handle.close();
  }
}

// Classic BPF seccomp filter applied to the job (setpriv --seccomp-filter).
// It refuses AF_VSOCK sockets, so job processes cannot connect to unkernel's
// host-side vsock listeners (such as the 9p server behind the read-only
// mounts), and refuses io_uring_setup, whose socket operation would bypass
// the socket() check. Other architectures than aarch64 are killed. The
// filter does not affect guest root, which bunc uses for setup and collection.
const SECCOMP_FILTER = (() => {
  const LD_W_ABS = 0x20, JEQ_K = 0x15, RET_K = 0x06;
  const AUDIT_ARCH_AARCH64 = 0xc00000b7, SYS_SOCKET = 198, SYS_IO_URING_SETUP = 425, AF_VSOCK = 40;
  const KILL_PROCESS = 0x80000000, ALLOW = 0x7fff0000, ERRNO = 0x00050000, ENOSYS = 38, EAFNOSUPPORT = 97;
  const program: [number, number, number, number][] = [
    [LD_W_ABS, 0, 0, 4], // arch
    [JEQ_K, 1, 0, AUDIT_ARCH_AARCH64],
    [RET_K, 0, 0, KILL_PROCESS],
    [LD_W_ABS, 0, 0, 0], // syscall number
    [JEQ_K, 4, 0, SYS_IO_URING_SETUP],
    [JEQ_K, 0, 2, SYS_SOCKET],
    [LD_W_ABS, 0, 0, 16], // low 32 bits of args[0], the address family
    [JEQ_K, 2, 0, AF_VSOCK],
    [RET_K, 0, 0, ALLOW],
    [RET_K, 0, 0, ERRNO | ENOSYS],
    [RET_K, 0, 0, ERRNO | EAFNOSUPPORT],
  ];
  const bytes = new Uint8Array(program.length * 8), view = new DataView(bytes.buffer);
  program.forEach(([code, jt, jf, k], index) => {
    view.setUint16(index * 8, code, true); view.setUint8(index * 8 + 2, jt); view.setUint8(index * 8 + 3, jf); view.setUint32(index * 8 + 4, k, true);
  });
  return bytes;
})();

/** A read-only block device over bytes already in memory. */
function memoryDisk(bytes: Uint8Array): Unkernel.BlockDevice {
  return {
    size: bytes.byteLength, readOnly: true,
    read(offset, views) {
      for (const view of views) {
        if (offset < 0 || offset + view.byteLength > bytes.byteLength) throw new RangeError("read beyond the guest image");
        view.set(bytes.subarray(offset, offset + view.byteLength)); offset += view.byteLength;
      }
    },
    write() { throw new Error("The guest image is read-only"); },
  };
}

// Runs as guest root before the job. One tmpfs bounded like the Linux
// backend's scratch holds every location the job user can write: the
// world-writable directories of the Debian image (/tmp, /var/tmp, /run/lock,
// /dev/shm) are bind mounts of it. The job's process tree gets its own pids
// cgroup. It prints the guest's OOM kill count so later kills can be told apart.
const SETUP_SCRIPT = String.raw`set -eu
umask 022
for tool in prlimit setpriv env tar find; do command -v "$tool" >/dev/null || { echo "guest image lacks $tool" >&2; exit 1; }; done
test -x /opt/bunc/bun || { echo "guest Bun is not executable" >&2; exit 3; }
# Exit 3: the operator's guest Bun does not run in this image (for example a
# wrong architecture or ELF interpreter).
version=$(env -i PATH=/usr/bin:/bin HOME=/root /opt/bunc/bun --version 2>&1) || { echo "guest Bun does not run: $version" | head -c 400 >&2; exit 3; }
case "$version" in [0-9]*.[0-9]*.[0-9]*) ;; *) echo "guest Bun --version printed an unexpected value: $version" | head -c 400 >&2; exit 3;; esac
setpriv --help | grep -q -- --seccomp-filter || { echo "guest setpriv lacks --seccomp-filter" >&2; exit 1; }
grep -q '^Seccomp:' /proc/self/status || { echo "guest kernel lacks seccomp" >&2; exit 1; }
hostname bunc-job
scratch=/run/bunc/scratch
mkdir -p "$scratch"
mount -t tmpfs -o "mode=0755,nosuid,nodev,size=$BUNC_SCRATCH_BYTES,nr_inodes=$BUNC_SCRATCH_INODES" bunc-scratch "$scratch"
mkdir "$scratch/work" "$scratch/output" "$scratch/home" "$scratch/tmp" "$scratch/shm"
chown ${GUEST_UID}:${GUEST_UID} "$scratch/work" "$scratch/output" "$scratch/home"
chmod 0700 "$scratch/work" "$scratch/output" "$scratch/home"
chmod 1777 "$scratch/tmp" "$scratch/shm"
mkdir -p /work /output /home/sandbox
mount --bind "$scratch/work" /work
mount --bind "$scratch/output" /output
mount --bind "$scratch/home" /home/sandbox
for target in /tmp /var/tmp /run/lock; do mkdir -p "$target"; mount --bind "$scratch/tmp" "$target"; done
mount --bind "$scratch/shm" /dev/shm
echo +pids > /sys/fs/cgroup/cgroup.subtree_control
mkdir ${JOB_CGROUP}
echo "$BUNC_PIDS_MAX" > ${JOB_CGROUP}/pids.max
if [ "$BUNC_NETWORK" = 1 ]; then
  # The proxy channel: one serial port, usable by the job's group only, in
  # raw mode so frames pass unchanged.
  command -v stty >/dev/null || { echo "guest image lacks stty" >&2; exit 1; }
  test -c /dev/ttyACM0 || { echo "the guest has no serial port for the network proxy" >&2; exit 1; }
  chown 0:${GUEST_UID} /dev/ttyACM0
  chmod 0660 /dev/ttyACM0
  stty -F /dev/ttyACM0 raw -echo
else
  ! ls /dev/ttyACM* >/dev/null 2>&1 || { echo "unexpected serial ports without the network proxy" >&2; exit 1; }
fi
awk '$1 == "oom_kill" { print $2; found = 1 } END { if (!found) exit 1 }' /proc/vmstat
`;

// Runs as guest root, then replaces itself with the job: same pid, so the
// session's exit status is Bun's. The environment, flags, and working
// directory match the Linux backend's, and stdin is /dev/null as there. The
// script's arguments ("$@") go to Bun before the program: nothing, or the
// network shim's --preload.
const RUN_SCRIPT = String.raw`echo $$ > ${JOB_CGROUP}/cgroup.procs || exit 125
exec prlimit "--nofile=$BUNC_NOFILE:$BUNC_NOFILE" -- setpriv --reuid=${GUEST_UID} --regid=${GUEST_UID} --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all --seccomp-filter /opt/bunc/seccomp.bpf -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/sandbox TMPDIR=/tmp LANG=C.UTF-8 TZ=UTC /opt/bunc/bun --no-install --no-env-file --config=/code/bunfig.toml "$@" /code/main.ts </dev/null
`;

// Stops every process left in the job cgroup and reports its counters. The
// "stopped" line is printed only after cgroup.events was read as
// "populated 0"; any other or unreadable state fails the script. It also
// fails without the OOM counter, which a verdict requires.
const STOP_SCRIPT = String.raw`set -eu
echo 1 > ${JOB_CGROUP}/cgroup.kill
tries=0
while :; do
  state=$(awk '$1 == "populated" { print $2 }' ${JOB_CGROUP}/cgroup.events)
  [ "$state" = 0 ] && break
  [ "$state" = 1 ] || { echo "cannot read the job cgroup's state: '$state'" >&2; exit 1; }
  tries=$((tries + 1)); [ "$tries" -lt 500 ] || { echo "job processes did not exit" >&2; exit 1; }
  sleep 0.01
done
echo stopped
awk '$1 == "usage_usec" { print "cpu " $2 }' ${JOB_CGROUP}/cpu.stat
awk '$1 == "max" { print "pids " $2 }' ${JOB_CGROUP}/pids.events
awk '$1 == "oom_kill" { print "oom " $2; found = 1 } END { if (!found) { print "no oom_kill counter in /proc/vmstat" > "/dev/stderr"; exit 1 } }' /proc/vmstat
`;

/** Per-run test hooks; see `runUnkernelJobWithTestHooks`. */
interface UnkernelTestHooks {
  /** Replaces the root script that stops the job after the program ends. */
  stopScript?: string;
  /** Replaces the root script that kills the job cgroup at a deadline, overflow, or cancellation. */
  killScript?: string;
  /** Waits this long on the host before collecting /output. */
  collectionDelayMs?: number;
  /** Network proxy hooks (resolver, trusted test addresses, port, CA); never reachable from a request. */
  network?: NetworkTestHooks;
}

const LIST_SCRIPT = String.raw`find /output -mindepth 1 -printf '%y %n %s %b %P\0'`;
const TAR_SCRIPT = String.raw`tar --format=pax --numeric-owner --no-recursion --null --verbatim-files-from -C /output -cf - -T -`;

interface StopReport { stopped: boolean; cpuUsageUsec: number | null; pidsDenied: number; oomKills: number | null }

function parseStopReport(text: string): StopReport {
  const values = new Map<string, number>();
  const lines = text.split("\n");
  for (const line of lines) {
    const match = /^(cpu|pids|oom) ([0-9]{1,18})$/.exec(line);
    if (match) values.set(match[1]!, Number(match[2]));
  }
  return { stopped: lines.includes("stopped"), cpuUsageUsec: values.get("cpu") ?? null, pidsDenied: values.get("pids") ?? 0, oomKills: values.get("oom") ?? null };
}

/** Parse `find -printf '%y %n %s %b %P\0'` output from the guest. */
function parseListing(bytes: Uint8Array, limits: EffectiveLimits): { directories: string[]; files: { path: string; size: number }[] } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const records: string[] = [];
  let start = 0;
  for (let index = 0; index < bytes.byteLength; index++) {
    if (bytes[index] !== 0) continue;
    let text: string;
    try { text = decoder.decode(bytes.subarray(start, index)); }
    catch { throw collectionError("ARTIFACT_INVALID", "An artifact path is not valid UTF-8"); }
    records.push(text); start = index + 1;
  }
  if (start !== bytes.byteLength) throw collectionError("ARTIFACT_INVALID", "The guest's output listing is malformed");
  if (records.length > limits.artifactEntries) throw collectionError("ARTIFACT_LIMIT", "Artifact entry limit exceeded");
  const directories: string[] = [], files: { path: string; size: number }[] = [];
  for (const record of records) {
    const match = /^([a-zA-Z]) ([0-9]{1,18}) ([0-9]{1,18}) ([0-9]{1,18}) (.+)$/s.exec(record);
    if (!match) throw collectionError("ARTIFACT_INVALID", "The guest's output listing is malformed");
    const [, type, links, size, blocks, path] = match as unknown as [string, string, string, string, string, string];
    if (type === "d") { directories.push(path); continue; }
    if (type !== "f") throw collectionError("ARTIFACT_INVALID", `Artifact is not a regular file: ${path}`);
    if (links !== "1") throw collectionError("ARTIFACT_INVALID", `Hardlinked artifact is not allowed: ${path}`);
    const bytesSize = Number(size);
    if (!Number.isSafeInteger(bytesSize)) throw collectionError("ARTIFACT_LIMIT", `Artifact byte limit exceeded at ${path}`);
    if (bytesSize > 0 && Number(blocks) * 512 < bytesSize) throw collectionError("ARTIFACT_INVALID", `Sparse artifact is not allowed: ${path}`);
    files.push({ path, size: bytesSize });
  }
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return { directories: directories.sort(order), files: files.sort((a, b) => order(a.path, b.path)) };
}

/** Read exactly the listed regular files, in order, out of a guest tar stream. */
async function extractListedFiles(archive: Uint8Array, files: readonly { path: string; size: number }[]): Promise<{ path: string; bytes: Uint8Array }[]> {
  const { extract } = await import("tar-stream");
  const parser = extract();
  const collected: { path: string; bytes: Uint8Array }[] = [];
  const done = new Promise<void>((resolve, reject) => {
    parser.on("entry", (header, stream, next) => {
      const expected = files[collected.length];
      if (!expected || header.type !== "file" || header.name !== expected.path || header.size !== expected.size) {
        stream.resume();
        reject(collectionError("ARTIFACT_INVALID", `The guest's output archive does not match its listing at ${header.name}`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on("data", (data: unknown) => { const chunk = data as Buffer; total += chunk.byteLength; if (total <= expected.size) chunks.push(chunk); });
      stream.on("end", () => {
        if (total !== expected.size) { reject(collectionError("ARTIFACT_INVALID", `Artifact size changed during collection: ${expected.path}`)); return; }
        collected.push({ path: expected.path, bytes: Buffer.concat(chunks, total) });
        next();
      });
      stream.on("error", reject);
    });
    parser.on("finish", () => collected.length === files.length ? resolve() : reject(collectionError("ARTIFACT_INVALID", "The guest's output archive is incomplete")));
    parser.on("error", error => reject(collectionError("ARTIFACT_INVALID", `The guest's output archive is malformed: ${message(error)}`)));
  });
  parser.end(Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength));
  await done;
  return collected;
}

function isBufferOverflow(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === "ENOBUFS" || /ENOBUFS|maxBuffer/i.test(message(error));
}

/**
 * Run one request as real Bun inside a freshly booted unkernel guest (Linux
 * compiled to WebAssembly, in this process). It needs no host privileges and
 * is not an isolation boundary; see docs/SANDBOX_UNKERNEL.md.
 */
export function runUnkernelJob(options: RunUnkernelJobOptions): Promise<JobResult> {
  return runJob(options, {});
}

/**
 * Testing only, not a supported interface: `runUnkernelJob` with hooks that
 * apply to this run alone, such as a stop script that simulates a guest that
 * stops answering.
 * @internal
 */
export function runUnkernelJobWithTestHooks(options: RunUnkernelJobOptions, hooks: UnkernelTestHooks): Promise<JobResult> {
  return runJob(options, { ...hooks });
}

async function runJob(options: RunUnkernelJobOptions, hooks: UnkernelTestHooks): Promise<JobResult> {
  if (options.allowNetwork !== undefined && typeof options.allowNetwork !== "boolean") throw new TypeError("allowNetwork must be a boolean");
  await reserveResultDirectory(options.resultDir, {
    reservedBytes: resultReservation(resolveLimits({ schemaVersion: 1, code: "" }, DEFAULT_SANDBOX_POLICY)),
  });
  const result = createEmptyJobResult(randomUUID());
  const started = performance.now();
  let limits: EffectiveLimits | undefined, output: BoundedOutput | undefined, vm: Unkernel.KernelInstance | undefined;
  let executionStarted: number | undefined, terminal = false, kernelExit: Unkernel.ExitResult | undefined;
  let jobStopped = false, stopReport: StopReport | undefined, oomBaseline: number | undefined;
  let proxy: NetworkProxy | undefined;
  const diagnostics: string[] = [];
  const log = (line: string) => { if (diagnostics.length < 32) diagnostics.push(message(line).slice(0, 400)); };
  // Set when bunc stops the kernel because the guest stopped answering.
  let kernelStopReason: string | undefined, kernelStopping: Promise<void> | undefined;
  const stopKernel = (why: string) => {
    if (!vm || kernelExit || kernelStopReason) return;
    kernelStopReason = why;
    log(`stopping the guest kernel: ${why}`);
    kernelStopping = vm.stop({ reason: `bunc: ${why}` }).then(() => {}, () => {});
  };
  /**
   * Bound one host wait on the guest. The timer is armed before the wait
   * starts; when it fires, the kernel is stopped (which also settles pending
   * unkernel calls) and the wait fails at once, without waiting for them.
   */
  // Aborted once the stop script confirmed the job cgroup empty: earlier
  // kill attempts are then obsolete, and their watchdogs must not stop the
  // kernel during collection.
  const killRetired = new AbortController();
  const guestWait = async <T>(work: Promise<T>, ms: number, what: string, retire?: AbortSignal): Promise<T> => {
    void work.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined, onRetire: (() => void) | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (retire?.aborted) return;
          stopKernel(`${what} did not finish within ${ms} ms`);
          reject(new Error(`${what} did not finish within ${ms} ms; the guest kernel was stopped`));
        }, ms);
        onRetire = () => { clearTimeout(timer); reject(new Error(`${what} is no longer needed`)); };
        if (retire?.aborted) onRetire();
        else retire?.addEventListener("abort", onRetire, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      if (onRetire) retire?.removeEventListener("abort", onRetire);
    }
  };
  const kernelGoneText = () => kernelStopReason ? `bunc stopped the guest kernel because ${kernelStopReason}` : kernelExit ? `the guest kernel exited (${kernelExit.kind}: ${message(kernelExit.reason)})` : "";
  const decide = (outcome: Outcome, code: ReasonCode | null, text: string) => {
    if (terminal) return;
    terminal = true; result.outcome = outcome;
    result.reason = code ? { code, message: text } : null;
  };
  // Aborted on cancellation, the setup deadline, or an unexpected kernel exit.
  const setupAbort = new AbortController();
  let stopJob: (() => void) | undefined;
  const cancel = () => {
    decide("cancelled", "CANCELLED", "The trusted caller cancelled this job");
    setupAbort.abort(new SandboxError("CANCELLED", "Job cancelled before execution"));
    stopJob?.();
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  const checkCancelled = () => { if (options.signal?.aborted) throw new SandboxError("CANCELLED", "Job cancelled before execution"); };
  try {
    checkCancelled();
    const admitted = await admitJob(options, result, started, { network: true });
    const { request, setupExpired, beforeSetupDeadline, setupDeadline } = admitted;
    limits = admitted.limits;
    if (request.network) {
      if (options.allowNetwork !== true) throw new SandboxError("POLICY_DENIED", "The request asks for the network proxy, which the operator has not enabled (--allow-network)");
      proxy = new NetworkProxy({ network: request.network, hooks: hooks.network });
      result.network = proxy.usage;
    }
    const setupTimer = setTimeout(() => setupAbort.abort(setupExpired()), Math.max(0, setupDeadline - performance.now()));
    const remainingSetup = () => Math.max(1, Math.ceil(setupDeadline - performance.now()));
    // Map an aborted unkernel call during setup to the reason it was aborted.
    const setupStep = async <T>(work: Promise<T>): Promise<T> => {
      try { return await beforeSetupDeadline(work); }
      catch (error) {
        if (setupAbort.signal.aborted && setupAbort.signal.reason instanceof SandboxError) throw setupAbort.signal.reason;
        if (kernelExit) throw new SandboxError("EXEC_FAILED", `The guest kernel exited during setup (${kernelExit.kind}: ${kernelExit.reason})`);
        throw error;
      }
    };
    let subprocess: Unkernel.Subprocess;
    try {
      result.phase = "preparing";
      const decoded = decodeJobFiles(request, limits);
      result.codeDigest = decoded.codeDigest; result.inputsDigest = decoded.inputsDigest;
      output = new BoundedOutput(limits.stdioBytes, () => {
        result.limitsHit.push("stdioBytes");
        decide("resource_exhausted", "STDIO_LIMIT", "Combined stdout/stderr exceeded the byte budget");
        stopJob?.();
      });
      const unkernel = await setupStep(loadUnkernel(options.unkernelPackage, setupAbort.signal));
      support ??= unkernel.checkSupport();
      const report = await setupStep(support);
      if (!report.ok) throw new SandboxError("UNSUPPORTED_HOST", `This JavaScript engine cannot run unkernel: ${report.problems.join("; ") || "unsupported"}`);
      checkCancelled();
      // One failed read (or a setup abort) stops the other at its next chunk.
      const reads = new AbortController();
      const stopReads = () => reads.abort(setupAbort.signal.reason);
      setupAbort.signal.addEventListener("abort", stopReads, { once: true });
      if (setupAbort.signal.aborted) stopReads();
      const read = { signal: reads.signal, cache: options.cacheGuestFiles ?? true };
      // Completed reads are kept only in `loaded`, which an abort clears, so a
      // read that stays blocked does not keep the other file's bytes reachable
      // through Promise.all after the job returned.
      const loaded: { image?: GuestFile; bun?: GuestFile } = {};
      reads.signal.addEventListener("abort", () => { loaded.image = loaded.bun = undefined; }, { once: true });
      const guarded = (name: "image" | "bun", work: Promise<GuestFile>) => work.then(
        file => { if (!reads.signal.aborted) loaded[name] = file; },
        error => { reads.abort(error); throw error; },
      );
      try {
        await setupStep(Promise.all([
          guarded("image", loadGuestFile(options.guestImage, "guest image", GUEST_IMAGE_BYTES, read)),
          guarded("bun", loadGuestFile(options.guestBun, "guest Bun executable", GUEST_BUN_BYTES, read)),
        ]));
      } catch (error) { reads.abort(error); throw error; }
      finally { setupAbort.signal.removeEventListener("abort", stopReads); }
      const { image, bun } = loaded;
      if (!image || !bun) throw setupAbort.signal.reason instanceof SandboxError ? setupAbort.signal.reason : new SandboxError("SETUP_TIMEOUT", "Sandbox setup was aborted");
      if (image.bytes.byteLength % 512 !== 0) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", "The guest image size must be a multiple of 512 bytes");
      result.environmentDigest = unkernelEnvironmentDigest({ guestImage: image.sha256, guestBun: bun.sha256 });
      checkCancelled();
      const bunFs = new unkernel.MemoryFs();
      bunFs.writeFile("/bun", bun.bytes, { mode: 0o555 });
      bunFs.writeFile("/seccomp.bpf", SECCOMP_FILTER, { mode: 0o444 });
      if (proxy) {
        bunFs.writeFile("/network-shim.mjs", new TextEncoder().encode(NETWORK_SHIM_SOURCE), { mode: 0o444 });
        bunFs.writeFile("/network.json", new TextEncoder().encode(JSON.stringify({ maxConcurrent: proxy.limits.maxConcurrent, maxRequestBytes: proxy.limits.maxRequestBytes })), { mode: 0o444 });
      }
      const codeFs = new unkernel.MemoryFs();
      codeFs.writeFile("/main.ts", decoded.code, { mode: 0o444 });
      codeFs.writeFile("/bunfig.toml", new Uint8Array(0), { mode: 0o444 });
      codeFs.mkdirp("/node_modules", { mode: 0o555 });
      const inputFs = new unkernel.MemoryFs();
      for (const input of decoded.inputs) inputFs.writeFile(`/${input.path}`, input.bytes, { mode: 0o444 });
      const mountTimeout = remainingSetup();
      const booting = unkernel.createKernel({
        distro: memoryDisk(image.bytes),
        // Guest RAM is the whole job memory budget: kernel, page cache, the
        // scratch tmpfs, and the program share it.
        memoryMiB: limits.memoryBytes / MiB,
        cpus: 1,
        log, onOutput: () => {},
        signal: setupAbort.signal,
        // The network proxy's only channel; without it the guest has no serial port.
        ...(proxy ? { serial: { ports: 1, attach: [proxy.backend] } } : {}),
        mounts: {
          "/opt/bunc": { fs: bunFs, readOnly: true, timeout: mountTimeout },
          "/code": { fs: codeFs, readOnly: true, timeout: mountTimeout },
          "/input": { fs: inputFs, readOnly: true, timeout: mountTimeout },
        },
      });
      // A boot that finishes after setup gave up must not keep running.
      try { vm = await setupStep(booting); }
      catch (error) { void booting.then(late => late.stop().catch(() => {}), () => {}); throw error; }
      const instance = vm;
      void instance.exited.then(exit => {
        kernelExit = exit;
        if (!setupAbort.signal.aborted) setupAbort.abort(new SandboxError("EXEC_FAILED", `The guest kernel exited during setup (${exit.kind}: ${exit.reason})`));
      }, () => {});
      const setup = await setupStep(instance.exec("sh", ["-c", SETUP_SCRIPT], {
        user: "root", cwd: "/", encoding: "utf8", maxBuffer: 64 * 1024, timeout: remainingSetup(), signal: setupAbort.signal,
        env: { BUNC_SCRATCH_BYTES: String(limits.scratchBytes), BUNC_SCRATCH_INODES: String(limits.scratchInodes), BUNC_PIDS_MAX: String(limits.pidsMax), BUNC_NETWORK: proxy ? "1" : "0" },
      }));
      if (setup.exitCode === 3) throw new SandboxError("ENVIRONMENT_NOT_PREPARED", `The guest Bun executable does not run in the guest image: ${message(setup.stderr.slice(0, 1000)) || "no diagnostics"}`);
      if (setup.exitCode !== 0 || !/^[0-9]{1,18}\n$/.test(setup.stdout)) {
        throw new SandboxError("EXEC_FAILED", `Guest setup failed (exit ${setup.exitCode ?? setup.signal}): ${message(setup.stderr.slice(0, 1000)) || "no diagnostics"}`);
      }
      oomBaseline = Number(setup.stdout.trim());
      checkCancelled();
      subprocess = await setupStep(instance.spawn("sh", ["-c", RUN_SCRIPT, "sh", ...(proxy ? ["--preload", "/opt/bunc/network-shim.mjs"] : [])], {
        pty: false, user: "root", cwd: "/work", timeout: remainingSetup(), signal: setupAbort.signal,
        env: { BUNC_NOFILE: String(limits.nofile) },
      }));
      // The program reads /dev/null; the session's stdin pipe is closed too.
      void subprocess.stdin.close().catch(() => {});
    } finally { clearTimeout(setupTimer); }
    const instance = vm!, jobLimits = limits, retained = output!;
    result.metrics.prepareMs = Math.round(performance.now() - started);
    result.phase = "executing";
    executionStarted = performance.now();

    let sessionEnded = false, stopping = false, lostTimer: ReturnType<typeof setTimeout> | undefined;
    // Stop the job's processes: end its network requests, SIGKILL to the
    // program at once, then the whole job cgroup. The watchdog is armed before any guest call, so a
    // guest that does not answer cannot delay stopping the kernel.
    stopJob = () => {
      if (stopping) return;
      stopping = true;
      proxy?.close();
      try { subprocess.kill("SIGKILL"); } catch { /* Already ended. */ }
      if (killRetired.signal.aborted) return;
      if (!sessionEnded) lostTimer = setTimeout(() => { if (!sessionEnded) stopKernel(`the job did not end within ${jobLimits.finalizationTimeoutMs} ms of being killed`); }, jobLimits.finalizationTimeoutMs);
      void guestWait(instance.exec("sh", ["-c", hooks.killScript ?? `echo 1 > ${JOB_CGROUP}/cgroup.kill`], { user: "root", timeout: jobLimits.finalizationTimeoutMs, signal: AbortSignal.timeout(jobLimits.finalizationTimeoutMs) }), jobLimits.finalizationTimeoutMs, "killing the job cgroup", killRetired.signal)
        .then(killed => { if (killed.exitCode !== 0 && !killRetired.signal.aborted) stopKernel("killing the job cgroup failed"); }, error => { if (!kernelStopReason && !killRetired.signal.aborted) stopKernel(`killing the job cgroup failed: ${message(error)}`); });
    };
    if (terminal) stopJob();
    const deadline = setTimeout(() => {
      decide("timed_out", "DEADLINE", "Execution exceeded its wall-clock budget");
      stopJob!();
    }, jobLimits.timeoutMs);
    const pump = async (stream: ReadableStream<Uint8Array>, index: 0 | 1) => {
      // Keep reading after an overflow so the session can reach its exit.
      for await (const chunk of stream) retained.writeBytes(index, chunk);
    };
    const streams = Promise.all([pump(subprocess.stdout, 0), pump(subprocess.stderr, 1)]);
    void streams.catch(() => {});
    const kernelGone = instance.exited.then(exit => ({ type: "kernel" as const, exit }));
    let ended: Unkernel.PtyEnd | { type: "kernel"; exit: Unkernel.ExitResult };
    try { ended = await Promise.race([subprocess.ended, kernelGone]); }
    catch (error) { ended = { type: "lost" }; log(`session failed: ${message(error)}`); }
    finally { sessionEnded = true; clearTimeout(deadline); clearTimeout(lostTimer); proxy?.close(); }
    result.metrics.executeMs = Math.round(performance.now() - executionStarted);
    // A short-lived program can exit before its last output is read.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      streams.then(() => true, () => false),
      new Promise<false>(resolve => { drainTimer = setTimeout(() => resolve(false), jobLimits.finalizationTimeoutMs); }),
    ]);
    clearTimeout(drainTimer);
    if (!drained) log("output streams did not finish");
    if (ended.type === "exit") result.exitCode = ended.code;
    else if (ended.type === "signal") result.signal = LINUX_SIGNALS[ended.signal] || `SIG${ended.signal}`;
    // The Linux backend stops the whole job when its main process exits; so
    // does this one, and only then reads the job's counters.
    if (!kernelExit && !kernelStopReason) {
      try {
        const stopped = await guestWait(instance.exec("sh", ["-c", hooks.stopScript ?? STOP_SCRIPT], { user: "root", encoding: "utf8", maxBuffer: 64 * 1024, timeout: jobLimits.finalizationTimeoutMs, signal: AbortSignal.timeout(jobLimits.finalizationTimeoutMs) }), jobLimits.finalizationTimeoutMs, "stopping the job's processes");
        const report = parseStopReport(stopped.stdout);
        jobStopped = report.stopped;
        // The job cgroup is confirmed empty: retire every earlier kill attempt.
        if (jobStopped) { killRetired.abort(); clearTimeout(lostTimer); }
        if (stopped.exitCode === 0) stopReport = report;
        else log(`stopping job processes or reading counters failed: ${stopped.stderr.slice(0, 400)}`);
      } catch (error) { log(`stopping job processes failed: ${message(error)}`); }
    }
    // Host-side evidence is the guest kernel's own OOM kill counter; the job
    // user cannot write it. Any OOM kill during the job counts.
    const oomKills = stopReport?.oomKills ?? null;
    if (stopReport) {
      result.metrics.cpuUsageUsec = stopReport.cpuUsageUsec;
      if (stopReport.pidsDenied > 0) result.limitsHit.push("pidsMax");
      if (oomKills !== null && oomBaseline !== undefined && oomKills > oomBaseline) {
        result.limitsHit.push("memoryBytes");
        decide("resource_exhausted", "OOM_KILL", "The guest kernel recorded an OOM kill during the job");
      }
    }
    // Without a valid final OOM counter, an OOM kill (which may also have
    // killed the guest's control server or the kernel) cannot be ruled out,
    // so no program verdict is given, whatever the session reported.
    if (oomKills === null || oomBaseline === undefined) {
      const why = kernelGoneText() || "the job's guest processes could not be stopped or its counters read";
      if (ended.type === "kernel") decide("runtime_failed", "SUPERVISOR_INTERRUPTED", `Before the program ended, ${why}; an OOM kill cannot be ruled out`);
      else decide("runtime_failed", "SUPERVISOR_INTERRUPTED", `After the program ended (${ended.type === "exit" ? `exit ${ended.code}` : ended.type === "signal" ? result.signal : ended.type}), ${why}; an OOM kill cannot be ruled out`);
    }
    if (!terminal) {
      if (ended.type === "exit") {
        if (ended.code === 0) decide("succeeded", null, "");
        else decide("failed", "PROGRAM_EXIT", `Program exited with code ${ended.code}`);
      } else if (ended.type === "signal") decide("failed", "PROGRAM_SIGNAL", `Program terminated by ${result.signal}`);
      else if (ended.type === "kernel") decide("runtime_failed", "SUPERVISOR_INTERRUPTED", `The guest kernel exited during the job (${ended.exit.kind}: ${message(ended.exit.reason)})`);
      else decide("runtime_failed", "SUPERVISOR_INTERRUPTED", `The guest session ended without an exit status (${ended.type})`);
    }
  } catch (error) {
    if (error instanceof SandboxError) {
      const rejected = ["INVALID_REQUEST", "POLICY_DENIED", "ENVIRONMENT_NOT_PREPARED"].includes(error.code);
      const detail = error.code === "EXEC_FAILED" && diagnostics.length ? `${message(error)} [${diagnostics.slice(-4).join(" | ")}]` : message(error);
      decide(error.code === "CANCELLED" ? "cancelled" : rejected ? "rejected" : "setup_failed", error.code, message(detail));
    } else {
      const detail = diagnostics.length ? `${message(error)} [${diagnostics.slice(-4).join(" | ")}]` : message(error);
      decide(executionStarted === undefined ? "setup_failed" : "runtime_failed", executionStarted === undefined ? "EXEC_FAILED" : "SUPERVISOR_INTERRUPTED", message(detail));
    }
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    // Every request in progress is aborted; the counts in result.network are final.
    proxy?.close();
    if (proxy) result.network = structuredClone(proxy.usage);
    if (executionStarted === undefined) result.metrics.prepareMs = Math.round(performance.now() - started);
    const finalizationStarted = performance.now();
    // Guest bytes are copied into host memory first; the kernel is stopped
    // before any host write, so blocked host I/O cannot keep it running.
    let captured: CapturedArtifacts | undefined;
    const artifactFailed = (error: unknown) => {
      result.artifacts = []; result.artifactsComplete = false;
      result.finalizationErrors.push({ code: error instanceof SandboxError ? error.code : "ARTIFACT_INVALID", message: message(error) });
    };
    if (vm && limits && executionStarted !== undefined) {
      try {
        if (kernelExit || kernelStopReason) throw collectionError("ARTIFACT_INVALID", `/output was not collected: ${kernelGoneText()}`);
        if (!jobStopped) throw collectionError("ARTIFACT_INVALID", "The job's guest processes could not be stopped, so /output was not collected");
        if (hooks.collectionDelayMs) await new Promise(resolve => setTimeout(resolve, hooks.collectionDelayMs));
        captured = await captureGuestArtifacts(vm, limits, guestWait);
      } catch (error) { artifactFailed(error); }
    } else result.artifactsComplete = true;
    // The kernel and its memory are discarded after every job.
    if (vm) {
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // A kernel the watchdog already stopped must still be seen to exit.
          const stopped = kernelExit ? undefined : kernelStopping ? kernelStopping.then(() => vm!.exited) : vm.stop({ reason: "bunc job finished" });
          if (stopped) await Promise.race([stopped, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), KERNEL_STOP_MS); })]);
        } finally { clearTimeout(timer); }
        result.cleanup = "complete";
      } catch (error) {
        result.cleanup = "incomplete";
        result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Stopping the guest kernel: ${message(error)}` });
      }
    } else result.cleanup = "not_needed";
    if (output) await writeStreamFiles(options.resultDir, result, output);
    if (captured && limits) {
      try {
        result.artifacts = await writeArtifactSet(captured.directories, captured.files, options.resultDir, limits, captured.expired);
        result.artifactsComplete = true;
      } catch (error) { artifactFailed(error); }
    }
    try { await ensureStreamFiles(options.resultDir, result); }
    catch (error) { result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Output stream placeholder: ${message(error)}` }); }
    result.limitsHit = [...new Set(result.limitsHit)];
    result.metrics.finalizeMs = Math.round(performance.now() - finalizationStarted);
    await publishResult(options.resultDir, result);
  }
  return result;
}

interface CapturedArtifacts {
  directories: string[];
  files: { path: string; bytes: Uint8Array }[];
  /** Whether the collection deadline, which also bounds the host writes, has passed. */
  expired: () => boolean;
}

/**
 * Copy the guest's /output into host memory after the job's processes are gone: list it with
 * `find`, check the listing against the artifact rules, then read exactly
 * those files through `tar` and check the archive against the listing. Both
 * run as guest root; their output is still parsed as untrusted.
 */
async function captureGuestArtifacts(vm: Unkernel.KernelInstance, limits: EffectiveLimits, guestWait: <T>(work: Promise<T>, ms: number, what: string) => Promise<T>): Promise<CapturedArtifacts> {
  const deadline = performance.now() + limits.finalizationTimeoutMs;
  const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
  const expired = () => performance.now() >= deadline;
  const run = async (script: string, maxBuffer: number, input?: Uint8Array) => {
    try {
      const ms = remaining();
      const ran = await guestWait(vm.exec("sh", ["-c", script], { user: "root", encoding: "buffer", maxBuffer, input, timeout: ms, signal: AbortSignal.timeout(ms) }), ms, "collecting /output");
      if (ran.exitCode !== 0) throw collectionError("ARTIFACT_INVALID", `Reading /output in the guest failed: ${message(new TextDecoder().decode(ran.stderr.subarray(0, 400)))}`);
      return ran.stdout;
    } catch (error) {
      if (error instanceof SandboxError) throw error;
      if (expired()) throw collectionError("COLLECTION_TIMEOUT", "Artifact collection exceeded the finalization deadline");
      if (isBufferOverflow(error)) throw collectionError("ARTIFACT_LIMIT", "Artifact output exceeded its transfer limit");
      throw collectionError("ARTIFACT_INVALID", `Reading /output in the guest failed: ${message(error)}`);
    }
  };
  const listing = parseListing(await run(LIST_SCRIPT, LISTING_MAX_BYTES), limits);
  checkArtifactSet(listing.directories, listing.files, limits);
  let files: { path: string; bytes: Uint8Array }[] = [];
  if (listing.files.length) {
    const total = listing.files.reduce((sum, file) => sum + file.size, 0);
    const names = new TextEncoder().encode(listing.files.map(file => `${file.path}\0`).join(""));
    const archive = await run(TAR_SCRIPT, total + listing.files.length * TAR_FILE_OVERHEAD + TAR_ARCHIVE_OVERHEAD, names);
    files = await extractListedFiles(archive, listing.files);
  }
  if (expired()) throw collectionError("COLLECTION_TIMEOUT", "Artifact collection exceeded the finalization deadline");
  return { directories: listing.directories, files, expired };
}
