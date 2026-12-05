// Fetch the local guest files the experimental unkernel backend needs: the
// Debian image of the pinned unkernel release (through unkernel's own
// fetchDistro, which checks the release's size and SHA-256) and Bun for
// linux-aarch64 (checked against the release's SHASUMS256.txt). Everything
// goes below an ignored directory. The backend itself never downloads.
//
//   bun scripts/unkernel-assets.ts [--output DIR] [--github-env | --print image|bun]
//
// By default it prints shell `export` lines with single-quoted values, for
// reading. To set the variables, prefer `--print`, which prints one raw path:
//   export BUNC_UNKERNEL_IMAGE="$(bun scripts/unkernel-assets.ts --print image)"
// --github-env appends NAME=value lines to $GITHUB_ENV instead.
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import { UNKERNEL_VERSION } from "../src/sandbox/unkernel.ts";

const root = resolve(import.meta.dir, "..");
const { values } = parseArgs({ args: Bun.argv.slice(2), options: { output: { type: "string" }, "github-env": { type: "boolean" }, print: { type: "string" } } });
if (values.print !== undefined && values.print !== "image" && values.print !== "bun") throw new Error("--print must be image or bun");
if (values.print !== undefined && values["github-env"]) throw new Error("--print and --github-env are exclusive");
const output = resolve(values.output ?? join(root, ".bunc-output", "unkernel-assets"));
await mkdir(output, { recursive: true, mode: 0o700 });

const unkernel = await import("unkernel/node");
const installed = (await import("unkernel/package.json", { with: { type: "json" } })).default.version;
if (installed !== UNKERNEL_VERSION) throw new Error(`Expected unkernel@${UNKERNEL_VERSION}, found ${installed}`);
let lastStage = "";
const image = await unkernel.fetchDistro("debian", {
  cacheDir: join(output, "unkernel-cache"),
  onProgress: progress => { if (progress.stage !== lastStage) { lastStage = progress.stage; console.error(`debian image: ${progress.stage}`); } },
});

const bunVersion = packageJson.engines.bun;
const bunDir = join(output, `bun-linux-aarch64-v${bunVersion}`), bunPath = join(bunDir, "bun");
const exists = await stat(bunPath).then(info => info.isFile(), () => false);
if (!exists) {
  const base = `https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}`;
  const fetchBytes = async (url: string) => {
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) throw new Error(`GET ${url}: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };
  console.error(`bun: downloading ${base}/bun-linux-aarch64.zip`);
  const [sums, zip] = await Promise.all([fetchBytes(`${base}/SHASUMS256.txt`), fetchBytes(`${base}/bun-linux-aarch64.zip`)]);
  const expected = new TextDecoder().decode(sums).split("\n").map(line => line.trim().split(/\s+/)).find(parts => parts[1]?.replace(/^\*/, "") === "bun-linux-aarch64.zip")?.[0];
  const actual = createHash("sha256").update(zip).digest("hex");
  if (!expected || expected !== actual) throw new Error(`bun-linux-aarch64.zip SHA-256 mismatch: expected ${expected}, got ${actual}`);
  await rm(bunDir, { recursive: true, force: true });
  await mkdir(bunDir, { recursive: true, mode: 0o700 });
  const zipPath = join(bunDir, "bun-linux-aarch64.zip");
  await Bun.write(zipPath, zip);
  const unzip = Bun.spawn(["unzip", "-o", "-q", zipPath, "bun-linux-aarch64/bun", "-d", bunDir], { stdout: "inherit", stderr: "inherit" });
  if (await unzip.exited !== 0) throw new Error("unzip failed");
  await rename(join(bunDir, "bun-linux-aarch64", "bun"), bunPath);
  await rm(join(bunDir, "bun-linux-aarch64"), { recursive: true });
  await rm(zipPath);
  await chmod(bunPath, 0o755);
}

const variables = { BUNC_UNKERNEL_IMAGE: image, BUNC_UNKERNEL_BUN: bunPath };
// Paths with control characters could inject further lines into GITHUB_ENV
// or a terminal; refuse them rather than encode them.
for (const [name, value] of Object.entries(variables)) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`${name} contains a control character: ${JSON.stringify(value)}`);
}
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
if (values.print) console.log(values.print === "image" ? variables.BUNC_UNKERNEL_IMAGE : variables.BUNC_UNKERNEL_BUN);
else if (values["github-env"]) {
  if (!process.env.GITHUB_ENV) throw new Error("--github-env needs GITHUB_ENV");
  await appendFile(process.env.GITHUB_ENV, Object.entries(variables).map(([name, value]) => `${name}=${value}\n`).join(""));
} else for (const [name, value] of Object.entries(variables)) console.log(`export ${name}=${shellQuote(value)}`);
