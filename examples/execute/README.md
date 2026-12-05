# Ephemeral Bun jobs

This example is a request for the experimental offline job path. The operator
approves a local Bun image; the caller supplies TypeScript/JavaScript source and
small input files. Every invocation gets fresh writable storage. Only bounded
stdout, stderr, verified `/output` files, and supervisor metadata are retained.

Run the disposable acceptance lab from the repository root:

```sh
bun run test:sandbox:docker
# Or, with Apple Container running:
bun run test:sandbox:apple
```

The lab prepares a native Bun environment, exercises JSON aggregation, text
reports, binary roundtrips, failure/retry, cancellation, limits, hostile artifact
names, and crash recovery. Evidence stays under `.bunc-output/sandbox-*/`.
It runs synthetic programs in a privileged disposable outer host; do not attach
sensitive host paths, credentials, or a Docker socket.

[`request.json`](request.json) sums a supplied JSON array and writes
`result.json` and `report.txt`. See [the operator and SDK guide](../../docs/SANDBOX.md)
for direct invocation and the trust boundary.

After `bun run build` and operator preparation inside a disposable Linux host,
[`run.ts`](run.ts) demonstrates a failed attempt followed by the corrected
request through the local SDK:

```sh
bun examples/execute/run.ts /trusted/environment.json /trusted/policy.json \
  /var/lib/bunc-sandbox /trusted/results /sys/fs/cgroup/bunc-jobs
```

The caller owns revision; the runner does not call a model or retry implicitly.

On a macOS arm64 or Linux arm64 developer machine (Windows is unsupported),
[`run-wasm.ts`](run-wasm.ts) runs the same two requests through the experimental
[WebAssembly backend](../../docs/SANDBOX_WASM.md), with no root or image. Results are written below
`.bunc-output/execute-wasm/` unless another results root is given:

```sh
bun examples/execute/run-wasm.ts [/absolute/results/root]
# Or through the CLI:
mkdir -p -m 700 .bunc-output/wasm-results
bun src/runtime.ts sandbox run --experimental-sandbox --backend wasm \
  --request examples/execute/request.json --result-dir "$PWD/.bunc-output/wasm-results/job-001"
```

The request's code runs as JavaScript in QuickJS, not in Bun. It works because
it only uses `Bun.file`, `Bun.write`, and `console.log`.

[`run-unkernel.ts`](run-unkernel.ts) runs the same two requests with real Bun
through the experimental [unkernel backend](../../docs/SANDBOX_UNKERNEL.md): a
fresh Linux kernel compiled to WebAssembly per job, in-process, without root.
It is verified on macOS arm64 only. Fetch the local guest files first; results
go below `.bunc-output/execute-unkernel/` unless another results root is given:

```sh
export BUNC_UNKERNEL_IMAGE="$(bun scripts/unkernel-assets.ts --print image)"
export BUNC_UNKERNEL_BUN="$(bun scripts/unkernel-assets.ts --print bun)"
bun examples/execute/run-unkernel.ts [/absolute/results/root]
# Or through the CLI:
mkdir -p -m 700 .bunc-output/unkernel-results
bun src/runtime.ts sandbox run --experimental-sandbox --backend unkernel \
  --request examples/execute/request.json --result-dir "$PWD/.bunc-output/unkernel-results/job-001" \
  --guest-image "$BUNC_UNKERNEL_IMAGE" --guest-bun "$BUNC_UNKERNEL_BUN"
```
