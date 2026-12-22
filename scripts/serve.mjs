// Local server for development: dist/ plus the API functions, with vercel.json rewrites and headers applied.
import { createLocalServer } from "./local-server.mjs";
const PORT = Number(process.env.PORT || 4173);
createLocalServer().listen(PORT, "localhost", () => console.log(`LendTrace running at http://localhost:${PORT}`));
