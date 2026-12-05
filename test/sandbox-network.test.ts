import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEmptyJobResult, NETWORK_UNSUPPORTED, normalizeHostPattern, SandboxError, validateJobResult, validateRequest, type NetworkRequest } from "../src/sandbox/contract.ts";
import { createServer as createTlsServer } from "node:tls";
import { classifyAddress, encodeFrame, filterRequestHeaders, FRAME, HOST_LOOKUP_LIMIT, hostAllowed, NetworkProxy, OUTBOUND_HARD_LIMIT, setHostLookupLimitForTesting, unsettledHostLookups, vetUrl, type NetworkTestHooks } from "../src/sandbox/network.ts";
import { NETWORK_SHIM_SOURCE } from "../src/sandbox/network-shim.ts";
import { runWasmJob } from "../src/sandbox/wasm.ts";
import { runUnkernelJob } from "../src/sandbox/unkernel.ts";
import { sandboxCli } from "../src/sandbox/cli.ts";
import { createUnkernelRunner } from "../src/sandbox/sdk.ts";
import { opensslAvailable, startHttpsServer, type TestHttpsServer } from "./support/https-server.ts";

test("classifies non-public addresses, including IPv4 embedded in IPv6", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "93.184.215.14", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8", "64:ff9b::808:808"]) expect([address, classifyAddress(address)]).toEqual([address, "public"]);
  const expected: Record<string, string> = {
    "127.0.0.1": "loopback", "127.255.255.254": "loopback", "10.1.2.3": "private", "172.16.0.1": "private", "172.31.255.255": "private",
    "192.168.1.1": "private", "100.64.0.1": "cgnat", "100.100.100.200": "cgnat", "169.254.169.254": "link_local", "0.0.0.0": "unspecified",
    "224.0.0.1": "multicast", "255.255.255.255": "reserved", "198.18.0.1": "reserved", "192.0.2.1": "documentation",
    "::": "unspecified", "::1": "loopback", "[::1]": "loopback", "fe80::1": "link_local", "fd00:ec2::254": "unique_local", "fc00::1": "unique_local",
    "ff02::1": "multicast", "fec0::1": "private", "2001:db8::1": "documentation", "2001::1": "reserved", "3fff::1": "documentation", "100::1": "reserved",
    "::ffff:127.0.0.1": "loopback", "::ffff:7f00:1": "loopback", "::FFFF:7F00:0001": "loopback", "::ffff:169.254.169.254": "link_local", "::ffff:a9fe:a9fe": "link_local",
    "0:0:0:0:0:ffff:10.0.0.1": "private", "::ffff:0:127.0.0.1": "loopback", "64:ff9b::7f00:1": "loopback", "64:ff9b::a9fe:a9fe": "link_local", "64:ff9b:1::1": "private",
    "2002:7f00:1::1": "loopback", "2002:a9fe:a9fe::": "link_local", "::127.0.0.1": "reserved", "::7f00:1": "reserved",
    "fe80::1%eth0": "reserved", "0177.0.0.1": "reserved", "127.1": "reserved", "localhost": "reserved", "1:2:3:4:5:6:7:8:9": "reserved", "1::2::3": "reserved",
  };
  for (const [address, category] of Object.entries(expected)) expect([address, classifyAddress(address)]).toEqual([address, category]);
});

test("vets URLs: https on port 443 only, no credentials or IP literals, allowlisted names", () => {
  const allow = ["allowed.test", "*.wild.test", "xn--bcher-kva.example"];
  const reason = (url: string) => { const vetted = vetUrl(url, allow); return "reason" in vetted ? vetted.reason : "ok"; };
  expect(reason("https://allowed.test/path?q=1")).toBe("ok");
  expect(reason("https://ALLOWED.test:443/")).toBe("ok");
  expect(reason("https://a.wild.test/")).toBe("ok");
  expect(reason("https://a.b.wild.test/")).toBe("ok");
  expect(reason("https://BÜCHER.example/")).toBe("ok");
  for (const url of ["http://allowed.test/", "ws://allowed.test/", "file:///etc/passwd", "not a url"]) expect(reason(url)).toBe("scheme");
  expect(reason("https://allowed.test:8443/")).toBe("port");
  expect(reason("https://user:secret@allowed.test/")).toBe("credentials");
  for (const url of ["https://127.0.0.1/", "https://0x7f.0.0.1/", "https://2130706433/", "https://017700000001/", "https://127.1/", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://169.254.169.254/latest/meta-data/"]) expect([url, reason(url)]).toEqual([url, "ip_literal"]);
  for (const url of ["https://wild.test/", "https://evil-allowed.test/", "https://allowed.test.evil.example/", "https://allowed.test./", "https://xallowed.test/", "https://localhost/"]) expect([url, reason(url)]).toEqual([url, "host_not_allowed"]);
  expect(hostAllowed("wild.test", ["*.wild.test"])).toBe(false);
});

test("normalizes allowlist entries and refuses addresses, single labels, and broad wildcards", () => {
  expect(normalizeHostPattern("Example.COM")).toBe("example.com");
  expect(normalizeHostPattern("*.Bücher.example")).toBe("*.xn--bcher-kva.example");
  for (const value of ["", "*", "*.com", "localhost", "127.0.0.1", "1.2.3.4", "[::1]", "example.com.", "example.com:443", "https://example.com", "*.*.example.com", "a..example.com", "exa mple.com", "-a.example.com", "user@example.com", "example.0x10", 42, null]) {
    expect([value, normalizeHostPattern(value)]).toEqual([value, undefined]);
  }
});

test("validates the request's network field strictly", () => {
  const request = validateRequest({ schemaVersion: 1, code: "", network: { mode: "proxy", allow: ["Example.com", "example.com", "*.api.example.org"], maxRequests: 3 } });
  expect(request.network).toEqual({ mode: "proxy", allow: ["example.com", "*.api.example.org"], maxRequests: 3 });
  expect(Object.isFrozen(request.network)).toBe(true);
  expect(Object.isFrozen(request.network!.allow)).toBe(true);
  const bad: unknown[] = [
    { mode: "direct", allow: ["example.com"] }, { mode: "proxy", allow: [] }, { mode: "proxy" }, { mode: "proxy", allow: "example.com" },
    { mode: "proxy", allow: ["localhost"] }, { mode: "proxy", allow: ["10.0.0.1"] }, { mode: "proxy", allow: ["example.com"], extra: 1 },
    { mode: "proxy", allow: Array.from({ length: 33 }, (_, index) => `h${index}.example.com`) },
    { mode: "proxy", allow: ["example.com"], maxRequests: 0 }, { mode: "proxy", allow: ["example.com"], maxRequests: 257 },
    { mode: "proxy", allow: ["example.com"], maxResponseBytes: 8 * 1024 * 1024 + 1 }, { mode: "proxy", allow: ["example.com"], maxConcurrent: 5 },
    { mode: "proxy", allow: ["example.com"], requestTimeoutMs: 60_001 }, { mode: "proxy", allow: ["example.com"], maxRequestBytes: 1.5 },
    JSON.parse('{"mode":"proxy","allow":["example.com"],"__proto__":{}}'),
  ];
  for (const network of bad) expect(() => validateRequest({ schemaVersion: 1, code: "", network })).toThrow(SandboxError);
});

test("result.json carries a contract-validated network record without URLs", () => {
  const result = { ...createEmptyJobResult("run-1"), reason: { code: "EXEC_FAILED" as const, message: "x" } };
  const network = { mode: "proxy", allow: ["example.com"], limits: { maxRequests: 16, maxRequestBytes: 65536, maxResponseBytes: 1048576, requestTimeoutMs: 10000, maxConcurrent: 2 }, requests: 2, responses: 1, requestBytes: 0, responseBytes: 10, denied: { host_not_allowed: 1 }, failed: { timeout: 1 } };
  expect(validateJobResult({ ...result, network }).network).toEqual(network as never);
  expect(validateJobResult(result).network).toBeUndefined();
  for (const broken of [
    { ...network, responses: 3 }, { ...network, requests: 17, responses: 1 }, { ...network, requestBytes: 2 * 65536 + 1 },
    { ...network, responseBytes: 1048577 }, { ...network, allow: ["example.com", "example.com"] },
    { ...network, denied: { "https://secret.example/?token=1": 1 } }, { ...network, failed: { timeout: -1 } }, { ...network, url: "https://x" }, { ...network, allow: ["https://example.com/a?b"] }, { ...network, limits: { ...network.limits, maxConcurrent: 99 } }]) {
    expect(() => validateJobResult({ ...result, network: broken })).toThrow("Invalid sandbox result");
  }
});

test("filters request headers: hop-by-hop, Host, Proxy-*, and invalid values", () => {
  expect(filterRequestHeaders([["Host", "evil.example"], ["Proxy-Authorization", "x"], ["Connection", "upgrade"], ["Transfer-Encoding", "chunked"], ["Accept-Encoding", "br"], ["X-Ok", " yes "], ["authorization", "Bearer t"]]))
    .toEqual([["x-ok", "yes"], ["authorization", "Bearer t"]]);
  expect(filterRequestHeaders([["x-bad", "a\r\nInjected: 1"]])).toBeUndefined();
  expect(filterRequestHeaders([["bad name", "x"]])).toBeUndefined();
  expect(filterRequestHeaders(Array.from({ length: 65 }, (_, index) => [`x-${index}`, "v"]))).toBeUndefined();
  expect(filterRequestHeaders([["x-big", "a".repeat(17 * 1024)]])).toBeUndefined();
});

test("the guest shim is self-contained JavaScript that only replaces fetch", () => {
  expect(NETWORK_SHIM_SOURCE).toContain(`Object.defineProperty(globalThis, "fetch"`);
  expect(NETWORK_SHIM_SOURCE).not.toContain("${");
  expect(() => new Bun.Transpiler({ loader: "js" }).scan(NETWORK_SHIM_SOURCE)).not.toThrow();
});

test("backends other than unkernel reject network explicitly; unkernel needs the operator's opt-in", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunc-network-"));
  try {
    const network = { mode: "proxy" as const, allow: ["example.com"] };
    const wasm = await runWasmJob({ request: { schemaVersion: 1, code: "1", network }, resultDir: join(root, "wasm") });
    expect(wasm).toMatchObject({ outcome: "rejected", reason: { code: "INVALID_REQUEST", message: NETWORK_UNSUPPORTED } });
    expect(wasm.network).toBeUndefined();
    const unkernel = await runUnkernelJob({ request: { schemaVersion: 1, code: "1", network }, resultDir: join(root, "unkernel"), guestImage: "/nonexistent", guestBun: "/nonexistent" });
    expect(unkernel).toMatchObject({ outcome: "rejected", reason: { code: "POLICY_DENIED" } });
    expect(unkernel.reason!.message).toContain("--allow-network");
    expect(validateJobResult(JSON.parse(await readFile(join(root, "unkernel", "result.json"), "utf8")))).toEqual(unkernel);
    for (const allowNetwork of ["yes", 1, null]) {
      await expect(runUnkernelJob({ request: { schemaVersion: 1, code: "1", network }, resultDir: join(root, "typed"), guestImage: "/nonexistent", guestBun: "/nonexistent", allowNetwork: allowNetwork as never })).rejects.toThrow("allowNetwork must be a boolean");
    }
    await expect(sandboxCli(["run", "--experimental-sandbox", "--backend", "wasm", "--allow-network", "--request", "/x", "--result-dir", "/x"])).rejects.toThrow("--allow-network requires --backend unkernel");
    expect(() => createUnkernelRunner({ resultsRoot: "/x", guestImage: "/x", guestBun: "/x", allowNetwork: "yes" as never })).toThrow("allowNetwork must be a boolean");
  } finally { await rm(root, { recursive: true, force: true }); }
});

// A fake guest that drives the proxy's serial backend directly.
interface Answer { head?: { status: number; headers: [string, string][]; url: string; redirected: boolean }; body: Uint8Array; error?: { kind: string; reason: string } }
async function fakeGuest(proxy: NetworkProxy) {
  await proxy.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
  const answers = new Map<number, { answer: Answer; done: () => void; finished: Promise<void> }>();
  const entry = (id: number) => {
    let existing = answers.get(id);
    if (!existing) { let done!: () => void; const finished = new Promise<void>(resolve => { done = resolve; }); existing = { answer: { body: new Uint8Array(0) }, done, finished }; answers.set(id, existing); }
    return existing;
  };
  let reading = true;
  void (async () => {
    while (reading) {
      const frame = await proxy.backend.read();
      if (!frame) break;
      const view = new DataView(frame.buffer, frame.byteOffset), type = view.getUint8(4), id = view.getUint32(5), payload = frame.subarray(9);
      const item = entry(id);
      if (type === FRAME.HEAD) item.answer.head = JSON.parse(new TextDecoder().decode(payload));
      else if (type === FRAME.BODY) { const joined = new Uint8Array(item.answer.body.byteLength + payload.byteLength); joined.set(item.answer.body); joined.set(payload, item.answer.body.byteLength); item.answer.body = joined; }
      else if (type === FRAME.END) item.done();
      else if (type === FRAME.ERROR) { item.answer.error = JSON.parse(new TextDecoder().decode(payload)); item.done(); }
    }
  })();
  let nextId = 1;
  return {
    send(head: Record<string, unknown>, body: Uint8Array = new Uint8Array(0)): { id: number; answer: Promise<Answer> } {
      const id = nextId++;
      const encoded = new TextEncoder().encode(JSON.stringify({ method: "GET", headers: [], redirect: "follow", ...head }));
      const payload = new Uint8Array(4 + encoded.byteLength + body.byteLength);
      new DataView(payload.buffer).setUint32(0, encoded.byteLength); payload.set(encoded, 4); payload.set(body, 4 + encoded.byteLength);
      const item = entry(id);
      void proxy.backend.write(encodeFrame(FRAME.REQUEST, id, payload));
      return { id, answer: item.finished.then(() => item.answer) };
    },
    async fetch(head: Record<string, unknown>, body?: Uint8Array) { return this.send(head, body).answer; },
    write: (bytes: Uint8Array) => proxy.backend.write(bytes),
    stop() { reading = false; },
  };
}

describe.skipIf(!opensslAvailable)("host-side proxy against a local HTTPS server", () => {
  let server: TestHttpsServer;
  beforeAll(async () => { server = await startHttpsServer(); });
  afterAll(() => server?.stop());
  const hooks = (extra: Partial<NetworkTestHooks> = {}): NetworkTestHooks => ({
    resolve: async hostname => hostname.startsWith("private.") ? [{ address: "10.0.0.7", family: 4 }]
      : hostname.startsWith("mixed.") ? [{ address: "127.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }]
        : hostname.startsWith("nxdomain.") ? Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }))
          : hostname.startsWith("v6.") ? [{ address: "2606:4700:4700::1111", family: 6 }]
            : hostname.startsWith("dual.") ? [{ address: "127.0.0.1", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }]
          : [{ address: "127.0.0.1", family: 4 }],
    trustedAddresses: ["127.0.0.1"], connectPort: server.port, ca: server.ca, ...extra,
  });
  const proxyFor = (network: Partial<NetworkRequest> = {}, extra: Partial<NetworkTestHooks> = {}) => new NetworkProxy({ network: { mode: "proxy", allow: ["allowed.test", "*.allowed.test", "redirect.test", "other.test"], ...network }, hooks: hooks(extra) });
  const text = (answer: Answer) => new TextDecoder().decode(answer.body);

  test("forwards an allowed request to the pinned address with SNI, Host, and filtered headers", async () => {
    const proxy = proxyFor(), guest = await fakeGuest(proxy);
    const answer = await guest.fetch({ method: "POST", url: "https://allowed.test/echo?x=1", headers: [["x-test", "1"], ["host", "evil.example"], ["proxy-authorization", "secret"], ["connection", "keep-alive"]] }, new TextEncoder().encode("payload"));
    expect(answer.error).toBeUndefined();
    expect(answer.head).toMatchObject({ status: 200, url: "https://allowed.test/echo?x=1", redirected: false });
    const echoed = JSON.parse(text(answer));
    expect(echoed).toMatchObject({ method: "POST", host: "allowed.test", body: "payload" });
    expect(echoed.headers["x-test"]).toBe("1");
    expect(echoed.headers["proxy-authorization"]).toBeUndefined();
    expect(echoed.headers["accept-encoding"]).toBe("identity");
    expect(proxy.usage).toMatchObject({ requests: 1, responses: 1, requestBytes: 7, denied: {}, failed: {} });
    expect(proxy.usage.responseBytes).toBe(answer.body.byteLength);
    proxy.close(); guest.stop();
  });

  test("re-checks every redirect hop and caps the hops", async () => {
    const proxy = proxyFor({ maxRequests: 64 }), guest = await fakeGuest(proxy);
    const followed = await guest.fetch({ url: `https://redirect.test/redirect?to=${encodeURIComponent("https://api.allowed.test/echo")}` });
    expect(followed.head).toMatchObject({ status: 200, url: "https://api.allowed.test/echo", redirected: true });
    const cases: [string, string][] = [
      ["https://private.allowed.test/", "address_not_public"], ["https://mixed.allowed.test/", "address_not_public"], ["https://elsewhere.example/", "host_not_allowed"],
      ["http://allowed.test/", "scheme"], ["https://127.0.0.1/", "ip_literal"], ["https://allowed.test:8443/", "port"],
    ];
    for (const [target, reason] of cases) {
      const answer = await guest.fetch({ url: `https://allowed.test/redirect?to=${encodeURIComponent(target)}` });
      expect([target, answer.error?.reason]).toEqual([target, reason]);
    }
    expect((await guest.fetch({ url: "https://allowed.test/loop" })).error).toMatchObject({ kind: "denied", reason: "redirect_limit" });
    const manual = await guest.fetch({ url: `https://allowed.test/redirect?to=${encodeURIComponent("https://private.allowed.test/")}`, redirect: "manual" });
    expect(manual.head?.status).toBe(302);
    expect(server.seen.some(request => request.path.startsWith("/redirect") && request.headers.host !== "allowed.test" && request.headers.host !== "redirect.test")).toBe(false);
    proxy.close(); guest.stop();
  });

  test("refuses disallowed hosts, private answers, methods, and bad headers before connecting", async () => {
    const proxy = proxyFor(), guest = await fakeGuest(proxy);
    const before = server.seen.length;
    const cases: [Record<string, unknown>, string][] = [
      [{ url: "https://denied.example/" }, "host_not_allowed"], [{ url: "https://private.allowed.test/" }, "address_not_public"],
      [{ url: "https://mixed.allowed.test/" }, "address_not_public"], [{ url: "https://allowed.test/", method: "CONNECT" }, "method"],
      [{ url: "https://allowed.test/", method: "TRACE" }, "method"], [{ url: "https://allowed.test/", headers: [["x", "a\r\nb: c"]] }, "header"],
      [{ url: "https://[::ffff:7f00:1]/" }, "ip_literal"], [{ url: "https://nxdomain.allowed.test/" }, "dns"],
      [{ url: "https://v6.allowed.test/" }, "address_not_ipv4"], [{ url: "https://dual.allowed.test/" }, "address_not_ipv4"],
    ];
    for (const [head, reason] of cases) expect([head.url, (await guest.fetch(head)).error?.reason]).toEqual([head.url, reason]);
    expect(server.seen.length).toBe(before);
    expect(proxy.usage.denied).toMatchObject({ host_not_allowed: 1, address_not_public: 2, method: 2, header: 1, ip_literal: 1, address_not_ipv4: 2 });
    expect(proxy.usage.failed).toMatchObject({ dns: 1 });
    proxy.close(); guest.stop();
  });

  test("verifies the upstream certificate against the host name", async () => {
    const proxy = proxyFor({}, { ca: undefined }), guest = await fakeGuest(proxy);
    expect((await guest.fetch({ url: "https://allowed.test/echo" })).error).toMatchObject({ kind: "failed", reason: "tls" });
    proxy.close(); guest.stop();
    const mismatch = proxyFor(), other = await fakeGuest(mismatch);
    expect((await other.fetch({ url: "https://other.test/echo" })).error).toMatchObject({ kind: "failed", reason: "tls" });
    mismatch.close(); other.stop();
  });

  test("enforces the request count, body, response, time, and concurrency caps", async () => {
    const counted = proxyFor({ maxRequests: 2 }), guest = await fakeGuest(counted);
    expect((await guest.fetch({ url: "https://allowed.test/echo" })).head?.status).toBe(200);
    // The second request's redirect hop is the third upstream request.
    expect((await guest.fetch({ url: `https://allowed.test/redirect?to=${encodeURIComponent("https://allowed.test/echo")}` })).error?.reason).toBe("request_limit");
    expect((await guest.fetch({ url: "https://allowed.test/echo" })).error?.reason).toBe("request_limit");
    expect(counted.usage).toMatchObject({ requests: 2, denied: { request_limit: 2 } });
    counted.close(); guest.stop();

    const sized = proxyFor({ maxRequestBytes: 1024, maxResponseBytes: 10_000 }), sizedGuest = await fakeGuest(sized);
    expect((await sizedGuest.fetch({ method: "POST", url: "https://allowed.test/echo" }, new Uint8Array(1025))).error?.reason).toBe("request_too_large");
    expect((await sizedGuest.fetch({ url: "https://allowed.test/bytes?n=10000" })).body.byteLength).toBe(10_000);
    const declared = await sizedGuest.fetch({ url: "https://allowed.test/bytes?n=10001" });
    expect(declared.error).toMatchObject({ kind: "failed", reason: "response_too_large" });
    expect(declared.head).toBeDefined();
    expect(declared.body.byteLength).toBe(0);
    const streamed = await sizedGuest.fetch({ url: "https://allowed.test/chunked?n=50000" });
    expect(streamed.error?.reason).toBe("response_too_large");
    expect(streamed.body.byteLength).toBeLessThanOrEqual(10_000);
    expect(sized.usage.failed).toMatchObject({ response_too_large: 2 });
    sized.close(); sizedGuest.stop();

    const slow = proxyFor({ requestTimeoutMs: 300, maxConcurrent: 1 }), slowGuest = await fakeGuest(slow);
    const first = slowGuest.send({ url: "https://allowed.test/slow?n=2000" });
    await Bun.sleep(50);
    expect((await slowGuest.fetch({ url: "https://allowed.test/echo" })).error?.reason).toBe("concurrency_limit");
    const started = performance.now();
    expect((await first.answer).error?.reason).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(1_500);
    slow.close(); slowGuest.stop();
  });

  test("closing the proxy aborts requests in progress; framing violations end the session", async () => {
    const proxy = proxyFor(), guest = await fakeGuest(proxy);
    const pending = guest.send({ url: "https://allowed.test/slow?n=3000" });
    await Bun.sleep(100);
    proxy.close();
    await Bun.sleep(20);
    expect(proxy.usage.failed).toMatchObject({ job_ended: 1 });
    expect(await Promise.race([pending.answer.then(() => "answered"), Bun.sleep(200).then(() => "closed")])).toBe("closed");
    guest.stop();

    const broken = proxyFor(), brokenGuest = await fakeGuest(broken);
    const oversized = new Uint8Array(9); new DataView(oversized.buffer).setUint32(0, 0x7fffffff);
    await brokenGuest.write(oversized);
    expect(broken.usage.denied).toMatchObject({ protocol: 1 });
    // Input after the violation is ignored until the guest reopens the port.
    const ignored = brokenGuest.send({ url: "https://allowed.test/echo" });
    expect(await Promise.race([ignored.answer.then(() => "answered"), Bun.sleep(300).then(() => "ignored")])).toBe("ignored");
    broken.close(); brokenGuest.stop();

    const flooded = proxyFor({ maxConcurrent: 1 }), floodGuest = await fakeGuest(flooded);
    for (let index = 0; index < 6; index++) floodGuest.send({ url: "https://allowed.test/slow?n=2000" });
    await Bun.sleep(50);
    expect(flooded.usage.denied.protocol).toBe(1);
    flooded.close(); floodGuest.stop();
  });
  test("a guest that never reads loses the session before its queued answers pass the hard ceiling", async () => {
    const proxy = proxyFor();
    await proxy.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    const session = proxy.currentSession!;
    const head = new TextEncoder().encode(JSON.stringify({ method: "GET", url: "https://denied.example/", headers: [], redirect: "follow" }));
    const payload = new Uint8Array(4 + head.byteLength); new DataView(payload.buffer).setUint32(0, head.byteLength); payload.set(head, 4);
    let sent = 0;
    // Sequential refusals, each answered at once with an error frame nobody reads.
    for (; sent < 5_000 && !session.broken; sent++) {
      await proxy.backend.write(encodeFrame(FRAME.REQUEST, sent + 1, payload));
      await Bun.sleep(0);
      expect(session.queuedBytes).toBeLessThanOrEqual(OUTBOUND_HARD_LIMIT);
    }
    expect(session.broken).toBe(true);
    expect(sent).toBeLessThan(5_000);
    expect(proxy.usage.denied.protocol).toBe(1);
    const queued = session.queuedBytes;
    for (let index = 0; index < 50; index++) { await proxy.backend.write(encodeFrame(FRAME.REQUEST, 100_000 + index, payload)); await Bun.sleep(0); }
    expect(session.queuedBytes).toBe(queued);
    proxy.close();
  });

  test("a cancelled request's host lookup keeps its slot until the lookup settles", async () => {
    const lookups: { hostname: string; settle: () => void }[] = [];
    const resolve: NetworkTestHooks["resolve"] = hostname => new Promise(done => { lookups.push({ hostname, settle: () => done([{ address: "127.0.0.1", family: 4 }]) }); });
    const proxy = proxyFor({ maxConcurrent: 1 }, { resolve }), guest = await fakeGuest(proxy);
    const first = guest.send({ url: "https://slow-dns.allowed.test/echo" });
    await Bun.sleep(20);
    expect(lookups.length).toBe(1);
    await guest.write(encodeFrame(FRAME.CANCEL, first.id));
    const second = guest.send({ url: "https://allowed.test/echo" });
    await Bun.sleep(100);
    // The request slot is free, but the first lookup has not settled: the second waits.
    expect(lookups.length).toBe(1);
    expect(proxy.activeLookups).toBe(1);
    lookups[0]!.settle();
    await Bun.sleep(20);
    expect(lookups.length).toBe(2);
    lookups[1]!.settle();
    expect((await second.answer).head?.status).toBe(200);
    expect(proxy.activeLookups).toBe(0);
    expect(proxy.usage.failed).toMatchObject({ cancelled: 1 });
    proxy.close(); guest.stop();
  });

  test("request body bytes count once sent, even when no response follows", async () => {
    const proxy = proxyFor({ requestTimeoutMs: 400 }), guest = await fakeGuest(proxy);
    const answer = await guest.fetch({ method: "POST", url: "https://allowed.test/slow?n=2000" }, new TextEncoder().encode("12345"));
    expect(answer.error?.reason).toBe("timeout");
    expect(proxy.usage).toMatchObject({ requests: 1, responses: 0, requestBytes: 5 });
    proxy.close(); guest.stop();
  });

  test("only no Transfer-Encoding or exactly chunked is accepted from upstream", async () => {
    const raw = (transferEncoding: string) => `HTTP/1.1 200 OK\r\nTransfer-Encoding: ${transferEncoding}\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n`;
    for (const [encoding, expected] of [["chunked", "ok"], ["Chunked", "ok"], ["gzip, chunked", "upstream_protocol"], ["gzip", "upstream_protocol"], ["chunked, chunked", "upstream_protocol"]] as const) {
      const upstream = createTlsServer({ key: server.key, cert: server.ca }, socket => { socket.once("data", () => socket.end(raw(encoding))); socket.on("error", () => {}); });
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
      const proxy = proxyFor({}, { connectPort: (upstream.address() as { port: number }).port }), guest = await fakeGuest(proxy);
      const answer = await guest.fetch({ url: "https://allowed.test/" });
      expect([encoding, answer.error?.reason ?? (new TextDecoder().decode(answer.body) === "hello" ? "ok" : "wrong body")]).toEqual([encoding, expected]);
      proxy.close(); guest.stop(); upstream.close();
    }
  });
  test("a chunked body is complete only at the empty line that ends the trailer section", async () => {
    const raw = (end: string) => `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n${end}`;
    for (const [end, expected] of [["0\r\n\r\n", "ok"], ["0\r\nx-trailer: 1\r\n\r\n", "ok"], ["0\r\n", "upstream_protocol"], ["0\r\nx-trailer: 1\r\n", "upstream_protocol"], [`0\r\nx-pad: ${"a".repeat(70 * 1024)}\r\n\r\n`, "upstream_protocol"]] as const) {
      const upstream = createTlsServer({ key: server.key, cert: server.ca }, socket => { socket.once("data", () => socket.end(raw(end))); socket.on("error", () => {}); });
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
      const proxy = proxyFor({}, { connectPort: (upstream.address() as { port: number }).port }), guest = await fakeGuest(proxy);
      const answer = await guest.fetch({ url: "https://allowed.test/" });
      expect([end.length, answer.error?.reason ?? (new TextDecoder().decode(answer.body) === "hello" ? "ok" : "wrong body")]).toEqual([end.length, expected]);
      proxy.close(); guest.stop(); upstream.close();
    }
  });

  test("a frame that would pass the hard ceiling waits for room instead of breaking the session", async () => {
    const proxy = proxyFor({});
    await proxy.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    const session = proxy.currentSession!;
    const highWater = OUTBOUND_HARD_LIMIT - 64 * 1024;
    await session.send(encodeFrame(FRAME.BODY, 1, new Uint8Array(highWater - 1 - 9)));
    expect(session.queuedBytes).toBe(highWater - 1);
    // Below the high-water mark, but it does not fit under the hard ceiling.
    const big = encodeFrame(FRAME.HEAD, 2, new Uint8Array(65_538 - 9));
    let sent = false;
    const pending = session.send(big).then(() => { sent = true; });
    await Bun.sleep(20);
    expect([sent, session.broken, session.queuedBytes]).toEqual([false, false, highWater - 1]);
    expect((await proxy.backend.read())!.byteLength).toBe(highWater - 1);
    await pending;
    expect([session.broken, session.queuedBytes]).toEqual([false, big.byteLength]);
    proxy.close();
  });

  test("a broken session delivers nothing more, queued or not", async () => {
    const proxy = proxyFor({});
    await proxy.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    const session = proxy.currentSession!;
    await session.send(encodeFrame(FRAME.END, 1));
    await session.send(encodeFrame(FRAME.END, 2));
    expect(session.queuedBytes).toBe(18);
    session.breakSession();
    expect(session.queuedBytes).toBe(0);
    expect(await proxy.backend.read()).toBeNull();
    // A read parked before the break ends too.
    const other = proxyFor({});
    await other.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    const parked = other.backend.read();
    other.currentSession!.breakSession();
    expect(await parked).toBeNull();
    proxy.close(); other.close();
  });

  test("a maximum-size frame written one byte at a time is held in one bounded buffer", async () => {
    const proxy = proxyFor({ maxRequestBytes: 1024 * 1024 });
    await proxy.backend.open({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: "none", flowControl: "none" });
    const session = proxy.currentSession!;
    const head = new TextEncoder().encode(JSON.stringify({ method: "POST", url: "https://denied.example/", headers: [], redirect: "follow" }));
    const payload = new Uint8Array(proxy.maxFrameBytes - 5);
    new DataView(payload.buffer).setUint32(0, head.byteLength); payload.set(head, 4);
    const frame = encodeFrame(FRAME.REQUEST, 1, payload);
    expect(frame.byteLength).toBe(4 + proxy.maxFrameBytes);
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    let largest = 0;
    for (let index = 0; index < frame.byteLength; index++) {
      void proxy.backend.write(frame.subarray(index, index + 1));
      if (index % 65_536 === 0) largest = Math.max(largest, session.inboundBuffer.capacity);
    }
    largest = Math.max(largest, session.inboundBuffer.capacity);
    const grown = process.memoryUsage().rss - before;
    // One buffer, at most one frame long: no per-write chunks.
    expect(largest).toBeLessThanOrEqual(4 + proxy.maxFrameBytes);
    expect(session.inboundBuffer.held).toBe(0);
    await Bun.sleep(20);
    expect(proxy.usage.denied).toMatchObject({ request_too_large: 1 });
    // Rough: 1 MiB of frame bytes must not cost anything like the 100+ MiB a chunk per byte did.
    expect(grown).toBeLessThan(48 * 1024 * 1024);
    proxy.close();
  });

  test("unsettled host lookups are capped across every proxy in the process", async () => {
    const pending: (() => void)[] = [];
    const resolve: NetworkTestHooks["resolve"] = () => new Promise(done => { pending.push(() => done([{ address: "127.0.0.1", family: 4 }])); });
    const previous = setHostLookupLimitForTesting(3);
    try {
      expect(HOST_LOOKUP_LIMIT).toBe(16);
      const first = proxyFor({ maxConcurrent: 2 }, { resolve }), firstGuest = await fakeGuest(first);
      firstGuest.send({ url: "https://a.allowed.test/" }); firstGuest.send({ url: "https://b.allowed.test/" });
      await Bun.sleep(20);
      // The job ends; its lookups do not.
      first.close(); firstGuest.stop();
      expect(unsettledHostLookups()).toBe(2);
      const second = proxyFor({ maxConcurrent: 2 }, { resolve }), secondGuest = await fakeGuest(second);
      secondGuest.send({ url: "https://c.allowed.test/" });
      await Bun.sleep(20);
      expect(unsettledHostLookups()).toBe(3);
      const started = performance.now();
      const refused = await secondGuest.fetch({ url: "https://d.allowed.test/" });
      expect(refused.error).toMatchObject({ kind: "failed", reason: "lookup_limit" });
      expect(performance.now() - started).toBeLessThan(500);
      expect(pending.length).toBe(3);
      second.close(); secondGuest.stop();
    } finally {
      setHostLookupLimitForTesting(previous);
      for (const settle of pending) settle();
      await Bun.sleep(10);
    }
    expect(unsettledHostLookups()).toBe(0);
  });

  test("the response head cap is strict even when the last chunk carries the delimiter", async () => {
    const respond = (size: number) => `HTTP/1.1 200 OK\r\nx-pad: ${"a".repeat(size)}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`;
    for (const [size, expected] of [[60 * 1024, "ok"], [64 * 1024 + 100, "upstream_protocol"]] as const) {
      const upstream = createTlsServer({ key: server.key, cert: server.ca }, socket => { socket.once("data", () => socket.end(respond(size))); socket.on("error", () => {}); });
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
      const proxy = proxyFor({}, { connectPort: (upstream.address() as { port: number }).port }), guest = await fakeGuest(proxy);
      const answer = await guest.fetch({ url: "https://allowed.test/" });
      expect([size, answer.error?.reason ?? new TextDecoder().decode(answer.body)]).toEqual([size, expected]);
      proxy.close(); guest.stop(); upstream.close();
    }
  });
});
