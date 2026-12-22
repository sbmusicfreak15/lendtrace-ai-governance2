// Checkpoints on a preview copy of production, and telling "different key" from "altered". Needs a local database.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { discardLedgers } from "./helpers/ledger.mjs";
let host = ""; try { host = new URL(process.env.DATABASE_URL).hostname; } catch { /* not configured */ }
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); } catch (e) { results.push([name, false, e.message]); } }
process.env.LT_MASTER_KEY ??= randomBytes(32).toString("hex");
const { reviewCopiedCheckpoints, PREVIEW_REASON } = await import("../server/checkpointReviews.js");

await t("Outside a preview deployment nothing is even read", async () => {
  const untouchable = { query: () => { throw new Error("the database was used"); } };
  for (const VERCEL_ENV of ["production", "development", undefined, "", "Preview", "PREVIEW", "preview ", "previews"]) assert.equal(await reviewCopiedCheckpoints(untouchable, { env: { VERCEL_ENV } }), null, String(VERCEL_ENV));
  assert.match(JSON.parse(readFileSync("package.json", "utf8")).scripts.build, /migrate\.mjs && node scripts\/preview-checkpoints\.mjs && node scripts\/seed\.mjs/);
});
if (!["localhost", "127.0.0.1", "::1"].includes(host)) console.log("SKIP  preview checkpoints against a database (no local DATABASE_URL)");
else {
  const { ownerClient, setTenant, withTenant } = await import("../server/db.js"); const { CHECKPOINT_KEY_ID } = await import("../server/keys.js");
  const { verifyAndCheckpoint } = await import("../server/store.js"); const { verificationProblem } = await import("../server/ops/conditions.js");
  const owner = await ownerClient(); const made = []; const sfx = randomUUID().slice(0, 8);
  const asOwner = async (tenant, fn) => { await owner.query("BEGIN"); try { await setTenant(owner, tenant); const r = await fn(); await owner.query("COMMIT"); return r; } catch (e) { await owner.query("ROLLBACK"); throw e; } };
  // A tenant as production leaves it: six events, a checkpoint after every second one, signed with a key nobody here has.
  const copied = async (name, { fingerprint = null } = {}) => {
    const T = `pt_${name}_${sfx}`; made.push(T); await owner.query("INSERT INTO lt.tenants (id, name) VALUES ($1, 'preview test')", [T]);
    for (let i = 1; i <= 6; i++) {
      const e = await withTenant("ingest", T, async (c) => (await c.query("SELECT * FROM lt.append_event($1, 'human_review', now(), 'api', NULL, '{}')", ["e" + i])).rows[0]);
      if (i % 2 === 0) await asOwner(T, () => owner.query("INSERT INTO lt.ledger_checkpoints (tenant_id, seq, hash, mac, key_id, key_fingerprint) VALUES ($1,$2,$3,$4,$5,$6)", [T, e.out_seq, e.out_hash, randomBytes(32).toString("hex"), CHECKPOINT_KEY_ID, fingerprint]));
    }
    return T;
  };
  const edit = (T, table, sql, p) => asOwner(T, async () => { await owner.query(`ALTER TABLE lt.${table} DISABLE TRIGGER USER`); await owner.query(sql, p); await owner.query(`ALTER TABLE lt.${table} ENABLE TRIGGER USER`); });
  const counts = async (T) => asOwner(T, async () => (await owner.query("SELECT (SELECT count(*) FROM lt.ledger_checkpoints WHERE tenant_id = $1)::int AS checkpoints, (SELECT count(*) FROM lt.ledger_checkpoint_reviews WHERE tenant_id = $1)::int AS reviews", [T])).rows[0]);
  const build = (VERCEL_ENV) => new Promise((ok) => { const env = { ...process.env }; delete env.VERCEL_ENV; if (VERCEL_ENV != null) env.VERCEL_ENV = VERCEL_ENV; execFile(process.execPath, ["scripts/preview-checkpoints.mjs"], { env }, (e, out, err) => ok({ code: e?.code ?? 0, out, err })); });
  try {
    const good = await copied("good"), known = await copied("known", { fingerprint: "0".repeat(16) }), cut = await copied("cut"), broken = await copied("broken"), forged = await copied("forged");
    await edit(cut, "ledger_events", "DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq > 5", [cut]);           // the last checkpoint no longer matches
    await edit(broken, "ledger_events", "UPDATE lt.ledger_events SET payload = '{\"x\":1}' WHERE tenant_id = $1 AND seq = 1", [broken]); // the chain itself is broken
    // One of this deployment's own checkpoints with a changed signature: marked with our key, so it is not a copy.
    await verifyAndCheckpoint(forged, { write: false }); const { checkpointKeyFingerprint } = await import("../server/keys.js");
    await edit(forged, "ledger_checkpoints", "UPDATE lt.ledger_checkpoints SET key_fingerprint = $2 WHERE tenant_id = $1 AND seq = 2", [forged, checkpointKeyFingerprint()]);
    const all = [good, known, cut, broken, forged];

    await t("Production, CI and local builds leave failing checkpoints exactly as they are", async () => {
      const before = []; for (const T of all) before.push(await counts(T));
      for (const env of ["production", "development", null]) { const r = await build(env); assert.equal(r.code, 0); assert.match(r.out, /nothing to do/); }
      for (const [i, T] of all.entries()) { assert.deepEqual(await counts(T), before[i]); assert.equal((await verifyAndCheckpoint(T)).verification.ok, false); }
    });
    await t("The two causes are named: a different key, an altered signature, or unknown for older checkpoints", async () => {
      const say = async (T) => { const r = await verifyAndCheckpoint(T); return [r.verification.reason, verificationProblem(r)]; };
      assert.match((await say(known)).join(), /signed with a different key.*different LT_MASTER_KEY/); assert.match((await say(forged)).join(), /altered signature.*was altered/); assert.match((await say(good)).join(), /altered, or signed with a different key.*Either/);
    });
    await t("Preview builds running at the same time review each copied checkpoint once; verification then passes", async () => {
      const rs = await Promise.all([build("preview"), build("preview"), build("preview")]); assert.ok(rs.every((r) => r.code === 0), rs.map((r) => r.err).join());
      for (const T of [good, known]) {
        assert.deepEqual(await counts(T), { checkpoints: 4, reviews: 3 }, "one new checkpoint, one review for each copy");
        const r = await verifyAndCheckpoint(T); assert.equal(r.verification.ok, true); assert.deepEqual(r.checkpoints, { count: 4, all: true, failedCount: 0, failed: [], reviewedCount: 3, reviewed: [2, 4, 6] });
      }
      const [row] = await asOwner(good, async () => (await owner.query("SELECT DISTINCT reason FROM lt.ledger_checkpoint_reviews WHERE tenant_id = $1", [good])).rows); assert.equal(row.reason, PREVIEW_REASON);
      await build("preview"); assert.deepEqual(await counts(good), { checkpoints: 4, reviews: 3 }, "a rebuild changes nothing");
    });
    await t("A checkpoint that does not match the chain, a broken chain and an altered signature keep failing on a preview", async () => {
      for (const T of [cut, broken, forged]) { assert.deepEqual(await counts(T), { checkpoints: 3, reviews: 0 }, T); assert.equal((await verifyAndCheckpoint(T, { write: true })).verification.ok, false, T); }
      assert.match((await build("preview")).out, new RegExp(`${cut}: 3 failed checkpoint\\(s\\) left failing`));
    });
    await t("Changing the ledger after the review makes verification fail again", async () => {
      await edit(good, "ledger_events", "DELETE FROM lt.ledger_events WHERE tenant_id = $1 AND seq > 4", [good]); await build("preview");
      assert.equal((await verifyAndCheckpoint(good)).verification.ok, false);
    });
  } finally { await owner.query("ROLLBACK"); await discardLedgers(owner, made); await owner.end(); }
}
let fail = 0;
for (const [n, ok, msg] of results) { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${ok ? "" : "  — " + msg}`); if (!ok) fail++; }
console.log(`\n${results.length - fail}/${results.length} preview checkpoint tests passed`);
process.exit(fail ? 1 : 0);
