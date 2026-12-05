import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { MAX_PATH_DEPTH, validateJobResult, type JobResult } from "./contract.ts";
import { DEFAULT_SANDBOX_POLICY } from "./policy.ts";
import { RESULT_CAPACITY_DEFAULTS } from "./results.ts";

/**
 * Upper bound of the file bytes in one result bundle under any v1 policy: the
 * stdio budget, the artifact budget, and the metadata reserve. A policy cannot
 * raise these, so a bundle can be held in memory.
 */
export const MAX_BUNDLE_BYTES = DEFAULT_SANDBOX_POLICY.maximums.stdioBytes + DEFAULT_SANDBOX_POLICY.fixed.artifactBytes + RESULT_CAPACITY_DEFAULTS.metadataReserveBytes;
const MAX_BUNDLE_ENTRIES = 3 + 1 + DEFAULT_SANDBOX_POLICY.fixed.artifactEntries;

/** The result directory does not hold exactly the bundle its result describes. */
export class BundleError extends Error {
  constructor(message: string) { super(message); this.name = "BundleError"; }
}

interface Expected { bytes?: number; sha256?: string; present: boolean }
interface Entry { path: string; type: "file" | "directory"; data?: Uint8Array }

const order = (a: Entry, b: Entry) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

async function readExact(path: string, expected: Expected, label: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new BundleError(`${label} is not a regular file`);
    if (expected.bytes !== undefined && info.size !== expected.bytes) throw new BundleError(`${label} size does not match the result`);
    if (info.size > maxBytes) throw new BundleError(`${label} exceeds the bundle limit`);
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new BundleError(`${label} changed while it was read`);
    if (expected.sha256 !== undefined && `sha256:${createHash("sha256").update(data).digest("hex")}` !== expected.sha256) throw new BundleError(`${label} digest does not match the result`);
    return data;
  } finally { await handle.close(); }
}

/**
 * Read a finished result directory into an in-memory tar archive (ustar, with
 * pax headers for long names). It contains exactly the directory's files and
 * directories, named relative to it, in byte order of their paths, with fixed
 * owner, mode, and time so equal bundles give equal archives. Anything that is
 * not a regular file or directory, any file the result does not list, and any
 * listed file whose size or SHA-256 differs is refused with a BundleError.
 */
export async function packResultBundle(resultDir: string, result: JobResult): Promise<Uint8Array<ArrayBuffer>> {
  const expected = new Map<string, Expected>([
    ["result.json", { present: false }],
    [result.stdout.file, { bytes: result.stdout.bytes, sha256: result.stdout.sha256, present: false }],
    [result.stderr.file, { bytes: result.stderr.bytes, sha256: result.stderr.sha256, present: false }],
  ]);
  for (const artifact of result.artifacts) expected.set(artifact.file, { bytes: artifact.bytes, sha256: artifact.sha256, present: false });

  const root = await lstat(resultDir);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new BundleError("The result directory is not a directory");
  const entries: Entry[] = [];
  let total = 0;
  const walk = async (relative: string, depth: number): Promise<void> => {
    if (depth > MAX_PATH_DEPTH + 1) throw new BundleError("The result directory is too deep");
    for (const name of await readdir(relative ? join(resultDir, relative) : resultDir)) {
      const path = relative ? `${relative}/${name}` : name;
      if (entries.length >= MAX_BUNDLE_ENTRIES) throw new BundleError("The result directory has too many entries");
      const info = await lstat(join(resultDir, path));
      if (info.isDirectory()) {
        if (path !== "artifacts" && !path.startsWith("artifacts/")) throw new BundleError(`Unexpected directory in the result: ${path}`);
        entries.push({ path, type: "directory" });
        await walk(path, depth + 1);
      } else if (info.isFile()) {
        const want = expected.get(path);
        if (!want) throw new BundleError(`Unexpected file in the result: ${path}`);
        const data = await readExact(join(resultDir, path), want, path, MAX_BUNDLE_BYTES - total);
        want.present = true;
        total += data.byteLength;
        entries.push({ path, type: "file", data });
      } else throw new BundleError(`The result contains an entry that is not a regular file or directory: ${path}`);
    }
  };
  await walk("", 0);

  for (const [path, want] of expected) {
    // A stream file is optional only if the result records it as empty.
    if (!want.present && !((path === result.stdout.file || path === result.stderr.file) && want.bytes === 0)) throw new BundleError(`The result lists a missing file: ${path}`);
  }
  const written = entries.find(entry => entry.path === "result.json")!;
  let onDisk: JobResult;
  try { onDisk = validateJobResult(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(written.data))); }
  catch { throw new BundleError("result.json is not a valid result"); }
  if (onDisk.runId !== result.runId || onDisk.outcome !== result.outcome) throw new BundleError("result.json does not match the returned result");

  return encodeTar(entries.sort(order));
}

async function encodeTar(entries: readonly Entry[]): Promise<Uint8Array<ArrayBuffer>> {
  const { pack } = await import("tar-stream");
  const archive = pack();
  const chunks: Buffer[] = [];
  const finished = new Promise<void>((resolve, reject) => {
    archive.on("data", (chunk: unknown) => { chunks.push(chunk as Buffer); });
    archive.on("end", () => resolve());
    archive.on("error", reject);
  });
  const mtime = new Date(0);
  for (const entry of entries) {
    if (entry.type === "directory") archive.entry({ name: entry.path, type: "directory", mode: 0o755, mtime, uid: 0, gid: 0 });
    else archive.entry({ name: entry.path, type: "file", mode: 0o644, mtime, uid: 0, gid: 0, size: entry.data!.byteLength }, Buffer.from(entry.data!.buffer, entry.data!.byteOffset, entry.data!.byteLength));
  }
  archive.finalize();
  await finished;
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
