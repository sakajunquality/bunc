import { parseArgs } from "node:util";
import { resolve, join, basename, dirname, isAbsolute } from "node:path";
import { lstat, realpath, rm } from "node:fs/promises";
import { dlopen, ptr, read } from "bun:ffi";
import { prepareEnvironment, parseEnvironmentDescriptor, inspectPreparedCache, removeIncompletePreparations, removePreparedEnvironments } from "./environment.ts";
import { acquireStateRoot, recoverAbandonedJobs, preparedEnvironmentReferences } from "./state.ts";
import { doctorLinuxSandbox, recoverLinuxSandbox } from "./linux.ts";
import { runJob } from "./supervisor.ts";
import type { JobResult } from "./contract.ts";
import { readOperatorJSON } from "./operator.ts";
import { createPreparationExecutor, recoverPreparationResources } from "./preparation.ts";

export const sandboxHelp = `Usage:
  bunc sandbox doctor --experimental-sandbox [--cgroup-parent PATH]
  bunc sandbox prepare --experimental-sandbox --layout PATH --environment FILE [--state-root PATH]
  bunc sandbox run --experimental-sandbox --environment FILE --request FILE --result-dir PATH [--policy FILE] [--state-root PATH] [--cgroup-parent PATH]
  bunc sandbox run --experimental-sandbox --backend wasm --request FILE --result-dir PATH [--policy FILE]
  bunc sandbox run --experimental-sandbox --backend unkernel --request FILE --result-dir PATH [--policy FILE] --guest-image FILE --guest-bun FILE [--unkernel-package DIR] [--allow-network]
  bunc sandbox serve --experimental-sandbox --backend wasm|unkernel --results-dir PATH [--port N] [--hostname ADDR] [--policy FILE]
      [--guest-image FILE --guest-bun FILE [--unkernel-package DIR] [--allow-network]]
  bunc sandbox gc --experimental-sandbox [--state-root PATH] [--cgroup-parent PATH]
  bunc sandbox cache --experimental-sandbox [--state-root PATH] [--remove KEY]

Experimental offline Bun jobs for disposable Linux laboratories.
No production isolation or hostile-image compatibility is claimed.
The trusted operator configures paths; an agent supplies only request JSON.
--backend wasm runs JavaScript in an in-process QuickJS/WebAssembly engine without
privileges (tested on macOS arm64 and Linux arm64; not Windows). It is not
Bun-compatible and not an isolation boundary.
--backend unkernel boots a fresh Linux kernel compiled to WebAssembly (the optional,
pre-release unkernel package) in-process and runs real Bun from the operator's local
--guest-image and --guest-bun files. unkernel is loaded from node_modules of bunc's installation root,
or only from an absolute --unkernel-package DIR (never from the working directory). Tested on macOS arm64
only; not an isolation boundary.
--allow-network (unkernel only, experimental) lets requests use request.network: HTTPS to
allowlisted hosts through a proxy in the bunc process. Without it such requests are rejected.
serve (experimental) answers POST /run with one job's result bundle as a tar archive, one job
at a time (docs/SANDBOX_SERVER.md). It authenticates nobody: put it behind an authenticating
proxy. It listens on 127.0.0.1:8080 unless --hostname/--port say otherwise.
`;

/** CLI exit status shared by every backend; the SDK checks the same mapping. */
export function resultExitCode(result: JobResult): number {
  if (result.cleanup === "incomplete" || !result.artifactsComplete || result.finalizationErrors.length) return 2;
  if (result.outcome === "succeeded") return 0;
  return ["failed", "timed_out", "cancelled", "resource_exhausted"].includes(result.outcome) ? 1 : 2;
}

type InProcessValues = { request?: string; "result-dir"?: string; policy?: string; "guest-image"?: string; "guest-bun"?: string; "unkernel-package"?: string; "allow-network"?: boolean };

async function runInProcessCli(backend: "wasm" | "unkernel", values: InProcessValues): Promise<number> {
  if (!values.request || !values["result-dir"]) throw new Error(`run --backend ${backend} requires --request and --result-dir`);
  if (backend === "unkernel" && (!values["guest-image"] || !values["guest-bun"])) throw new Error("run --backend unkernel requires --guest-image and --guest-bun");
  // Validated as given: a relative or empty value must not become a path below the working directory.
  const unkernelPackage = values["unkernel-package"];
  if (unkernelPackage !== undefined && (!isAbsolute(unkernelPackage) || unkernelPackage.includes("\0"))) throw new Error("--unkernel-package must be an absolute path");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel); process.on("SIGINT", cancel);
  try {
    const common = { request: resolve(values.request), resultDir: resolve(values["result-dir"]),
      policy: values.policy ? resolve(values.policy) : undefined, signal: controller.signal };
    const result = backend === "wasm"
      ? await (await import("./wasm.ts")).runWasmJob(common)
      : await (await import("./unkernel.ts")).runUnkernelJob({ ...common, guestImage: resolve(values["guest-image"]!), guestBun: resolve(values["guest-bun"]!), unkernelPackage, allowNetwork: values["allow-network"] === true });
    console.log(JSON.stringify(result));
    return resultExitCode(result);
  } finally { process.off("SIGTERM", cancel); process.off("SIGINT", cancel); }
}

type ServeValues = InProcessValues & { "results-dir"?: string; port?: string; hostname?: string };

async function serveCli(backend: "wasm" | "unkernel", values: ServeValues): Promise<number> {
  if (values.request !== undefined || values["result-dir"] !== undefined) throw new Error("serve takes jobs over HTTP; it does not accept --request or --result-dir");
  if (!values["results-dir"]) throw new Error("serve requires --results-dir");
  if (backend === "unkernel" && (!values["guest-image"] || !values["guest-bun"])) throw new Error("serve --backend unkernel requires --guest-image and --guest-bun");
  const unkernelPackage = values["unkernel-package"];
  if (unkernelPackage !== undefined && (!isAbsolute(unkernelPackage) || unkernelPackage.includes("\0"))) throw new Error("--unkernel-package must be an absolute path");
  if (values.port !== undefined && !/^[0-9]{1,5}$/.test(values.port)) throw new Error("--port must be a TCP port number");
  const port = values.port === undefined ? undefined : Number(values.port);
  const policy = values.policy ? resolve(values.policy) : undefined;
  const { createUnkernelRunner, createWasmRunner } = await import("./sdk.ts");
  const runner = backend === "wasm"
    ? (resultsRoot: string) => createWasmRunner({ resultsRoot, policy })
    : (resultsRoot: string) => createUnkernelRunner({ resultsRoot, policy, guestImage: resolve(values["guest-image"]!), guestBun: resolve(values["guest-bun"]!), unkernelPackage, allowNetwork: values["allow-network"] === true });
  const { createSandboxServer } = await import("./server.ts");
  const server = await createSandboxServer({ runner, resultsRoot: resolve(values["results-dir"]), port, hostname: values.hostname });
  await new Promise<void>(done => {
    const stop = () => { process.off("SIGTERM", stop); process.off("SIGINT", stop); void server.stop().then(done); };
    process.on("SIGTERM", stop); process.on("SIGINT", stop);
  });
  return 0;
}

/** Replace this process so caller cancellation reaches the actual supervisor. */
function enterPrivateMountNamespace(args: string[]): never {
  const unshare = Bun.which("unshare");
  if (!unshare) throw new Error("Sandbox requires util-linux unshare");
  const entrypoint = Bun.isStandaloneExecutable ? [process.execPath] : [process.execPath, resolve(process.argv[1]!)];
  const argv = [unshare, "--mount", "--propagation", "private", ...entrypoint, "--sandbox-supervisor", ...args];
  const lib = dlopen("libc.so.6", {
    execve: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" }, strerror: { args: ["i32"], returns: "cstring" },
  });
  const buffers: Buffer[] = [];
  const c = (value: string) => { if (value.includes("\0")) throw new Error("NUL in supervisor arguments"); const b = Buffer.from(value + "\0"); buffers.push(b); return BigInt(ptr(b)); };
  const argumentsArray = new BigUint64Array([...argv.map(c), 0n]);
  // The supervisor needs only the executable search path. Guest environment is
  // independently defined by its approved fixed profile.
  const environmentArray = new BigUint64Array([c("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"), 0n]);
  lib.symbols.execve(c(unshare), ptr(argumentsArray), ptr(environmentArray));
  const message = lib.symbols.strerror(read.i32(lib.symbols.__errno_location()!));
  throw new Error(`Cannot start private mount supervisor: ${message}`);
}

export async function sandboxCli(args: string[], privateMount = false): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) { console.log(sandboxHelp); return 0; }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    "experimental-sandbox": { type: "boolean" }, environment: { type: "string" }, policy: { type: "string" },
    layout: { type: "string" }, request: { type: "string" }, "result-dir": { type: "string" },
    "state-root": { type: "string" }, "cgroup-parent": { type: "string" },
    remove: { type: "string", multiple: true }, backend: { type: "string" },
    "guest-image": { type: "string" }, "guest-bun": { type: "string" }, "unkernel-package": { type: "string" },
    "allow-network": { type: "boolean" }, "results-dir": { type: "string" }, port: { type: "string" }, hostname: { type: "string" },
  } });
  if (!values["experimental-sandbox"]) throw new Error("Sandbox commands require --experimental-sandbox; use only in a disposable Linux laboratory");
  if (values.backend !== "unkernel") {
    const unkernelOnly = (["guest-image", "guest-bun", "unkernel-package", "allow-network"] as const).filter(name => values[name] !== undefined);
    if (unkernelOnly.length) throw new Error(`--${unkernelOnly.join(", --")} requires --backend unkernel`);
  }
  const serve = positionals.length === 1 && positionals[0] === "serve";
  if (!serve) {
    const serveOnly = (["results-dir", "port", "hostname"] as const).filter(name => values[name] !== undefined);
    if (serveOnly.length) throw new Error(`--${serveOnly.join(", --")} requires sandbox serve`);
  }
  if (serve && (values.backend === undefined || values.backend === "linux")) throw new Error("sandbox serve requires --backend wasm or --backend unkernel");
  if (values.backend !== undefined && values.backend !== "linux") {
    const backend = values.backend;
    if (backend !== "wasm" && backend !== "unkernel") throw new Error("--backend must be linux, wasm, or unkernel");
    if (positionals.length !== 1 || (positionals[0] !== "run" && positionals[0] !== "serve")) throw new Error(`--backend ${backend} supports only sandbox run and sandbox serve`);
    const linuxOnly = (["environment", "state-root", "cgroup-parent", "layout", "remove"] as const).filter(name => values[name] !== undefined);
    if (linuxOnly.length) throw new Error(`--backend ${backend} does not accept --${linuxOnly.join(", --")}`);
    if (serve) return serveCli(backend, values);
    return runInProcessCli(backend, values);
  }
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch) || process.getuid?.() !== 0) throw new Error("Experimental sandbox requires root in a native Linux arm64/amd64 disposable host");
  const command = positionals[0];
  if (positionals.length !== 1 || !["doctor", "prepare", "run", "gc", "cache"].includes(command ?? "")) throw new Error("Unknown sandbox command");
  if (values.remove && command !== "cache") throw new Error("--remove is only supported by sandbox cache");
  const stateRoot = resolve(values["state-root"] ?? "/var/lib/bunc-sandbox"), cgroupParent = resolve(values["cgroup-parent"] ?? "/sys/fs/cgroup/bunc-jobs");
  if (command === "doctor") {
    const report = doctorLinuxSandbox({ cgroupParent });
    console.log(JSON.stringify(report));
    return report.ok ? 0 : 2;
  }
  if (command === "prepare") {
    if (!values.environment || !values.layout) throw new Error("prepare requires --environment and --layout");
    const descriptor = parseEnvironmentDescriptor(await readOperatorJSON(resolve(values.environment)));
    const prepared = await prepareEnvironment({ descriptor, layout: resolve(values.layout), stateRoot, preparationExecutor: createPreparationExecutor(cgroupParent) });
    console.log(JSON.stringify(prepared)); return 0;
  }
  if (command === "run") {
    if (!values.environment || !values.request || !values["result-dir"]) throw new Error("run requires --environment, --request and --result-dir");
    if (!privateMount) enterPrivateMountNamespace(args);
    const result = await runJob({ environment: resolve(values.environment), policy: values.policy ? resolve(values.policy) : undefined,
      request: resolve(values.request), resultDir: resolve(values["result-dir"]), stateRoot, cgroupParent });
    console.log(JSON.stringify(result));
    return resultExitCode(result);
  }
  const lease = await acquireStateRoot(stateRoot);
  try {
    if (command === "cache") {
      // The exclusive lifetime lease excludes active jobs/preparations. Do not
      // remove an entry referenced by an unresolved crash journal.
      const activeKeys = await preparedEnvironmentReferences(lease);
      const removed = values.remove ? await removePreparedEnvironments(lease, values.remove, activeKeys) : [];
      console.log(JSON.stringify({ removed, ...await inspectPreparedCache(stateRoot) })); return 0;
    }
    const parent = await realpath(cgroupParent);
    const preparationRecovery = await recoverPreparationResources({ stateRoot, cgroupParent: parent });
    if (!preparationRecovery.complete) throw new Error(`Preparation recovery incomplete: ${preparationRecovery.errors.join("; ")}`);
    const incompletePreparations = await removeIncompletePreparations(lease);
    const recovered = await recoverAbandonedJobs(lease, { async cleanupCgroup(resource) {
      const name = basename(resource.path);
      if (dirname(resource.path) !== parent || !/^bunc-[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw new Error("Refusing foreign cgroup in journal");
      // A crash can occur after recording intent but before acquisition. There
      // is no kernel resource to remove if that exact path is already absent.
      try { await lstat(resource.path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
      const runId = name.slice(5), jobDir = join(stateRoot, "jobs", runId);
      const config = await readOperatorJSON(join(jobDir, "worker.json")) as { ownerToken?: string; runId?: string; cgroupParent?: string };
      if (config.ownerToken !== resource.ownerToken || config.runId !== runId || config.cgroupParent !== parent) throw new Error("Cgroup ownership record mismatch");
      const cleanup = await recoverLinuxSandbox({ cgroupParent: parent, runId });
      if (!cleanup.complete) throw new Error(cleanup.errors.join("; "));
    } });
    for (const item of recovered) if (item.status === "recovered") await rm(join(stateRoot, "jobs", item.runId), { recursive: true });
    console.log(JSON.stringify({ recovered, incompletePreparations }));
    return recovered.some(item => item.status === "quarantined" || item.status === "active") ? 2 : 0;
  } finally { await lease.release(); }
}
