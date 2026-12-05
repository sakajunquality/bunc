import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { NETWORK_UNSUPPORTED, readRequest, SandboxError, validateRelativePath, validateRequest, type Artifact, type JobRequest, type JobResult } from "./contract.ts";
import { DEFAULT_SANDBOX_POLICY, resolveLimits, validatePolicy, type EffectiveLimits, type SandboxPolicy } from "./policy.ts";
import { writeExclusive } from "./files.ts";
import { readOperatorJSON } from "./operator.ts";

// Pieces shared by the in-process backends (wasm, unkernel). The Linux
// backend has its own supervisor and does not use this module.

const OUTPUT_BLOCK_BYTES = 64 * 1024;

export function digestJSON(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }
export const sha256 = (data: Uint8Array): string => `sha256:${createHash("sha256").update(data).digest("hex")}`;

/** Well-formed and cut on a code-point boundary, so results always validate. */
export function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  let end = Math.min(text.length, 2000);
  if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  return text.slice(0, end).toWellFormed();
}

/** Bounded combined stdout/stderr retention with the Linux backend's truncation flags. */
export class BoundedOutput {
  // Retained bytes are packed into fixed-size blocks, so host memory scales
  // with the byte budget rather than with the number of writes.
  private readonly blocks: [Buffer[], Buffer[]] = [[], []];
  private readonly filled = [0, 0];
  readonly bytes = [0, 0];
  readonly truncated = [false, false];
  exceeded = false;
  private retained = 0;
  constructor(private readonly limit: number, private readonly onLimit: () => void) {}
  get remaining(): number { return this.limit - this.retained; }
  /** Record an overflow whose bytes were never materialized on the host. */
  overflow(index: 0 | 1): void {
    this.truncated[index] = true;
    if (!this.exceeded) { this.exceeded = true; this.onLimit(); }
  }
  /** Retain the prefix of `bytes` that fits; `total` is the full size the guest produced. */
  writeBytes(index: 0 | 1, bytes: Uint8Array, total = bytes.byteLength): void {
    if (this.exceeded) { this.truncated[index] = true; return; }
    const keep = Math.min(this.remaining, bytes.byteLength, total);
    if (keep > 0) { this.append(index, bytes.subarray(0, keep)); this.bytes[index]! += keep; this.retained += keep; }
    if (keep < total) this.overflow(index);
  }
  /** Retained bytes per stream, as views over the packed blocks. */
  get chunks(): [Buffer[], Buffer[]] {
    const view = (index: 0 | 1) => this.blocks[index].map((block, position, all) => position === all.length - 1 ? block.subarray(0, this.filled[index]) : block);
    return [view(0), view(1)];
  }
  private append(index: 0 | 1, bytes: Uint8Array): void {
    const blocks = this.blocks[index];
    let offset = 0;
    while (offset < bytes.byteLength) {
      if (!blocks.length || this.filled[index] === blocks[blocks.length - 1]!.byteLength) {
        blocks.push(Buffer.allocUnsafe(Math.min(OUTPUT_BLOCK_BYTES, this.limit))); this.filled[index] = 0;
      }
      const block = blocks[blocks.length - 1]!;
      const count = Math.min(block.byteLength - this.filled[index]!, bytes.byteLength - offset);
      block.set(bytes.subarray(offset, offset + count), this.filled[index]);
      this.filled[index]! += count; offset += count;
    }
  }
  write(index: 0 | 1, text: string): void { this.writeBytes(index, Buffer.from(text.toWellFormed(), "utf8")); }
}

export interface AdmittedJob {
  policy: SandboxPolicy;
  request: JobRequest;
  limits: EffectiveLimits;
  /** Absolute `performance.now()` time by which setup must finish. */
  setupDeadline: number;
  /** Race `work` against the setup deadline (`SETUP_TIMEOUT`). */
  beforeSetupDeadline<T>(work: Promise<T>): Promise<T>;
  setupExpired(): SandboxError;
}

/**
 * Read the operator policy and the request, then resolve limits. Setup is
 * timed from admission (`started`). Until the operator policy is known, the
 * v1 maximum bounds it: a policy may only lower that value.
 */
export async function admitJob(options: { request: string | JobRequest; policy?: string }, result: JobResult, started: number, backend: { network: boolean }): Promise<AdmittedJob> {
  const setupExpired = () => new SandboxError("SETUP_TIMEOUT", "Sandbox setup exceeded its deadline");
  let setupDeadline = started + DEFAULT_SANDBOX_POLICY.fixed.setupTimeoutMs;
  const beforeSetupDeadline = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(setupExpired()), Math.max(0, setupDeadline - performance.now())); })]);
    } finally { clearTimeout(timer); }
  };
  const policy: SandboxPolicy = options.policy ? validatePolicy(await beforeSetupDeadline(readOperatorJSON(options.policy))) : DEFAULT_SANDBOX_POLICY;
  setupDeadline = Math.min(setupDeadline, started + policy.fixed.setupTimeoutMs);
  if (performance.now() >= setupDeadline) throw setupExpired();
  const request = typeof options.request === "string" ? await beforeSetupDeadline(readRequest(options.request, policy.fixed.requestBytes)) : validateRequest(options.request);
  if (typeof options.request !== "string" && Buffer.byteLength(JSON.stringify(request)) > policy.fixed.requestBytes) throw new SandboxError("POLICY_DENIED", "Encoded request exceeds the operator policy");
  if (request.network && !backend.network) throw new SandboxError("INVALID_REQUEST", NETWORK_UNSUPPORTED);
  const limits = resolveLimits(request, policy); result.effectiveLimits = limits; result.policyDigest = digestJSON(policy);
  setupDeadline = Math.min(setupDeadline, started + limits.setupTimeoutMs);
  if (performance.now() >= setupDeadline) throw setupExpired();
  return { policy, request, limits, setupDeadline, beforeSetupDeadline, setupExpired };
}

/**
 * Write the retained stdout/stderr bytes. On failure, record
 * `CLEANUP_INCOMPLETE` and describe what the file actually holds, as the
 * Linux supervisor does, never the bytes that were meant to be written.
 */
export async function writeStreamFiles(resultDir: string, result: JobResult, output: BoundedOutput): Promise<void> {
  for (const [index, stream] of [result.stdout, result.stderr].entries()) {
    const bytes = Buffer.concat(output.chunks[index as 0 | 1]);
    try {
      await writeExclusive(join(resultDir, stream.file), bytes, 0o600);
      stream.bytes = bytes.length; stream.truncated = output.truncated[index]!; stream.sha256 = sha256(bytes);
    } catch (error) {
      result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Output stream ${stream.file}: ${message(error)}` });
      stream.truncated = true;
      try {
        const handle = await open(join(resultDir, stream.file), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { const retained = await handle.readFile(); stream.bytes = retained.length; stream.sha256 = sha256(retained); }
        finally { await handle.close(); }
      } catch (inspectionError) {
        if ((inspectionError as NodeJS.ErrnoException).code !== "ENOENT") result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Stream metadata: ${message(inspectionError)}` });
      }
    }
  }
}

export function collectionError(code: "ARTIFACT_INVALID" | "ARTIFACT_LIMIT" | "COLLECTION_TIMEOUT", text: string): SandboxError {
  return new SandboxError(code, text);
}

/**
 * Check an `/output` tree, given as relative directory paths and file sizes,
 * against the artifact limits and path rules before anything is written.
 * Throws `ARTIFACT_LIMIT` or `ARTIFACT_INVALID`; no partial list is accepted.
 */
export function checkArtifactSet(directories: readonly string[], files: readonly { path: string; size: number }[], limits: EffectiveLimits): void {
  if (directories.length + files.length > limits.artifactEntries) throw collectionError("ARTIFACT_LIMIT", "Artifact entry limit exceeded");
  if (directories.length > limits.artifactDirectories) throw collectionError("ARTIFACT_LIMIT", "Artifact directory limit exceeded");
  if (files.length > limits.artifactFiles) throw collectionError("ARTIFACT_LIMIT", "Artifact file limit exceeded");
  // Names that differ only in case collide on case-insensitive volumes (the
  // macOS default); refuse the set before any host write.
  const folded = new Set<string>();
  for (const name of [...directories, ...files.map(file => file.path)]) {
    const key = name.normalize("NFC").toLowerCase();
    if (folded.has(key)) throw collectionError("ARTIFACT_INVALID", `Artifact paths collide when compared case-insensitively: ${name}`);
    folded.add(key);
  }
  for (const directory of directories) {
    try { validateRelativePath(directory, "artifact path", { depth: limits.pathDepth, bytes: limits.pathBytes }); }
    catch { throw collectionError("ARTIFACT_INVALID", `Invalid artifact path: ${directory}`); }
  }
  let total = 0;
  for (const file of files) {
    try { validateRelativePath(file.path, "artifact path", { depth: limits.pathDepth, bytes: limits.pathBytes }); }
    catch { throw collectionError("ARTIFACT_INVALID", `Invalid artifact path: ${file.path}`); }
    total += file.size;
    if (total > limits.artifactBytes) throw collectionError("ARTIFACT_LIMIT", `Artifact byte limit exceeded at ${file.path}`);
  }
}

const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Validate and write a complete artifact set below `resultDir/artifacts`.
 * Directories and files are written in sorted order; on any failure the
 * whole `artifacts` directory is removed.
 */
export async function writeArtifactSet(directoryPaths: readonly string[], fileEntries: readonly { path: string; bytes: Uint8Array }[], resultDir: string, limits: EffectiveLimits, expired: () => boolean): Promise<Artifact[]> {
  const checkDeadline = () => { if (expired()) throw collectionError("COLLECTION_TIMEOUT", "Artifact collection exceeded the finalization deadline"); };
  const directories = [...directoryPaths].sort();
  const files = [...fileEntries].sort((a, b) => byPath(a.path, b.path));
  checkArtifactSet(directories, files.map(file => ({ path: file.path, size: file.bytes.byteLength })), limits);
  const artifactsRoot = join(resultDir, "artifacts");
  await mkdir(artifactsRoot, { mode: 0o700 });
  try {
    for (const directory of directories) { checkDeadline(); await mkdir(join(artifactsRoot, directory), { mode: 0o700 }); }
    const artifacts: Artifact[] = [];
    for (const file of files) {
      checkDeadline();
      await writeExclusive(join(artifactsRoot, file.path), file.bytes, 0o600);
      artifacts.push({ path: file.path, file: `artifacts/${file.path}`, bytes: file.bytes.byteLength, sha256: sha256(file.bytes) });
    }
    for (const directory of [...directories.reverse(), ""]) {
      checkDeadline();
      const handle = await open(join(artifactsRoot, directory), "r");
      try { await handle.sync(); } finally { await handle.close(); }
    }
    checkDeadline();
    return artifacts;
  } catch (error) {
    await rm(artifactsRoot, { recursive: true, force: true });
    throw error;
  }
}
