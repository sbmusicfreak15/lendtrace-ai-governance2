// Writes docs/openapi.json from shared/openapi.js. Run it after changing the API; a test fails when the two differ.
import { writeFileSync } from "node:fs";
const { openapi } = await import("../shared/openapi.js");
writeFileSync(new URL("../docs/openapi.json", import.meta.url), JSON.stringify(openapi, null, 2) + "\n");
console.log("[build-openapi] docs/openapi.json");
