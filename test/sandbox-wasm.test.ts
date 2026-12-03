import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { BoundedOutput, installHost, runWasmJob, WASM_ENVIRONMENT_DESCRIPTOR, WASM_ENVIRONMENT_DIGEST, VirtualFileSystem } from "../src/sandbox/wasm.ts";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { createWasmRunner } from "../src/sandbox/sdk.ts";
import { validateJobResult, validateRequest, type JobRequest } from "../src/sandbox/contract.ts";
import { DEFAULT_SANDBOX_POLICY, resolveLimits } from "../src/sandbox/policy.ts";

const repo = resolve(import.meta.dir, "..");
const temporary: string[] = [];
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() { const path = await mkdtemp(join(tmpdir(), "bunc-wasm-")); temporary.push(path); return path; }
async function run(code: string, extra: Partial<JobRequest> = {}, options: { policy?: string; signal?: AbortSignal } = {}) {
  const resultDir = join(await directory(), "job");
  const result = await runWasmJob({ request: { schemaVersion: 1, code, ...extra }, resultDir, ...options });
  expect(validateJobResult(JSON.parse(await readFile(join(resultDir, "result.json"), "utf8")))).toEqual(result);
  const stdout = await readFile(join(resultDir, "stdout.bin"), "utf8"), stderr = await readFile(join(resultDir, "stderr.bin"), "utf8");
  return { result, resultDir, stdout, stderr };
}
const limits = (timeoutMs = 1_000) => ({ limits: { timeoutMs, memoryMiB: 128, stdioBytes: 65_536 } });

test("runs the example request with the Linux backend's result layout", async () => {
  const request = validateRequest(await Bun.file(join(repo, "examples/execute/request.json")).json());
  const resultDir = join(await directory(), "job");
  const result = await runWasmJob({ request: join(repo, "examples/execute/request.json"), resultDir });
  expect(validateJobResult(result)).toEqual(result);
  expect(result).toMatchObject({ outcome: "succeeded", phase: "executing", exitCode: 0, signal: null, reason: null, artifactsComplete: true, cleanup: "complete", finalizationErrors: [], environmentDigest: WASM_ENVIRONMENT_DIGEST });
  expect(result.metrics.cpuUsageUsec).toBeNull();
  expect(result.metrics.memoryPeakBytes).toBeLessThanOrEqual(request.limits!.memoryMiB! * 1024 * 1024);
  expect(result.artifacts.map(artifact => artifact.file)).toEqual(["artifacts/report.txt", "artifacts/result.json"]);
  expect((await readdir(resultDir)).sort()).toEqual(["artifacts", "result.json", "stderr.bin", "stdout.bin"]);
  expect(await readFile(join(resultDir, "stdout.bin"), "utf8")).toBe("done\n");
  expect(JSON.parse(await readFile(join(resultDir, "artifacts/result.json"), "utf8"))).toEqual({ sum: 6 });
  expect(await readFile(join(resultDir, "artifacts/report.txt"), "utf8")).toBe("Processed 3 values; total 6.\n");
  expect(result.stdout).toMatchObject({ bytes: 5, truncated: false, sha256: `sha256:${new Bun.CryptoHasher("sha256").update("done\n").digest("hex")}` });
});

test("identifies the engine and shim revision, not an image", async () => {
  const core = await Bun.file(join(repo, "node_modules/quickjs-emscripten-core/package.json")).json();
  const variant = await Bun.file(join(repo, "node_modules/@jitl/quickjs-singlefile-mjs-release-sync/package.json")).json();
  expect(WASM_ENVIRONMENT_DESCRIPTOR.engine as string).toBe(`quickjs-emscripten-core@${core.version}`);
  expect(WASM_ENVIRONMENT_DESCRIPTOR.variant as string).toBe(`@jitl/quickjs-singlefile-mjs-release-sync@${variant.version}`);
  const pinned = (await Bun.file(join(repo, "package.json")).json()).dependencies;
  expect(pinned["quickjs-emscripten-core"]).toBe(core.version);
  expect(pinned["@jitl/quickjs-singlefile-mjs-release-sync"]).toBe(variant.version);
});

test("an uncaught exception fails with a synthesized exit code and diagnostics", async () => {
  for (const code of ["throw new Error('boom')", "await Promise.resolve(); throw new Error('boom')"]) {
    const { result, stderr } = await run(code, limits());
    expect(result).toMatchObject({ outcome: "failed", exitCode: 1, signal: null, reason: { code: "PROGRAM_EXIT" } });
    expect(stderr).toContain("Error: boom");
  }
});

test("stops a synchronous infinite loop at the deadline", async () => {
  const started = performance.now();
  const { result } = await run("while (true) {}", limits(200));
  expect(result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" }, exitCode: null });
  expect(performance.now() - started).toBeLessThan(5_000);
});

test("stops an infinite microtask loop and a never-settling promise", async () => {
  expect((await run("while (true) await 1;", limits(200))).result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" } });
  expect((await run("await new Promise(() => {});", limits(200))).result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" } });
});

test("classifies memory exhaustion from refused linear-memory growth", async () => {
  for (const code of ["const a = []; while (true) a.push(new Uint8Array(1e5));", "const a = []; while (true) a.push({ i: a.length, s: 'y' + a.length });"]) {
    const { result } = await run(code, limits(10_000));
    expect(result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "OOM_KILL" }, limitsHit: ["memoryBytes"] });
    expect(result.metrics.memoryPeakBytes).toBeLessThanOrEqual(128 * 1024 * 1024);
  }
});

test("deep recursion is a guest error, not a host failure", async () => {
  const { result, stderr } = await run("function f() { return f() + 1; } f();", limits());
  expect(result.outcome).toBe("failed");
  expect(stderr).toContain("stack overflow");
});

test("truncates an output flood under the combined stdio budget", async () => {
  const { result, resultDir } = await run("while (true) { console.log('x'.repeat(1000)); console.error('y'); }", { limits: { timeoutMs: 1_000, memoryMiB: 128, stdioBytes: 4_096 } });
  expect(result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "STDIO_LIMIT" }, limitsHit: ["stdioBytes"] });
  expect(result.stdout.truncated).toBe(true);
  expect(result.stdout.bytes + result.stderr.bytes).toBe(4_096);
  expect((await readFile(join(resultDir, "stdout.bin"))).length).toBe(result.stdout.bytes);
});

test("refuses writes to /input and path escapes", async () => {
  const code = `
    const codes = {};
    for (const path of ["/input/data.txt", "/input/new.txt", "/output/../../etc/x", "../x", "/output/a\\0b", "/etc/passwd", "/code/main.js", "/output/.hidden"]) {
      try { await Bun.write(path, "x"); codes["write " + path] = "ok"; } catch (error) { codes["write " + path] = error.code; }
    }
    for (const path of ["/etc/passwd", "/output/../input/data.txt", "/proc/self/environ"]) {
      try { await Bun.file(path).text(); codes["read " + path] = "ok"; } catch (error) { codes["read " + path] = error.code; }
    }
    codes.input = await Bun.file("/input/data.txt").text();
    console.log(JSON.stringify(codes));`;
  const { result, stdout } = await run(code, { ...limits(), inputs: [{ path: "data.txt", encoding: "utf8", data: "original" }] });
  expect(result.outcome).toBe("succeeded");
  expect(JSON.parse(stdout)).toEqual({
    "write /input/data.txt": "EROFS", "write /input/new.txt": "EROFS", "write /output/../../etc/x": "EACCES", "write ../x": "EACCES",
    "write /output/a\0b": "EINVAL", "write /etc/passwd": "EACCES", "write /code/main.js": "EACCES", "write /output/.hidden": "EINVAL",
    "read /etc/passwd": "ENOENT", "read /output/../input/data.txt": "EACCES", "read /proc/self/environ": "ENOENT", input: "original",
  });
  expect(result.artifacts).toEqual([]);
  expect(() => VirtualFileSystem.resolve("/work/./a//b")).not.toThrow();
  expect(VirtualFileSystem.resolve("a/./b")).toBe("/work/a/b");
});

test("exposes no host capabilities", async () => {
  const code = `
    const probe = {
      fetch: typeof fetch, process: typeof process, require: typeof require, setTimeout: typeof setTimeout,
      Deno: typeof Deno, WebAssembly: typeof WebAssembly, spawn: typeof Bun.spawn, env: typeof Bun.env,
      bunKeys: Object.keys(Bun).sort().join(","), host: typeof host,
      viaConstructor: globalThis.constructor.constructor("return typeof process + typeof fetch + typeof host")(),
      viaFunction: Function("return Object.getOwnPropertyNames(globalThis).filter(n => /^(process|require|fetch|host|Bun|console)$/.test(n)).sort().join(',')")(),
    };
    try { await import("node:fs"); probe.dynamicImport = "ok"; } catch (error) { probe.dynamicImport = error.name; }
    console.log(JSON.stringify(probe));`;
  const { result, stdout } = await run(code, limits());
  expect(result.outcome).toBe("succeeded");
  expect(JSON.parse(stdout)).toEqual({
    fetch: "undefined", process: "undefined", require: "undefined", setTimeout: "undefined", Deno: "undefined", WebAssembly: "undefined",
    spawn: "undefined", env: "undefined", bunKeys: "file,write", host: "undefined",
    viaConstructor: "undefinedundefinedundefined", viaFunction: "Bun,console", dynamicImport: "ReferenceError",
  });
  expect((await run("import fs from 'node:fs';", limits())).result.outcome).toBe("failed");
});

test("round-trips base64 inputs as exact bytes", async () => {
  const bytes = Buffer.from([0, 255, 128, 10, 13, 0xef, 0xbb, 0xbf]);
  const code = `
    const bytes = await Bun.file("/input/nested/blob.bin").bytes();
    await Bun.write("/output/copy.bin", bytes);
    await Bun.write("/output/sub/view.bin", bytes.subarray(1, 3));
    await Bun.write("/output/buffer.bin", await Bun.file("nested/blob.bin").arrayBuffer().catch(() => new ArrayBuffer(0)));
    console.log(Bun.file("/input/nested/blob.bin").size, await Bun.file("/input/missing").exists());`;
  const { result, resultDir, stdout } = await run(code, { ...limits(), inputs: [{ path: "nested/blob.bin", encoding: "base64", data: bytes.toString("base64") }] });
  expect(result.outcome).toBe("succeeded");
  expect(stdout).toBe("8 false\n");
  expect(await readFile(join(resultDir, "artifacts/copy.bin"))).toEqual(bytes);
  expect(await readFile(join(resultDir, "artifacts/sub/view.bin"))).toEqual(bytes.subarray(1, 3));
  expect(result.artifacts.map(artifact => artifact.path)).toEqual(["buffer.bin", "copy.bin", "sub/view.bin"]);
  expect(result.artifacts[1]!.sha256).toBe(`sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`);
});

test("two runs share no guest state", async () => {
  await run("globalThis.leak = 1; Object.prototype.polluted = true; await Bun.write('/work/x', 'secret'); await Bun.write('/tmp/y', 'secret');", limits());
  const { stdout } = await run("console.log(typeof leak, ({}).polluted, await Bun.file('/work/x').exists(), await Bun.file('/tmp/y').exists())", limits());
  expect(stdout).toBe("undefined undefined false false\n");
});

test("rejects invalid and policy-denied requests with a result", async () => {
  expect((await run("", { limits: { timeoutMs: 999_999 } })).result).toMatchObject({ outcome: "rejected", phase: "admission", reason: { code: "POLICY_DENIED" } });
  const resultDir = join(await directory(), "job"), file = join(await directory(), "request.json");
  await writeFile(file, JSON.stringify({ schemaVersion: 1, code: "", extra: true }));
  const result = await runWasmJob({ request: file, resultDir });
  expect(result).toMatchObject({ outcome: "rejected", reason: { code: "INVALID_REQUEST" }, artifactsComplete: true });
  expect((await readdir(resultDir)).sort()).toEqual(["result.json", "stderr.bin", "stdout.bin"]);
});

test("bounds scratch and artifacts with the operator policy", async () => {
  const policy = join(await directory(), "policy.json");
  await writeFile(policy, JSON.stringify({ schemaVersion: 1, revision: "wasm-test", fixed: { scratchBytes: 4_096, artifactFiles: 1 } }));
  const code = `
    try { await Bun.write("/work/big", "x".repeat(5000)); } catch (error) { console.log(error.code); }
    await Bun.write("/output/a.txt", "a"); await Bun.write("/output/b.txt", "b");`;
  const { result, resultDir, stdout } = await run(code, limits(), { policy });
  expect(stdout).toBe("ENOSPC\n");
  expect(result).toMatchObject({ outcome: "succeeded", artifactsComplete: false, artifacts: [], finalizationErrors: [{ code: "ARTIFACT_LIMIT" }] });
  expect(await Bun.file(join(resultDir, "artifacts")).exists()).toBe(false);
  expect(result.effectiveLimits).toMatchObject({ scratchBytes: 4_096, artifactFiles: 1 });
  expect(DEFAULT_SANDBOX_POLICY.fixed.artifactFiles).toBe(128);
});

test("an AbortSignal cancels a job between engine job batches", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const { result } = await run("while (true) await 1;", limits(5_000), { signal: controller.signal });
  expect(result).toMatchObject({ outcome: "cancelled", reason: { code: "CANCELLED" } });
});

test("SDK and CLI expose the wasm backend without Linux privileges", async () => {
  const root = await directory(), runner = createWasmRunner({ resultsRoot: join(root, "sdk") });
  const result = await runner.run({ schemaVersion: 1, code: "await Bun.write('/output/answer.json', JSON.stringify({ answer: 42 }));" });
  expect(result.outcome).toBe("succeeded");
  expect(await Bun.file(join(result.resultDirectory, "artifacts/answer.json")).json()).toEqual({ answer: 42 });
  await expect(runner.run({ schemaVersion: 1, code: "", limits: { timeoutMs: 0 } } as never)).rejects.toThrow("positive safe integer");

  const cli = Bun.spawn([process.execPath, join(repo, "src/runtime.ts"), "sandbox", "run", "--experimental-sandbox", "--backend", "wasm",
    "--request", join(repo, "examples/execute/request.json"), "--result-dir", join(root, "cli")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
  expect(code).toBe(0);
  expect(validateJobResult(JSON.parse(stdout)).outcome).toBe("succeeded");
  const refused = Bun.spawnSync([process.execPath, join(repo, "src/runtime.ts"), "sandbox", "run", "--experimental-sandbox", "--backend", "wasm",
    "--environment", "/x", "--request", "/x", "--result-dir", join(root, "refused")]);
  expect(refused.exitCode).toBe(2);
  expect(refused.stderr.toString()).toContain("does not accept --environment");
});

test("moves text containing NUL and unpaired surrogates without truncation", async () => {
  const code = `
    const text = "a\\0b\\ud800c\\u{1F600}";
    await Bun.write("/output/t.txt", text);
    const back = await Bun.file("/output/t.txt").text();
    console.log(back === "a\\0b\\ufffdc\\u{1F600}", back.length, (await Bun.file("/input/nul.txt").text()).length);
    console.log("x\\0y");`;
  const { result, resultDir, stdout } = await run(code, { ...limits(), inputs: [{ path: "nul.txt", encoding: "base64", data: Buffer.from("p\0q\0").toString("base64") }] });
  expect(result.outcome).toBe("succeeded");
  expect(stdout).toBe("true 7 4\nx\0y\n");
  expect(await readFile(join(resultDir, "artifacts/t.txt"))).toEqual(Buffer.from("a\0b\ud800c\u{1F600}"));
});

test("modified guest intrinsics cannot stall the host bridge", async () => {
  const started = performance.now();
  const { result, stdout } = await run(`
    String.prototype.split = () => ({ length: Number.MAX_SAFE_INTEGER });
    String.prototype.replace = () => ({ length: Number.MAX_SAFE_INTEGER });
    Array.prototype.join = () => "forged";
    Reflect.apply = () => { while (true) {} };
    console.log("x\\0y");
    await Bun.write("/output/a.txt", "a\\0b");
    const codes = [];
    for (const data of [{ length: Number.MAX_SAFE_INTEGER }, Object.assign([], { length: 2 ** 32 - 1 })]) {
      try { await Bun.write("/output/b.txt", data); codes.push("ok"); } catch (error) { codes.push(error.name); }
    }
    console.log(codes[0] + "," + codes[1], await Bun.file("/output/a.txt").text() === "a\\0b");`, limits(2_000));
  expect(result.outcome).toBe("succeeded");
  expect(stdout).toBe("x\0y\nTypeError,TypeError true\n");
  expect(performance.now() - started).toBeLessThan(5_000);
});

async function rawBridge(scratchBytes = 4_096, stdioBytes = 1_024, memoryBytes?: number) {
  const wasmMemory = memoryBytes ? new WebAssembly.Memory({ initial: 256, maximum: memoryBytes / 65_536 }) : undefined;
  const engine = await newQuickJSWASMModuleFromVariant(wasmMemory ? newVariant(variant, { wasmMemory }) : variant);
  const runtime = engine.newRuntime(), context = runtime.newContext();
  const limits = { ...resolveLimits({ schemaVersion: 1, code: "" }, DEFAULT_SANDBOX_POLICY), scratchBytes };
  const fs = new VirtualFileSystem(limits), output = new BoundedOutput(stdioBytes, () => {});
  let copies = 0;
  const copied: number[] = [];
  const getArrayBuffer = context.getArrayBuffer.bind(context);
  context.getArrayBuffer = handle => { copies++; const view = getArrayBuffer(handle); copied.push(view.value.byteLength); return view; };
  const bridge = installHost(context, fs, output, () => false, "(function (host) { globalThis.raw = host; })");
  const evaluate = (code: string) => {
    const started = performance.now();
    const value = context.dump(context.unwrapResult(context.evalCode(code, "probe.js", { type: "global" })));
    return { value, ms: performance.now() - started };
  };
  const probe = (expression: string) => evaluate(`(() => { try { ${expression}; return "ok"; } catch (error) { return error.name + ":" + (error.code ?? ""); } })()`);
  return { evaluate, probe, output, fs, context, bridge, copies: () => copies, copied };
}

test("the host bridge accepts only real ArrayBuffers and copies at most the budget", async () => {
  const raw = await rawBridge();
  for (const expression of ["raw.write(1, { length: Number.MAX_SAFE_INTEGER })", "raw.write(1, { byteLength: 1 })", "raw.write(1, new Uint8Array(4))",
    "raw.write(1, 'text')", "raw.writeFile('/work/a', { byteLength: 1 })", "raw.writeFile('/work/a', ['x'])"]) {
    expect(raw.probe(expression).value).toBe("TypeError:");
  }
  // Redefining the guest's byteLength getter does not change what the host measures.
  expect(raw.probe("Object.defineProperty(ArrayBuffer.prototype, 'byteLength', { get: () => 0 }); raw.write(1, new ArrayBuffer(10 * 1024 * 1024))").value).toBe("ok");
  expect(raw.output.exceeded).toBe(true);
  expect(raw.output.bytes[0]).toBe(1_024);
  expect(raw.output.chunks[0].map(chunk => chunk.byteLength)).toEqual([1_024]);
  expect(raw.probe("raw.writeFile('/work/' + 'x'.repeat(10_000), new ArrayBuffer(1))").value).toBe("Error:EINVAL");
});

test("console overflow allocates only the retained prefix inside the engine", async () => {
  const raw = await rawBridge(4_096, 1_024, 32 * 1024 * 1024);
  const result = raw.evaluate(`(() => {
    const big = new ArrayBuffer(8 * 1024 * 1024), keep = [];
    for (const size of [1024 * 1024, 64 * 1024, 1024]) { try { while (true) keep.push(new Uint8Array(size)); } catch {} }
    try { raw.write(1, big); return "ok"; } catch (error) { return error.name; }
  })()`);
  expect(["ok", "TypeError"]).toContain(result.value);
  // Overflow is recorded from the true size even when the prefix copy fails.
  expect(raw.output.exceeded).toBe(true);
  expect(raw.output.truncated[0]).toBe(true);
  expect(raw.output.bytes[0]).toBeLessThanOrEqual(1_024);
  expect(Math.max(0, ...raw.copied)).toBeLessThanOrEqual(1_024);
  const roomy = await rawBridge(4_096, 1_024);
  expect(roomy.probe("raw.write(1, new ArrayBuffer(10 * 1024 * 1024))").value).toBe("ok");
  expect(roomy.copied).toEqual([1_024]);
});

test("a file read that cannot be allocated fails without touching engine memory", async () => {
  const { result, stdout } = await run(`
    await Bun.write("/work/data", new Uint8Array(4 * 1024 * 1024).fill(65));
    let keep = [], outcome;
    for (const size of [1024 * 1024, 64 * 1024]) { try { while (true) keep.push(new Uint8Array(size)); } catch {} }
    try { await Bun.file("/work/data").bytes(); outcome = "read"; } catch (error) { outcome = error.name + ": " + error.message; }
    keep = null;
    const check = await Bun.file("/work/data").bytes();
    console.log(outcome, check.length, check[0], check[check.length - 1]);`, { limits: { timeoutMs: 10_000, memoryMiB: 128, stdioBytes: 65_536 } });
  expect(result).toMatchObject({ outcome: "succeeded", exitCode: 0 });
  expect(stdout).toBe(`Error: out of memory ${4 * 1024 * 1024} 65 65\n`);
});

test("a stream file that cannot be written is reported and the receipt is still published", async () => {
  const resultDir = join(await directory(), "job");
  const job = runWasmJob({ request: { schemaVersion: 1, code: "console.log('lost'); while (true) await null;", limits: { timeoutMs: 300, memoryMiB: 128, stdioBytes: 1_024 } }, resultDir });
  // The guest yields to the host between job batches, so this lands mid-run
  // once admission has created the result directory.
  while (!(await stat(resultDir).then(() => true, () => false))) await Bun.sleep(5);
  await writeFile(join(resultDir, "stdout.bin"), "foreign", { flag: "wx" });
  const result = await job;
  expect(validateJobResult(JSON.parse(await readFile(join(resultDir, "result.json"), "utf8")))).toEqual(result);
  expect(result.outcome).toBe("timed_out");
  expect(result.finalizationErrors).toEqual([expect.objectContaining({ code: "CLEANUP_INCOMPLETE" })]);
  expect(result.finalizationErrors[0]!.message).toContain("stdout.bin");
  expect(result.stdout).toMatchObject({ bytes: 7, truncated: true, sha256: `sha256:${new Bun.CryptoHasher("sha256").update("foreign").digest("hex")}` });
  expect(result.stderr).toMatchObject({ bytes: 0, truncated: false });
});

test("oversized writes are refused before any host copy", async () => {
  const raw = await rawBridge(4_096);
  const result = raw.evaluate(`(() => {
    const big = new ArrayBuffer(32 * 1024 * 1024), codes = [];
    for (let index = 0; index < 20; index++) { try { raw.writeFile("/work/big", big); codes.push("ok"); } catch (error) { codes.push(error.code); } }
    raw.writeFile("/work/small", new ArrayBuffer(16));
    return codes.join(",");
  })()`);
  expect(result.value).toBe(Array(20).fill("ENOSPC").join(","));
  expect(raw.copies()).toBe(1);
  expect(raw.fs.size("/work/small")).toBe(16);
  expect(raw.fs.size("/work/big")).toBe(-1);
  const policy = await policyFile({ fixed: { scratchBytes: 4_096 } });
  const { stdout } = await run(`
    const codes = new Set();
    for (const data of [new Uint8Array(32 * 1024 * 1024), "x".repeat(64 * 1024)]) {
      for (let index = 0; index < 10; index++) { try { await Bun.write("/work/big", data); } catch (error) { codes.add(error.code); } }
    }
    console.log([...codes].join(","));`, limits(10_000), { policy });
  expect(stdout).toBe("ENOSPC\n");
});

test("exception diagnostics are bounded before they reach the host", async () => {
  const raw = await rawBridge();
  const handle = raw.context.unwrapResult(raw.context.evalCode("const e = new Error('m'.repeat(1_000_000)); e.name = 'N'.repeat(1_000_000); e"));
  const { text } = raw.bridge.describeError(handle, 10);
  handle.dispose();
  expect(text.length).toBeLessThan(100);
  expect(text.startsWith("NNNNNNNNNN…: mmmmmmmmmm…")).toBe(true);
  const big = await run("throw new Error('x'.repeat(20_000_000));", limits(5_000));
  expect(big.result).toMatchObject({ outcome: "failed", exitCode: 1 });
  expect(big.result.stderr.bytes).toBeLessThan(20 * 1024);
  const flooded = await run("throw new Error('x'.repeat(1_000));", { limits: { timeoutMs: 1_000, memoryMiB: 128, stdioBytes: 100 } });
  expect(flooded.result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "STDIO_LIMIT" }, exitCode: null });
  expect(flooded.result.stderr).toMatchObject({ bytes: 100, truncated: true });
});

test("retains an exact UTF-8 byte prefix when output is truncated", async () => {
  const { result, resultDir } = await run("console.log('\u{1F600}');", { limits: { timeoutMs: 1_000, memoryMiB: 128, stdioBytes: 1 } });
  expect(result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "STDIO_LIMIT" } });
  expect(await readFile(join(resultDir, "stdout.bin"))).toEqual(Buffer.from([0xf0]));
});

test("reading a zero-filled file as text stays inside the guest's limits", async () => {
  const { result, stdout } = await run(`
    await Bun.write("/work/zeros", new Uint8Array(2 * 1024 * 1024));
    const text = await Bun.file("/work/zeros").text();
    console.log(text.length, text.charCodeAt(0), text.charCodeAt(text.length - 1));`, limits(10_000));
  expect(result.outcome).toBe("succeeded");
  expect(stdout).toBe(`${2 * 1024 * 1024} 0 0\n`);
  const slow = await run(`
    await Bun.write("/work/zeros", new Uint8Array(8 * 1024 * 1024));
    while (true) await Bun.file("/work/zeros").text();`, limits(300));
  expect(slow.result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" } });
});

test("decodes text like Bun: BOM removed, invalid sequences replaced", async () => {
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xed, 0xa0, 0x80, 0x62, 0xc3, 0xa9, 0xf0, 0x9f, 0x98]);
  const { stdout } = await run("console.log(JSON.stringify(await Bun.file('/input/t').text()));", { ...limits(), inputs: [{ path: "t", encoding: "base64", data: bytes.toString("base64") }] });
  expect(stdout).toBe(JSON.stringify(new TextDecoder().decode(bytes)) + "\n");
});

test("a guest that catches the deadline interruption still times out", async () => {
  const { result } = await run(`
    let caught = 0;
    while (caught < 3) { try { while (true) Bun.file("/input/x").size; } catch { caught++; } }
    console.log("escaped", caught);`, { ...limits(200), inputs: [{ path: "x", encoding: "utf8", data: "x" }] });
  expect(result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" }, exitCode: null });
});

test("a growth refusal followed by a successful retry is not OOM", async () => {
  // With this engine build and a 128 MiB cap, these allocations make
  // Emscripten's speculative growth be refused before a smaller request succeeds.
  const retried = await run("const keep = []; for (let i = 0; i < 118; i++) keep.push(new Uint8Array(1024 * 1024)); throw new Error('ordinary');", limits(10_000));
  expect(retried.result).toMatchObject({ outcome: "failed", reason: { code: "PROGRAM_EXIT" }, limitsHit: [] });
  const exhausted = await run("const keep = []; for (let i = 0; i < 122; i++) keep.push(new Uint8Array(1024 * 1024)); throw new Error('ordinary');", limits(10_000));
  expect(exhausted.result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "OOM_KILL" } });
});

test("rejection receipts stay well-formed for unpaired surrogates", async () => {
  const file = join(await directory(), "request.json"), resultDir = join(await directory(), "job");
  await writeFile(file, '{"schemaVersion":1,"code":"","\\ud800":1}');
  const result = await runWasmJob({ request: file, resultDir });
  expect(result).toMatchObject({ outcome: "rejected", reason: { code: "INVALID_REQUEST" } });
  expect(result.reason!.message.isWellFormed()).toBe(true);
  expect(validateJobResult(JSON.parse(await readFile(join(resultDir, "result.json"), "utf8"))).outcome).toBe("rejected");
});

test("OOM is classified only from refused memory growth", async () => {
  for (const code of ["throw new InternalError('out of memory');", "const e = new Error('out of memory'); e.name = 'InternalError'; throw e;"]) {
    const { result, stderr } = await run(code, limits());
    expect(result).toMatchObject({ outcome: "failed", reason: { code: "PROGRAM_EXIT" }, limitsHit: [] });
    expect(stderr).toContain("out of memory");
  }
});

async function policyFile(extra: Record<string, unknown>) {
  const path = join(await directory(), "policy.json");
  await writeFile(path, JSON.stringify({ schemaVersion: 1, revision: "wasm-test", ...extra }));
  return path;
}

test("enforces the setup and finalization deadlines", async () => {
  const setup = await run("console.log('never')", limits(), { policy: await policyFile({ fixed: { setupTimeoutMs: 1 } }) });
  expect(setup.result).toMatchObject({ outcome: "setup_failed", reason: { code: "SETUP_TIMEOUT" } });
  expect(setup.stdout).toBe("");
  const code = "for (let index = 0; index < 128; index++) await Bun.write(`/output/d${index % 8}/f${index}.txt`, 'x');";
  const finalization = await run(code, limits(), { policy: await policyFile({ fixed: { finalizationTimeoutMs: 1 } }) });
  expect(finalization.result).toMatchObject({ outcome: "succeeded", artifactsComplete: false, artifacts: [], finalizationErrors: [{ code: "COLLECTION_TIMEOUT" }] });
  expect(await Bun.file(join(finalization.resultDir, "artifacts")).exists()).toBe(false);
});

test("typed array and DataView writes copy the real view, ignoring own properties", async () => {
  const { result, resultDir } = await run(`
    const view = new Uint8Array([10, 20]).subarray(1);
    Object.defineProperty(view, "byteOffset", { value: 0 });
    Object.defineProperty(view, "buffer", { value: new Uint8Array([99]).buffer });
    await Bun.write("/output/view.bin", view);
    await Bun.write("/output/data.bin", new DataView(new Uint8Array([1, 2, 3]).buffer, 2, 1));`, limits());
  expect(result.outcome).toBe("succeeded");
  expect([...await readFile(join(resultDir, "artifacts/view.bin"))]).toEqual([20]);
  expect([...await readFile(join(resultDir, "artifacts/data.bin"))]).toEqual([3]);
});

test("artifact names that collide case-insensitively are refused before any write", async () => {
  const { result, resultDir } = await run(`await Bun.write("/output/report.txt", "a"); await Bun.write("/output/Report.txt", "b");`, limits());
  expect(result).toMatchObject({ outcome: "succeeded", artifactsComplete: false, artifacts: [] });
  expect(result.finalizationErrors).toEqual([expect.objectContaining({ code: "ARTIFACT_INVALID" })]);
  expect(await readdir(resultDir)).not.toContain("artifacts");
});

test("retained output is packed into blocks regardless of the number of writes", () => {
  const output = new BoundedOutput(200_000, () => {});
  for (let index = 0; index < 150_000; index++) output.write(0, "\n");
  expect(output.chunks[0].length).toBe(3);
  expect(Buffer.concat(output.chunks[0]).equals(Buffer.alloc(150_000, "\n"))).toBe(true);
  expect(output.bytes[0]).toBe(150_000);
});
