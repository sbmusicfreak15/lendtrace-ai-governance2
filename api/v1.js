// /v1/* — the versioned public API. vercel.json rewrites /v1/*, /api/v1/* and /api/schema to this one function.
// Routes, authentication and limits are in server/publicApi.js; the contract is shared/openapi.js.
import { createHandler } from "../server/publicApi.js";
export default createHandler();
