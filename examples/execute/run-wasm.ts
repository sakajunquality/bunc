import { join, resolve } from "node:path";
import { createWasmRunner } from "../../src/sandbox/sdk.ts";
import { validateRequest } from "../../src/sandbox/contract.ts";

// Experimental QuickJS/WebAssembly backend: no root, Linux, or image needed.
const [resultsRoot = resolve(import.meta.dir, "../../.bunc-output/execute-wasm")] = Bun.argv.slice(2);
const runner = createWasmRunner({ resultsRoot: resolve(resultsRoot) });
const attempt = await runner.run({ schemaVersion: 1, code: "throw new Error('The first generated program needs revision');" });
console.log({ attempt: attempt.outcome, diagnostics: join(attempt.resultDirectory, attempt.stderr.file) });
if (attempt.outcome !== "failed") throw new Error(`Unexpected first-attempt outcome: ${attempt.outcome}`);
const request = validateRequest(await Bun.file(join(import.meta.dir, "request.json")).json());
const corrected = await runner.run(request);
console.log({ outcome: corrected.outcome, resultDirectory: corrected.resultDirectory, artifacts: corrected.artifacts });
if (corrected.outcome !== "succeeded" || !corrected.artifactsComplete || corrected.cleanup !== "complete") process.exitCode = 1;
