import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extract } from "tar-stream";
import { sandboxCli } from "../src/sandbox/cli.ts";
import { validateJobResult, type JobRequest, type JobResult } from "../src/sandbox/contract.ts";
import { createUnkernelRunner, createWasmRunner, SandboxInfrastructureError, type Runner } from "../src/sandbox/sdk.ts";
import { createSandboxServer, SERVER_MAX_REQUEST_BYTES, type SandboxServer, type SandboxServerLogRecord } from "../src/sandbox/server.ts";

const temporary: string[] = [];
const servers: SandboxServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});
async function directory() { const path = await mkdtemp(join(tmpdir(), "bunc-server-")); temporary.push(path); return path; }

async function start(runner?: (root: string) => Runner, extra: { bodyTimeoutMs?: number } = {}) {
  const resultsRoot = join(await directory(), "results");
  const logs: SandboxServerLogRecord[] = [];
  const server = await createSandboxServer({ runner: runner ?? (root => createWasmRunner({ resultsRoot: root })), resultsRoot, port: 0, log: record => logs.push(record), ...extra });
  servers.push(server);
  return { server, resultsRoot, logs, url: (path: string) => new URL(path, server.url) };
}

const post = (url: URL, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" || body instanceof Uint8Array ? body as string | Uint8Array<ArrayBuffer> : JSON.stringify(body) });

interface TarEntry { name: string; type: string; size: number; mode: number; data: Buffer }
async function untar(bytes: Uint8Array): Promise<TarEntry[]> {
  const parser = extract();
  const entries: TarEntry[] = [];
  const done = new Promise<void>((resolve, reject) => {
    parser.on("entry", (header, stream, next) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: unknown) => { chunks.push(chunk as Buffer); });
      stream.on("end", () => { entries.push({ name: header.name, type: header.type ?? "file", size: header.size ?? 0, mode: header.mode ?? 0, data: Buffer.concat(chunks) }); next(); });
      stream.on("error", reject);
    });
    parser.on("finish", resolve);
    parser.on("error", reject);
  });
  parser.end(Buffer.from(bytes));
  await done;
  return entries;
}

/** The archive holds exactly the bundle result.json describes. */
function expectBundleMatchesResult(entries: TarEntry[]): JobResult {
  for (const entry of entries) {
    expect(["file", "directory"]).toContain(entry.type);
    expect(entry.name.startsWith("/") || entry.name.split("/").includes("..")).toBe(false);
  }
  const names = entries.map(entry => entry.name.replace(/\/$/, ""));
  expect(names).toEqual([...names].sort());
  const result = validateJobResult(JSON.parse(entries.find(entry => entry.name === "result.json")!.data.toString("utf8")));
  const files = entries.filter(entry => entry.type === "file");
  const expected = new Map<string, number>([[result.stdout.file, result.stdout.bytes], [result.stderr.file, result.stderr.bytes], ...result.artifacts.map(artifact => [artifact.file, artifact.bytes] as const)]);
  expect(files.map(entry => entry.name).filter(name => name !== "result.json").sort()).toEqual([...expected.keys()].sort());
  for (const file of files) if (file.name !== "result.json") {
    expect(file.size).toBe(expected.get(file.name)!);
    expect(file.data.byteLength).toBe(file.size);
  }
  for (const directory of entries.filter(entry => entry.type === "directory")) expect(directory.name.replace(/\/$/, "").startsWith("artifacts")).toBe(true);
  return result;
}

/** A runner whose jobs wait until released, observing cancellation. */
function blockingRunner() {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const signals: AbortSignal[] = [];
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const factory = (root: string): Runner => ({
    async run(request: JobRequest, options = {}) {
      signals.push(options.signal!);
      started();
      await Promise.race([released, new Promise(resolve => options.signal!.addEventListener("abort", resolve, { once: true }))]);
      return createWasmRunner({ resultsRoot: root }).run(request, options);
    },
  });
  return { factory, release, signals, running };
}

async function rawRequest(port: number, text: string): Promise<string> {
  let received = "";
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    data(_socket, data) { received += Buffer.from(data).toString("latin1"); if (/\r\n\r\n/.test(received) && /content-length: (\d+)/i.test(received)) { const length = Number(/content-length: (\d+)/i.exec(received)![1]); if (received.length - received.indexOf("\r\n\r\n") - 4 >= length) resolve(received); } },
    close() { resolve(received); },
  } });
  socket.write(text);
  const timer = setTimeout(() => resolve(received), 5_000);
  const answer = await promise;
  clearTimeout(timer); socket.end();
  return answer;
}

test("serves health checks and refuses other paths and methods", async () => {
  const { url } = await start();
  const health = await fetch(url("/healthz"));
  expect(health.status).toBe(200);
  expect(health.headers.get("content-type")).toStartWith("text/plain");
  expect(await health.text()).toBe("ok");
  expect((await fetch(url("/nope"))).status).toBe(404);
  const getRun = await fetch(url("/run"));
  expect(getRun.status).toBe(405);
  expect(await getRun.json()).toMatchObject({ error: "METHOD_NOT_ALLOWED" });
  expect((await fetch(url("/healthz"), { method: "POST" })).status).toBe(405);
});

test("returns a job's bundle as a tar archive that matches result.json, then deletes it", async () => {
  const { url, resultsRoot, logs } = await start();
  const secret = "marker-in-code-7f3a";
  const response = await post(url("/run"), {
    schemaVersion: 1,
    code: `// ${secret}\nconsole.log("out-marker-91c2"); await Bun.write("/output/sub/dir/x.bin", "abcd"); await Bun.write("/output/top.txt", "t");`,
    inputs: [{ path: "in.txt", encoding: "utf8", data: "input-marker" }],
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/x-tar");
  expect(response.headers.get("x-bunc-outcome")).toBe("succeeded");
  const entries = await untar(new Uint8Array(await response.arrayBuffer()));
  expect(entries.map(entry => [entry.name.replace(/\/$/, ""), entry.type])).toEqual([
    ["artifacts", "directory"], ["artifacts/sub", "directory"], ["artifacts/sub/dir", "directory"], ["artifacts/sub/dir/x.bin", "file"],
    ["artifacts/top.txt", "file"], ["result.json", "file"], ["stderr.bin", "file"], ["stdout.bin", "file"],
  ]);
  const result = expectBundleMatchesResult(entries);
  expect(result.outcome).toBe("succeeded");
  expect(entries.find(entry => entry.name === "stdout.bin")!.data.toString()).toBe("out-marker-91c2\n");
  expect(entries.find(entry => entry.name === "artifacts/sub/dir/x.bin")!.data.toString()).toBe("abcd");
  expect(entries.find(entry => entry.name === "result.json")!.mode).toBe(0o644);
  expect(await readdir(resultsRoot)).toEqual([]);
  const jobLogs = logs.filter(record => record.message === "sandbox job");
  expect(jobLogs).toHaveLength(1);
  expect(jobLogs[0]).toMatchObject({ severity: "INFO", status: 200, outcome: "succeeded", reason: null, artifacts: 2, bundleBytes: expect.any(Number) });
  for (const field of ["runId", "signal", "limitsHit"]) expect(jobLogs[0]).not.toHaveProperty(field);
  expect((jobLogs[0]!.timings as Record<string, number>).totalMs).toBeGreaterThanOrEqual(0);
  const logText = JSON.stringify(logs);
  for (const marker of [secret, "out-marker-91c2", "input-marker", "abcd"]) expect(logText).not.toContain(marker);
});

test("equal jobs give byte-identical archives apart from result metadata", async () => {
  const { url } = await start();
  const once = async () => untar(new Uint8Array(await (await post(url("/run"), { schemaVersion: 1, code: "await Bun.write('/output/a.txt', 'x')" })).arrayBuffer()));
  const [first, second] = [await once(), await once()];
  const strip = (entries: TarEntry[]) => entries.filter(entry => entry.name !== "result.json").map(entry => ({ ...entry, data: entry.data.toString("hex") }));
  expect(strip(first)).toEqual(strip(second));
});

test("uses pax headers for long artifact paths", async () => {
  const { url } = await start();
  const path = Array.from({ length: 6 }, (_, index) => `${index}${"d".repeat(30)}`).join("/") + "/file.txt";
  const response = await post(url("/run"), { schemaVersion: 1, code: `await Bun.write(${JSON.stringify(`/output/${path}`)}, "deep")` });
  const entries = await untar(new Uint8Array(await response.arrayBuffer()));
  expect(expectBundleMatchesResult(entries).artifacts.map(artifact => artifact.path)).toEqual([path]);
  expect(entries.find(entry => entry.name === `artifacts/${path}`)!.data.toString()).toBe("deep");
});

test("a job bunc rejects is still 200 with its bundle", async () => {
  const { url, resultsRoot } = await start();
  const response = await post(url("/run"), { schemaVersion: 1, code: "1", limits: { timeoutMs: 10_000_000 } });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-bunc-outcome")).toBe("rejected");
  const result = expectBundleMatchesResult(await untar(new Uint8Array(await response.arrayBuffer())));
  expect(result).toMatchObject({ outcome: "rejected", reason: { code: "POLICY_DENIED" } });
  const failed = await post(url("/run"), { schemaVersion: 1, code: "throw new Error('boom')" });
  expect(failed.headers.get("x-bunc-outcome")).toBe("failed");
  expect(expectBundleMatchesResult(await untar(new Uint8Array(await failed.arrayBuffer())))).toMatchObject({ outcome: "failed" });
  expect(await readdir(resultsRoot)).toEqual([]);
});

test("refuses bodies that are not a valid JobRequest with 400", async () => {
  const { url } = await start(() => { throw new Error("runner must not be created"); });
  for (const body of ["not json", "[]", JSON.stringify({ schemaVersion: 2, code: "" }), JSON.stringify({ schemaVersion: 1, code: "", extra: 1 }), new Uint8Array([0x7b, 0xff, 0x7d]), ""]) {
    const response = await post(url("/run"), body);
    expect(response.status).toBe(400);
    const answer = await response.json() as { error: string; message: string };
    expect(answer.error).toBe("INVALID_REQUEST");
    expect(typeof answer.message).toBe("string");
  }
  expect(await (await post(url("/run"), { schemaVersion: 1, code: "", inputs: [{ path: "../x", encoding: "utf8", data: "" }] })).json()).toMatchObject({ error: "INVALID_REQUEST", message: expect.stringContaining("inputs[0].path") });
});

test("requires an application/json content type", async () => {
  const { url } = await start();
  for (const type of ["text/plain", "application/json-patch+json", "application/json; charset=latin1"]) {
    const response = await fetch(url("/run"), { method: "POST", headers: { "content-type": type }, body: "{}" });
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ error: "UNSUPPORTED_MEDIA_TYPE" });
  }
  const missing = await fetch(url("/run"), { method: "POST", body: new Uint8Array([0x7b, 0x7d]) });
  expect(missing.status).toBe(415);
  const accepted = await post(url("/run"), { schemaVersion: 1, code: "1" }, { "content-type": "Application/JSON; charset=UTF-8" });
  expect(accepted.status).toBe(200);
});

test("requires a Content-Length and enforces the 8 MiB cap before and while reading", async () => {
  const { server, url, logs } = await start(() => { throw new Error("runner must not be created"); });
  const chunked = await fetch(url("/run"), { method: "POST", headers: { "content-type": "application/json" }, body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } }) });
  expect(chunked.status).toBe(411);
  expect(await chunked.json()).toMatchObject({ error: "PAYLOAD_TOO_LARGE" });

  // Declared too large: refused from the header, without waiting for a body.
  const declared = await rawRequest(server.port, `POST /run HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${SERVER_MAX_REQUEST_BYTES + 1}\r\n\r\n`);
  expect(declared).toStartWith("HTTP/1.1 413");
  expect(declared).toContain(`"error":"PAYLOAD_TOO_LARGE"`);
  // The body was not read, so the connection is not kept for another request.
  expect(declared.toLowerCase()).toContain("connection: close");
  const huge = await rawRequest(server.port, `POST /run HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1099511627776\r\n\r\n`);
  expect(huge).toStartWith("HTTP/1.1 413");
  expect(huge).toContain(`"error":"PAYLOAD_TOO_LARGE"`);

  const overCap = await post(url("/run"), new Uint8Array(SERVER_MAX_REQUEST_BYTES + 1).fill(0x20));
  expect(overCap.status).toBe(413);
  expect(logs.filter(record => record.status === 413)).toHaveLength(3);
});

test("accepts a request body of exactly the cap", async () => {
  const { url } = await start();
  const request = JSON.stringify({ schemaVersion: 1, code: "1" });
  const body = request + " ".repeat(SERVER_MAX_REQUEST_BYTES - request.length);
  const response = await post(url("/run"), body);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-bunc-outcome")).toBe("succeeded");
});

test("runs one job at a time and answers others with 429", async () => {
  const blocking = blockingRunner();
  const { url, resultsRoot } = await start(blocking.factory);
  const first = post(url("/run"), { schemaVersion: 1, code: "console.log('first')" });
  await blocking.running;
  const second = await post(url("/run"), { schemaVersion: 1, code: "1" });
  expect(second.status).toBe(429);
  expect(await second.json()).toMatchObject({ error: "BUSY" });
  blocking.release();
  const answer = await first;
  expect(answer.status).toBe(200);
  expect((await untar(new Uint8Array(await answer.arrayBuffer()))).find(entry => entry.name === "stdout.bin")!.data.toString()).toBe("first\n");
  expect(blocking.signals[0]!.aborted).toBe(false);
  expect((await post(url("/run"), { schemaVersion: 1, code: "1" })).status).toBe(200);
  expect(await readdir(resultsRoot)).toEqual([]);
});

test("aborts the job when the client disconnects and discards its bundle", async () => {
  const blocking = blockingRunner();
  const { url, resultsRoot, logs } = await start(blocking.factory);
  const client = new AbortController();
  const pending = fetch(url("/run"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ schemaVersion: 1, code: "1" }), signal: client.signal }).catch(error => error);
  await blocking.running;
  client.abort();
  expect(await pending).toBeInstanceOf(Error);
  for (let attempt = 0; attempt < 100 && !logs.some(record => record.message.includes("client disconnected")); attempt++) await Bun.sleep(20);
  expect(blocking.signals[0]!.aborted).toBe(true);
  expect(logs.find(record => record.message.includes("client disconnected"))).toMatchObject({ severity: "WARNING", status: 499 });
  expect(await readdir(resultsRoot)).toEqual([]);
  // The server is free again.
  blocking.release();
  expect((await post(url("/run"), { schemaVersion: 1, code: "1" })).status).toBe(200);
});

test("maps runner failures to 500/503 without host paths or stack traces", async () => {
  const hostPath = "/very/secret/host/path";
  const cases: [Error, number, string][] = [
    [new SandboxInfrastructureError("INVALID_RESULT", `bad result in ${hostPath}`, { diagnostic: hostPath }), 500, "INVALID_RESULT"],
    [new SandboxInfrastructureError("SPAWN_FAILED", `cannot spawn ${hostPath}`), 503, "SPAWN_FAILED"],
    [new SandboxInfrastructureError("SUPERVISOR_INTERRUPTED", `interrupted ${hostPath}`), 503, "SUPERVISOR_INTERRUPTED"],
    [new Error(`ENOENT: ${hostPath}`), 500, "INTERNAL"],
  ];
  for (const [error, status, code] of cases) {
    const { url, resultsRoot, logs } = await start(() => ({ async run() { throw error; } }));
    const response = await post(url("/run"), { schemaVersion: 1, code: "1" });
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: code, message: expect.any(String) });
    expect(text).not.toContain(hostPath);
    expect(text).not.toContain(" at ");
    expect(logs.find(record => record.message === "sandbox job failed")).toMatchObject({ severity: "ERROR", status, error: code, errorClass: error instanceof SandboxInfrastructureError ? "SandboxInfrastructureError" : "Error" });
    expect(JSON.stringify(logs)).not.toContain(hostPath);
    expect(await readdir(resultsRoot)).toEqual([]);
  }
});

test("refuses a result directory with links or unlisted files as INVALID_RESULT", async () => {
  for (const plant of [
    (dir: string) => symlink("/etc/hosts", join(dir, "artifacts", "link")),
    (dir: string) => writeFile(join(dir, "extra.txt"), "x"),
    (dir: string) => writeFile(join(dir, "stdout.bin"), "tampered"),
  ]) {
    const { url, resultsRoot } = await start(root => ({
      async run(request, options) {
        const result = await createWasmRunner({ resultsRoot: root }).run(request, options);
        await plant(result.resultDirectory);
        return result;
      },
    }));
    const response = await post(url("/run"), { schemaVersion: 1, code: "await Bun.write('/output/a.txt', 'a'); console.log('x')" });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "INVALID_RESULT" });
    expect(await readdir(resultsRoot)).toEqual([]);
  }
});

test("the on-disk result.json decides the bundle: a result it does not equal is INVALID_RESULT", async () => {
  // The runner returns a result listing an artifact that result.json, rewritten, does not list.
  const { url, resultsRoot } = await start(root => ({
    async run(request, options) {
      const result = await createWasmRunner({ resultsRoot: root }).run(request, options);
      const path = join(result.resultDirectory, "result.json");
      const written = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...written, artifacts: [] }));
      return result;
    },
  }));
  const response = await post(url("/run"), { schemaVersion: 1, code: "await Bun.write('/output/hidden.txt', 'h')" });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: "INVALID_RESULT" });
  expect(await readdir(resultsRoot)).toEqual([]);
});

test("a stalled request body gets 408 within the body deadline and frees the server", async () => {
  const { server, url, logs } = await start(undefined, { bodyTimeoutMs: 300 });
  const started = performance.now();
  const answer = await rawRequest(server.port, `POST /run HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
  expect(answer).toStartWith("HTTP/1.1 408");
  expect(answer).toContain(`"error":"REQUEST_TIMEOUT"`);
  expect(performance.now() - started).toBeLessThan(3_000);
  expect(logs.find(record => record.status === 408)).toMatchObject({ severity: "WARNING", error: "REQUEST_TIMEOUT" });
  expect((await post(url("/run"), { schemaVersion: 1, code: "1" })).status).toBe(200);
});

test("stop during a stalled body read finishes promptly", async () => {
  const { server, logs } = await start(() => { throw new Error("runner must not be created"); });
  servers.splice(servers.indexOf(server), 1);
  let received = "";
  const socket = await Bun.connect({ hostname: "127.0.0.1", port: server.port, socket: { data(_socket, data) { received += Buffer.from(data).toString("latin1"); } } });
  socket.write(`POST /run HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
  for (let attempt = 0; attempt < 100 && !logs.some(record => record.message === "sandbox server listening"); attempt++) await Bun.sleep(10);
  await Bun.sleep(200);
  const started = performance.now();
  await server.stop();
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(logs.find(record => record.status === 503)).toMatchObject({ error: "SHUTTING_DOWN" });
  for (let attempt = 0; attempt < 50 && !received; attempt++) await Bun.sleep(20);
  expect(received).toStartWith("HTTP/1.1 503");
  socket.end();
});

test("a job whose results cannot be removed makes the server unhealthy", async () => {
  const locked: string[] = [];
  const { url, logs } = await start(root => ({
    async run() {
      // A directory without write permission: its file cannot be unlinked.
      const sub = join(root, "locked");
      await mkdir(sub, { recursive: true }); await writeFile(join(sub, "file"), "x"); await chmod(sub, 0o500);
      locked.push(sub);
      throw new SandboxInfrastructureError("INVALID_RESULT", "no result");
    },
  }));
  try {
    expect((await post(url("/run"), { schemaVersion: 1, code: "1" })).status).toBe(500);
    expect(logs.find(record => record.message.includes("not removed"))).toMatchObject({ severity: "ERROR", errno: expect.stringMatching(/^E[A-Z]+$/) });
    const health = await fetch(url("/healthz"));
    expect(health.status).toBe(503);
    expect(await health.text()).toBe("unhealthy");
    const refused = await post(url("/run"), { schemaVersion: 1, code: "1" });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "UNHEALTHY" });
  } finally { for (const path of locked) await chmod(path, 0o700); }
});

test("requires both stream files even when they are empty", async () => {
  const { url } = await start(root => ({
    async run(request, options) {
      const result = await createWasmRunner({ resultsRoot: root }).run(request, options);
      expect(result.stderr.bytes).toBe(0);
      await rm(join(result.resultDirectory, "stderr.bin"));
      return result;
    },
  }));
  const response = await post(url("/run"), { schemaVersion: 1, code: "console.log(1)" });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: "INVALID_RESULT" });
});

test("failure logs carry no free text from an unvalidated result", async () => {
  const secret = "secret-signal-text-55e1";
  const { url, logs } = await start(root => ({
    async run(request, options) {
      const result = await createWasmRunner({ resultsRoot: root }).run(request, options);
      return { ...result, signal: secret, limitsHit: [secret], runId: secret, resultDirectory: "/elsewhere/job" };
    },
  }));
  const response = await post(url("/run"), { schemaVersion: 1, code: "1" });
  expect(response.status).toBe(500);
  expect(logs.find(record => record.message === "sandbox job failed")).toMatchObject({ error: "INVALID_RESULT", outcome: "succeeded" });
  expect(JSON.stringify(logs)).not.toContain(secret);
});

test("a request that arrives during shutdown gets 503 SHUTTING_DOWN", async () => {
  // A runner slow to observe cancellation keeps stop() waiting.
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const { server, url } = await start(root => ({
    async run(request) { started(); await released; return createWasmRunner({ resultsRoot: root }).run(request); },
  }));
  servers.splice(servers.indexOf(server), 1);
  const first = post(url("/run"), { schemaVersion: 1, code: "1" });
  await running;
  const stopped = server.stop();
  const late = await post(url("/run"), { schemaVersion: 1, code: "1" });
  expect(late.status).toBe(503);
  expect(await late.json()).toMatchObject({ error: "SHUTTING_DOWN" });
  release();
  expect((await first).status).toBe(200);
  await stopped;
});

test("refuses a result outside the job's results root", async () => {
  const elsewhere = await directory();
  const { url } = await start(() => createWasmRunner({ resultsRoot: elsewhere }));
  const response = await post(url("/run"), { schemaVersion: 1, code: "1" });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: "INVALID_RESULT" });
});

test("stop cancels a running job and its client receives the cancelled bundle", async () => {
  const { server, url, resultsRoot } = await start();
  servers.splice(servers.indexOf(server), 1);
  const pending = post(url("/run"), { schemaVersion: 1, code: "while (true) await 1;", limits: { timeoutMs: 30_000 } });
  // Stop only once the runner has started the job (its result directory exists);
  // a stop before that is a refusal (503 SHUTTING_DOWN), not a cancellation.
  while ((await readdir(resultsRoot)).length === 0) await Bun.sleep(10);
  await Bun.sleep(100);
  await server.stop();
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.headers.get("x-bunc-outcome")).toBe("cancelled");
  // A new connection, not one fetch kept from the run request.
  await expect(Bun.connect({ hostname: url("/").hostname, port: Number(url("/").port), socket: { data() {} } })).rejects.toThrow();
}, 20_000);

test("validates its options", async () => {
  await expect(createSandboxServer({ runner: root => createWasmRunner({ resultsRoot: root }), resultsRoot: "relative" })).rejects.toThrow("absolute");
  await expect(createSandboxServer({ runner: root => createWasmRunner({ resultsRoot: root }), resultsRoot: "/tmp/x", port: 70_000 })).rejects.toThrow("port");
});

test("the CLI validates serve flags", async () => {
  const results = join(await directory(), "results");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--results-dir", results])).rejects.toThrow("--backend wasm or --backend unkernel");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--backend", "wasm"])).rejects.toThrow("--results-dir");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--backend", "unkernel", "--results-dir", results])).rejects.toThrow("--guest-image");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--backend", "wasm", "--results-dir", results, "--port", "x"])).rejects.toThrow("--port");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--backend", "wasm", "--results-dir", results, "--request", "/r.json"])).rejects.toThrow("--request");
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "wasm", "--request", "/r.json", "--result-dir", results, "--port", "1"])).rejects.toThrow("requires sandbox serve");
  await expect(sandboxCli(["serve", "--experimental-sandbox", "--backend", "wasm", "--results-dir", results, "--guest-bun", "/b"])).rejects.toThrow("requires --backend unkernel");
});

test("the CLI serves jobs and stops on SIGTERM", async () => {
  const results = join(await directory(), "results");
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/runtime.ts"), "sandbox", "serve", "--experimental-sandbox", "--backend", "wasm", "--results-dir", results, "--port", String(port)], { stdout: "pipe", stderr: "pipe" });
  try {
    let health: Response | undefined;
    for (let attempt = 0; attempt < 100 && !health; attempt++) { health = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined); if (!health) await Bun.sleep(50); }
    expect(health?.status).toBe(200);
    const response = await post(new URL(`http://127.0.0.1:${port}/run`), { schemaVersion: 1, code: "console.log(6 * 7)" });
    expect(response.headers.get("x-bunc-outcome")).toBe("succeeded");
    expect((await untar(new Uint8Array(await response.arrayBuffer()))).find(entry => entry.name === "stdout.bin")!.data.toString()).toBe("42\n");
  } finally { child.kill("SIGTERM"); }
  expect(await child.exited).toBe(0);
  const lines = (await new Response(child.stdout).text()).trim().split("\n").map(line => JSON.parse(line));
  expect(lines.map(line => line.message)).toEqual(["sandbox server listening", "sandbox job", "sandbox server stopped"]);
}, 20_000);

// Jobs that boot a guest need local guest files (see test/sandbox-unkernel.test.ts).
const guestImage = process.env.BUNC_UNKERNEL_IMAGE, guestBun = process.env.BUNC_UNKERNEL_BUN;
describe.skipIf(!(guestImage && guestBun))("unkernel backend", () => {
  test("serves real Bun jobs, timeouts, and policy rejections", async () => {
    const { url, resultsRoot, logs } = await start(root => createUnkernelRunner({ resultsRoot: root, guestImage: guestImage!, guestBun: guestBun! }));
    const response = await post(url("/run"), {
      schemaVersion: 1,
      code: `console.log(Bun.version); await Bun.write("/output/sub/x.bin", new Uint8Array([0, 1, 2, 255])); await Bun.write("/output/input.txt", await Bun.file("/input/in.txt").text());`,
      inputs: [{ path: "in.txt", encoding: "utf8", data: "hello" }],
      limits: { timeoutMs: 10_000 },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-bunc-outcome")).toBe("succeeded");
    const entries = await untar(new Uint8Array(await response.arrayBuffer()));
    const result = expectBundleMatchesResult(entries);
    expect(result).toMatchObject({ outcome: "succeeded", artifactsComplete: true, cleanup: "complete" });
    expect(entries.map(entry => entry.name.replace(/\/$/, ""))).toEqual(["artifacts", "artifacts/input.txt", "artifacts/sub", "artifacts/sub/x.bin", "result.json", "stderr.bin", "stdout.bin"]);
    expect([...entries.find(entry => entry.name === "artifacts/sub/x.bin")!.data]).toEqual([0, 1, 2, 255]);
    expect(entries.find(entry => entry.name === "artifacts/input.txt")!.data.toString()).toBe("hello");
    expect(entries.find(entry => entry.name === "stdout.bin")!.data.toString()).toMatch(/^\d+\.\d+\.\d+/);

    const timeout = await post(url("/run"), { schemaVersion: 1, code: "while (true) {}", limits: { timeoutMs: 1_000 } });
    expect(timeout.headers.get("x-bunc-outcome")).toBe("timed_out");
    expect(expectBundleMatchesResult(await untar(new Uint8Array(await timeout.arrayBuffer())))).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" } });

    // The network proxy is off unless the operator allows it.
    const network = await post(url("/run"), { schemaVersion: 1, code: "1", network: { mode: "proxy", allow: ["example.com"] } });
    expect(network.headers.get("x-bunc-outcome")).toBe("rejected");
    expect(expectBundleMatchesResult(await untar(new Uint8Array(await network.arrayBuffer())))).toMatchObject({ reason: { code: "POLICY_DENIED" } });

    expect(await readdir(resultsRoot)).toEqual([]);
    expect(logs.filter(record => record.message === "sandbox job").map(record => record.outcome)).toEqual(["succeeded", "timed_out", "rejected"]);
  }, 120_000);
});
