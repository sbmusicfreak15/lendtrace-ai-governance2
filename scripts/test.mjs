// Bundles the domain test suite with esbuild and runs it in Node.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
mkdirSync(".test-build", { recursive: true });
await build({ entryPoints: ["tests/domain.test.ts"], bundle: true, platform: "node", format: "esm", outfile: ".test-build/domain.test.mjs", logLevel: "warning", target: "node20" });
execFileSync(process.execPath, [".test-build/domain.test.mjs"], { stdio: "inherit" });
