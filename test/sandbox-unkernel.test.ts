import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { sandboxCli } from "../src/sandbox/cli.ts";
import { validateJobResult, type JobRequest } from "../src/sandbox/contract.ts";
import { createUnkernelRunner } from "../src/sandbox/sdk.ts";
import { opensslAvailable, startHttpsServer, type TestHttpsServer } from "./support/https-server.ts";
import { loadGuestFileForTesting, readGuestFile, runUnkernelJob, runUnkernelJobWithTestHooks, UNKERNEL_SHIM_REVISION, UNKERNEL_VERSION, unkernelEnvironmentDescriptor, unkernelEnvironmentDigest } from "../src/sandbox/unkernel.ts";

// Jobs that boot a guest need local guest files. Fetch them with
//   bun scripts/unkernel-assets.ts
// and set the two variables with its --print image / --print bun modes. Without them those tests are skipped.
const guestImage = process.env.BUNC_UNKERNEL_IMAGE, guestBun = process.env.BUNC_UNKERNEL_BUN;
const assets = Boolean(guestImage && guestBun);
if (!assets) console.warn("sandbox-unkernel: BUNC_UNKERNEL_IMAGE and BUNC_UNKERNEL_BUN are not set; guest tests are skipped (run bun scripts/unkernel-assets.ts)");

const repo = resolve(import.meta.dir, "..");
const temporary: string[] = [];
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true }); });
async function directory() { const path = await mkdtemp(join(tmpdir(), "bunc-unkernel-")); temporary.push(path); return path; }
const limits = (timeoutMs = 10_000, extra: Partial<NonNullable<JobRequest["limits"]>> = {}) => ({ limits: { timeoutMs, memoryMiB: 256, stdioBytes: 65_536, ...extra } });

type Hooks = Parameters<typeof runUnkernelJobWithTestHooks>[1];
async function run(code: string, extra: Partial<JobRequest> = {}, options: { signal?: AbortSignal; guestImage?: string; guestBun?: string; hooks?: Hooks; allowNetwork?: boolean } = {}) {
  const resultDir = join(await directory(), "job");
  const result = await runUnkernelJobWithTestHooks({ request: { schemaVersion: 1, code, ...extra }, resultDir, guestImage: options.guestImage ?? guestImage!, guestBun: options.guestBun ?? guestBun!, signal: options.signal, allowNetwork: options.allowNetwork }, options.hooks ?? {});
  expect(validateJobResult(JSON.parse(await readFile(join(resultDir, "result.json"), "utf8")))).toEqual(result);
  const stdout = await readFile(join(resultDir, "stdout.bin"), "utf8"), stderr = await readFile(join(resultDir, "stderr.bin"), "utf8");
  return { result, resultDir, stdout, stderr };
}

test("describes the environment by unkernel release, guest file digests, and shim revision", async () => {
  const digests = { guestImage: `sha256:${"a".repeat(64)}`, guestBun: `sha256:${"b".repeat(64)}` };
  expect(unkernelEnvironmentDescriptor(digests)).toEqual({ schemaVersion: 1, backend: "unkernel", engine: `unkernel@${UNKERNEL_VERSION}`, guestImageSha256: digests.guestImage, guestBunSha256: digests.guestBun, shimRevision: UNKERNEL_SHIM_REVISION });
  expect(unkernelEnvironmentDigest(digests)).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(unkernelEnvironmentDigest(digests)).not.toBe(unkernelEnvironmentDigest({ ...digests, guestBun: `sha256:${"c".repeat(64)}` }));
  expect(() => unkernelEnvironmentDescriptor({ ...digests, guestImage: "x" })).toThrow("sha256");
  const manifest = await Bun.file(join(repo, "package.json")).json();
  expect(manifest.optionalDependencies.unkernel).toBe(UNKERNEL_VERSION);
  expect(manifest.dependencies.unkernel).toBeUndefined();
});

test("CLI refuses unkernel-only and Linux-only flags in the wrong place", async () => {
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "wasm", "--guest-image", "/x", "--request", "/x", "--result-dir", "/x"])).rejects.toThrow("--guest-image requires --backend unkernel");
  await expect(sandboxCli(["run", "--experimental-sandbox", "--guest-bun", "/x"])).rejects.toThrow("--guest-bun requires --backend unkernel");
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "unkernel", "--environment", "/x", "--request", "/x", "--result-dir", "/x"])).rejects.toThrow("does not accept --environment");
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "unkernel", "--request", "/x", "--result-dir", "/x", "--guest-image", "/x"])).rejects.toThrow("requires --guest-image and --guest-bun");
  await expect(sandboxCli(["gc", "--experimental-sandbox", "--backend", "unkernel"])).rejects.toThrow("supports only sandbox run");
  for (const value of ["relative/unkernel", ""]) {
    await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "unkernel", "--request", "/x", "--result-dir", "/x", "--guest-image", "/x", "--guest-bun", "/x", "--unkernel-package", value])).rejects.toThrow("--unkernel-package must be an absolute path");
  }
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "wasm", "--request", "/x", "--result-dir", "/x", "--unkernel-package", "/x"])).rejects.toThrow("requires --backend unkernel");
  expect(() => createUnkernelRunner({ resultsRoot: "/x", guestImage: "/x", guestBun: "/x", unkernelPackage: "" })).toThrow("unkernelPackage must be an absolute path");
  await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "qemu"])).rejects.toThrow("linux, wasm, or unkernel");
  expect(() => createUnkernelRunner({ resultsRoot: "relative", guestImage: "/x", guestBun: "/x" })).toThrow("resultsRoot must be an absolute path");
  expect(() => createUnkernelRunner({ resultsRoot: "/x", guestImage: "x", guestBun: "/x" })).toThrow("guestImage must be an absolute path");
  expect(() => createUnkernelRunner({ resultsRoot: "/x", guestImage: "/x", guestBun: "/x", policy: "p" })).toThrow("policy must be an absolute path");
});

test("rejects missing, special, and badly sized guest files before booting anything", async () => {
  const root = await directory();
  const small = join(root, "small"), unaligned = join(root, "unaligned"), bunFile = join(root, "bun"), folder = join(root, "folder");
  await writeFile(small, "tiny"); await mkdir(folder);
  await writeFile(unaligned, ""); await truncate(unaligned, 1024 * 1024 + 1);
  await writeFile(bunFile, ""); await truncate(bunFile, 2 * 1024 * 1024);
  const cases: [string, string, string][] = [
    [join(root, "missing"), bunFile, "Cannot open the guest image"],
    [folder, bunFile, "must be a regular file"],
    [small, bunFile, "must be between"],
    [unaligned, bunFile, "multiple of 512"],
    [unaligned.replace("unaligned", "missing"), join(root, "missing-bun"), "Cannot open"],
  ];
  for (const [image, bun, text] of cases) {
    const { result } = await run("console.log(1)", {}, { guestImage: image, guestBun: bun });
    expect(result).toMatchObject({ outcome: "rejected", phase: "preparing", reason: { code: "ENVIRONMENT_NOT_PREPARED" }, cleanup: "not_needed", artifactsComplete: true, environmentDigest: null });
    expect(result.reason!.message).toContain(text);
  }
  await expect(readGuestFile(small, "guest image", { min: 1, max: 2 })).rejects.toThrow("must be between 1 and 2 bytes");
  expect((await readGuestFile(small, "guest image", { min: 1, max: 4 })).sha256).toBe(`sha256:${new Bun.CryptoHasher("sha256").update("tiny").digest("hex")}`);
  const aborted = new AbortController(); aborted.abort(new Error("stop reading"));
  await expect(readGuestFile(small, "guest image", { min: 1, max: 4 }, { signal: aborted.signal })).rejects.toThrow("stop reading");
});

test("reuses verified guest file bytes only while the file is unchanged; the public read never shares them", async () => {
  const path = join(await directory(), "file");
  await writeFile(path, "one!");
  const bounds = { min: 1, max: 16 };
  const first = await loadGuestFileForTesting(path, bounds, true);
  expect(await loadGuestFileForTesting(path, bounds, true)).toBe(first);
  expect(await loadGuestFileForTesting(path, bounds, false)).not.toBe(first);
  // The exported reader returns caller-owned bytes, even for a cached file.
  const owned = await readGuestFile(path, "guest file", bounds);
  expect(owned).not.toBe(first);
  expect(owned.bytes.buffer).not.toBe(first.bytes.buffer);
  owned.bytes[0] = 0x58;
  expect(new TextDecoder().decode((await loadGuestFileForTesting(path, bounds, true)).bytes)).toBe("one!");
  await writeFile(path, "two!");
  const second = await loadGuestFileForTesting(path, bounds, true);
  expect(second).not.toBe(first);
  expect(new TextDecoder().decode(second.bytes)).toBe("two!");
});

test("a guest file read stops when its signal aborts after it started", async () => {
  const root = await directory(), big = join(root, "big");
  await writeFile(big, ""); await truncate(big, 64 * 1024 * 1024);
  const controller = new AbortController();
  const reading = readGuestFile(big, "guest image", { min: 1, max: 2 ** 30 }, { signal: controller.signal });
  controller.abort(new Error("sibling failed"));
  await expect(reading).rejects.toThrow("sibling failed");
  // A job whose Bun file is missing is rejected even while the image is read.
  const { result } = await run("console.log(1)", {}, { guestImage: big, guestBun: join(root, "missing-bun") });
  expect(result).toMatchObject({ outcome: "rejected", reason: { code: "ENVIRONMENT_NOT_PREPARED" } });
  expect(result.reason!.message).toContain("Cannot open the guest Bun executable");
});

test("loads unkernel only from bunc's installation root or --unkernel-package", async () => {
  const root = await directory();
  const built = join(root, "built.js");
  const build = Bun.spawnSync([process.execPath, "build", join(repo, "src/runtime.ts"), "--target=bun", `--outfile=${built}`], { stdout: "pipe", stderr: "pipe" });
  expect(build.exitCode).toBe(0);
  expect(await readFile(built, "utf8")).not.toContain("bundledKernelUrl");
  // Decoys whose import would leave a marker file: one in the working
  // directory's node_modules, one in node_modules of a parent of the bundle.
  const marker = join(root, "decoy-imported");
  const decoy = async (at: string) => {
    await mkdir(join(at, "dist"), { recursive: true });
    await writeFile(join(at, "package.json"), JSON.stringify({ name: "unkernel", version: UNKERNEL_VERSION, type: "module", exports: { "./node": "./dist/node.mjs" } }));
    await writeFile(join(at, "dist/node.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");`);
  };
  const checkout = join(root, "untrusted");
  await decoy(join(checkout, "node_modules/unkernel"));
  await decoy(join(root, "node_modules/unkernel"));
  const detached = join(root, "copies/x/bunc.js");
  await mkdir(dirname(detached), { recursive: true });
  await Bun.write(detached, Bun.file(built));
  // A directory that only claims to be a project, not bunc.
  const other = join(root, "other/dist/bunc.js");
  await mkdir(dirname(other), { recursive: true });
  await Bun.write(other, Bun.file(built));
  await writeFile(join(root, "other/package.json"), JSON.stringify({ name: "other" }));
  await decoy(join(root, "other/node_modules/unkernel"));
  // An installation root: bunc's package.json, its bundle, and its unkernel.
  const installed = join(root, "install/dist/bunc.js");
  await mkdir(join(root, "install/dist"), { recursive: true });
  await mkdir(join(root, "install/node_modules"), { recursive: true });
  await Bun.write(installed, Bun.file(built));
  await writeFile(join(root, "install/package.json"), JSON.stringify({ name: "bunc" }));
  await symlink(join(repo, "node_modules/unkernel"), join(root, "install/node_modules/unkernel"));
  await writeFile(join(root, "request.json"), JSON.stringify({ schemaVersion: 1, code: "console.log(1)" }));
  await mkdir(join(root, "results"), { mode: 0o700 });
  const cli = (bundle: string, name: string, extra: string[] = []) => {
    const job = Bun.spawnSync([process.execPath, bundle, "sandbox", "run", "--experimental-sandbox", "--backend", "unkernel", "--request", join(root, "request.json"), "--result-dir", join(root, "results", name), "--guest-image", "/nonexistent", "--guest-bun", "/nonexistent", ...extra], {
      cwd: checkout, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, BUN_CONFIG_REGISTRY: "http://127.0.0.1:9/", BUN_INSTALL_CACHE_DIR: join(root, "cache") },
    });
    return JSON.parse(job.stdout.toString());
  };
  for (const [bundle, name] of [[detached, "detached"], [other, "other"]] as const) {
    const refused = cli(bundle, name);
    expect(refused).toMatchObject({ outcome: "setup_failed", reason: { code: "UNSUPPORTED_HOST" } });
    expect(refused.reason.message).toContain("it is not installed next to bunc");
  }
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(await readdir(join(root, "cache")).catch(() => [])).toEqual([]);
  // Loaded (the job then fails on the missing guest files): from the
  // installation root, and from an explicit package directory.
  expect(cli(installed, "installed")).toMatchObject({ outcome: "rejected", reason: { code: "ENVIRONMENT_NOT_PREPARED" } });
  expect(cli(detached, "explicit", ["--unkernel-package", join(repo, "node_modules/unkernel")])).toMatchObject({ outcome: "rejected", reason: { code: "ENVIRONMENT_NOT_PREPARED" } });
  expect(await Bun.file(marker).exists()).toBe(false);
  const missing = cli(detached, "missing", ["--unkernel-package", join(root, "nowhere")]);
  expect(missing.reason.message).toContain("cannot open the package directory");
});

test("refuses unusable unkernel package manifests", async () => {
  const root = await directory();
  const attempt = async (name: string, prepare: (directory: string) => Promise<void>) => {
    const packageDirectory = join(root, name);
    await mkdir(packageDirectory, { recursive: true });
    await prepare(packageDirectory);
    const resultDir = join(await directory(), "job");
    return runUnkernelJob({ request: { schemaVersion: 1, code: "1" }, resultDir, guestImage: "/nonexistent", guestBun: "/nonexistent", unkernelPackage: packageDirectory });
  };
  const manifest = (version: string) => JSON.stringify({ name: "unkernel", version, exports: { "./node": "./dist/node.mjs" } });
  const cases: [string, (directory: string) => Promise<void>, string][] = [
    ["wrong-version", async d => writeFile(join(d, "package.json"), manifest("0.0.1")), "tested only with"],
    ["symlink", async d => { await writeFile(join(root, "real.json"), manifest(UNKERNEL_VERSION)); await symlink(join(root, "real.json"), join(d, "package.json")); }, "cannot open"],
    ["huge", async d => { await writeFile(join(d, "package.json"), ""); await truncate(join(d, "package.json"), 2 * 1024 * 1024); }, "larger than"],
    ["directory", async d => { await mkdir(join(d, "package.json")); }, "not a regular file"],
    ["outside", async d => { await mkdir(join(root, "elsewhere"), { recursive: true }); await writeFile(join(root, "elsewhere/node.mjs"), ""); await writeFile(join(d, "package.json"), manifest(UNKERNEL_VERSION)); await mkdir(join(d, "dist")); await symlink(join(root, "elsewhere/node.mjs"), join(d, "dist/node.mjs")); }, "resolves outside the package directory"],
    ["bad-export", async d => writeFile(join(d, "package.json"), JSON.stringify({ name: "unkernel", version: UNKERNEL_VERSION, exports: { "./node": "../x.mjs" } })), "no usable"],
  ];
  for (const [name, prepare, text] of cases) {
    const result = await attempt(name, prepare);
    expect(result).toMatchObject({ outcome: "setup_failed", reason: { code: "UNSUPPORTED_HOST" } });
    expect(result.reason!.message).toContain(text);
  }
  const relative = await runUnkernelJob({ request: { schemaVersion: 1, code: "1" }, resultDir: join(await directory(), "job"), guestImage: "/x", guestBun: "/x", unkernelPackage: "relative" });
  expect(relative.reason!.message).toContain("must be an absolute path");
});

test("a request with network is refused unless the operator allows it, before any guest file is read", async () => {
  // Placeholder guest paths: the refusal comes before the guest files are opened.
  const { result } = await run("console.log(1)", { ...limits(), network: { mode: "proxy", allow: ["allowed.test"] } }, { guestImage: "/nonexistent/image", guestBun: "/nonexistent/bun" });
  expect(result).toMatchObject({ outcome: "rejected", reason: { code: "POLICY_DENIED" }, cleanup: "not_needed" });
  expect(result.reason!.message).toContain("--allow-network");
  expect(result.network).toBeUndefined();
});

describe.skipIf(!assets)("unkernel guest", () => {
  test("runs the example request as real Bun and collects its artifacts", async () => {
    const resultDir = join(await directory(), "job");
    const result = await runUnkernelJob({ request: join(repo, "examples/execute/request.json"), resultDir, guestImage: guestImage!, guestBun: guestBun! });
    expect(validateJobResult(result)).toEqual(result);
    expect(result).toMatchObject({ outcome: "succeeded", phase: "executing", exitCode: 0, signal: null, reason: null, artifactsComplete: true, cleanup: "complete", finalizationErrors: [], limitsHit: [] });
    const [image, bun] = await Promise.all([readGuestFile(guestImage!, "image", { min: 1, max: 2 ** 40 }), readGuestFile(guestBun!, "bun", { min: 1, max: 2 ** 40 })]);
    expect(result.environmentDigest).toBe(unkernelEnvironmentDigest({ guestImage: image.sha256, guestBun: bun.sha256 }));
    expect(result.metrics.cpuUsageUsec).toBeGreaterThan(0);
    expect(result.metrics.memoryPeakBytes).toBeNull();
    expect(result.artifacts.map(artifact => artifact.file)).toEqual(["artifacts/report.txt", "artifacts/result.json"]);
    expect((await readdir(resultDir)).sort()).toEqual(["artifacts", "result.json", "stderr.bin", "stdout.bin"]);
    expect(await readFile(join(resultDir, "stdout.bin"), "utf8")).toBe("done\n");
    expect(JSON.parse(await readFile(join(resultDir, "artifacts/result.json"), "utf8"))).toEqual({ sum: 6 });
  }, 60_000);

  test("matches the Linux backend's process environment and file layout", async () => {
    const code = `
      import { hostname } from "node:os";
      import { readFileSync } from "node:fs";
      const limit = name => readFileSync("/proc/self/limits", "utf8").split("\\n").find(line => line.startsWith(name)).split(/\\s{2,}/)[1];
      console.log(JSON.stringify({
        uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(), cwd: process.cwd(), argv: process.argv.slice(1), version: Bun.version,
        env: Object.keys(process.env).sort().map(key => key + "=" + process.env[key]), hostname: hostname(),
        nofile: limit("Max open files"), main: readFileSync("/code/main.ts", "utf8").length, bunfig: readFileSync("/code/bunfig.toml", "utf8"),
        input: await Bun.file("/input/dir/a.txt").text(),
      }));
      await Bun.write("/output/sub/dir/x.bin", new Uint8Array([0, 1, 2, 255]));
      console.error("to stderr");`;
    const { result, resultDir, stdout, stderr } = await run(code, { ...limits(), inputs: [{ path: "dir/a.txt", encoding: "utf8", data: "hello" }] });
    expect(result).toMatchObject({ outcome: "succeeded", exitCode: 0 });
    const seen = JSON.parse(stdout);
    expect(seen).toMatchObject({ uid: 65532, gid: 65532, groups: [], cwd: "/work", argv: ["/code/main.ts"], hostname: "bunc-job", nofile: "256", bunfig: "", input: "hello" });
    expect(seen.env).toEqual(["HOME=/home/sandbox", "LANG=C.UTF-8", "PATH=/usr/local/bin:/usr/bin:/bin", "TMPDIR=/tmp", "TZ=UTC"]);
    expect(seen.main).toBe(Buffer.byteLength(code));
    expect(stderr).toBe("to stderr\n");
    expect(result.artifacts.map(artifact => [artifact.path, artifact.bytes])).toEqual([["sub/dir/x.bin", 4]]);
    expect([...await readFile(join(resultDir, "artifacts/sub/dir/x.bin"))]).toEqual([0, 1, 2, 255]);
  }, 60_000);

  test("a guest Bun that does not run is an unprepared environment, not a program failure", async () => {
    const broken = join(await directory(), "bun");
    // A script whose interpreter is missing from the guest image.
    await writeFile(broken, "#!/nonexistent/interpreter\n"); await truncate(broken, 2 * 1024 * 1024);
    const { result } = await run("console.log(1)", limits(), { guestBun: broken });
    expect(result).toMatchObject({ outcome: "rejected", phase: "preparing", reason: { code: "ENVIRONMENT_NOT_PREPARED" }, exitCode: null, cleanup: "complete" });
    expect(result.reason!.message).toContain("does not run in the guest image");
  }, 60_000);

  test("an uncaught exception fails with Bun's exit code and diagnostics", async () => {
    const { result, stderr } = await run("throw new Error('boom')", limits());
    expect(result).toMatchObject({ outcome: "failed", exitCode: 1, signal: null, reason: { code: "PROGRAM_EXIT" }, artifactsComplete: true });
    expect(stderr).toContain("boom");
    const exited = await run("process.exit(7)", limits());
    expect(exited.result).toMatchObject({ outcome: "failed", exitCode: 7, reason: { code: "PROGRAM_EXIT", message: "Program exited with code 7" } });
    const killed = await run("process.kill(process.pid, 'SIGSEGV')", limits());
    expect(killed.result).toMatchObject({ outcome: "failed", exitCode: null, signal: "SIGSEGV", reason: { code: "PROGRAM_SIGNAL" } });
  }, 60_000);

  test("stops a busy job at the deadline and still collects /output", async () => {
    const started = performance.now();
    const { result, resultDir } = await run("await Bun.write('/output/before.txt', 'x'); while (true) {}", limits(1_500));
    expect(result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" }, signal: "SIGKILL", artifactsComplete: true, cleanup: "complete" });
    expect(result.metrics.executeMs).toBeGreaterThanOrEqual(1_400);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(await readFile(join(resultDir, "artifacts/before.txt"), "utf8")).toBe("x");
  }, 60_000);

  test("each stdio file is an exact prefix of its own stream and the total stops at the budget", async () => {
    // Every line differs (stream tag and counter), so a reordered, repeated,
    // dropped, or misrouted chunk breaks the prefix check.
    const line = (tag: string, index: number) => `${tag}${String(index).padStart(7, "0")}\n`;
    const code = `const line = ${line.toString()}; for (let i = 0; i < 200000; i++) { process.stdout.write(line("o", i)); process.stderr.write(line("e", i)); }`;
    const { result, resultDir } = await run(code, limits(20_000, { stdioBytes: 100_000 }));
    expect(result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "STDIO_LIMIT" }, limitsHit: ["stdioBytes"] });
    expect(result.stdout.bytes + result.stderr.bytes).toBe(100_000);
    expect(result.stdout.truncated || result.stderr.truncated).toBe(true);
    const stdout = await readFile(join(resultDir, "stdout.bin"), "latin1"), stderr = await readFile(join(resultDir, "stderr.bin"), "latin1");
    const stream = (tag: string, bytes: number) => { let text = ""; for (let i = 0; text.length < bytes; i++) text += line(tag, i); return text.slice(0, bytes); };
    expect(stdout).toBe(stream("o", result.stdout.bytes));
    expect(stderr).toBe(stream("e", result.stderr.bytes));
    expect(stdout.length + stderr.length).toBe(100_000);
  }, 60_000);

  test("the program's stdin is empty and closed", async () => {
    const started = performance.now();
    const { result, stdout } = await run("const text = await Bun.stdin.text(); const fs = require('fs'); console.log(JSON.stringify({ text, target: fs.readlinkSync('/proc/self/fd/0') }));", limits(10_000));
    expect(result).toMatchObject({ outcome: "succeeded" });
    expect(JSON.parse(stdout)).toEqual({ text: "", target: "/dev/null" });
    expect(result.metrics.executeMs).toBeLessThan(5_000);
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);

  test("a guest that stops answering after the program ends is stopped by the watchdog", async () => {
    // Freeze the guest's control server (and this session with it), so the
    // stop script never answers and an aborted exec would wait forever.
    const started = performance.now();
    const { result } = await run("await Bun.write('/output/a.txt', 'x'); console.log('ran')", limits(), { hooks: { stopScript: "kill -STOP $(pgrep -x kwtty); echo unreachable" } });
    expect(performance.now() - started).toBeLessThan(30_000);
    expect(result).toMatchObject({ outcome: "runtime_failed", reason: { code: "SUPERVISOR_INTERRUPTED" }, exitCode: 0, artifactsComplete: false, artifacts: [], cleanup: "complete" });
    expect(result.reason!.message).toContain("bunc stopped the guest kernel because stopping the job's processes did not finish");
    expect(result.finalizationErrors.map(error => error.code)).toEqual(["ARTIFACT_INVALID"]);
  }, 60_000);

  test("a kill attempt made obsolete by a confirmed stop cannot stop the kernel during collection", async () => {
    // The deadline's cgroup kill hangs past finalizationTimeoutMs (5 s), the
    // stop script confirms the cgroup empty, and collection starts after
    // that first watchdog would have fired.
    const { result, resultDir } = await run("await Bun.write('/output/a.txt', 'x'); while (true) {}", limits(1_500), {
      hooks: { killScript: "echo 1 > /sys/fs/cgroup/bunc-job/cgroup.kill; sleep 60", collectionDelayMs: 6_500 },
    });
    expect(result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" }, artifactsComplete: true, finalizationErrors: [], cleanup: "complete" });
    expect(await readFile(join(resultDir, "artifacts/a.txt"), "utf8")).toBe("x");
  }, 60_000);

  test("no program verdict without the guest's final OOM counter", async () => {
    // The job is stopped, but the counter line is missing.
    const { result } = await run("console.log('ran')", limits(), { hooks: { stopScript: `echo 1 > /sys/fs/cgroup/bunc-job/cgroup.kill; sleep 0.2; echo stopped; echo "pids 0"` } });
    expect(result).toMatchObject({ outcome: "runtime_failed", reason: { code: "SUPERVISOR_INTERRUPTED" }, exitCode: 0, artifactsComplete: true });
    expect(result.reason!.message).toContain("an OOM kill cannot be ruled out");
  }, 60_000);

  test("inputs, code, and the image are read-only and the network is absent", async () => {
    const code = `
      import { writeFileSync } from "node:fs";
      import { networkInterfaces } from "node:os";
      const attempt = path => { try { writeFileSync(path, "y"); return "written"; } catch (error) { return error.code; } };
      let network;
      try { await fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(3000) }); network = "reachable"; } catch (error) { network = "failed"; }
      console.log(JSON.stringify({
        input: attempt("/input/a.txt"), newInput: attempt("/input/b.txt"), code: attempt("/code/main.ts"), bun: attempt("/opt/bunc/bun"),
        etc: attempt("/etc/passwd"), root: attempt("/x"), tmp: attempt("/tmp/x"), varTmp: attempt("/var/tmp/x"), shm: attempt("/dev/shm/x"), work: attempt("/work/x"),
        interfaces: Object.keys(networkInterfaces()), network,
      }));`;
    const { result, stdout } = await run(code, { ...limits(), inputs: [{ path: "a.txt", encoding: "utf8", data: "x" }] });
    expect(result.outcome).toBe("succeeded");
    expect(JSON.parse(stdout)).toEqual({ input: "EROFS", newInput: "EROFS", code: "EROFS", bun: "EROFS", etc: "EACCES", root: "EACCES", tmp: "written", varTmp: "written", shm: "written", work: "written", interfaces: ["lo"], network: "failed" });
  }, 60_000);

  test("the job cannot open AF_VSOCK sockets to unkernel's host listeners", async () => {
    const code = `
      import { dlopen, read } from "bun:ffi";
      const libc = dlopen("libc.so.6", { socket: { args: ["i32", "i32", "i32"], returns: "i32" }, __errno_location: { args: [], returns: "ptr" } });
      const attempt = family => { const fd = libc.symbols.socket(family, 1, 0); return fd >= 0 ? "opened" : read.i32(libc.symbols.__errno_location()); };
      const status = require("fs").readFileSync("/proc/self/status", "utf8");
      console.log(JSON.stringify({ vsock: attempt(40), unix: attempt(1), seccomp: /Seccomp:\\s+2/.test(status), noNewPrivs: /NoNewPrivs:\\s+1/.test(status) }));`;
    const { result, stdout } = await run(code, limits());
    expect(result.outcome).toBe("succeeded");
    // 97 is EAFNOSUPPORT.
    expect(JSON.parse(stdout)).toEqual({ vsock: 97, unix: "opened", seccomp: true, noNewPrivs: true });
  }, 60_000);

  test("without request.network there is no serial port, fetch is Bun's own, and it fails", async () => {
    const code = `
      import { existsSync } from "node:fs";
      let https;
      try { await fetch("https://example.com/", { signal: AbortSignal.timeout(3000) }); https = "reachable"; } catch (error) { https = "failed"; }
      console.log(JSON.stringify({ serial: existsSync("/dev/ttyACM0"), shim: existsSync("/opt/bunc/network-shim.mjs"), native: String(fetch).includes("[native code]"), https }));`;
    const { result, stdout } = await run(code, limits());
    expect(result.outcome).toBe("succeeded");
    expect(result.network).toBeUndefined();
    expect(JSON.parse(stdout)).toEqual({ serial: false, shim: false, native: true, https: "failed" });
  }, 60_000);

  describe.skipIf(!opensslAvailable)("network proxy", () => {
    let server: TestHttpsServer;
    beforeAll(async () => { server = await startHttpsServer(); });
    afterAll(() => server?.stop());
    // allowed.test and its subdomains resolve to the local test server, which
    // the hooks trust; private.allowed.test resolves to a private address.
    const hooks = (): Hooks => ({ network: {
      resolve: async hostname => [{ address: hostname.startsWith("private.") ? "10.0.0.7" : "127.0.0.1", family: 4 }],
      trustedAddresses: ["127.0.0.1"], connectPort: server.port, ca: server.ca,
    } });
    const reasonOf = `const reasonOf = async (url, init) => { try { const response = await fetch(url, init); await response.arrayBuffer(); return "ok " + response.status; } catch (error) { return error.cause?.reason ?? error.name; } };`;

    test("allowed hosts work through the shim; refusals and caps reach the guest and result.json", async () => {
      const code = `
        import { dlopen, read } from "bun:ffi";
        import { statSync } from "node:fs";
        ${reasonOf}
        const out = {};
        const echo = await fetch("https://allowed.test/echo", { method: "POST", body: "hi", headers: { "x-a": "1", host: "evil.example" } });
        out.echo = { status: echo.status, url: echo.url, ...(({ method, host, body }) => ({ method, host, body }))(await echo.json()) };
        out.big = (await (await fetch("https://api.allowed.test/bytes?n=200000")).arrayBuffer()).byteLength;
        // An aborted request frees its slot on both sides at once.
        out.aborted = await reasonOf("https://allowed.test/slow?n=3000", { signal: AbortSignal.timeout(300) });
        out.concurrent = await Promise.all([1, 2, 3].map(() => fetch("https://allowed.test/echo").then(response => response.status)));
        out.denied = await reasonOf("https://denied.example/");
        out.http = await reasonOf("http://allowed.test/");
        out.literal = await reasonOf("https://127.0.0.1/");
        out.private = await reasonOf("https://private.allowed.test/");
        out.redirectPrivate = await reasonOf("https://allowed.test/redirect?to=" + encodeURIComponent("https://private.allowed.test/"));
        out.tooLarge = await reasonOf("https://allowed.test/bytes?n=300000");
        const toEcho = "https://allowed.test/redirect?to=" + encodeURIComponent("https://allowed.test/echo");
        out.redirectManual = (await fetch(toEcho, { redirect: "manual" })).status;
        out.redirectError = await reasonOf(toEcho, { redirect: "error" });
        const device = statSync("/dev/ttyACM0");
        out.device = { mode: (device.mode & 0o777).toString(8), uid: device.uid, gid: device.gid };
        const libc = dlopen("libc.so.6", { socket: { args: ["i32", "i32", "i32"], returns: "i32" }, __errno_location: { args: [], returns: "ptr" } });
        out.vsock = libc.symbols.socket(40, 1, 0) >= 0 ? "opened" : read.i32(libc.symbols.__errno_location());
        console.log(JSON.stringify(out));`;
      const network = { mode: "proxy" as const, allow: ["allowed.test", "*.allowed.test"], maxResponseBytes: 256 * 1024 };
      const { result, stdout, stderr } = await run(code, { ...limits(30_000), network }, { allowNetwork: true, hooks: hooks() });
      expect([result.outcome, stderr]).toEqual(["succeeded", ""]);
      expect(JSON.parse(stdout)).toEqual({
        echo: { status: 200, url: "https://allowed.test/echo", method: "POST", host: "allowed.test", body: "hi" },
        big: 200_000, concurrent: [200, 200, 200],
        denied: "host_not_allowed", http: "scheme", literal: "ip_literal", private: "address_not_public", redirectPrivate: "address_not_public",
        tooLarge: "response_too_large", aborted: "TimeoutError", redirectManual: 302, redirectError: "TypeError",
        device: { mode: "660", uid: 0, gid: 65532 },
        // The proxy uses a serial port, not vsock: AF_VSOCK stays refused (EAFNOSUPPORT).
        vsock: 97,
      });
      expect(result.network).toMatchObject({
        mode: "proxy", allow: ["allowed.test", "*.allowed.test"],
        limits: { maxRequests: 16, maxRequestBytes: 65536, maxResponseBytes: 262144, requestTimeoutMs: 10000, maxConcurrent: 2 },
        // echo, big, aborted, 3 concurrent, private, redirect (2 hops), tooLarge, manual, error
        requests: 12, requestBytes: 2,
        denied: { host_not_allowed: 1, scheme: 1, ip_literal: 1, address_not_public: 2 },
        failed: { response_too_large: 1, cancelled: 1 },
      });
      expect(JSON.stringify(result.network)).not.toContain("/echo");
    }, 90_000);

    test("the request count cap holds, and a malformed frame only ends that session", async () => {
      const code = `
        import { closeSync, openSync, writeSync } from "node:fs";
        ${reasonOf}
        const fd = openSync("/dev/ttyACM0", "r+");
        writeSync(fd, new Uint8Array([0x7f, 0xff, 0xff, 0xff, 1, 0, 0, 0, 1]));
        closeSync(fd);
        const results = [];
        for (let index = 0; index < 3; index++) results.push(await reasonOf("https://allowed.test/echo"));
        console.log(JSON.stringify(results));`;
      const network = { mode: "proxy" as const, allow: ["allowed.test"], maxRequests: 2 };
      const { result, stdout } = await run(code, { ...limits(30_000), network }, { allowNetwork: true, hooks: hooks() });
      expect(result.outcome).toBe("succeeded");
      expect(JSON.parse(stdout)).toEqual(["ok 200", "ok 200", "request_limit"]);
      expect(result.network).toMatchObject({ requests: 2, responses: 2, denied: { protocol: 1, request_limit: 1 } });
    }, 90_000);

    test("the shim: an abort ends a wait for a slot, a stream body stops at the cap, and reopening after a cancel is clean", async () => {
      const code = `
        ${reasonOf}
        const out = {};
        // maxConcurrent 1: the slow request holds the only slot.
        const slow = reasonOf("https://allowed.test/slow?n=4000");
        await Bun.sleep(200);
        const waitStarted = performance.now();
        out.waiting = await reasonOf("https://allowed.test/echo", { signal: AbortSignal.timeout(200) });
        out.waitedShort = performance.now() - waitStarted < 2000;
        out.slow = await slow;
        // An endless body fails at maxRequestBytes instead of being buffered whole.
        const endless = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(16384)); } });
        out.stream = await reasonOf("https://allowed.test/echo", { method: "POST", body: endless, duplex: "half" });
        // Each cancel closes the device; the next request opens it again.
        out.reopen = [];
        for (let index = 0; index < 8; index++) {
          await reasonOf("https://allowed.test/slow?n=2000", { signal: AbortSignal.timeout(20 + index * 10) });
          out.reopen.push(await reasonOf("https://allowed.test/echo"));
        }
        console.log(JSON.stringify(out));`;
      const network = { mode: "proxy" as const, allow: ["allowed.test"], maxConcurrent: 1, maxRequests: 64 };
      const { result, stdout, stderr } = await run(code, { ...limits(30_000), network }, { allowNetwork: true, hooks: hooks() });
      expect([result.outcome, stderr]).toEqual(["succeeded", ""]);
      expect(JSON.parse(stdout)).toEqual({ waiting: "TimeoutError", waitedShort: true, slow: "ok 200", stream: "request_too_large", reopen: Array(8).fill("ok 200") });
      // The aborted waiter and the endless body never reached the host: at most
      // the slow request, 8 cancelled ones (a cancel before the frame is sent
      // sends nothing), and 8 echoes.
      expect(result.network!.requests).toBeGreaterThanOrEqual(9);
      expect(result.network!.requests).toBeLessThanOrEqual(17);
      expect(result.network!.requestBytes).toBe(0);
    }, 90_000);

    test("a job stopped at its deadline ends its network requests", async () => {
      const code = `await fetch("https://allowed.test/slow?n=20000"); console.log("unreachable");`;
      const network = { mode: "proxy" as const, allow: ["allowed.test"] };
      const { result, stdout } = await run(code, { ...limits(3_000), network: { ...network, requestTimeoutMs: 30_000 } }, { allowNetwork: true, hooks: hooks() });
      expect(result).toMatchObject({ outcome: "timed_out", reason: { code: "DEADLINE" } });
      expect(stdout).toBe("");
      expect(result.network).toMatchObject({ requests: 1, responses: 0, failed: { job_ended: 1 } });
    }, 60_000);
  });

  test("scratch inodes and open files are bounded", async () => {
    const code = `
      import { closeSync, openSync, writeFileSync } from "node:fs";
      let files = 0, fileError;
      try { for (;;) { writeFileSync("/tmp/i" + files, ""); files++; } } catch (error) { fileError = error.code; }
      const fds = []; let fdError;
      try { for (;;) fds.push(openSync("/input/a.txt", "r")); } catch (error) { fdError = error.code; }
      for (const fd of fds) closeSync(fd);
      console.log(JSON.stringify({ files, fileError, fds: fds.length, fdError }));`;
    const { result, stdout } = await run(code, { ...limits(30_000), inputs: [{ path: "a.txt", encoding: "utf8", data: "x" }] });
    expect(result.outcome).toBe("succeeded");
    const seen = JSON.parse(stdout);
    expect(seen).toMatchObject({ fileError: "ENOSPC", fdError: "EMFILE" });
    expect(seen.files).toBeGreaterThan(4_000);
    expect(seen.files).toBeLessThan(4_096);
    expect(seen.fds).toBeGreaterThan(200);
    expect(seen.fds).toBeLessThan(256);
  }, 60_000);

  test("one bounded scratch file system backs every writable location", async () => {
    const code = `
      import { writeFileSync } from "node:fs";
      const chunk = new Uint8Array(1024 * 1024);
      const fill = path => { let written = 0; try { for (;;) { writeFileSync(path + written, chunk); written++; } } catch (error) { return [written, error.code]; } };
      console.log(JSON.stringify([fill("/tmp/a"), fill("/work/b"), fill("/var/tmp/c")]));`;
    const { result, stdout } = await run(code, limits(30_000));
    expect(result.outcome).toBe("succeeded");
    const [[tmp, tmpError], [work, workError], [varTmp]] = JSON.parse(stdout);
    expect([tmpError, workError]).toEqual(["ENOSPC", "ENOSPC"]);
    expect(tmp).toBeGreaterThan(50);
    expect(tmp + work + varTmp).toBeLessThanOrEqual(64);
  }, 60_000);

  test("applies the artifact rules of the other backends", async () => {
    const cases: [string, string, string][] = [
      ["await Bun.write('/output/.hidden', 'x')", "ARTIFACT_INVALID", "Invalid artifact path"],
      ["await Bun.write('/output/a', 'x'); require('fs').symlinkSync('/etc/passwd', '/output/link')", "ARTIFACT_INVALID", "not a regular file"],
      ["await Bun.write('/output/a', 'x'); require('fs').linkSync('/output/a', '/output/b')", "ARTIFACT_INVALID", "Hardlinked"],
      ["await Bun.write('/output/Name', 'x'); await Bun.write('/output/name', 'y')", "ARTIFACT_INVALID", "case-insensitively"],
      ["const fd = require('fs').openSync('/output/sparse', 'w'); require('fs').ftruncateSync(fd, 1 << 20)", "ARTIFACT_INVALID", "Sparse"],
      ["for (let i = 0; i < 129; i++) await Bun.write('/output/f' + i, 'x')", "ARTIFACT_LIMIT", "file limit"],
      ["await Bun.write('/output/big', new Uint8Array(17 * 1024 * 1024).fill(1))", "ARTIFACT_LIMIT", "byte limit"],
      ["require('fs').mkdirSync('/output/' + Array(9).fill('d').join('/'), { recursive: true })", "ARTIFACT_INVALID", "Invalid artifact path"],
    ];
    for (const [code, reason, text] of cases) {
      const { result, resultDir } = await run(code, limits());
      expect(result).toMatchObject({ outcome: "succeeded", artifactsComplete: false, artifacts: [] });
      expect(result.finalizationErrors).toHaveLength(1);
      expect(result.finalizationErrors[0]!.code).toBe(reason as never);
      expect(result.finalizationErrors[0]!.message).toContain(text);
      expect(await readdir(resultDir)).not.toContain("artifacts");
    }
  }, 120_000);

  test("stops background processes when the program exits, before collection", async () => {
    const code = `
      Bun.spawn(["sh", "-c", "sleep 1; echo late > /output/late.txt"], { stdio: ["ignore", "ignore", "ignore"] }).unref();
      await Bun.write("/output/early.txt", "early");`;
    const { result } = await run(code, limits());
    expect(result).toMatchObject({ outcome: "succeeded", artifactsComplete: true });
    expect(result.artifacts.map(artifact => artifact.path)).toEqual(["early.txt"]);
  }, 60_000);

  test("limits the job's processes through a guest pids cgroup", async () => {
    const code = `
      const children = [];
      let error = null;
      try { for (let i = 0; i < 80; i++) children.push(Bun.spawn(["sleep", "5"])); } catch (e) { error = e.code ?? e.message; }
      console.log(children.length < 80, error !== null);
      for (const child of children) child.kill();`;
    const { result, stdout } = await run(code, limits(30_000));
    expect(result.limitsHit).toContain("pidsMax");
    expect(stdout).toBe("true true\n");
  }, 60_000);

  test("reports a guest OOM kill as memory exhaustion", async () => {
    const { result } = await run("const keep = []; for (let i = 0; i < 400; i++) keep.push(new Uint8Array(1 << 20).fill(1)); console.log(keep.length);", limits(20_000, { memoryMiB: 128 }));
    // Usually the guest OOM killer acts within a second. Once in local runs the
    // job was still running after the deadline, presumably thrashing (file
    // pages evicted and re-read); that must be a deadline, never success.
    if (result.outcome === "timed_out") expect(result.reason!.code).toBe("DEADLINE");
    else {
      expect(result).toMatchObject({ outcome: "resource_exhausted", reason: { code: "OOM_KILL" }, signal: "SIGKILL" });
      expect(result.limitsHit).toContain("memoryBytes");
    }
  }, 60_000);

  test("cancellation stops the job; the SDK and CLI share the contract", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1_500);
    const { result } = await run("while (true) {}", limits(20_000), { signal: controller.signal });
    expect(result).toMatchObject({ outcome: "cancelled", reason: { code: "CANCELLED" }, cleanup: "complete" });

    const root = await directory(), runner = createUnkernelRunner({ resultsRoot: join(root, "sdk"), guestImage: guestImage!, guestBun: guestBun! });
    const sdk = await runner.run({ schemaVersion: 1, code: "await Bun.write('/output/answer.json', JSON.stringify({ answer: 42 }));" });
    expect(sdk.outcome).toBe("succeeded");
    expect(await Bun.file(join(sdk.resultDirectory, "artifacts/answer.json")).json()).toEqual({ answer: 42 });

    const cli = Bun.spawn([process.execPath, join(repo, "src/runtime.ts"), "sandbox", "run", "--experimental-sandbox", "--backend", "unkernel",
      "--request", join(repo, "examples/execute/request.json"), "--result-dir", join(root, "cli"), "--guest-image", guestImage!, "--guest-bun", guestBun!], { stdout: "pipe", stderr: "pipe" });
    const [stdout, code] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
    expect(code).toBe(0);
    expect(validateJobResult(JSON.parse(stdout)).outcome).toBe("succeeded");
  }, 120_000);
});
