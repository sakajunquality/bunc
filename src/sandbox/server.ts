import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { SandboxError, validateJobResult, validateRequest, type JobRequest, type JobResult } from "./contract.ts";
import { BundleError, packResultBundle } from "./bundle.ts";
import { SandboxInfrastructureError, type Runner } from "./sdk.ts";

/**
 * Experimental HTTP front for one sandbox runner (see docs/SANDBOX_SERVER.md).
 * It authenticates nobody: whoever can reach it can run jobs, so put it behind
 * an authenticating proxy such as Cloud Run IAM. One job runs at a time.
 */

/** Request body cap of the v1 HTTP contract. */
export const SERVER_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
/** Default time allowed for receiving the whole request body. */
export const SERVER_BODY_TIMEOUT_MS = 30_000;

export interface SandboxServerLogRecord {
  severity: "INFO" | "WARNING" | "ERROR";
  message: string;
  [key: string]: unknown;
}

export interface SandboxServerOptions {
  /**
   * Returns the runner for one job. It is called once per job with a fresh,
   * not yet created, absolute results root below `resultsRoot`; the server
   * removes that directory after the job, whatever happened.
   */
  runner: (jobResultsRoot: string) => Runner;
  /** Dedicated absolute directory for per-job results roots. Created (0700) if missing. */
  resultsRoot: string;
  /** TCP port. Default 8080; 0 picks a free port. */
  port?: number;
  /** Listen address. Default 127.0.0.1. */
  hostname?: string;
  /**
   * Time allowed for receiving the whole request body, from the start of the
   * read. Default 30 s. A slower or stalled upload gets 408 and frees the server.
   */
  bodyTimeoutMs?: number;
  /** Receives one record per request to /run and lifecycle events. Default: one JSON line on stdout. */
  log?: (record: SandboxServerLogRecord) => void;
}

export interface SandboxServer {
  readonly url: URL;
  readonly port: number;
  /**
   * Stop accepting requests, cancel a body read or a running job (that job's
   * client still gets the cancelled bundle), and close.
   */
  stop(): Promise<void>;
}

type ErrorCode = "INVALID_REQUEST" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE" | "BUSY" | "NOT_FOUND" | "METHOD_NOT_ALLOWED" | "REQUEST_TIMEOUT" | "SHUTTING_DOWN" | "UNHEALTHY" | SandboxInfrastructureError["code"] | "INTERNAL";

/** Fixed texts: error bodies never carry host paths, causes, or stack traces. */
const infrastructureMessages: Record<SandboxInfrastructureError["code"] | "INTERNAL", string> = {
  SPAWN_FAILED: "The sandbox runner could not start the job",
  INVALID_RESULT: "The sandbox runner did not produce a valid result bundle",
  SUPERVISOR_INTERRUPTED: "The sandbox job was interrupted before it produced a result",
  INTERNAL: "The server could not run the job",
};

function errorResponse(status: number, error: ErrorCode, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error, message }, { status, headers });
}

/** `application/json`, optionally with a UTF-8 charset parameter. */
function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  const [type, ...parameters] = value.split(";").map(part => part.trim().toLowerCase());
  if (type !== "application/json") return false;
  return parameters.every(parameter => parameter === "" || /^charset="?utf-8"?$/.test(parameter));
}

const defaultLog = (record: SandboxServerLogRecord) => { process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...record }) + "\n"); };
const elapsed = (since: number) => Math.round(performance.now() - since);

type BodyRead = { body: Uint8Array } | { status: 400 | 413 } | { aborted: true };

/**
 * Read at most `length` bytes, which must also be exactly what arrives. When
 * `signal` aborts (deadline, shutdown, or disconnect) the read is abandoned at
 * once and the stream cancelled without waiting for it.
 */
async function readBody(request: Request, length: number, signal: AbortSignal): Promise<BodyRead> {
  if (!request.body) return { body: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const { promise: aborted, resolve: abort } = Promise.withResolvers<"aborted">();
  const onAbort = () => abort("aborted");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    while (true) {
      const item = await Promise.race([reader.read(), aborted]);
      if (item === "aborted") { reader.cancel().catch(() => {}); return { aborted: true }; }
      if (item.done) break;
      total += item.value.byteLength;
      if (total > length || total > SERVER_MAX_REQUEST_BYTES) { reader.cancel().catch(() => {}); return { status: 413 }; }
      chunks.push(item.value);
    }
  } finally { signal.removeEventListener("abort", onAbort); }
  reader.releaseLock();
  if (total !== length) return { status: 400 };
  return { body: Buffer.concat(chunks, total) };
}

/** Error class names a log line may carry: never a message, which can hold job data. */
function errorClass(error: unknown): string {
  if (error instanceof SandboxInfrastructureError) return "SandboxInfrastructureError";
  if (error instanceof BundleError) return "BundleError";
  if (error instanceof SandboxError) return "SandboxError";
  if (error instanceof TypeError) return "TypeError";
  return error instanceof Error ? "Error" : "non-Error";
}

/** A Node.js system error code such as EACCES, or undefined. */
function errnoCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? code : undefined;
}

/** Start an HTTP server implementing the v1 runner contract (docs/SANDBOX_SERVER.md). */
export async function createSandboxServer(options: SandboxServerOptions): Promise<SandboxServer> {
  if (typeof options.runner !== "function") throw new TypeError("runner must be a function");
  if (typeof options.resultsRoot !== "string" || !isAbsolute(options.resultsRoot) || options.resultsRoot.includes("\0")) throw new TypeError("resultsRoot must be an absolute path");
  const port = options.port ?? 8080;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new TypeError("port must be an integer from 0 to 65535");
  const bodyTimeoutMs = options.bodyTimeoutMs ?? SERVER_BODY_TIMEOUT_MS;
  if (!Number.isSafeInteger(bodyTimeoutMs) || bodyTimeoutMs <= 0) throw new TypeError("bodyTimeoutMs must be a positive safe integer");
  const hostname = options.hostname ?? "127.0.0.1";
  if (typeof hostname !== "string" || !hostname) throw new TypeError("hostname must be a non-empty string");
  const resultsRoot = resolve(options.resultsRoot);
  const log = options.log ?? defaultLog;
  await mkdir(resultsRoot, { recursive: true, mode: 0o700 });

  let current: { controller: AbortController; done: Promise<unknown> } | undefined;
  let stopping = false;
  // Set when a job's results could not be removed; then the server takes no more work.
  let unhealthy = false;

  async function runJob(request: Request, started: number): Promise<Response> {
    const contentLength = request.headers.get("content-length");
    // A length is required up front, so the cap applies before any body byte is read.
    if (request.headers.has("transfer-encoding") || contentLength === null || !/^[0-9]{1,16}$/.test(contentLength)) {
      log({ severity: "WARNING", message: "sandbox job refused", status: 411, error: "PAYLOAD_TOO_LARGE" });
      return errorResponse(411, "PAYLOAD_TOO_LARGE", "A Content-Length request body is required", { connection: "close" });
    }
    const length = Number(contentLength);
    if (length > SERVER_MAX_REQUEST_BYTES) {
      log({ severity: "WARNING", message: "sandbox job refused", status: 413, error: "PAYLOAD_TOO_LARGE", requestBytes: length });
      return errorResponse(413, "PAYLOAD_TOO_LARGE", `The request body exceeds ${SERVER_MAX_REQUEST_BYTES} bytes`, { connection: "close" });
    }
    if (current) {
      log({ severity: "WARNING", message: "sandbox job refused", status: 429, error: "BUSY" });
      return errorResponse(429, "BUSY", "A job is already running in this server", { "retry-after": "1" });
    }
    const controller = new AbortController();
    let finish!: () => void;
    current = { controller, done: new Promise<void>(resolve => { finish = resolve; }) };
    const disconnected = () => controller.abort(new Error("The client disconnected"));
    request.signal.addEventListener("abort", disconnected, { once: true });
    const jobRoot = resolve(resultsRoot, `job-${randomUUID()}`);
    const timings: Record<string, number> = {};
    let phase = performance.now();
    const record: Record<string, unknown> = { requestBytes: length, timings };
    try {
      const deadline = AbortSignal.timeout(bodyTimeoutMs);
      const read = await readBody(request, length, AbortSignal.any([controller.signal, deadline]));
      timings.readMs = elapsed(phase);
      if ("aborted" in read) {
        if (request.signal.aborted) throw new Error("The client disconnected");
        const status = controller.signal.aborted ? 503 : 408;
        const code = status === 503 ? "SHUTTING_DOWN" : "REQUEST_TIMEOUT";
        log({ severity: "WARNING", message: "sandbox job refused", status, error: code, ...record });
        return errorResponse(status, code, status === 503 ? "The server is stopping" : `The request body did not arrive within ${bodyTimeoutMs} ms`, { connection: "close" });
      }
      if ("status" in read) {
        log({ severity: "WARNING", message: "sandbox job refused", status: read.status, error: read.status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST", ...record });
        return read.status === 413 ? errorResponse(413, "PAYLOAD_TOO_LARGE", `The request body exceeds ${SERVER_MAX_REQUEST_BYTES} bytes`, { connection: "close" }) : errorResponse(400, "INVALID_REQUEST", "The request body does not match its Content-Length", { connection: "close" });
      }
      let job: JobRequest;
      try {
        let parsed: unknown;
        try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.body)); }
        catch { throw new SandboxError("INVALID_REQUEST", "The request body is not UTF-8 JSON"); }
        job = validateRequest(parsed);
      } catch (error) {
        if (!(error instanceof SandboxError)) throw error;
        log({ severity: "WARNING", message: "sandbox job refused", status: 400, error: "INVALID_REQUEST", ...record });
        return errorResponse(400, "INVALID_REQUEST", error.message);
      }

      phase = performance.now();
      const result = await options.runner(jobRoot).run(job, { signal: controller.signal });
      timings.runMs = elapsed(phase);
      Object.assign(record, summarize(result));
      if (request.signal.aborted) {
        log({ severity: "WARNING", message: "sandbox job discarded: client disconnected", status: 499, ...record, timings: { ...timings, totalMs: elapsed(started) } });
        return errorResponse(503, "SUPERVISOR_INTERRUPTED", infrastructureMessages.SUPERVISOR_INTERRUPTED);
      }
      if (resolve(dirname(result.resultDirectory)) !== jobRoot) throw new SandboxInfrastructureError("INVALID_RESULT", "The runner wrote its result outside the job's results root");
      phase = performance.now();
      const bundle = await packResultBundle(result.resultDirectory, result);
      timings.packMs = elapsed(phase);
      record.bundleBytes = bundle.byteLength;
      log({ severity: "INFO", message: "sandbox job", status: 200, ...record, timings: { ...timings, totalMs: elapsed(started) } });
      return new Response(bundle, { status: 200, headers: { "content-type": "application/x-tar", "x-bunc-outcome": result.outcome } });
    } catch (error) {
      if (request.signal.aborted) {
        log({ severity: "WARNING", message: "sandbox job discarded: client disconnected", status: 499, ...record, timings: { ...timings, totalMs: elapsed(started) } });
        return errorResponse(503, "SUPERVISOR_INTERRUPTED", infrastructureMessages.SUPERVISOR_INTERRUPTED);
      }
      const code = error instanceof SandboxInfrastructureError ? error.code : error instanceof BundleError ? "INVALID_RESULT" : "INTERNAL";
      const status = code === "SPAWN_FAILED" || code === "SUPERVISOR_INTERRUPTED" ? 503 : 500;
      // Only the code and class: an error message can carry job data (code, names, URLs).
      log({ severity: "ERROR", message: "sandbox job failed", status, error: code, errorClass: errorClass(error), ...record, timings: { ...timings, totalMs: elapsed(started) } });
      return errorResponse(status, code, infrastructureMessages[code]);
    } finally {
      request.signal.removeEventListener("abort", disconnected);
      await rm(jobRoot, { recursive: true, force: true }).catch(error => {
        unhealthy = true;
        log({ severity: "ERROR", message: "sandbox job results not removed; the server is now unhealthy", errorClass: errorClass(error), errno: errnoCode(error) ?? null });
      });
      current = undefined;
      finish();
    }
  }

  const server = Bun.serve({
    port,
    hostname,
    // Jobs take seconds with no bytes on the wire; the platform in front bounds request time.
    idleTimeout: 0,
    // The handler enforces the cap (from Content-Length before reading, and while
    // reading). Bun's own limit is set out of the way because its 413 has no body;
    // an unread body is not buffered (checked with 500 MB: RSS stayed ~31 MB).
    maxRequestBodySize: 2 ** 40,
    async fetch(request) {
      const started = performance.now();
      const path = new URL(request.url).pathname;
      if (path === "/healthz") {
        if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET", { allow: "GET" });
        return new Response(unhealthy ? "unhealthy" : "ok", { status: unhealthy ? 503 : 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      if (path !== "/run") return errorResponse(404, "NOT_FOUND", "Not found");
      if (request.method !== "POST") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use POST", { allow: "POST" });
      if (unhealthy) {
        log({ severity: "WARNING", message: "sandbox job refused", status: 503, error: "UNHEALTHY" });
        return errorResponse(503, "UNHEALTHY", "The server could not remove an earlier job's results and takes no more jobs");
      }
      if (stopping) {
        log({ severity: "WARNING", message: "sandbox job refused", status: 503, error: "SHUTTING_DOWN" });
        return errorResponse(503, "SHUTTING_DOWN", "The server is stopping", { connection: "close" });
      }
      if (!isJsonContentType(request.headers.get("content-type"))) {
        log({ severity: "WARNING", message: "sandbox job refused", status: 415, error: "UNSUPPORTED_MEDIA_TYPE" });
        return errorResponse(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
      }
      return runJob(request, started);
    },
    error() {
      return errorResponse(500, "INTERNAL", infrastructureMessages.INTERNAL);
    },
  });
  const listening = server.hostname ?? hostname;
  const url = new URL(`http://${listening.includes(":") ? `[${listening}]` : listening}:${server.port}/`);
  log({ severity: "INFO", message: "sandbox server listening", url: url.href, bun: Bun.version });

  return Object.freeze({
    url,
    port: server.port!,
    async stop() {
      if (stopping) return;
      stopping = true;
      const job = current;
      job?.controller.abort(new Error("The server is stopping"));
      await job?.done;
      await server.stop();
      log({ severity: "INFO", message: "sandbox server stopped" });
    },
  });
}

/**
 * What a job log line may say about a result: only enums and numbers of a
 * result that passes validateJobResult (no run ID, signal name, limit names,
 * or other free text). A result that does not validate contributes nothing.
 */
function summarize(returned: JobResult): Record<string, unknown> {
  let result: JobResult;
  try {
    const { resultDirectory: _, ...rest } = returned as JobResult & { resultDirectory?: unknown };
    result = validateJobResult(rest);
  } catch { return { resultValid: false }; }
  const counts = (map: Partial<Record<string, number>>) => Object.values(map).reduce<number>((total, count) => total + (count ?? 0), 0);
  return {
    outcome: result.outcome, phase: result.phase, reason: result.reason?.code ?? null,
    exitCode: result.exitCode, cleanup: result.cleanup, limitsHitCount: result.limitsHit.length,
    artifacts: result.artifacts.length, stdoutBytes: result.stdout.bytes, stderrBytes: result.stderr.bytes,
    metrics: { prepareMs: result.metrics.prepareMs, executeMs: result.metrics.executeMs, finalizeMs: result.metrics.finalizeMs, cpuUsageUsec: result.metrics.cpuUsageUsec, memoryPeakBytes: result.metrics.memoryPeakBytes },
    ...(result.network ? { network: { requests: result.network.requests, responses: result.network.responses, requestBytes: result.network.requestBytes, responseBytes: result.network.responseBytes, denied: counts(result.network.denied), failed: counts(result.network.failed) } } : {}),
  };
}
