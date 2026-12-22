// Postgres access. The application never connects as the database owner at runtime:
//   lt_ingest  – evidence writes (only via lt.append_event) and the connector queue
//   lt_app     – reads, verification, checkpoints, retention, and every read of the synthetic dataset
//   lt_fairlending – reads protected-class monitoring data (lt.ds_monitoring) and nothing else
//   lt_keys    – administers one tenant's API keys through the lt.keys_* functions and nothing else
//   lt_actions – records user actions, only through lt.begin_action and lt.record_action
//   lt_auth        – sign-in, sessions and the admin audit trail; no loan, ledger or dataset access
//   lt_ops     – writes operational alerts, job runs and error counts; no access to loans, the ledger or the dataset
//   lt_docs    – the queue, files and download record of documents prepared in the background; nothing else
// Passwords for these roles are derived from LT_MASTER_KEY and set by the migration runner.
// Every tenant-scoped transaction sets lt.tenant_id with set_config(..., true) (transaction-local),
// from a server-side credential, and row-level security enforces it.
import { ConfigError } from "./config.js";
import { dbRolePassword } from "./keys.js";

export const ROLE_NAMES = Object.freeze({ app: "lt_app", ingest: "lt_ingest", fairlending: "lt_fairlending", keys: "lt_keys", auth: "lt_auth", ops: "lt_ops", docs: "lt_docs", actions: "lt_actions" });
const TENANT_RE = /^[a-z0-9_-]{2,40}$/;

let pgModule = null;
async function pg() {
  if (!pgModule) {
    const m = await import("pg");
    pgModule = m.default ?? m;
  }
  return pgModule;
}

export function parseDatabaseUrl(urlString) {
  const u = new URL(urlString);
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new ConfigError("DATABASE_URL must be a postgres URL");
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres",
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

// TLS is mandatory and certificates are verified (Neon presents publicly trusted certificates).
export const TLS = Object.freeze({ rejectUnauthorized: true });

export function connectionConfig(role) {
  const pooled = process.env.DATABASE_URL;
  const direct = process.env.DATABASE_URL_UNPOOLED || pooled;
  if (!pooled) throw new ConfigError("Database is not configured");
  if (role === "owner") {
    const b = parseDatabaseUrl(direct);
    return { ...b, ssl: TLS, application_name: "lendtrace-owner" };
  }
  const name = ROLE_NAMES[role];
  if (!name) throw new Error("unknown role");
  const b = parseDatabaseUrl(pooled);
  return { host: b.host, port: b.port, database: b.database, user: name, password: dbRolePassword(name), ssl: TLS, application_name: "lendtrace-" + role };
}

// Connections per role in one warm instance. A role that is used now and then gets one; sign-in and sessions get two,
// because every signed-in request checks its session. Anything not listed gets one. Requests above the limit wait
// (up to connectionTimeoutMillis), so never open a second transaction as the same role inside a transaction: with one
// connection it would wait for itself.
export const POOL_SIZE = Object.freeze({ app: 3, ingest: 3, auth: 2, fairlending: 2, actions: 2, keys: 1, ops: 1, docs: 1 });
export const poolSize = (role) => POOL_SIZE[role] ?? 1;

const pools = new Map();
export async function pool(role) {
  if (role === "owner") throw new Error("owner connections are not pooled");
  // Load the module first: nothing may wait between looking for the pool and storing it, or requests that arrive
  // together on a new instance would each open a pool of their own and the limit would not hold.
  const { Pool } = await pg();
  if (!pools.has(role)) {
    const p = new Pool({ ...connectionConfig(role), max: poolSize(role), idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000, statement_timeout: 10_000, query_timeout: 12_000 });
    p.on("error", () => { /* idle client errors are handled per query */ });
    pools.set(role, p);
  }
  return pools.get(role);
}

// A single owner connection, for migrations and the preview self-test only.
export async function ownerClient() {
  const { Client } = await pg();
  const c = new Client({ ...connectionConfig("owner"), connectionTimeoutMillis: 10_000, statement_timeout: 30_000 });
  await c.connect();
  return c;
}

async function inTransaction(client, fn) {
  await client.query("BEGIN");
  try {
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

export async function setTenant(client, tenantId) {
  if (!TENANT_RE.test(String(tenantId))) throw new Error("invalid tenant id");
  await client.query("SELECT set_config('lt.tenant_id', $1, true)", [tenantId]);
}

// Runs fn inside a transaction as `role`, scoped to `tenantId`.
export async function withTenant(role, tenantId, fn) {
  const p = await pool(role);
  const client = await p.connect();
  try {
    return await inTransaction(client, async (c) => { await setTenant(c, tenantId); return fn(c); });
  } finally { client.release(); }
}

// Runs fn inside a transaction as `role` with no tenant context (only tenant-free objects are visible).
export async function withRole(role, fn) {
  const p = await pool(role);
  const client = await p.connect();
  try { return await inTransaction(client, fn); } finally { client.release(); }
}

// Is the server there? Uses a new connection, so a full pool cannot look like an outage.
//   "ok"       a query works as this role
//   "answers"  the server replied with an error (credentials, permissions, too many connections)
//   "down"     no reply
export async function probeDatabase(role, { timeoutMs = 3000 } = {}) {
  let c;
  try {
    const { Client } = await pg();
    c = new Client({ ...connectionConfig(role), connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs });
    c.on("error", () => {});
    await c.connect(); await c.query("SELECT 1");
    return "ok";
  } catch (e) {
    // An SQLSTATE means the server itself sent the error. Class 57P: it is shutting down, starting or not accepting work.
    return /^[0-9A-Z]{5}$/.test(e?.code ?? "") && !/^57P|^08/.test(e.code) ? "answers" : "down";
  } finally { await c?.end().catch(() => {}); }
}

export function dbConfigured() {
  return Boolean(process.env.DATABASE_URL);
}
