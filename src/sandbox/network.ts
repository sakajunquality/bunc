// Experimental host-side HTTPS proxy for the unkernel backend. The guest has
// no network interface; a job's requests reach this module as framed
// messages over one guest serial port (kwserial, /dev/ttyACM0), and this
// module makes the upstream HTTPS requests itself, after checking each one.
// See docs/SANDBOX_UNKERNEL.md ("Network proxy") for what is and is not
// enforced. Nothing here is an isolation boundary.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type * as Unkernel from "unkernel/node";
import { resolveNetworkLimits, type NetworkDenialReason, type NetworkFailureReason, type NetworkLimits, type NetworkRequest, type NetworkUsage } from "./contract.ts";

// ---------------------------------------------------------------------------
// Address classification

type Category = "public" | "unspecified" | "loopback" | "private" | "cgnat" | "link_local" | "unique_local" | "multicast" | "documentation" | "reserved";

// [network, prefix length, category]
const IPV4_RANGES: readonly [string, number, Category][] = [
  ["0.0.0.0", 8, "unspecified"], ["10.0.0.0", 8, "private"], ["100.64.0.0", 10, "cgnat"],
  ["127.0.0.0", 8, "loopback"], ["169.254.0.0", 16, "link_local"], ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "reserved"], ["192.0.2.0", 24, "documentation"], ["192.88.99.0", 24, "reserved"],
  ["192.168.0.0", 16, "private"], ["198.18.0.0", 15, "reserved"], ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"], ["224.0.0.0", 4, "multicast"], ["240.0.0.0", 4, "reserved"],
];

function parseIPv4(text: string): number | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255) return undefined;
    value = value * 256 + Number(part);
  }
  return value;
}

const IPV4_TABLE = IPV4_RANGES.map(([network, prefix, category]) => ({ base: parseIPv4(network)!, size: 2 ** (32 - prefix), category }));

function classifyIPv4(value: number): Category {
  for (const range of IPV4_TABLE) if (value >= range.base && value < range.base + range.size) return range.category;
  return "public";
}

/** Eight 16-bit groups, or undefined. Zone identifiers are refused. */
function parseIPv6(text: string): number[] | undefined {
  if (text.includes("%") || !/^[0-9a-fA-F:.]+$/.test(text)) return undefined;
  const lastColon = text.lastIndexOf(":");
  if (lastColon < 0) return undefined;
  let body = text;
  if (text.includes(".")) {
    // A dotted IPv4 tail (::ffff:127.0.0.1) becomes two groups.
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    body = `${text.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = body.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string) => part === "" ? [] : part.split(":").map(group => /^[0-9a-fA-F]{1,4}$/.test(group) ? parseInt(group, 16) : NaN);
  const head = parse(halves[0]!), rest = halves.length === 2 ? parse(halves[1]!) : [];
  if ([...head, ...rest].some(Number.isNaN)) return undefined;
  const known = head.length + rest.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return undefined;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest];
}

function classifyIPv6(groups: number[]): Category {
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const embedded = (high: number, low: number) => classifyIPv4(high * 65536 + low);
  if (a === 0 && b === 0 && c === 0 && d === 0) {
    if (e === 0 && f === 0xffff) return embedded(g, h); // IPv4-mapped ::ffff:a.b.c.d
    if (e === 0xffff && f === 0) return embedded(g, h); // IPv4-translated ::ffff:0:a.b.c.d
    if (e === 0 && f === 0 && g === 0 && h === 0) return "unspecified";
    if (e === 0 && f === 0 && g === 0 && h === 1) return "loopback";
    return "reserved"; // deprecated IPv4-compatible ::a.b.c.d and the rest of ::/64
  }
  if (a === 0x64 && b === 0xff9b) {
    if (c === 0 && d === 0 && e === 0 && f === 0) return embedded(g, h); // NAT64 well-known prefix
    if (c === 1) return "private"; // 64:ff9b:1::/48 local-use NAT64
  }
  if (a === 0x2002) return embedded(b, c); // 6to4
  if ((a & 0xfe00) === 0xfc00) return "unique_local"; // fc00::/7, includes fd00:ec2::254
  if ((a & 0xffc0) === 0xfe80) return "link_local";
  if ((a & 0xffc0) === 0xfec0) return "private"; // deprecated site-local
  if ((a & 0xff00) === 0xff00) return "multicast";
  if (a === 0x2001 && b === 0x0db8) return "documentation";
  if (a === 0x3fff && (b & 0xf000) === 0) return "documentation"; // 3fff::/20
  if (a === 0x2001 && b < 0x0200) return "reserved"; // 2001::/23 IETF protocol assignments, Teredo included
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return "reserved"; // discard-only 100::/64
  if ((a & 0xe000) !== 0x2000) return "reserved"; // outside global unicast 2000::/3
  return "public";
}

/**
 * Classify a literal IP address. Anything that is not clearly a public
 * unicast address (loopback, private, CGNAT, link-local and cloud metadata
 * addresses, unique-local, multicast, documentation, reserved, and IPv6
 * forms that embed one of those IPv4 addresses) is not "public". A string
 * that is not a canonical IPv4 or IPv6 literal is "reserved".
 */
export function classifyAddress(address: string): Category {
  const v4 = parseIPv4(address);
  if (v4 !== undefined) return classifyIPv4(v4);
  const v6 = parseIPv6(address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address);
  return v6 ? classifyIPv6(v6) : "reserved";
}

export const isPublicAddress = (address: string): boolean => classifyAddress(address) === "public";

// ---------------------------------------------------------------------------
// URL and host checks

/** Whether a URL host name (already ASCII and lowercase) matches the normalized allowlist. */
export function hostAllowed(hostname: string, allow: readonly string[]): boolean {
  for (const pattern of allow) {
    if (pattern.startsWith("*.")) { if (hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1) return true; }
    else if (hostname === pattern) return true;
  }
  return false;
}

/**
 * Check a request URL before anything is resolved: https only, port 443
 * only, no credentials, no IP literal, and an allowed host name. The WHATWG
 * URL parser has already applied IDNA, lowercasing, and IPv4 number
 * normalization (so `https://0x7f.1/` is the IP literal 127.0.0.1).
 */
export function vetUrl(text: string, allow: readonly string[]): { url: URL } | { reason: NetworkDenialReason } {
  let url: URL;
  try { url = new URL(text); } catch { return { reason: "scheme" }; }
  if (url.protocol !== "https:") return { reason: "scheme" };
  if (url.username || url.password) return { reason: "credentials" };
  if (url.port !== "" && url.port !== "443") return { reason: "port" };
  if (url.hostname.startsWith("[") || isIP(url.hostname)) return { reason: "ip_literal" };
  if (!hostAllowed(url.hostname, allow)) return { reason: "host_not_allowed" };
  return { url };
}

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/;
// Request headers bunc sets itself, or that only make sense hop by hop or for a proxy.
const STRIPPED_REQUEST_HEADERS = new Set(["host", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "expect", "accept-encoding", "http2-settings", "proxy-connection"]);
const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection", "proxy-authenticate"]);
const MAX_HEADERS = 64, MAX_HEADER_BYTES = 16 * 1024, MAX_RESPONSE_HEAD_BYTES = 64 * 1024, MAX_REDIRECTS = 5;
/** Largest JSON head of a guest request frame. */
export const MAX_REQUEST_HEAD_BYTES = 32 * 1024;

/** Validate and filter guest request headers. Undefined: refuse the request. */
export function filterRequestHeaders(value: unknown): [string, string][] | undefined {
  if (!Array.isArray(value) || value.length > MAX_HEADERS) return undefined;
  const headers: [string, string][] = [];
  let bytes = 0;
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") return undefined;
    const name = entry[0].toLowerCase(), headerValue = entry[1];
    if (!TOKEN.test(name) || /[\0\r\n]/.test(headerValue) || !/^[\t\x20-\x7e\x80-\xff]*$/.test(headerValue)) return undefined;
    bytes += name.length + headerValue.length + 4;
    if (bytes > MAX_HEADER_BYTES) return undefined;
    if (STRIPPED_REQUEST_HEADERS.has(name) || name.startsWith("proxy-")) continue;
    headers.push([name, headerValue.trim()]);
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Upstream HTTP/1.1 over TLS, connected to a vetted address

export interface ResolvedAddress { address: string; family: number }

/**
 * Internal test hooks. They are reachable only through
 * `runUnkernelJobWithTestHooks` and direct use of this module, never from
 * the request contract.
 */
export interface NetworkTestHooks {
  /** Replaces DNS resolution on the host. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Addresses treated as public although they are not (such as 127.0.0.1 for a local test server). */
  trustedAddresses?: readonly string[];
  /** Connect to this port instead of 443; URLs must still name port 443. */
  connectPort?: number;
  /** Extra trusted CA certificates (PEM) for the upstream TLS connection. */
  ca?: string;
}

class Failure extends Error {
  constructor(readonly kind: "denied" | "failed", readonly reason: NetworkDenialReason | NetworkFailureReason, text: string) { super(text); }
}
const denied = (reason: NetworkDenialReason, text: string) => new Failure("denied", reason, text);
const failed = (reason: NetworkFailureReason, text: string) => new Failure("failed", reason, text);

const CONNECT_ERRORS = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EADDRNOTAVAIL", "EPIPE"]);

/** Reads an upstream socket as a pull stream, so an unread body applies backpressure. */
class SocketReader {
  private buffer = Buffer.alloc(0);
  private done = false;
  constructor(private readonly iterator: AsyncIterator<Buffer>) {}
  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.iterator.next();
    if (next.done) { this.done = true; return false; }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : Buffer.from(next.value);
    return true;
  }
  async until(delimiter: string, max: number, what: string): Promise<Buffer> {
    for (;;) {
      const index = this.buffer.indexOf(delimiter);
      if (index >= 0) {
        // The last chunk read may carry the delimiter past the cap; the cap is strict.
        if (index > max) throw failed("upstream_protocol", `The upstream ${what} is too large`);
        const head = this.buffer.subarray(0, index); this.buffer = this.buffer.subarray(index + delimiter.length); return head;
      }
      if (this.buffer.length > max) throw failed("upstream_protocol", `The upstream ${what} is too large`);
      if (!await this.fill()) throw failed("upstream_protocol", `The upstream connection closed inside the ${what}`);
    }
  }
  /** Pass exactly `count` bytes (or, with Infinity, everything until EOF) to `sink`. */
  async pass(count: number, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = count;
    while (remaining > 0) {
      if (!this.buffer.length && !await this.fill()) {
        if (count === Infinity) return;
        throw failed("upstream_protocol", "The upstream connection closed inside the body");
      }
      const take = Math.min(remaining, this.buffer.length);
      const chunk = this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take); remaining -= take;
      await sink(chunk);
    }
  }
}

interface UpstreamResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  /** Stream the body to `sink`; at most `maxBytes` bytes are accepted. */
  body(sink: (chunk: Buffer) => Promise<void>, maxBytes: number, onBytes: (count: number) => void): Promise<void>;
  close(): void;
}

function parseResponseHead(head: Buffer): { status: number; statusText: string; headers: [string, string][] } {
  const lines = head.toString("latin1").split("\r\n");
  const match = /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: ([\t\x20-\x7e\x80-\xff]*))?$/.exec(lines[0]!);
  if (!match) throw failed("upstream_protocol", "The upstream status line is malformed");
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw failed("upstream_protocol", "An upstream header line is malformed");
    const name = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim();
    if (!TOKEN.test(name) || /[\0\r\n]/.test(value)) throw failed("upstream_protocol", "An upstream header is malformed");
    headers.push([name, value]);
  }
  if (headers.length > 256) throw failed("upstream_protocol", "The upstream response has too many headers");
  return { status: Number(match[1]), statusText: match[2] ?? "", headers };
}

async function requestUpstream(target: { url: URL; address: ResolvedAddress; method: string; headers: [string, string][]; body: Uint8Array; onBodySent: (count: number) => void }, signal: AbortSignal, hooks: NetworkTestHooks): Promise<UpstreamResponse> {
  const { url, address } = target;
  let socket: TLSSocket | undefined;
  const abort = () => socket?.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  signal.addEventListener("abort", abort, { once: true });
  const cleanup = () => { signal.removeEventListener("abort", abort); socket?.destroy(); };
  try {
    if (signal.aborted) throw signal.reason;
    // Connect to the vetted address only; the host name is used for SNI and
    // certificate verification (Node's default checkServerIdentity), and in
    // the Host header. No proxy environment variable is consulted.
    socket = tlsConnect({ host: address.address, port: hooks.connectPort ?? 443, servername: url.hostname, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" as const, rejectUnauthorized: true, ...(hooks.ca ? { ca: hooks.ca } : {}) });
    const connected = socket;
    await new Promise<void>((resolve, reject) => {
      connected.once("secureConnect", resolve);
      connected.once("error", error => {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        reject(signal.aborted ? signal.reason : CONNECT_ERRORS.has(code) ? failed("connect", `Cannot connect upstream: ${code}`) : failed("tls", `TLS with the upstream host failed: ${code || error.message}`));
      });
    });
    if (!connected.authorized) throw failed("tls", "The upstream certificate was not verified");
    const lines = [`${target.method} ${url.pathname}${url.search} HTTP/1.1`, `host: ${url.host}`, ...target.headers.map(([name, value]) => `${name}: ${value}`)];
    if (target.body.byteLength || !["GET", "HEAD", "OPTIONS", "DELETE"].includes(target.method)) lines.push(`content-length: ${target.body.byteLength}`);
    lines.push("accept-encoding: identity", "connection: close", "", "");
    connected.write(Buffer.from(lines.join("\r\n"), "latin1"));
    // Counted once the socket has taken the bytes.
    if (target.body.byteLength) connected.write(target.body, error => { if (!error) target.onBodySent(target.body.byteLength); });
    connected.on("error", () => {});
    const reader = new SocketReader(connected[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
    let head: ReturnType<typeof parseResponseHead>;
    let interim = 0;
    for (;;) {
      head = parseResponseHead(await reader.until("\r\n\r\n", MAX_RESPONSE_HEAD_BYTES, "response head"));
      if (head.status >= 200) break;
      if (head.status === 101 || ++interim > 8) throw failed("upstream_protocol", "Unexpected upstream informational responses");
    }
    const bodyless = target.method === "HEAD" || head.status === 204 || head.status === 304;
    // Only no Transfer-Encoding or exactly "chunked": any other coding (such
    // as "gzip, chunked") would have to be decoded, so it is refused.
    const encodings = head.headers.filter(([name]) => name === "transfer-encoding").map(([, value]) => value.trim().toLowerCase());
    const lengths = [...new Set(head.headers.filter(([name]) => name === "content-length").map(([, value]) => value))];
    if (lengths.length > 1 || (lengths.length === 1 && !/^[0-9]{1,15}$/.test(lengths[0]!))) throw failed("upstream_protocol", "The upstream Content-Length is invalid");
    if (encodings.length > 1 || (encodings.length === 1 && encodings[0] !== "chunked")) throw failed("upstream_protocol", "Unsupported upstream Transfer-Encoding");
    const chunked = encodings.length === 1;
    const declared = lengths.length ? Number(lengths[0]) : undefined;
    return {
      ...head,
      headers: head.headers.filter(([name]) => !STRIPPED_RESPONSE_HEADERS.has(name) && !(chunked && name === "content-length")),
      close: cleanup,
      async body(sink, maxBytes, onBytes) {
        if (bodyless) return;
        let total = 0;
        const counted = async (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxBytes) throw failed("response_too_large", `The response body exceeded ${maxBytes} bytes`);
          onBytes(chunk.byteLength);
          await sink(chunk);
        };
        if (!chunked && declared !== undefined && declared > maxBytes) throw failed("response_too_large", `The response body (${declared} bytes) exceeds ${maxBytes} bytes`);
        if (chunked) {
          for (;;) {
            const line = (await reader.until("\r\n", 1024, "chunk size")).toString("latin1");
            const size = /^([0-9a-fA-F]{1,8})(?:[ \t]*;.*)?$/.exec(line);
            if (!size) throw failed("upstream_protocol", "An upstream chunk size is malformed");
            const length = parseInt(size[1]!, 16);
            if (length === 0) {
              // The body ends only at the empty line after any trailers
              // (RFC 9112, section 7.1); trailers are read and dropped.
              let trailers = 0;
              for (;;) {
                const trailer = await reader.until("\r\n", MAX_RESPONSE_HEAD_BYTES - trailers, "chunked trailer section");
                if (!trailer.length) return;
                trailers += trailer.length + 2;
              }
            }
            if (total + length > maxBytes) throw failed("response_too_large", `The response body exceeded ${maxBytes} bytes`);
            await reader.pass(length, counted);
            if ((await reader.until("\r\n", 2, "chunk")).length !== 0) throw failed("upstream_protocol", "An upstream chunk is malformed");
          }
        }
        await reader.pass(declared ?? Infinity, counted);
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Frames between the guest shim and this proxy
//
// Every frame: u32 big-endian length of what follows, u8 type, u32 request id,
// payload. Guest to host: REQUEST (payload: u32 head length, JSON head, body)
// and CANCEL. Host to guest: HEAD (JSON), BODY (bytes), END, ERROR (JSON).

export const FRAME = Object.freeze({ REQUEST: 1, CANCEL: 2, HEAD: 0x11, BODY: 0x12, END: 0x13, ERROR: 0x14 });
const FRAME_HEADER = 9, BODY_FRAME_BYTES = 16 * 1024, OUTBOUND_HIGH_WATER = 128 * 1024;
/** Frames queued for the guest never exceed this, urgent ones included; a session that would go over is broken. */
export const OUTBOUND_HARD_LIMIT = OUTBOUND_HIGH_WATER + 64 * 1024;
const INBOUND_INITIAL_BYTES = 4 * 1024;

/**
 * Host DNS lookups not yet settled, over every proxy in this process. A
 * lookup outlives a cancelled request and even its job (an OS lookup cannot be
 * interrupted), so a long-lived process caps them; when the cap is reached,
 * new lookups fail at once (`lookup_limit`).
 */
export const HOST_LOOKUP_LIMIT = 16;
let hostLookupLimit = HOST_LOOKUP_LIMIT, hostLookups = 0;
/** Unsettled host lookups in this process. Exposed for tests. */
export const unsettledHostLookups = (): number => hostLookups;
/**
 * Testing only, not a supported interface: change the process-wide lookup cap; returns the previous value.
 * @internal
 */
export function setHostLookupLimitForTesting(limit: number): number { const previous = hostLookupLimit; hostLookupLimit = limit; return previous; }

export function encodeFrame(type: number, id: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const frame = new Uint8Array(FRAME_HEADER + payload.byteLength), view = new DataView(frame.buffer);
  view.setUint32(0, 5 + payload.byteLength); view.setUint8(4, type); view.setUint32(5, id);
  frame.set(payload, FRAME_HEADER);
  return frame;
}

export function createNetworkUsage(network: NetworkRequest): NetworkUsage {
  return { mode: "proxy", allow: [...network.allow], limits: { ...resolveNetworkLimits(network) }, requests: 0, responses: 0, requestBytes: 0, responseBytes: 0, denied: {}, failed: {} };
}

interface Exchange { controller: AbortController; cancelled: boolean; holdsSlot: boolean }

/** One guest open of the serial port, until its last close. */
class Session {
  // Guest bytes not yet framed, in one growable buffer: [start, end) is
  // unread. Memory stays proportional to the bytes held, however small the
  // guest's writes are.
  private inbound = new Uint8Array(INBOUND_INITIAL_BYTES);
  private start = 0;
  private end = 0;
  private outbound: Uint8Array[] = [];
  private outboundBytes = 0;
  private reader: ((frame: Uint8Array | null) => void) | undefined;
  private room: (() => void)[] = [];
  broken = false;
  closed = false;
  readonly exchanges = new Map<number, Exchange>();
  constructor(private readonly proxy: NetworkProxy) {}

  receive(data: Uint8Array): void {
    if (this.closed || this.broken) return;
    let offset = 0;
    while (offset < data.byteLength) {
      // Append at most what can complete the current frame (or its length
      // prefix), so the buffer never holds more than one frame.
      const held = this.end - this.start;
      let want: number;
      if (held < 4) want = 4 - held;
      else {
        const length = new DataView(this.inbound.buffer, this.inbound.byteOffset + this.start, 4).getUint32(0);
        want = 4 + length - held;
      }
      const count = Math.min(want, data.byteLength - offset);
      this.append(data.subarray(offset, offset + count));
      offset += count;
      if (this.end - this.start < 4) continue;
      const length = new DataView(this.inbound.buffer, this.inbound.byteOffset + this.start, 4).getUint32(0);
      if (length < 5 || length > this.proxy.maxFrameBytes) { this.breakSession(); return; }
      if (this.end - this.start < 4 + length) continue;
      const frame = this.inbound.slice(this.start, this.start + 4 + length);
      this.start = this.end = 0;
      if (this.inbound.byteLength > INBOUND_INITIAL_BYTES) this.inbound = new Uint8Array(INBOUND_INITIAL_BYTES);
      const view = new DataView(frame.buffer);
      this.proxy.dispatch(this, view.getUint8(4), view.getUint32(5), frame.subarray(FRAME_HEADER));
      if (this.broken || this.closed) return;
    }
  }
  private append(bytes: Uint8Array): void {
    if (this.end + bytes.byteLength > this.inbound.byteLength) {
      const held = this.end - this.start;
      const capacity = Math.max(held + bytes.byteLength, Math.min(this.inbound.byteLength * 2, 4 + this.proxy.maxFrameBytes));
      const grown = capacity > this.inbound.byteLength ? new Uint8Array(capacity) : this.inbound;
      grown.set(this.inbound.subarray(this.start, this.end), 0);
      this.inbound = grown; this.start = 0; this.end = held;
    }
    this.inbound.set(bytes, this.end);
    this.end += bytes.byteLength;
  }
  /** Bytes of the inbound buffer, allocated (`capacity`) and unread (`held`). Exposed for tests. */
  get inboundBuffer(): { capacity: number; held: number } { return { capacity: this.inbound.byteLength, held: this.end - this.start }; }
  /** A framing violation: drop the session's requests and ignore its input until it closes. */
  breakSession(): void {
    if (this.broken) return;
    this.broken = true;
    this.proxy.count("denied", "protocol");
    this.inbound = new Uint8Array(0); this.start = this.end = 0;
    for (const exchange of this.exchanges.values()) exchange.controller.abort(failed("cancelled", "The session broke its framing"));
    // Nothing more reaches the guest on this session: queued frames are
    // dropped, and the host stops reading for it until the guest reopens.
    this.outbound = []; this.outboundBytes = 0;
    this.reader?.(null); this.reader = undefined;
    for (const wake of this.room.splice(0)) wake();
  }
  /**
   * Queue a frame for the guest, waiting while too many bytes are queued
   * (OUTBOUND_HIGH_WATER or more, or too many for the frame to fit under
   * OUTBOUND_HARD_LIMIT); the wait ends with `signal`. Small final frames
   * (`urgent`) skip the wait, but no frame may take the queue past
   * OUTBOUND_HARD_LIMIT: a guest
   * that stops reading while it keeps sending requests (each refused at
   * once) loses the session instead of growing host memory. A broken
   * session's frames are dropped.
   */
  async send(frame: Uint8Array, signal?: AbortSignal, urgent = false): Promise<void> {
    while (!urgent && !this.closed && !this.broken && (this.outboundBytes >= OUTBOUND_HIGH_WATER || (this.outboundBytes > 0 && this.outboundBytes + frame.byteLength > OUTBOUND_HARD_LIMIT))) {
      if (signal?.aborted) throw signal.reason;
      let onAbort: (() => void) | undefined;
      await new Promise<void>(resolve => {
        this.room.push(resolve);
        onAbort = resolve;
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    if (this.closed || this.broken) return;
    if (signal?.aborted && !urgent) throw signal.reason;
    const reader = this.reader;
    if (reader) { this.reader = undefined; reader(frame); return; }
    if (this.outboundBytes + frame.byteLength > OUTBOUND_HARD_LIMIT) { this.breakSession(); return; }
    this.outbound.push(frame); this.outboundBytes += frame.byteLength;
  }
  /** Bytes queued for the guest. Exposed for tests. */
  get queuedBytes(): number { return this.outboundBytes; }
  read(): Promise<Uint8Array | null> {
    if (this.closed || this.broken) return Promise.resolve(null);
    const frame = this.outbound.shift();
    if (frame) {
      this.outboundBytes -= frame.byteLength;
      for (const wake of this.room.splice(0)) wake();
      return Promise.resolve(frame);
    }
    return new Promise(resolve => { this.reader = resolve; });
  }
  close(reason: Failure): void {
    if (this.closed) return;
    this.closed = true;
    for (const exchange of this.exchanges.values()) exchange.controller.abort(reason);
    this.outbound = []; this.outboundBytes = 0; this.inbound = new Uint8Array(0); this.start = this.end = 0;
    this.reader?.(null); this.reader = undefined;
    for (const wake of this.room.splice(0)) wake();
  }
}

export interface NetworkProxyOptions {
  network: NetworkRequest;
  hooks?: NetworkTestHooks;
}

/**
 * The host side of one job's network: a serial backend that the guest's
 * /dev/ttyACM0 is attached to, and the checks and upstream requests behind
 * it. `usage` is updated as requests are handled; `close()` stops
 * everything and is final.
 */
export class NetworkProxy {
  readonly usage: NetworkUsage;
  readonly limits: NetworkLimits;
  readonly maxFrameBytes: number;
  /** Requests a session may have open, answered or not, before it is broken. */
  readonly maxPendingExchanges: number;
  private readonly allow: readonly string[];
  private readonly hooks: NetworkTestHooks;
  private readonly trusted: Set<string>;
  private session: Session | undefined;
  private closed = false;
  private inFlight = 0;
  /** Host DNS lookups not yet settled, which a cancelled request does not end. */
  private lookups = 0;
  private lookupWaiters: (() => void)[] = [];
  readonly backend: Unkernel.SerialBackend;

  constructor(options: NetworkProxyOptions) {
    this.usage = createNetworkUsage(options.network);
    this.limits = this.usage.limits;
    this.allow = Object.freeze([...this.usage.allow]);
    this.hooks = options.hooks ?? {};
    this.trusted = new Set(this.hooks.trustedAddresses ?? []);
    this.maxFrameBytes = 5 + 4 + MAX_REQUEST_HEAD_BYTES + this.limits.maxRequestBytes;
    this.maxPendingExchanges = this.limits.maxConcurrent + 4;
    const proxy = this;
    this.backend = {
      async open() {
        proxy.session?.close(failed("cancelled", "The guest reopened the port"));
        proxy.session = proxy.closed ? undefined : new Session(proxy);
      },
      async close() { proxy.session?.close(failed("cancelled", "The guest closed the port")); proxy.session = undefined; },
      read() { return proxy.session ? proxy.session.read() : Promise.resolve(null); },
      async write(data) { proxy.session?.receive(data); },
      async setSignals() {},
      async getSignals() { return { clearToSend: true, dataSetReady: true, dataCarrierDetect: true, ringIndicator: false }; },
    };
  }

  /** The guest's current session, if the port is open. Exposed for tests. */
  get currentSession(): Session | undefined { return this.session; }

  /** Stop accepting requests and abort every request in progress (`job_ended`). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.session?.close(failed("job_ended", "The job ended"));
    this.session = undefined;
  }

  count(kind: "denied" | "failed", reason: NetworkDenialReason | NetworkFailureReason): void {
    const map = this.usage[kind] as Record<string, number>;
    map[reason] = (map[reason] ?? 0) + 1;
  }

  /** Handle one complete frame from the guest. Exposed for tests. */
  dispatch(session: Session, type: number, id: number, payload: Uint8Array): void {
    if (type === FRAME.CANCEL) {
      const exchange = session.exchanges.get(id);
      if (exchange) {
        exchange.cancelled = true;
        // The guest frees its slot at once; so does the proxy, so the next
        // request is not refused while this one is being torn down.
        this.releaseSlot(exchange);
        exchange.controller.abort(failed("cancelled", "The guest cancelled the request"));
      }
      return;
    }
    // The shim never has more than maxConcurrent requests open; a guest that
    // floods requests without reading the answers loses the session instead
    // of growing host memory.
    if (type !== FRAME.REQUEST || session.exchanges.has(id) || session.exchanges.size >= this.maxPendingExchanges) { session.breakSession(); return; }
    const controller = new AbortController();
    const exchange: Exchange = { controller, cancelled: false, holdsSlot: false };
    session.exchanges.set(id, exchange);
    void this.handle(session, id, payload, exchange).finally(() => session.exchanges.delete(id));
  }

  private releaseSlot(exchange: Exchange): void {
    if (exchange.holdsSlot) { exchange.holdsSlot = false; this.inFlight--; }
  }

  private async handle(session: Session, id: number, payload: Uint8Array, exchange: Exchange): Promise<void> {
    const timeout = setTimeout(() => exchange.controller.abort(failed("timeout", `The request exceeded ${this.limits.requestTimeoutMs} ms`)), this.limits.requestTimeoutMs);
    try {
      if (this.closed) throw failed("job_ended", "The job ended");
      if (this.inFlight >= this.limits.maxConcurrent) throw denied("concurrency_limit", `At most ${this.limits.maxConcurrent} requests may be in progress`);
      this.inFlight++; exchange.holdsSlot = true;
      const request = this.parseRequest(payload);
      await this.perform(session, id, request, exchange.controller.signal);
    } catch (error) {
      const failure = error instanceof Failure ? error
        : exchange.controller.signal.reason instanceof Failure ? exchange.controller.signal.reason
          : failed("upstream_protocol", `The request failed: ${error instanceof Error ? error.message : String(error)}`);
      // A guest cancellation is recorded, but the guest is not answered.
      this.count(failure.kind, failure.reason);
      if (!exchange.cancelled) await session.send(encodeFrame(FRAME.ERROR, id, new TextEncoder().encode(JSON.stringify({ kind: failure.kind, reason: failure.reason, message: failure.message.slice(0, 500) }))), undefined, true);
    } finally {
      clearTimeout(timeout);
      this.releaseSlot(exchange);
    }
  }

  private parseRequest(payload: Uint8Array): { method: string; url: string; headers: [string, string][]; body: Uint8Array; redirect: "follow" | "manual" } {
    if (payload.byteLength < 4) throw denied("protocol", "The request frame is malformed");
    const headLength = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
    if (headLength > MAX_REQUEST_HEAD_BYTES || 4 + headLength > payload.byteLength) throw denied("header", "The request head is too large");
    const body = payload.slice(4 + headLength);
    let head: Record<string, unknown>;
    try { head = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(4, 4 + headLength))); }
    catch { throw denied("protocol", "The request head is not JSON"); }
    if (!head || typeof head !== "object" || typeof head.method !== "string" || typeof head.url !== "string" || (head.redirect !== "follow" && head.redirect !== "manual")) throw denied("protocol", "The request head is malformed");
    const method = head.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) throw denied("method", `Method ${method.slice(0, 16)} is not allowed`);
    const headers = filterRequestHeaders(head.headers);
    if (!headers) throw denied("header", "A request header is invalid, or there are too many");
    if (body.byteLength > this.limits.maxRequestBytes) throw denied("request_too_large", `The request body exceeds ${this.limits.maxRequestBytes} bytes`);
    if ((method === "GET" || method === "HEAD") && body.byteLength) throw denied("protocol", `${method} requests cannot have a body`);
    return { method, url: head.url, headers, body, redirect: head.redirect };
  }

  /** Lookups running on the host now (settled ones excluded). Exposed for tests. */
  get activeLookups(): number { return this.lookups; }

  /**
   * Wait for one of `maxConcurrent` lookup slots. A slot is held until the
   * lookup itself settles, not until its request ends: an OS lookup cannot be
   * interrupted, so cancelled requests must not let lookups pile up.
   */
  private async acquireLookup(signal: AbortSignal): Promise<() => void> {
    while (this.lookups >= this.limits.maxConcurrent) {
      if (signal.aborted) throw signal.reason;
      let onAbort: (() => void) | undefined;
      await new Promise<void>(resolve => {
        this.lookupWaiters.push(resolve);
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (onAbort) signal.removeEventListener("abort", onAbort);
      if (signal.aborted) throw signal.reason;
    }
    if (hostLookups >= hostLookupLimit) throw failed("lookup_limit", `${hostLookupLimit} host lookups are already unsettled in this process`);
    this.lookups++; hostLookups++;
    let released = false;
    return () => {
      if (released) return;
      released = true; this.lookups--; hostLookups--;
      for (const wake of this.lookupWaiters.splice(0)) wake();
    };
  }

  private async resolve(hostname: string, signal: AbortSignal): Promise<ResolvedAddress> {
    let addresses: ResolvedAddress[];
    let onAbort: (() => void) | undefined;
    const release = await this.acquireLookup(signal);
    try {
      // IPv4 only: IPv6 upstreams are refused until they can be tested (a
      // NAT64 network may use its own translation prefix, which the
      // classifier cannot know). The IPv6 classifier stays as a second check.
      const lookup = this.hooks.resolve ?? ((name: string) => dnsLookup(name, { all: true, family: 4 }));
      let pending: Promise<ResolvedAddress[]>;
      try { pending = Promise.resolve(lookup(hostname)); } catch (error) { pending = Promise.reject(error); }
      pending.then(release, release);
      addresses = await Promise.race([pending, new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })]);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw failed("dns", `Cannot resolve the host: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
    if (!addresses.length) throw failed("dns", "The host has no addresses");
    // Every address must be IPv4 and public, so the answer cannot mix in another one.
    for (const { address } of addresses) {
      if (parseIPv4(address) === undefined) throw denied("address_not_ipv4", "The host resolves to an address that is not IPv4; IPv6 upstreams are refused");
      if (!this.trusted.has(address) && !isPublicAddress(address)) throw denied("address_not_public", `The host resolves to a ${classifyAddress(address)} address`);
    }
    return addresses[0]!;
  }

  private async perform(session: Session, id: number, request: ReturnType<NetworkProxy["parseRequest"]>, signal: AbortSignal): Promise<void> {
    let { method, headers, body } = request;
    let current = request.url, redirected = false;
    for (let hop = 0; ; hop++) {
      const vetted = vetUrl(current, this.allow);
      if ("reason" in vetted) throw denied(vetted.reason, hop ? "A redirect target was refused" : "The URL was refused");
      if (this.usage.requests >= this.limits.maxRequests) throw denied("request_limit", `The job's ${this.limits.maxRequests} requests are used up`);
      this.usage.requests++;
      const address = await this.resolve(vetted.url.hostname, signal);
      const response = await requestUpstream({ url: vetted.url, address, method, headers, body, onBodySent: count => { this.usage.requestBytes += count; } }, signal, this.hooks);
      try {
        this.usage.responses++;
        const location = response.headers.find(([name]) => name === "location")?.[1];
        if (request.redirect === "follow" && [301, 302, 303, 307, 308].includes(response.status) && location !== undefined) {
          if (hop >= MAX_REDIRECTS) throw denied("redirect_limit", `More than ${MAX_REDIRECTS} redirects`);
          let next: URL;
          try { next = new URL(location, vetted.url); } catch { throw denied("redirect_invalid", "The redirect location is not a URL"); }
          if (response.status === 303 ? method !== "HEAD" : (response.status === 301 || response.status === 302) && method === "POST") {
            method = "GET";
            body = new Uint8Array(0);
            headers = headers.filter(([name]) => !name.startsWith("content-"));
          }
          if (next.origin !== vetted.url.origin) headers = headers.filter(([name]) => name !== "authorization" && name !== "cookie");
          current = next.href; redirected = true;
          continue;
        }
        const head = { status: response.status, statusText: response.statusText, headers: response.headers, url: vetted.url.href, redirected };
        await session.send(encodeFrame(FRAME.HEAD, id, new TextEncoder().encode(JSON.stringify(head))), signal);
        await response.body(async chunk => {
          for (let offset = 0; offset < chunk.byteLength; offset += BODY_FRAME_BYTES) {
            if (signal.aborted) throw signal.reason;
            await session.send(encodeFrame(FRAME.BODY, id, chunk.subarray(offset, offset + BODY_FRAME_BYTES)), signal);
          }
        }, this.limits.maxResponseBytes, count => { this.usage.responseBytes += count; });
        if (signal.aborted) throw signal.reason;
        await session.send(encodeFrame(FRAME.END, id), signal, true);
        return;
      } finally { response.close(); }
    }
  }
}
