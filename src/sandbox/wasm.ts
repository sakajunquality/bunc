import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";
import { createEmptyJobResult, readRequest, SandboxError, validateRelativePath, validateRequest, type Artifact, type JobRequest, type JobResult, type Outcome, type ReasonCode } from "./contract.ts";
import { DEFAULT_SANDBOX_POLICY, resolveLimits, validatePolicy, type EffectiveLimits, type SandboxPolicy } from "./policy.ts";
import { decodeJobFiles, writeExclusive } from "./files.ts";
import { readOperatorJSON } from "./operator.ts";
import { ensureStreamFiles, publishResult, reserveResultDirectory, resultReservation } from "./results.ts";

/**
 * Identity of the wasm guest world. `shimRevision` must change whenever the
 * guest-visible API, virtual filesystem layout, or limit semantics change.
 */
export const WASM_ENVIRONMENT_DESCRIPTOR = Object.freeze({
  schemaVersion: 1,
  backend: "wasm",
  engine: "quickjs-emscripten-core@0.32.0",
  variant: "@jitl/quickjs-singlefile-mjs-release-sync@0.32.0",
  shimRevision: "bunc-wasm-shim-1",
});
export const WASM_ENVIRONMENT_DIGEST = digestJSON(WASM_ENVIRONMENT_DESCRIPTOR);

export interface RunWasmJobOptions {
  /** A request file path (CLI) or an already parsed request (SDK). */
  request: string | JobRequest;
  /** Optional operator policy file. */
  policy?: string;
  resultDir: string;
  signal?: AbortSignal;
}

const WASM_PAGE = 64 * 1024;
const WORKING_DIRECTORY = "/work";
const READ_ONLY_ROOTS = ["/input"] as const;
const WRITABLE_ROOTS = ["/output", "/work", "/tmp"] as const;
const MAX_GUEST_PATH_BYTES = 4096;
const JOB_BATCH = 1024;
const GUEST_STACK_BYTES = 256 * 1024;
const OUTPUT_BLOCK_BYTES = 64 * 1024;

function digestJSON(value: unknown) { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }
/** Well-formed and cut on a code-point boundary, so results always validate. */
function message(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  let end = Math.min(text.length, 2000);
  if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  return text.slice(0, end).toWellFormed();
}
const sha256 = (data: Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

class GuestFsError extends Error {
  readonly code: string;
  constructor(code: string, text: string) { super(`${code}: ${text}`); this.code = code; }
}

/**
 * In-memory guest filesystem. Paths are normalized here, on the host, and any
 * `..` component is refused rather than resolved.
 */
export class VirtualFileSystem {
  readonly files = new Map<string, Uint8Array>();
  readonly directories = new Set<string>(["/", ...READ_ONLY_ROOTS, ...WRITABLE_ROOTS]);
  private scratchBytes = 0;
  private scratchInodes = 0;
  constructor(private readonly limits: EffectiveLimits) {}

  static resolve(value: unknown): string {
    if (typeof value !== "string") throw new GuestFsError("EINVAL", "path must be a string");
    if (!value || value.includes("\0") || value.includes("\\") || Buffer.byteLength(value) > MAX_GUEST_PATH_BYTES) throw new GuestFsError("EINVAL", "invalid path");
    const parts = (value.startsWith("/") ? value : `${WORKING_DIRECTORY}/${value}`).split("/").filter(part => part && part !== ".");
    if (parts.includes("..")) throw new GuestFsError("EACCES", `path traversal is not permitted: ${value}`);
    return "/" + parts.join("/");
  }

  private static root(path: string, roots: readonly string[]): string | undefined {
    return roots.find(root => path === root || path.startsWith(root + "/"));
  }

  populate(inputs: readonly { path: string; bytes: Uint8Array }[]): void {
    for (const input of inputs) {
      const path = `/input/${input.path}`;
      const parts = path.split("/");
      for (let index = 2; index < parts.length; index++) this.directories.add(parts.slice(0, index).join("/"));
      this.files.set(path, new Uint8Array(input.bytes));
    }
  }

  read(value: unknown): Uint8Array {
    const path = VirtualFileSystem.resolve(value);
    const file = this.files.get(path);
    if (file) return file;
    if (this.directories.has(path)) throw new GuestFsError("EISDIR", `illegal operation on a directory: ${path}`);
    throw new GuestFsError("ENOENT", `no such file or directory: ${path}`);
  }

  size(value: unknown): number {
    return this.files.get(VirtualFileSystem.resolve(value))?.byteLength ?? -1;
  }

  /**
   * Validate a write of `byteLength` bytes without performing it, so callers
   * can refuse oversized data before copying it out of the engine.
   */
  plan(value: unknown, byteLength: number): { path: string; created: string[]; inodes: number; bytesAfter: number } {
    const path = VirtualFileSystem.resolve(value);
    const root = VirtualFileSystem.root(path, WRITABLE_ROOTS);
    if (!root) throw new GuestFsError(VirtualFileSystem.root(path, READ_ONLY_ROOTS) ? "EROFS" : "EACCES", `read-only or absent location: ${path}`);
    if (path === root || this.directories.has(path)) throw new GuestFsError("EISDIR", `illegal operation on a directory: ${path}`);
    if (root === "/output") {
      try { validateRelativePath(path.slice("/output/".length), "output path", { depth: this.limits.pathDepth, bytes: this.limits.pathBytes }); }
      catch { throw new GuestFsError("EINVAL", `output path is not a valid artifact path: ${path}`); }
    }
    const parts = path.split("/"), created: string[] = [];
    for (let index = root.split("/").length + 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join("/");
      if (this.files.has(parent)) throw new GuestFsError("ENOTDIR", `not a directory: ${parent}`);
      if (!this.directories.has(parent)) created.push(parent);
    }
    const previous = this.files.get(path);
    const inodes = this.scratchInodes + created.length + (previous ? 0 : 1);
    const bytesAfter = this.scratchBytes - (previous?.byteLength ?? 0) + byteLength;
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || inodes > this.limits.scratchInodes || bytesAfter > this.limits.scratchBytes) throw new GuestFsError("ENOSPC", "no space left on the scratch filesystem");
    return { path, created, inodes, bytesAfter };
  }

  /** Bytes a write to `value` may still use, after freeing the file it replaces. */
  available(value: unknown): number {
    return this.limits.scratchBytes - this.scratchBytes + (this.files.get(VirtualFileSystem.resolve(value))?.byteLength ?? 0);
  }

  write(value: unknown, bytes: Uint8Array): number {
    const plan = this.plan(value, bytes.byteLength);
    for (const directory of plan.created) this.directories.add(directory);
    this.files.set(plan.path, bytes);
    this.scratchInodes = plan.inodes; this.scratchBytes = plan.bytesAfter;
    return bytes.byteLength;
  }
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

// Evaluated once per context as a global script, before any guest code. It
// captures every intrinsic it uses so later guest changes to prototypes cannot
// alter it. Text crosses the bridge only as UTF-8 bytes in a real ArrayBuffer,
// encoded and decoded here, so per-character work runs under the engine's
// deadline and memory cap. Nothing named `host` is placed on globalThis, and
// the host still treats every value it receives from here as untrusted.
const GUEST_PRELUDE = String.raw`(function (host) {
  "use strict";
  const apply = Reflect.apply, uncurry = fn => apply(Function.prototype.bind, Function.prototype.call, [fn]);
  const freeze = Object.freeze, isView = ArrayBuffer.isView, U8 = Uint8Array, U16 = Uint16Array, AB = ArrayBuffer;
  const P = Promise, promiseResolve = P.resolve, promiseReject = P.reject, fromCharCode = String.fromCharCode;
  const charCodeAt = uncurry(String.prototype.charCodeAt), join = uncurry(Array.prototype.join);
  const u8Slice = uncurry(U8.prototype.slice), u16Subarray = uncurry(U16.prototype.subarray);
  const setAdd = uncurry(WeakSet.prototype.add), setHas = uncurry(WeakSet.prototype.has);
  // Built-in view accessors: own properties on a view cannot redirect the copy.
  const accessor = (proto, name) => uncurry(Object.getOwnPropertyDescriptor(proto, name).get), TypedArray = Object.getPrototypeOf(U8.prototype);
  const typedView = [accessor(TypedArray, "buffer"), accessor(TypedArray, "byteOffset"), accessor(TypedArray, "byteLength")];
  const dataView = [accessor(DataView.prototype, "buffer"), accessor(DataView.prototype, "byteOffset"), accessor(DataView.prototype, "byteLength")];
  const viewBytes = data => {
    let parts;
    try { parts = [typedView[0](data), typedView[1](data), typedView[2](data)]; }
    catch { parts = [dataView[0](data), dataView[1](data), dataView[2](data)]; }
    return u8Slice(new U8(parts[0], parts[1], parts[2])).buffer;
  };
  const parse = JSON.parse, stringify = JSON.stringify, toString = String, ErrorType = Error;
  const resolved = value => apply(promiseResolve, P, [value]), rejected = error => apply(promiseReject, P, [error]);
  const attempt = (fn, ...args) => { try { return resolved(apply(fn, undefined, args)); } catch (error) { return rejected(error); } };
  // UTF-8 encoding as Buffer.from(string) does it: unpaired surrogates become U+FFFD.
  const encode = text => {
    const length = text.length;
    let size = 0;
    for (let index = 0; index < length; index++) {
      const unit = charCodeAt(text, index);
      if (unit < 0x80) size += 1;
      else if (unit < 0x800) size += 2;
      else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < length && (charCodeAt(text, index + 1) & 0xfc00) === 0xdc00) { size += 4; index++; }
      else size += 3;
    }
    const bytes = new U8(size);
    let offset = 0;
    for (let index = 0; index < length; index++) {
      let point = charCodeAt(text, index);
      if (point < 0x80) { bytes[offset++] = point; continue; }
      if (point >= 0xd800 && point <= 0xdbff && index + 1 < length) {
        const next = charCodeAt(text, index + 1);
        if ((next & 0xfc00) === 0xdc00) { point = 0x10000 + ((point - 0xd800) << 10) + (next - 0xdc00); index++; }
      }
      if (point >= 0xd800 && point <= 0xdfff) point = 0xfffd;
      if (point < 0x800) { bytes[offset++] = 0xc0 | point >> 6; bytes[offset++] = 0x80 | point & 63; }
      else if (point < 0x10000) { bytes[offset++] = 0xe0 | point >> 12; bytes[offset++] = 0x80 | point >> 6 & 63; bytes[offset++] = 0x80 | point & 63; }
      else { bytes[offset++] = 0xf0 | point >> 18; bytes[offset++] = 0x80 | point >> 12 & 63; bytes[offset++] = 0x80 | point >> 6 & 63; bytes[offset++] = 0x80 | point & 63; }
    }
    return bytes.buffer;
  };
  // WHATWG UTF-8 decoding with replacement and BOM removal, as Bun's .text() does.
  const decode = buffer => {
    const bytes = new U8(buffer), length = bytes.length, units = new U16(length);
    let count = 0, needed = 0, seen = 0, point = 0, lower = 0x80, upper = 0xbf;
    let index = length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    for (; index < length; index++) {
      const byte = bytes[index];
      if (needed === 0) {
        if (byte < 0x80) units[count++] = byte;
        else if (byte >= 0xc2 && byte <= 0xdf) { needed = 1; point = byte & 0x1f; }
        else if (byte >= 0xe0 && byte <= 0xef) { if (byte === 0xe0) lower = 0xa0; if (byte === 0xed) upper = 0x9f; needed = 2; point = byte & 0xf; }
        else if (byte >= 0xf0 && byte <= 0xf4) { if (byte === 0xf0) lower = 0x90; if (byte === 0xf4) upper = 0x8f; needed = 3; point = byte & 0x7; }
        else units[count++] = 0xfffd;
        continue;
      }
      if (byte < lower || byte > upper) { needed = seen = point = 0; lower = 0x80; upper = 0xbf; units[count++] = 0xfffd; index--; continue; }
      lower = 0x80; upper = 0xbf; point = point << 6 | byte & 0x3f;
      if (++seen === needed) {
        if (point > 0xffff) { point -= 0x10000; units[count++] = 0xd800 + (point >> 10); units[count++] = 0xdc00 + (point & 0x3ff); }
        else units[count++] = point;
        needed = seen = point = 0;
      }
    }
    if (needed !== 0) units[count++] = 0xfffd;
    let text = "";
    for (let start = 0; start < count; start += 8192) text += apply(fromCharCode, undefined, u16Subarray(units, start, start + 8192 < count ? start + 8192 : count));
    return text;
  };
  const format = value => {
    if (typeof value === "string") return value;
    try {
      if (value instanceof ErrorType) return value.stack ? value.name + ": " + value.message + "\n" + value.stack : toString(value);
      const json = typeof value === "object" && value !== null ? stringify(value) : undefined;
      return json === undefined ? toString(value) : json;
    } catch { try { return toString(value); } catch { return "[unprintable]"; } }
  };
  const writer = fd => (...args) => {
    const parts = [];
    for (let index = 0; index < args.length; index++) parts[index] = format(args[index]);
    host.write(fd, encode(join(parts, " ") + "\n"));
  };
  const files = new WeakSet();
  const file = path => {
    if (typeof path !== "string") throw new TypeError("Bun.file() in the wasm backend accepts only a path string");
    const handle = freeze({
      name: path,
      get size() { const size = host.size(path); return size < 0 ? 0 : size; },
      exists: () => attempt(() => host.size(path) >= 0),
      text: () => attempt(() => decode(host.read(path))),
      json: () => attempt(() => parse(decode(host.read(path)))),
      arrayBuffer: () => attempt(() => host.read(path)),
      bytes: () => attempt(() => new U8(host.read(path))),
    });
    setAdd(files, handle);
    return handle;
  };
  const write = (destination, data) => attempt(() => {
    const path = setHas(files, destination) ? destination.name : destination;
    if (typeof path !== "string") throw new TypeError("Bun.write() in the wasm backend needs a path string or a Bun.file()");
    if (typeof data === "string") return host.writeFile(path, encode(data));
    if (data instanceof AB) return host.writeFile(path, data);
    if (isView(data)) return host.writeFile(path, viewBytes(data));
    throw new TypeError("Bun.write() in the wasm backend accepts only string, ArrayBuffer, or typed array data");
  });
  const out = writer(1), err = writer(2);
  globalThis.console = freeze({ log: out, info: out, debug: out, error: err, warn: err });
  globalThis.Bun = freeze({ file, write });
})`;

// Original functions captured before guest code runs; the host calls them to
// check values without trusting anything the guest can redefine.
// `prefix` copies the first `keep` bytes into a new buffer without species
// lookups, getters, or other guest-reachable code, so only `keep` bytes are
// allocated in the engine whatever the source size.
const HOST_INTRINSICS = `(() => {
  const AB = ArrayBuffer, U8 = Uint8Array, set = Function.prototype.call.bind(Object.getPrototypeOf(U8.prototype).set);
  const prefix = (data, keep) => { const out = new AB(keep); set(new U8(out), new U8(data, 0, keep)); return out; };
  return [Object.getOwnPropertyDescriptor(AB.prototype, "byteLength").get, String.prototype.slice, prefix];
})()`;
// Each diagnostic field (name, message, stack) is materialized up to this many UTF-16 units.
const DIAGNOSTIC_FIELD_UNITS = 16 * 1024;

type EngineModule = Awaited<ReturnType<typeof import("quickjs-emscripten-core")["newQuickJSWASMModuleFromVariant"]>>;

/** Instantiate a private engine whose whole linear memory is capped at the job memory limit. */
async function instantiateEngine(memoryBytes: number): Promise<{ engine: EngineModule; memory: WebAssembly.Memory; growthRefused: () => boolean }> {
  const [{ newQuickJSWASMModuleFromVariant, newVariant }, variant] = await Promise.all([
    import("quickjs-emscripten-core"), import("@jitl/quickjs-singlefile-mjs-release-sync"),
  ]);
  const maximum = Math.floor(memoryBytes / WASM_PAGE);
  const memory = new WebAssembly.Memory({ initial: Math.min(256, maximum), maximum });
  // Emscripten grows the heap through this JS method and retries a refused
  // speculative request with a smaller one, so only a refusal that is the most
  // recent attempt means memory is exhausted. That host observation is the only
  // evidence used for OOM classification; guest-visible errors are not.
  let refused = false;
  const grow = memory.grow.bind(memory);
  Object.defineProperty(memory, "grow", { value: (delta: number) => {
    try { const previous = grow(delta); refused = false; return previous; }
    catch (error) { refused = true; throw error; }
  } });
  const engine = await newQuickJSWASMModuleFromVariant(newVariant(variant.default, { wasmMemory: memory }));
  if (engine.getWasmMemory() !== memory) throw new Error("The wasm engine did not adopt the capped memory");
  return { engine, memory, growthRefused: () => refused };
}

class HostStop extends Error {}

export interface HostBridge {
  /** Bounded name/message/stack of a thrown value, as well-formed text. */
  describeError(handle: QuickJSHandle, budget: number): { text: string };
  release(): void;
}

/**
 * Install the guest API. Exported, with a replaceable prelude, so tests can
 * call the raw bridge. `shouldStop` is checked on every host entry.
 */
export function installHost(context: QuickJSContext, fs: VirtualFileSystem, output: BoundedOutput, shouldStop: () => boolean, prelude = GUEST_PRELUDE): HostBridge {
  const intrinsics = context.unwrapResult(context.evalCode(HOST_INTRINSICS, "bunc:intrinsics", { type: "global", strict: true }));
  const [byteLengthOf, sliceString, prefixOf] = [0, 1, 2].map(index => context.getProp(intrinsics, index)) as [QuickJSHandle, QuickJSHandle, QuickJSHandle];
  intrinsics.dispose();
  const release = () => { for (const handle of [byteLengthOf, sliceString, prefixOf]) if (handle.alive) handle.dispose(); };
  const call = (fn: QuickJSHandle, self: QuickJSHandle, ...args: QuickJSHandle[]) => {
    const result = context.callFunction(fn, self, ...args);
    if (result.error) { result.error.dispose(); throw new TypeError("invalid bridge value"); }
    return result.value;
  };
  const fail = (error: unknown) => {
    if (error instanceof HostStop) return { error: context.newError({ name: "InternalError", message: "interrupted" }) };
    const handle = context.newError({ name: error instanceof TypeError ? "TypeError" : "Error", message: message(error) });
    if (error instanceof GuestFsError) { const code = context.newString(error.code); context.setProp(handle, "code", code); code.dispose(); }
    return { error: handle };
  };
  const guarded = (fn: (...args: QuickJSHandle[]) => QuickJSHandle | void) => (...args: QuickJSHandle[]) => {
    try { if (shouldStop()) throw new HostStop("interrupted"); return fn(...args); } catch (error) { return fail(error); }
  };
  // A string's own `length` is not redefinable, so getProp is safe here.
  const length = (handle: QuickJSHandle) => {
    const value = context.getProp(handle, "length");
    try { return context.typeof(value) === "number" ? context.getNumber(value) : -1; } finally { value.dispose(); }
  };
  // getString stops at NUL and replaces lone surrogates, so a decoded path
  // whose length differs from the guest's is refused rather than truncated.
  const path = (handle: QuickJSHandle | undefined) => {
    if (!handle || context.typeof(handle) !== "string") throw new TypeError("path must be a string");
    const units = length(handle);
    if (units > MAX_GUEST_PATH_BYTES) throw new GuestFsError("EINVAL", "path is too long");
    const value = context.getString(handle);
    if (value.length !== units) throw new GuestFsError("EINVAL", "path contains NUL or unpaired surrogates");
    return value;
  };
  // The original getter throws for anything but a real, non-shared ArrayBuffer.
  const byteLength = (handle: QuickJSHandle | undefined) => {
    if (!handle) throw new TypeError("data must be an ArrayBuffer");
    const size = call(byteLengthOf, handle);
    try { if (context.typeof(size) !== "number") throw new TypeError("data must be an ArrayBuffer"); return context.getNumber(size); }
    finally { size.dispose(); }
  };
  /** Copy at most `limit` bytes of a preflighted ArrayBuffer out of the engine. */
  const copy = (handle: QuickJSHandle, size: number, limit: number) => {
    const view = context.getArrayBuffer(handle);
    try {
      if (view.value.byteLength !== size) throw new TypeError("ArrayBuffer changed size");
      return Uint8Array.prototype.slice.call(view.value, 0, Math.min(size, limit));
    } finally { view.dispose(); }
  };
  /** Copy the first `keep` bytes, allocating only `keep` bytes inside the engine. */
  const copyPrefix = (handle: QuickJSHandle, keep: number) => {
    const count = context.newNumber(keep), prefix = call(prefixOf, context.undefined, handle, count);
    count.dispose();
    try { if (byteLength(prefix) !== keep) throw new TypeError("invalid bridge value"); return copy(prefix, keep, keep); }
    finally { prefix.dispose(); }
  };
  // QuickJSContext.newArrayBuffer() copies into the result of _malloc without
  // checking it, so a failed allocation would overwrite the start of the
  // engine's memory. Allocate here, check, then let QuickJS own the block.
  const internals = context as unknown as {
    module: { _malloc(bytes: number): number; HEAPU8: Uint8Array };
    ffi: { QTS_NewArrayBuffer(ctx: number, pointer: number, length: number): number };
    ctx: { value: number };
    memory: { heapValueHandle(pointer: number): QuickJSHandle };
  };
  const newArrayBuffer = (bytes: Uint8Array) => {
    if (bytes.byteLength === 0) return context.newArrayBuffer(new ArrayBuffer(0));
    const pointer = internals.module._malloc(bytes.byteLength);
    if (!pointer) throw new RangeError("out of memory");
    // Read HEAPU8 after _malloc: memory growth replaces the view.
    internals.module.HEAPU8.set(bytes, pointer);
    const value = internals.ffi.QTS_NewArrayBuffer(internals.ctx.value, pointer, bytes.byteLength);
    if (!value) throw new RangeError("out of memory");
    const handle = internals.memory.heapValueHandle(value);
    if (context.typeof(handle) !== "object") { handle.dispose(); throw new RangeError("out of memory"); }
    return handle;
  };
  const functions: Record<string, (...args: QuickJSHandle[]) => QuickJSHandle | void> = {
    write: (fd, data) => {
      const index = fd && context.typeof(fd) === "number" && context.getNumber(fd) === 2 ? 1 : 0;
      const size = byteLength(data);
      if (output.exceeded) { output.overflow(index); return; }
      if (size === 0) return;
      // The true size, not the copy, decides overflow: it is recorded even if
      // copying the retained prefix fails inside the engine.
      const keep = Math.min(size, output.remaining);
      let bytes: Uint8Array | undefined;
      try { bytes = keep > 0 ? copyPrefix(data!, keep) : new Uint8Array(0); }
      finally { if (bytes || size > keep) output.writeBytes(index, bytes ?? new Uint8Array(0), size); }
    },
    size: target => context.newNumber(fs.size(path(target))),
    read: target => newArrayBuffer(fs.read(path(target))),
    writeFile: (target, data) => {
      const resolved = path(target), size = byteLength(data);
      fs.plan(resolved, size);
      return context.newNumber(fs.write(resolved, copy(data!, size, size)));
    },
  };
  const bounded = (value: QuickJSHandle, budget: number) => {
    const units = length(value), take = Math.max(0, Math.min(units, budget, DIAGNOSTIC_FIELD_UNITS));
    if (take === units) return context.getString(value);
    const start = context.newNumber(0), end = context.newNumber(take);
    const prefix = call(sliceString, value, start, end);
    start.dispose(); end.dispose();
    try { return context.getString(prefix) + "…"; } finally { prefix.dispose(); }
  };
  const readField = (handle: QuickJSHandle, key: string, budget: number) => {
    const value = context.getProp(handle, key);
    try { return context.typeof(value) === "string" ? bounded(value, budget) : undefined; } finally { value.dispose(); }
  };
  const describeError = (handle: QuickJSHandle, budget: number) => {
    try {
      const type = context.typeof(handle);
      if (type === "string") return { text: `Uncaught ${bounded(handle, budget)}\n`.toWellFormed() };
      if (type === "number" || type === "boolean" || type === "undefined") return { text: `Uncaught ${context.dump(handle)}\n` };
      if (type !== "object") return { text: `Uncaught ${type} value\n` };
      const name = readField(handle, "name", budget), text = readField(handle, "message", budget), stack = readField(handle, "stack", budget);
      return { text: `${name ?? "Error"}: ${text ?? ""}\n${stack ?? ""}`.toWellFormed() };
    } catch { return { text: "Uncaught exception (diagnostics unavailable)\n" }; }
  };
  const host = context.newObject();
  try {
    for (const [name, implementation] of Object.entries(functions)) {
      const handle = context.newFunction(name, guarded(implementation));
      context.setProp(host, name, handle); handle.dispose();
    }
    const setup = context.unwrapResult(context.evalCode(prelude, "bunc:prelude", { type: "global", strict: true }));
    try { context.unwrapResult(context.callFunction(setup, context.undefined, host)).dispose(); }
    finally { setup.dispose(); }
  } catch (error) { release(); throw error; }
  finally { host.dispose(); }
  return { describeError, release };
}

async function collectVirtualArtifacts(fs: VirtualFileSystem, resultDir: string, limits: EffectiveLimits, expired: () => boolean): Promise<Artifact[]> {
  const collectionError = (code: "ARTIFACT_INVALID" | "ARTIFACT_LIMIT" | "COLLECTION_TIMEOUT", text: string) => new SandboxError(code, text);
  const checkDeadline = () => { if (expired()) throw collectionError("COLLECTION_TIMEOUT", "Artifact collection exceeded the finalization deadline"); };
  const prefix = "/output/";
  const directories = [...fs.directories].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length)).sort();
  const files = [...fs.files].filter(([path]) => path.startsWith(prefix)).map(([path, bytes]) => ({ path: path.slice(prefix.length), bytes }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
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
  let total = 0;
  for (const file of files) {
    try { validateRelativePath(file.path, "artifact path", { depth: limits.pathDepth, bytes: limits.pathBytes }); }
    catch { throw collectionError("ARTIFACT_INVALID", `Invalid artifact path: ${file.path}`); }
    total += file.bytes.byteLength;
    if (total > limits.artifactBytes) throw collectionError("ARTIFACT_LIMIT", `Artifact byte limit exceeded at ${file.path}`);
  }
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

const yieldToHost = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Run one request in a fresh QuickJS-in-wasm engine inside this process. This
 * needs no privileges and is not an OS isolation boundary.
 */
export async function runWasmJob(options: RunWasmJobOptions): Promise<JobResult> {
  await reserveResultDirectory(options.resultDir, {
    reservedBytes: resultReservation(resolveLimits({ schemaVersion: 1, code: "" }, DEFAULT_SANDBOX_POLICY)),
  });
  const result = createEmptyJobResult(randomUUID());
  result.environmentDigest = WASM_ENVIRONMENT_DIGEST;
  const started = performance.now();
  let limits: EffectiveLimits | undefined, fs: VirtualFileSystem | undefined, output: BoundedOutput | undefined;
  let memory: WebAssembly.Memory | undefined, executionStarted: number | undefined, terminal = false, stopping = false;
  const decide = (outcome: Outcome, code: ReasonCode | null, text: string) => {
    if (terminal) return;
    terminal = true; result.outcome = outcome;
    result.reason = code ? { code, message: text } : null;
  };
  const cancel = () => { stopping = true; decide("cancelled", "CANCELLED", "The trusted caller cancelled this job"); };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (options.signal?.aborted) throw new SandboxError("CANCELLED", "Job cancelled before execution");
    const setupExpired = () => new SandboxError("SETUP_TIMEOUT", "Sandbox setup exceeded its deadline");
    // Setup is timed from admission. Until the operator policy is known, the
    // v1 maximum bounds it: a policy may only lower that value.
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
    limits = resolveLimits(request, policy); result.effectiveLimits = limits; result.policyDigest = digestJSON(policy);
    setupDeadline = Math.min(setupDeadline, started + limits.setupTimeoutMs);
    if (performance.now() >= setupDeadline) throw setupExpired();
    result.phase = "preparing";
    const decoded = decodeJobFiles(request, limits);
    result.codeDigest = decoded.codeDigest; result.inputsDigest = decoded.inputsDigest;
    fs = new VirtualFileSystem(limits); fs.populate(decoded.inputs);
    output = new BoundedOutput(limits.stdioBytes, () => {
      result.limitsHit.push("stdioBytes"); stopping = true;
      decide("resource_exhausted", "STDIO_LIMIT", "Combined stdout/stderr exceeded the byte budget");
    });
    const instance = await beforeSetupDeadline(instantiateEngine(limits.memoryBytes));
    memory = instance.memory;
    const runtime = instance.engine.newRuntime();
    // Without a limit, deep guest recursion exhausts the host's native stack
    // before QuickJS notices; 256 KiB keeps it a guest-visible InternalError.
    runtime.setMaxStackSize(GUEST_STACK_BYTES);
    const context = runtime.newContext();
    const growthRefused = instance.growthRefused;
    let deadline = setupDeadline, bridge: HostBridge | undefined;
    const pastDeadline = () => performance.now() >= deadline;
    const expire = () => decide("timed_out", "DEADLINE", "Execution exceeded its wall-clock budget");
    // During execution an expired deadline is recorded at once, so a guest that
    // catches the resulting error cannot go on to report success.
    const shouldStop = () => {
      if (!pastDeadline()) return stopping;
      if (executionStarted !== undefined) expire();
      return true;
    };
    runtime.setInterruptHandler(shouldStop);
    try {
      try { bridge = installHost(context, fs, output, shouldStop); }
      catch (error) { throw pastDeadline() ? setupExpired() : error; }
      if (pastDeadline()) throw setupExpired();
      if (options.signal?.aborted) throw new SandboxError("CANCELLED", "Job cancelled before execution");
      result.metrics.prepareMs = Math.round(performance.now() - started);
      result.phase = "executing";
      executionStarted = performance.now();
      deadline = executionStarted + limits.timeoutMs;
      const uncaught = (handle: QuickJSHandle) => {
        if (terminal) return;
        if (pastDeadline()) { expire(); return; }
        // Only host-observed refusal of memory growth counts as evidence; a
        // guest can construct any error name or message itself.
        if (growthRefused()) {
          result.limitsHit.push("memoryBytes");
          decide("resource_exhausted", "OOM_KILL", "The wasm engine's memory growth was refused at its limit");
          return;
        }
        // Materialize no more diagnostic text than the stdio budget can retain.
        const error = bridge!.describeError(handle, output!.remaining + 1);
        output!.write(1, error.text.endsWith("\n") ? error.text : error.text + "\n");
        if (terminal) return;
        result.exitCode = 1;
        decide("failed", "PROGRAM_EXIT", "Program threw an uncaught exception (synthesized exit code 1)");
      };
      try {
        const evaluated = context.evalCode(request.code, "/code/main.js", { type: "module", strict: true });
        if (evaluated.error) { uncaught(evaluated.error); evaluated.error.dispose(); }
        else {
          const promise = evaluated.value;
          try {
            while (!terminal) {
              const state = context.getPromiseState(promise);
              if (state.type === "rejected") { uncaught(state.error); state.error.dispose(); break; }
              if (state.type === "fulfilled") {
                if (!state.notAPromise) state.value.dispose();
                // Like a process exit, let already-queued jobs run before success.
                if (!runtime.hasPendingJob()) break;
              } else if (!runtime.hasPendingJob()) {
                decide("timed_out", "DEADLINE", "Top-level evaluation can never settle: no pending jobs remain and the wasm backend has no timers or I/O");
                break;
              }
              const jobs = runtime.executePendingJobs(JOB_BATCH);
              if (jobs.error) { uncaught(jobs.error); jobs.error.dispose(); break; }
              if (pastDeadline()) { expire(); break; }
              // Let signal handlers and AbortSignal listeners run between batches.
              await yieldToHost();
            }
          } finally { promise.dispose(); }
        }
        if (!terminal && pastDeadline()) expire();
        if (!terminal) { result.exitCode = 0; decide("succeeded", null, ""); }
      } catch (error) {
        // A host exception here is an engine trap or a bridge bug, never guest-catchable.
        if (pastDeadline()) expire();
        else if (growthRefused()) { result.limitsHit.push("memoryBytes"); decide("resource_exhausted", "OOM_KILL", `The wasm engine trapped after its memory limit refused growth: ${message(error)}`); }
        else decide("runtime_failed", "SUPERVISOR_INTERRUPTED", `The wasm engine failed: ${message(error)}`);
      }
      result.metrics.executeMs = Math.round(performance.now() - executionStarted);
    } finally {
      // The whole engine instance, including its linear memory, is discarded
      // after each job, so a failed dispose (for example after a trap) leaves
      // nothing reachable. Each step is still attempted independently.
      for (const step of [() => bridge?.release(), () => context.dispose(), () => runtime.dispose()]) {
        try { step(); } catch { /* Discarded with the instance. */ }
      }
    }
  } catch (error) {
    if (error instanceof SandboxError) {
      const rejected = ["INVALID_REQUEST", "POLICY_DENIED"].includes(error.code);
      decide(error.code === "CANCELLED" ? "cancelled" : rejected ? "rejected" : "setup_failed", error.code, message(error));
    } else decide(executionStarted === undefined ? "setup_failed" : "runtime_failed", executionStarted === undefined ? "EXEC_FAILED" : "SUPERVISOR_INTERRUPTED", message(error));
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    if (executionStarted === undefined) result.metrics.prepareMs = Math.round(performance.now() - started);
    const finalizationStarted = performance.now();
    if (memory) result.metrics.memoryPeakBytes = memory.buffer.byteLength;
    if (output) {
      for (const [index, stream] of [result.stdout, result.stderr].entries()) {
        const bytes = Buffer.concat(output.chunks[index as 0 | 1]);
        try {
          await writeExclusive(join(options.resultDir, stream.file), bytes, 0o600);
          stream.bytes = bytes.length; stream.truncated = output.truncated[index]!; stream.sha256 = sha256(bytes);
        } catch (error) {
          // As in the Linux supervisor: describe what the file actually holds,
          // never the bytes that were meant to be written.
          result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Output stream ${stream.file}: ${message(error)}` });
          stream.truncated = true;
          try {
            const handle = await open(join(options.resultDir, stream.file), constants.O_RDONLY | constants.O_NOFOLLOW);
            try { const retained = await handle.readFile(); stream.bytes = retained.length; stream.sha256 = sha256(retained); }
            finally { await handle.close(); }
          } catch (inspectionError) {
            if ((inspectionError as NodeJS.ErrnoException).code !== "ENOENT") result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Stream metadata: ${message(inspectionError)}` });
          }
        }
      }
    }
    if (fs && limits && executionStarted !== undefined) {
      const collectionDeadline = finalizationStarted + limits.finalizationTimeoutMs;
      try { result.artifacts = await collectVirtualArtifacts(fs, options.resultDir, limits, () => performance.now() >= collectionDeadline); result.artifactsComplete = true; }
      catch (error) {
        result.artifacts = []; result.artifactsComplete = false;
        result.finalizationErrors.push({ code: error instanceof SandboxError ? error.code : "ARTIFACT_INVALID", message: message(error) });
      }
    } else result.artifactsComplete = true;
    result.cleanup = memory ? "complete" : "not_needed";
    // A persistent creation failure must not prevent the receipt or keep the reservation.
    try { await ensureStreamFiles(options.resultDir, result); }
    catch (error) { result.finalizationErrors.push({ code: "CLEANUP_INCOMPLETE", message: `Output stream placeholder: ${message(error)}` }); }
    result.limitsHit = [...new Set(result.limitsHit)];
    result.metrics.finalizeMs = Math.round(performance.now() - finalizationStarted);
    await publishResult(options.resultDir, result);
  }
  return result;
}
