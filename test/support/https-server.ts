// A local HTTPS server for network proxy tests. Its certificate is made at
// run time with openssl (for allowed.test, *.allowed.test, and
// redirect.test) and is trusted only through the proxy's test hooks.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestHttpsServer {
  port: number;
  ca: string;
  /** The server's key, for extra test servers with the same certificate (`ca`). */
  key: string;
  /** Requests the server has seen: method, path, and lowercased headers. */
  seen: { method: string; path: string; headers: Record<string, string> }[];
  stop(): void;
}

export const opensslAvailable = Bun.which("openssl") !== null;

export async function startHttpsServer(): Promise<TestHttpsServer> {
  const directory = await mkdtemp(join(tmpdir(), "bunc-tls-"));
  try {
    const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
      "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-subj", "/CN=allowed.test",
      "-addext", "subjectAltName=DNS:allowed.test,DNS:*.allowed.test,DNS:redirect.test"], { stdout: "ignore", stderr: "pipe" });
    if (made.exitCode !== 0) throw new Error(`openssl failed: ${made.stderr.toString()}`);
    const key = await readFile(join(directory, "key.pem"), "utf8"), cert = await readFile(join(directory, "cert.pem"), "utf8");
    const seen: TestHttpsServer["seen"] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1", tls: { key, cert },
      async fetch(request) {
        const url = new URL(request.url);
        seen.push({ method: request.method, path: url.pathname + url.search, headers: Object.fromEntries(request.headers) });
        const n = Number(url.searchParams.get("n") ?? "0");
        switch (url.pathname) {
          case "/echo": return Response.json({ method: request.method, host: request.headers.get("host"), headers: Object.fromEntries(request.headers), body: await request.text() });
          case "/redirect": return new Response(null, { status: Number(url.searchParams.get("status") ?? "302"), headers: { location: url.searchParams.get("to")! } });
          case "/loop": return new Response(null, { status: 302, headers: { location: "/loop" } });
          case "/bytes": return new Response(new Uint8Array(n).fill(97));
          case "/chunked": {
            // No Content-Length: Bun sends a streamed body chunked.
            let remaining = n;
            return new Response(new ReadableStream({
              pull(controller) {
                const size = Math.min(remaining, 8192);
                if (size === 0) { controller.close(); return; }
                remaining -= size;
                controller.enqueue(new Uint8Array(size).fill(98));
              },
            }));
          }
          case "/slow": await Bun.sleep(n || 3_000); return new Response("late");
          default: return new Response("not found", { status: 404 });
        }
      },
    });
    return { port: server.port!, ca: cert, key, seen, stop: () => server.stop(true) };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
