// Build: bundle the React app with esbuild and copy static assets to dist/.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
const dev = process.argv.includes("--dev");
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
cpSync("public", "dist", { recursive: true });
const id = Date.now().toString(36);
await build({
  entryPoints: ["src/main.tsx"], bundle: true, outfile: "dist/app.js", format: "esm", target: ["es2020"],
  minify: !dev, sourcemap: dev, jsx: "automatic", define: { "process.env.NODE_ENV": dev ? '"development"' : '"production"' },
  legalComments: "none", logLevel: "info",
});
const html = readFileSync("dist/index.html", "utf8").replaceAll("__BUILD__", id);
writeFileSync("dist/index.html", html);
console.log("Built dist/ (build id " + id + ")");
