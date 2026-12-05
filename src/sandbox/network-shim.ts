// Source of the guest-side fetch shim for the unkernel backend's network
// proxy. bunc writes it to /opt/bunc/network-shim.mjs (read-only) and Bun
// preloads it only for jobs whose request has `network`. It replaces
// globalThis.fetch with a client that sends each request as one frame over
// /dev/ttyACM0 to the proxy in the bunc process (src/sandbox/network.ts) and
// returns a real Response whose body streams. The shim is a convenience,
// not a control: every check is made on the host, and a job may write to the
// device directly. Keep the frame layout in step with network.ts.

export const NETWORK_SHIM_SOURCE = String.raw`// bunc network shim (generated; see bunc src/sandbox/network-shim.ts)
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";

const DEVICE = "/dev/ttyACM0";
const REQUEST = 1, CANCEL = 2, HEAD = 0x11, BODY = 0x12, END = 0x13, ERROR = 0x14;
const MAX_HEAD = 32 * 1024;
const config = JSON.parse(readFileSync("/opt/bunc/network.json", "utf8"));
const originalFetch = globalThis.fetch;
const encoder = new TextEncoder(), decoder = new TextDecoder();

let fd = -1, reader = null, inbound = new Uint8Array(0), nextId = 1, writing = Promise.resolve();
// Settles once the last descriptor closed by closeIfIdle is cancelled and
// closed; open() waits for it, so two readers never share the device.
let closing = Promise.resolve();
const exchanges = new Map();
let active = 0;
const waiting = [];

// A slot for one request; a waiter whose signal aborts leaves the queue
// without taking a slot.
function acquire(signal) {
  if (active < config.maxConcurrent) { active++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const waiter = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
    const onAbort = () => {
      const index = waiting.indexOf(waiter);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    };
    waiting.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function release() { const next = waiting.shift(); if (next) next(); else active--; }

function frame(type, id, payload = new Uint8Array(0)) {
  const bytes = new Uint8Array(9 + payload.byteLength), view = new DataView(bytes.buffer);
  view.setUint32(0, 5 + payload.byteLength); view.setUint8(4, type); view.setUint32(5, id);
  bytes.set(payload, 9);
  return bytes;
}

// The device is opened non-blocking: Bun polls it for reads (a blocking read
// would hold a thread-pool thread after the reader is cancelled), and a full
// output buffer is retried here.
function send(bytes) {
  const descriptor = fd;
  const sent = writing.then(async () => {
    let offset = 0;
    while (offset < bytes.byteLength) {
      try { offset += writeSync(descriptor, bytes, offset, bytes.byteLength - offset); }
      catch (error) { if (error.code !== "EAGAIN") throw error; await Bun.sleep(1); }
    }
  });
  writing = sent.catch(() => {});
  return sent;
}

async function open() {
  while (fd < 0) {
    const pending = closing;
    await pending;
    if (fd >= 0 || pending !== closing) continue;
    fd = openSync(DEVICE, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
  }
  if (reader) return;
  const current = reader = Bun.file(fd).stream().getReader();
  (async () => {
    for (;;) {
      const { value, done } = await current.read();
      if (done || reader !== current) break;
      receive(value);
    }
  })().catch(error => { if (reader === current) failAll(new TypeError("fetch failed: the bunc network channel failed", { cause: error })); });
}

// Close the device when nothing is in progress, so the program can exit.
// Bun does not close a descriptor it was given, so the shim does, after
// the frames already queued for it are written.
function closeIfIdle() {
  if (exchanges.size || fd < 0) return;
  const descriptor = fd, current = reader;
  fd = -1; reader = null; inbound = new Uint8Array(0);
  writing = closing = writing.then(async () => {
    try { await current?.cancel(); } catch {}
    try { closeSync(descriptor); } catch {}
  });
}

function failAll(error) {
  for (const exchange of [...exchanges.values()]) exchange.fail(error);
}

function receive(chunk) {
  const joined = new Uint8Array(inbound.byteLength + chunk.byteLength);
  joined.set(inbound); joined.set(chunk, inbound.byteLength);
  inbound = joined;
  while (inbound.byteLength >= 9) {
    const view = new DataView(inbound.buffer, inbound.byteOffset, inbound.byteLength);
    const length = view.getUint32(0);
    if (inbound.byteLength < 4 + length) return;
    const type = view.getUint8(4), id = view.getUint32(5), payload = inbound.slice(9, 4 + length);
    inbound = inbound.subarray(4 + length);
    exchanges.get(id)?.on(type, payload);
  }
}

// Read the body, failing as soon as it passes maxRequestBytes, before the
// rest of a large stream is buffered.
async function readBody(request) {
  if (!request.body) return new Uint8Array(0);
  const chunks = [], source = request.body.getReader();
  let total = 0;
  for (;;) {
    const { value, done } = await source.read();
    if (done) break;
    total += value.byteLength;
    if (total > config.maxRequestBytes) {
      void source.cancel().catch(() => {});
      throw networkError("request_too_large", "the request body exceeds network.maxRequestBytes");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

function networkError(reason, message) {
  return new TypeError("fetch failed: " + message, { cause: { code: "BUNC_NETWORK_" + String(reason).toUpperCase(), reason } });
}

async function proxiedFetch(input, init) {
  const request = new Request(input, init);
  const protocol = new URL(request.url).protocol;
  // data:, blob:, and file: URLs never use the network; Bun handles them.
  if (protocol !== "http:" && protocol !== "https:") return originalFetch(input, init);
  const signal = request.signal;
  if (signal?.aborted) throw signal.reason;
  const body = await readBody(request);
  const redirectMode = request.redirect === "follow" ? "follow" : "manual";
  const head = encoder.encode(JSON.stringify({ method: request.method, url: request.url, headers: [...request.headers], redirect: redirectMode }));
  if (head.byteLength > MAX_HEAD) throw networkError("header", "the request head is too large");
  await acquire(signal);
  if (signal?.aborted) { release(); throw signal.reason; }
  const id = nextId++;
  const payload = new Uint8Array(4 + head.byteLength + body.byteLength);
  new DataView(payload.buffer).setUint32(0, head.byteLength);
  payload.set(head, 4); payload.set(body, 4 + head.byteLength);
  return new Promise((resolve, reject) => {
    let controller = null, settled = false, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      exchanges.delete(id);
      signal?.removeEventListener("abort", onAbort);
      release();
      closeIfIdle();
    };
    const exchange = {
      fail(error) {
        if (!settled) { settled = true; reject(error); }
        else { try { controller?.error(error); } catch {} }
        finish();
      },
      on(type, data) {
        if (type === HEAD && !settled) {
          const meta = JSON.parse(decoder.decode(data));
          const nullBody = request.method === "HEAD" || [101, 103, 204, 205, 304].includes(meta.status);
          if (request.redirect === "error" && [301, 302, 303, 307, 308].includes(meta.status)) {
            void send(frame(CANCEL, id)).catch(() => {});
            exchange.fail(new TypeError("fetch failed: unexpected redirect"));
            return;
          }
          let responseBody = nullBody ? null : new ReadableStream({
            start(c) { controller = c; },
            cancel() { if (!done) { void send(frame(CANCEL, id)).catch(() => {}); finish(); } },
          });
          const headers = new Headers(meta.headers);
          const encoding = (headers.get("content-encoding") || "").trim().toLowerCase();
          if (responseBody && (encoding === "gzip" || encoding === "deflate")) {
            responseBody = responseBody.pipeThrough(new DecompressionStream(encoding));
            headers.delete("content-encoding"); headers.delete("content-length");
          }
          const response = new Response(responseBody, { status: meta.status, statusText: meta.statusText, headers });
          Object.defineProperty(response, "url", { value: meta.url });
          Object.defineProperty(response, "redirected", { value: meta.redirected });
          settled = true;
          resolve(response);
        } else if (type === BODY) {
          try { controller?.enqueue(data); } catch {}
        } else if (type === END) {
          try { controller?.close(); } catch {}
          finish();
        } else if (type === ERROR) {
          const detail = JSON.parse(decoder.decode(data));
          exchange.fail(networkError(detail.reason, detail.message));
        }
      },
    };
    const onAbort = () => {
      if (done) return;
      void send(frame(CANCEL, id)).catch(() => {});
      exchange.fail(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    exchanges.set(id, exchange);
    open().then(
      // A request aborted while the device was opening sends nothing; the
      // device is closed again if nothing else uses it.
      () => { if (done) { closeIfIdle(); return; } return send(frame(REQUEST, id, payload)).catch(error => exchange.fail(new TypeError("fetch failed: the bunc network channel failed", { cause: error }))); },
      error => exchange.fail(new TypeError("fetch failed: the bunc network channel is unavailable", { cause: error })),
    );
  });
}

Object.defineProperty(globalThis, "fetch", { value: proxiedFetch, writable: true, configurable: true, enumerable: false });
`;
