// A stand-in for the few Neon API routes the restore drill uses. For local tests only; it listens on 127.0.0.1.
//   restoreCopy({ id, timestamp }) must build a real copy as of `timestamp` and resolve to its connection URI.
//   dropCopy(id) removes it.
// `calls` records every request so tests can check what the drill asked for. `faults` lets tests break single routes.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

export async function startStandIn({ apiKey, projectId, sourceUri, database, owner, historySeconds = 21_600, restoreCopy, dropCopy, extraBranches = [] }) {
  const root = `/api/v2/projects/${projectId}`;
  const source = { id: "br-local-source", name: "main", default: true, primary: true, protected: false };
  const branches = new Map([[source.id, source], ...extraBranches.map((b) => [b.id, b])]);
  const uris = new Map([[source.id, sourceUri]]);
  const operations = new Map();
  const calls = []; const faults = {};
  const operation = (branchId, action, work) => {
    const op = { id: `op-${randomBytes(6).toString("hex")}`, branch_id: branchId, action, status: "running", failures_count: 0 };
    operations.set(op.id, op);
    work.then(() => { op.status = "finished"; }, (e) => { op.status = "failed"; op.localError = e.message; });
    return { ...op };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = ""; for await (const chunk of req) body += chunk;
    const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
    const path = url.pathname.startsWith(root) ? url.pathname.slice(root.length) || "/" : null;
    calls.push({ method: req.method, path, body: body ? JSON.parse(body) : null });
    if (req.headers.authorization !== `Bearer ${apiKey}`) return send(401, { code: "", message: "not authorized" });
    if (path === null) return send(404, { code: "NOT_FOUND", message: "no such project" });
    const key = `${req.method} ${path.split("/").slice(0, 2).join("/")}`;
    if (faults[key]) { const f = faults[key]; if (f.times !== undefined && --f.times <= 0) delete faults[key]; if (!f.after) return f.drop ? req.socket.destroy() : send(f.status, { code: f.code ?? "FAULT", message: "injected" }); }

    let m;
    if (req.method === "GET" && path === "/") return send(200, { project: { id: projectId, history_retention_seconds: historySeconds } });
    if (req.method === "GET" && path === "/branches") return send(200, { branches: [...branches.values()] });
    if (req.method === "POST" && path === "/branches") {
      const want = calls.at(-1).body.branch;
      const branch = { id: `br-local-${randomBytes(5).toString("hex")}`, name: want.name, parent_id: want.parent_id, default: false, primary: false, protected: false };
      branches.set(branch.id, branch);
      const op = operation(branch.id, "create_branch", restoreCopy({ id: branch.id, timestamp: want.parent_timestamp }).then((uri) => uris.set(branch.id, uri)));
      if (faults.loseCreateAnswer) return req.socket.destroy();
      return send(201, { branch, endpoints: [], operations: [op] });
    }
    if ((m = path.match(/^\/branches\/([^/]+)\/databases$/)) && branches.has(m[1])) return send(200, { databases: [{ name: database, owner_name: owner }] });
    if ((m = path.match(/^\/branches\/([^/]+)$/))) {
      if (!branches.has(m[1])) return send(404, { code: "NOT_FOUND", message: "branch not found" });
      if (req.method === "GET") return send(200, { branch: branches.get(m[1]) });
      if (req.method === "DELETE") {
        const branch = branches.get(m[1]);
        await dropCopy(m[1]); branches.delete(m[1]); uris.delete(m[1]);
        return send(200, { branch, operations: [] });
      }
    }
    if ((m = path.match(/^\/operations\/([^/]+)$/)) && operations.has(m[1])) return send(200, { operation: operations.get(m[1]) });
    if (path === "/connection_uri") {
      const uri = uris.get(url.searchParams.get("branch_id"));
      return uri ? send(200, { uri }) : send(404, { code: "NOT_FOUND", message: "no endpoint" });
    }
    return send(404, { code: "NOT_FOUND", message: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}/api/v2`, calls, faults, branches, operations, source, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
