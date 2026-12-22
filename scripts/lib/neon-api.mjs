// A deliberately small Neon API client for the restore drill.
//
// It can read a project, create ONE branch, and delete only the branch it created. The limits are enforced here,
// in one place, rather than trusted to the caller:
//   - only the requests listed in allowed() can be sent;
//   - a DELETE is refused unless the id is the branch this client created, and the branch is looked up again first;
//   - the API key is sent only to Neon, or to a stand-in on this machine;
//   - error messages carry the status code and Neon's error code, never the response body or a connection string.

export const NEON_API = "https://console.neon.tech/api/v2";
export const BRANCH_PREFIX = "lt-drill-";

const ID = "[A-Za-z0-9_-]{3,80}";
const RETRY_SAFE = new Set([423, 503]); // Neon documents these two as always safe to retry, POST included.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class NeonApiError extends Error {
  constructor(message, { status = null, uncertain = false } = {}) {
    super(message); this.name = "NeonApiError"; this.status = status; this.uncertain = uncertain;
  }
}

// The key may only go to Neon's API. NEON_API_BASE exists for the local stand-in, so it must be a loopback address.
export function resolveApiBase(value) {
  if (!value || value === NEON_API) return { base: NEON_API, standIn: false };
  let u;
  try { u = new URL(value); } catch { throw new Error("NEON_API_BASE is not a URL"); }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.username || u.password) {
    throw new Error("NEON_API_BASE may only point to a stand-in on this machine (http://127.0.0.1:<port>). Leave it unset for the real Neon API.");
  }
  return { base: u.origin + u.pathname.replace(/\/$/, ""), standIn: true };
}

export function createNeonClient({ base = NEON_API, apiKey, projectId, fetchImpl = fetch, retryDelayMs = 2000, timeoutMs = 60_000 }) {
  if (!apiKey || /\s/.test(apiKey)) throw new Error("NEON_API_KEY is missing or contains spaces or line breaks");
  if (!new RegExp(`^${ID}$`).test(projectId ?? "")) throw new Error("NEON_PROJECT_ID does not look like a project id");
  const root = `/projects/${projectId}`;
  const own = { id: null, name: null, parentId: null };

  function allowed(method, path) {
    const p = path.split("?")[0];
    if (method === "GET") return new RegExp(`^${root}(/branches(/${ID}(/databases)?)?|/operations/${ID}|/connection_uri)?$`).test(p);
    if (method === "POST") return p === `${root}/branches` && own.id === null;
    if (method === "DELETE") return own.id !== null && p === `${root}/branches/${own.id}`;
    return false;
  }

  async function request(method, path, body) {
    if (!allowed(method, path)) throw new NeonApiError(`The drill does not send ${method} requests like this one`);
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(base + path, {
          method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: "application/json", authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (method === "GET" && attempt < 4) { await wait(retryDelayMs); continue; }
        throw new NeonApiError(`Neon API ${method} request failed (${e?.name === "TimeoutError" ? "timed out" : "network error"})`, { uncertain: method !== "GET" });
      }
      if (RETRY_SAFE.has(res.status) && attempt < 8) { await wait(retryDelayMs); continue; }
      let json = null;
      try { json = await res.json(); } catch { /* handled below */ }
      if (!res.ok) {
        const code = typeof json?.code === "string" ? json.code.replace(/[^A-Za-z0-9_ -]/g, "").slice(0, 60) : "";
        const hint = { 401: "the API key was not accepted", 403: "the API key may not do this", 404: "not found" }[res.status];
        throw new NeonApiError(`Neon API ${method} returned ${res.status}${code ? ` ${code}` : ""}${hint ? ` (${hint})` : ""}`, { status: res.status, uncertain: method === "POST" && res.status >= 500 });
      }
      if (json === null) throw new NeonApiError(`Neon API ${method} returned an unreadable response`, { status: res.status, uncertain: method === "POST" });
      return json;
    }
  }

  async function listBranches() {
    const out = []; let cursor = null;
    for (let page = 0; page < 50; page++) {
      const r = await request("GET", `${root}/branches?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      const list = r.branches ?? [];
      out.push(...list);
      const next = r.pagination?.next ?? r.pagination?.cursor ?? null;
      if (!list.length || !next || next === cursor) break;
      cursor = next;
    }
    return out;
  }

  async function branchOrNull(id) {
    try { return (await request("GET", `${root}/branches/${id}`)).branch ?? null; }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  return {
    own: () => ({ ...own }),
    listBranches,
    project: async () => (await request("GET", root)).project,
    databases: async (branchId) => (await request("GET", `${root}/branches/${branchId}/databases`)).databases ?? [],

    async connectionUri(branchId, database, role) {
      const q = new URLSearchParams({ branch_id: branchId, database_name: database, role_name: role, pooled: "false" });
      const r = await request("GET", `${root}/connection_uri?${q}`);
      if (typeof r.uri !== "string") throw new NeonApiError("Neon returned no connection details for the branch");
      return r.uri;
    },

    // Creates the branch as of `timestamp`. `existingIds` is the set of branches seen beforehand: an id in it is never ours.
    async createRestoreBranch({ name, parentId, timestamp, existingIds }) {
      if (!name.startsWith(BRANCH_PREFIX)) throw new Error("drill branches must use the drill prefix");
      const adopt = (b) => {
        if (!b?.id || !new RegExp(`^${ID}$`).test(b.id)) throw new NeonApiError("Neon returned no branch id", { uncertain: true });
        if (b.id === parentId || existingIds.has(b.id) || b.name !== name) throw new NeonApiError("Neon returned a branch this drill did not create; it will not be touched");
        Object.assign(own, { id: b.id, name, parentId });
      };
      try {
        const r = await request("POST", `${root}/branches`, { branch: { name, parent_id: parentId, parent_timestamp: timestamp }, endpoints: [{ type: "read_write" }] });
        adopt(r.branch);
        return { id: own.id, operations: r.operations ?? [] };
      } catch (e) {
        if (!e.uncertain) throw e;
        // The answer was lost, so the branch may exist. Its random name identifies it.
        for (let i = 0; i < 3 && !own.id; i++) {
          await wait(retryDelayMs);
          const found = (await listBranches()).find((b) => b.name === name);
          if (found) adopt(found);
        }
        throw e;
      }
    },

    async waitForOperations(operations, { timeoutMs: limit = 300_000, pollMs = 1000, check = () => {} } = {}) {
      const until = Date.now() + limit;
      const pending = new Set(operations.map((o) => o.id).filter(Boolean));
      while (pending.size) {
        check();
        for (const id of [...pending]) {
          const { operation } = await request("GET", `${root}/operations/${id}`);
          if (["finished", "skipped"].includes(operation?.status)) pending.delete(id);
          else if (["failed", "error", "cancelled"].includes(operation?.status)) throw new NeonApiError(`Neon operation ${String(operation.action).slice(0, 40)} ended as ${operation.status}`);
        }
        if (pending.size && Date.now() > until) throw new NeonApiError("Neon did not finish preparing the branch in time");
        if (pending.size) await wait(pollMs);
      }
    },

    // Deletes the branch this client created, after checking again that it is that branch. Returns when it is gone.
    async deleteOwnBranch({ attempts = 5, pollMs = 1000, goneTimeoutMs = 60_000 } = {}) {
      if (!own.id) return { deleted: false, reason: "no branch was created" };
      let last;
      for (let i = 0; i < attempts; i++) {
        try {
          const b = await branchOrNull(own.id);
          if (!b) return { deleted: true };
          if (b.name !== own.name || b.parent_id !== own.parentId || b.default || b.primary || b.protected) {
            return { deleted: false, reason: "the branch no longer matches the one the drill created, so it was left alone" };
          }
          await request("DELETE", `${root}/branches/${own.id}`);
          const until = Date.now() + goneTimeoutMs;
          while (Date.now() < until) {
            if (!(await listBranches()).some((x) => x.id === own.id)) return { deleted: true };
            await wait(pollMs);
          }
          last = new NeonApiError("Neon accepted the deletion but still lists the branch");
        } catch (e) { last = e; await wait(retryDelayMs); }
      }
      return { deleted: false, reason: last?.message ?? "unknown error" };
    },
  };
}
