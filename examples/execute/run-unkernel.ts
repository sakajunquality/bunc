import { join, resolve } from "node:path";
import { createUnkernelRunner } from "../../src/sandbox/sdk.ts";
import { validateRequest } from "../../src/sandbox/contract.ts";

// Experimental unkernel backend: real Bun inside a Linux kernel compiled to
// WebAssembly, booted per job in this process. Fetch the local guest files
// first with `bun scripts/unkernel-assets.ts`, then set the two variables
// with its `--print image` and `--print bun` modes (see docs/SANDBOX_UNKERNEL.md).
const guestImage = process.env.BUNC_UNKERNEL_IMAGE, guestBun = process.env.BUNC_UNKERNEL_BUN;
if (!guestImage || !guestBun) throw new Error("Set BUNC_UNKERNEL_IMAGE and BUNC_UNKERNEL_BUN (see bun scripts/unkernel-assets.ts)");
const [resultsRoot = resolve(import.meta.dir, "../../.bunc-output/execute-unkernel")] = Bun.argv.slice(2);
const runner = createUnkernelRunner({ resultsRoot: resolve(resultsRoot), guestImage: resolve(guestImage), guestBun: resolve(guestBun) });
const attempt = await runner.run({ schemaVersion: 1, code: "throw new Error('The first generated program needs revision');" });
console.log({ attempt: attempt.outcome, diagnostics: join(attempt.resultDirectory, attempt.stderr.file) });
if (attempt.outcome !== "failed") throw new Error(`Unexpected first-attempt outcome: ${attempt.outcome}`);
const request = validateRequest(await Bun.file(join(import.meta.dir, "request.json")).json());
const corrected = await runner.run(request);
console.log({ outcome: corrected.outcome, resultDirectory: corrected.resultDirectory, artifacts: corrected.artifacts });
if (corrected.outcome !== "succeeded" || !corrected.artifactsComplete || corrected.cleanup !== "complete") process.exitCode = 1;
