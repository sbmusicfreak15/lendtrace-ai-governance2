-- LendTrace database schema, migration 001.
-- Applied by scripts/migrate.mjs as the database owner, in one transaction, during deployment.
-- Roles lt_app, lt_ingest and lt_fairlending are created by the migration runner before this file runs.
--
-- Design rules enforced here:
--   * Everything lives in schema "lt"; PUBLIC (and any auto-generated API role) gets no access.
--   * Every tenant table carries tenant_id and has row-level security ENABLED and FORCED.
--     The tenant comes from the transaction-local setting lt.tenant_id, set by the server from an
--     authenticated credential, never from a request body.
--   * The ledger is append-only: no UPDATE/DELETE/TRUNCATE privileges, plus triggers that reject them.
--   * Hashes are computed inside the database (lt.append_event), so callers cannot supply them.

CREATE SCHEMA IF NOT EXISTS lt;
REVOKE ALL ON SCHEMA lt FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA lt REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA lt REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT USAGE ON SCHEMA lt TO lt_app, lt_ingest, lt_fairlending;

-- ---------------------------------------------------------------- helpers
CREATE OR REPLACE FUNCTION lt.current_tenant() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT nullif(current_setting('lt.tenant_id', true), '')
$$;

CREATE OR REPLACE FUNCTION lt.require_tenant() RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE t text := lt.current_tenant();
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'lt: no tenant context' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN t;
END $$;

-- Rejects UPDATE/DELETE/TRUNCATE on append-only tables.
CREATE OR REPLACE FUNCTION lt.reject_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'lt: % on %.% is not allowed (append-only)', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- Rejects UPDATE always, and DELETE unless the retention purge function authorized it in this transaction.
CREATE OR REPLACE FUNCTION lt.reject_unless_purge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('lt.purge_authorized', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'lt: % on %.% is not allowed outside the audited retention purge', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- ---------------------------------------------------------------- tenants
CREATE TABLE IF NOT EXISTS lt.tenants (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{2,40}$'),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO lt.tenants (id, name) VALUES
  ('crfcu', 'Cascade Ridge Federal Credit Union (synthetic)'),
  ('hcb',   'Harborline Community Bank (synthetic)')
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------- ledger (append-only, hash-chained)
CREATE TABLE IF NOT EXISTS lt.ledger_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  seq          bigint NOT NULL CHECK (seq > 0),
  event_id     text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  event_type   text NOT NULL CHECK (event_type ~ '^[a-z_]{3,60}$'),
  occurred_at  timestamptz NOT NULL,
  source       text NOT NULL CHECK (source IN ('encompass', 'api', 'selftest')),
  subject_ref  text,
  payload      jsonb NOT NULL,
  prev_hash    text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash         text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, event_id)
);

-- Canonical hash input: a JSON array (unambiguous field boundaries) of the chained fields.
CREATE OR REPLACE FUNCTION lt.event_hash(p_prev text, p_tenant text, p_seq bigint, p_event_id text, p_type text,
  p_at timestamptz, p_source text, p_subject text, p_payload jsonb) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    p_prev, p_tenant, p_seq, p_event_id, p_type,
    to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    p_source, p_subject, p_payload)::text, 'UTF8')), 'hex')
$$;

-- The only write path into the ledger. Tenant comes from the session setting, never from an argument.
-- Idempotent on (tenant, event_id): a repeat returns the original seq/hash with duplicate = true.
CREATE OR REPLACE FUNCTION lt.append_event(p_event_id text, p_event_type text, p_occurred_at timestamptz,
  p_source text, p_subject_ref text, p_payload jsonb)
RETURNS TABLE (out_seq bigint, out_hash text, duplicate boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  t text := lt.require_tenant();
  v_seq bigint; v_prev text; v_hash text;
BEGIN
  IF p_source NOT IN ('encompass', 'api', 'selftest') THEN
    RAISE EXCEPTION 'lt: invalid source' USING ERRCODE = 'check_violation';
  END IF;
  IF p_source = 'selftest' AND t NOT LIKE 'st\_%' THEN
    RAISE EXCEPTION 'lt: selftest events only in selftest tenants' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.ledger:' || t, 0));
  SELECT e.seq, e.hash INTO v_seq, v_hash FROM lt.ledger_events e WHERE e.tenant_id = t AND e.event_id = p_event_id;
  IF FOUND THEN
    RETURN QUERY SELECT v_seq, v_hash, true;
    RETURN;
  END IF;
  SELECT e.seq, e.hash INTO v_seq, v_prev FROM lt.ledger_events e WHERE e.tenant_id = t ORDER BY e.seq DESC LIMIT 1;
  IF NOT FOUND THEN
    v_seq := 0; v_prev := repeat('0', 64);
  END IF;
  v_seq := v_seq + 1;
  v_hash := lt.event_hash(v_prev, t, v_seq, p_event_id, p_event_type, p_occurred_at, p_source, p_subject_ref, p_payload);
  INSERT INTO lt.ledger_events (tenant_id, seq, event_id, event_type, occurred_at, source, subject_ref, payload, prev_hash, hash)
  VALUES (t, v_seq, p_event_id, p_event_type, p_occurred_at, p_source, p_subject_ref, p_payload, v_prev, v_hash);
  RETURN QUERY SELECT v_seq, v_hash, false;
END $$;

-- Recomputes the current tenant's chain and reports the first break.
CREATE OR REPLACE FUNCTION lt.verify_chain()
RETURNS TABLE (checked bigint, ok boolean, first_bad_seq bigint, reason text, head_seq bigint, head_hash text)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $$
DECLARE
  t text := lt.require_tenant();
  r record; v_prev text := repeat('0', 64); v_expect bigint := 1; n bigint := 0; v_calc text;
BEGIN
  FOR r IN SELECT e.* FROM lt.ledger_events e WHERE e.tenant_id = t ORDER BY e.seq LOOP
    n := n + 1;
    IF r.seq <> v_expect THEN
      RETURN QUERY SELECT n, false, r.seq, 'sequence gap'::text, v_expect - 1, v_prev; RETURN;
    END IF;
    IF r.prev_hash <> v_prev THEN
      RETURN QUERY SELECT n, false, r.seq, 'previous-hash link broken'::text, v_expect - 1, v_prev; RETURN;
    END IF;
    v_calc := lt.event_hash(r.prev_hash, r.tenant_id, r.seq, r.event_id, r.event_type, r.occurred_at, r.source, r.subject_ref, r.payload);
    IF v_calc <> r.hash THEN
      RETURN QUERY SELECT n, false, r.seq, 'content does not match stored hash'::text, v_expect - 1, v_prev; RETURN;
    END IF;
    v_prev := r.hash; v_expect := v_expect + 1;
  END LOOP;
  RETURN QUERY SELECT n, true, NULL::bigint, NULL::text, v_expect - 1, v_prev;
END $$;

DROP TRIGGER IF EXISTS ledger_no_mutation ON lt.ledger_events;
CREATE TRIGGER ledger_no_mutation BEFORE UPDATE OR DELETE ON lt.ledger_events
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
DROP TRIGGER IF EXISTS ledger_no_truncate ON lt.ledger_events;
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON lt.ledger_events
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

-- Chain-head checkpoints, MAC-signed by the application with a key that never enters the database.
CREATE TABLE IF NOT EXISTS lt.ledger_checkpoints (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  seq         bigint NOT NULL CHECK (seq >= 0),
  hash        text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  mac         text NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$'),
  key_id      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS checkpoint_no_mutation ON lt.ledger_checkpoints;
CREATE TRIGGER checkpoint_no_mutation BEFORE UPDATE OR DELETE ON lt.ledger_checkpoints
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
DROP TRIGGER IF EXISTS checkpoint_no_truncate ON lt.ledger_checkpoints;
CREATE TRIGGER checkpoint_no_truncate BEFORE TRUNCATE ON lt.ledger_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

-- ---------------------------------------------------------------- connector
-- Maps an Encompass instance to a LendTrace tenant. Looked up before the tenant is known, so no RLS;
-- only lt_ingest can read it and nobody but the owner can change it.
CREATE TABLE IF NOT EXISTS lt.encompass_instances (
  instance_id      text PRIMARY KEY CHECK (instance_id ~ '^[A-Za-z0-9_-]{3,40}$'),
  tenant_id        text NOT NULL REFERENCES lt.tenants(id),
  environment      text NOT NULL,
  subscription_id  text,
  is_mock          boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now()
);
INSERT INTO lt.encompass_instances (instance_id, tenant_id, environment, subscription_id, is_mock)
VALUES ('BE-MOCK-0001', 'crfcu', 'mock', 'sub-mock-0001', true)
ON CONFLICT (instance_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS lt.webhook_receipts (
  tenant_id        text NOT NULL REFERENCES lt.tenants(id),
  event_id         text NOT NULL CHECK (length(event_id) BETWEEN 1 AND 100),
  instance_id      text NOT NULL,
  subscription_id  text,
  event_type       text NOT NULL,
  resource_type    text NOT NULL,
  subject_ref      text NOT NULL,
  event_time       timestamptz NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  source           text NOT NULL DEFAULT 'webhook' CHECK (source IN ('webhook', 'reconcile', 'mock')),
  PRIMARY KEY (tenant_id, event_id)
);
DROP TRIGGER IF EXISTS receipts_guard ON lt.webhook_receipts;
CREATE TRIGGER receipts_guard BEFORE UPDATE OR DELETE ON lt.webhook_receipts
  FOR EACH ROW EXECUTE FUNCTION lt.reject_unless_purge();

CREATE TABLE IF NOT EXISTS lt.connector_jobs (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         text NOT NULL REFERENCES lt.tenants(id),
  receipt_event_id  text NOT NULL,
  kind              text NOT NULL DEFAULT 'fetch_loan' CHECK (kind IN ('fetch_loan')),
  subject_ref       text NOT NULL,
  loan_ref_enc      text NOT NULL,  -- AES-256-GCM encrypted Encompass loan GUID (needed to call the API)
  status            text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'retry', 'done', 'dead')),
  attempts          int NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  locked_until      timestamptz,
  last_error        text,
  result            jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, receipt_event_id, kind)
);
CREATE INDEX IF NOT EXISTS connector_jobs_due ON lt.connector_jobs (tenant_id, status, next_attempt_at);

CREATE TABLE IF NOT EXISTS lt.dead_letters (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  job_id       bigint NOT NULL REFERENCES lt.connector_jobs(id),
  subject_ref  text NOT NULL,
  reason       text NOT NULL,
  attempts     int NOT NULL,
  failed_at    timestamptz NOT NULL DEFAULT now()
);

-- Global and per-tenant kill switch, readable on every request (no redeploy needed to flip it).
CREATE TABLE IF NOT EXISTS lt.connector_settings (
  scope       text PRIMARY KEY CHECK (scope = 'global' OR scope ~ '^[a-z0-9_-]{2,40}$'),
  enabled     boolean NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL DEFAULT 'migration'
);
INSERT INTO lt.connector_settings (scope, enabled) VALUES ('global', true) ON CONFLICT (scope) DO NOTHING;

CREATE OR REPLACE FUNCTION lt.connector_enabled(p_tenant text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT coalesce((SELECT s.enabled FROM lt.connector_settings s WHERE s.scope = 'global'), false)
     AND coalesce((SELECT s.enabled FROM lt.connector_settings s WHERE s.scope = p_tenant), true)
$$;

CREATE OR REPLACE FUNCTION lt.set_connector_enabled(p_scope text, p_enabled boolean, p_actor text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  -- A tenant-scoped switch can only be flipped from inside that tenant's context.
  IF p_scope <> 'global' AND p_scope IS DISTINCT FROM lt.current_tenant() THEN
    RAISE EXCEPTION 'lt: scope must be global or the current tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO lt.connector_settings (scope, enabled, updated_at, updated_by) VALUES (p_scope, p_enabled, now(), left(p_actor, 80))
  ON CONFLICT (scope) DO UPDATE SET enabled = excluded.enabled, updated_at = now(), updated_by = excluded.updated_by;
  INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, detail)
  VALUES (CASE WHEN p_scope = 'global' THEN NULL ELSE p_scope END, 'admin', 'info',
          CASE WHEN p_enabled THEN 'connector enabled' ELSE 'connector disabled (kill switch)' END, left(p_actor, 80),
          jsonb_build_object('scope', p_scope));
END $$;

-- Audit trail of every ingest decision. tenant_id is NULL when the tenant could not be established.
CREATE TABLE IF NOT EXISTS lt.ingest_audit (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text REFERENCES lt.tenants(id),
  at           timestamptz NOT NULL DEFAULT now(),
  channel      text NOT NULL CHECK (channel IN ('webhook', 'api', 'worker', 'reconcile', 'admin', 'mock')),
  decision     text NOT NULL CHECK (decision IN ('accepted', 'rejected', 'duplicate', 'error', 'processed', 'retry', 'dead', 'info')),
  reason       text NOT NULL CHECK (length(reason) <= 300),
  request_id   text,
  actor        text,
  subject_ref  text,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS ingest_audit_tenant_at ON lt.ingest_audit (tenant_id, at DESC);
DROP TRIGGER IF EXISTS audit_guard ON lt.ingest_audit;
CREATE TRIGGER audit_guard BEFORE UPDATE OR DELETE ON lt.ingest_audit
  FOR EACH ROW EXECUTE FUNCTION lt.reject_unless_purge();

-- Tenants that have connector jobs due. Returns tenant ids only, so a worker can open one tenant context at a time.
CREATE OR REPLACE FUNCTION lt.due_job_tenants() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT DISTINCT j.tenant_id FROM lt.connector_jobs j
  WHERE (j.status IN ('queued', 'retry') AND j.next_attempt_at <= now())
     OR (j.status = 'processing' AND j.locked_until < now())
$$;

-- ---------------------------------------------------------------- API keys
-- Only SHA-256 hashes of high-entropy secrets are stored. App roles cannot read this table;
-- they call lt.auth_api_key with the public prefix and compare hashes in constant time.
CREATE TABLE IF NOT EXISTS lt.api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL REFERENCES lt.tenants(id),
  prefix        text NOT NULL UNIQUE CHECK (prefix ~ '^[0-9a-f]{12}$'),
  secret_hash   text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  role          text NOT NULL CHECK (role IN ('integration', 'reader', 'system_admin')),
  label         text NOT NULL,
  is_demo       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  last_used_at  timestamptz
);

-- Owner-only: creates a key and returns it once. Run from the Neon SQL editor:
--   SELECT lt.create_api_key('crfcu', 'integration', 'LOS feed');
CREATE OR REPLACE FUNCTION lt.create_api_key(p_tenant text, p_role text, p_label text, p_is_demo boolean DEFAULT false)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_prefix text; v_secret text;
BEGIN
  v_prefix := left(replace(gen_random_uuid()::text, '-', ''), 12);
  v_secret := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO lt.api_keys (tenant_id, prefix, secret_hash, role, label, is_demo)
  VALUES (p_tenant, v_prefix, encode(sha256(convert_to(v_secret, 'UTF8')), 'hex'), p_role, p_label, p_is_demo);
  RETURN 'lt_' || v_prefix || '_' || v_secret;
END $$;

CREATE OR REPLACE FUNCTION lt.revoke_api_key(p_prefix text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE lt.api_keys SET revoked_at = now() WHERE prefix = p_prefix AND revoked_at IS NULL RETURNING true
$$;

CREATE OR REPLACE FUNCTION lt.auth_api_key(p_prefix text)
RETURNS TABLE (key_id uuid, tenant_id text, secret_hash text, role text, revoked boolean, is_demo boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT k.id, k.tenant_id, k.secret_hash, k.role, k.revoked_at IS NOT NULL, k.is_demo
  FROM lt.api_keys k WHERE k.prefix = p_prefix
$$;

CREATE OR REPLACE FUNCTION lt.touch_api_key(p_key_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE lt.api_keys SET last_used_at = now()
  WHERE id = p_key_id AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
$$;

-- ---------------------------------------------------------------- rate limiting (fixed window)
CREATE TABLE IF NOT EXISTS lt.rate_limits (
  bucket        text NOT NULL CHECK (length(bucket) <= 120),
  window_start  timestamptz NOT NULL,
  hits          int NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
CREATE OR REPLACE FUNCTION lt.rate_limit_hit(p_bucket text, p_limit int, p_window_seconds int) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_start timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
        v_hits int;
BEGIN
  INSERT INTO lt.rate_limits (bucket, window_start, hits) VALUES (p_bucket, v_start, 1)
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = lt.rate_limits.hits + 1
  RETURNING hits INTO v_hits;
  IF random() < 0.01 THEN
    DELETE FROM lt.rate_limits WHERE window_start < now() - interval '1 hour';
  END IF;
  RETURN v_hits <= p_limit;
END $$;

-- ---------------------------------------------------------------- sensitive data
-- Free-text notes are stored only as application-level AES-256-GCM ciphertext.
CREATE TABLE IF NOT EXISTS lt.reviewer_notes (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  subject_ref  text NOT NULL,
  note_enc     text NOT NULL CHECK (note_enc LIKE 'v1.%'),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Protected-class monitoring data: separate table, fair-lending role only, never a decision input.
CREATE TABLE IF NOT EXISTS lt.monitoring_data (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES lt.tenants(id),
  subject_ref   text NOT NULL,
  attributes    jsonb NOT NULL,
  source        text NOT NULL,
  collected_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- retention
CREATE TABLE IF NOT EXISTS lt.retention_policies (
  record_type  text PRIMARY KEY,
  retain_days  int CHECK (retain_days IS NULL OR retain_days > 0),
  purgeable    boolean NOT NULL,
  basis        text NOT NULL
);
INSERT INTO lt.retention_policies (record_type, retain_days, purgeable, basis) VALUES
  ('webhook_receipt', 400, true,  'Illustrative default; institution to set'),
  ('connector_job',   120, true,  'Illustrative default; completed jobs only'),
  ('ingest_audit',    760, true,  'Illustrative default (25 months); institution to validate'),
  ('ledger_event',    NULL, false, 'Retained for the life of the record; end-of-life deletion is an owner procedure, not an app path')
ON CONFLICT (record_type) DO NOTHING;

CREATE TABLE IF NOT EXISTS lt.legal_holds (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  subject_ref  text NOT NULL,
  reason       text NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  released_at  timestamptz
);

CREATE TABLE IF NOT EXISTS lt.deletion_log (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES lt.tenants(id),
  record_type    text NOT NULL,
  cutoff         timestamptz NOT NULL,
  deleted_count  int NOT NULL,
  held_count     int NOT NULL,
  run_by         text NOT NULL,
  run_at         timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS deletion_log_no_mutation ON lt.deletion_log;
CREATE TRIGGER deletion_log_no_mutation BEFORE UPDATE OR DELETE ON lt.deletion_log
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();

-- Audited deletion path: deletes the current tenant's expired, purgeable records that are not under an
-- active legal hold, and writes a deletion_log entry. The ledger is never purgeable here.
CREATE OR REPLACE FUNCTION lt.purge_expired(p_record_type text, p_actor text)
RETURNS TABLE (deleted int, held int, cutoff timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  t text := lt.require_tenant();
  pol lt.retention_policies%ROWTYPE;
  v_cut timestamptz; v_del int := 0; v_held int := 0;
BEGIN
  SELECT * INTO pol FROM lt.retention_policies WHERE record_type = p_record_type;
  IF NOT FOUND OR NOT pol.purgeable OR pol.retain_days IS NULL THEN
    RAISE EXCEPTION 'lt: % is not purgeable', p_record_type USING ERRCODE = 'insufficient_privilege';
  END IF;
  v_cut := now() - make_interval(days => pol.retain_days);
  PERFORM set_config('lt.purge_authorized', 'on', true);
  IF p_record_type = 'webhook_receipt' THEN
    SELECT count(*) INTO v_held FROM lt.webhook_receipts r WHERE r.tenant_id = t AND r.received_at < v_cut
      AND EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = r.subject_ref AND h.released_at IS NULL);
    DELETE FROM lt.webhook_receipts r WHERE r.tenant_id = t AND r.received_at < v_cut
      AND NOT EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = r.subject_ref AND h.released_at IS NULL);
    GET DIAGNOSTICS v_del = ROW_COUNT;
  ELSIF p_record_type = 'connector_job' THEN
    SELECT count(*) INTO v_held FROM lt.connector_jobs j WHERE j.tenant_id = t AND j.status = 'done' AND j.updated_at < v_cut
      AND EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = j.subject_ref AND h.released_at IS NULL);
    DELETE FROM lt.connector_jobs j WHERE j.tenant_id = t AND j.status = 'done' AND j.updated_at < v_cut
      AND NOT EXISTS (SELECT 1 FROM lt.dead_letters d WHERE d.job_id = j.id)
      AND NOT EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = j.subject_ref AND h.released_at IS NULL);
    GET DIAGNOSTICS v_del = ROW_COUNT;
  ELSIF p_record_type = 'ingest_audit' THEN
    SELECT count(*) INTO v_held FROM lt.ingest_audit a WHERE a.tenant_id = t AND a.at < v_cut AND a.subject_ref IS NOT NULL
      AND EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = a.subject_ref AND h.released_at IS NULL);
    DELETE FROM lt.ingest_audit a WHERE a.tenant_id = t AND a.at < v_cut
      AND NOT EXISTS (SELECT 1 FROM lt.legal_holds h WHERE h.tenant_id = t AND h.subject_ref = a.subject_ref AND h.released_at IS NULL);
    GET DIAGNOSTICS v_del = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'lt: no purge path for %', p_record_type USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM set_config('lt.purge_authorized', 'off', true);
  INSERT INTO lt.deletion_log (tenant_id, record_type, cutoff, deleted_count, held_count, run_by)
  VALUES (t, p_record_type, v_cut, v_del, v_held, left(p_actor, 80));
  RETURN QUERY SELECT v_del, v_held, v_cut;
END $$;

-- ---------------------------------------------------------------- row-level security
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['ledger_events', 'ledger_checkpoints', 'webhook_receipts', 'connector_jobs', 'dead_letters',
                             'reviewer_notes', 'monitoring_data', 'legal_holds', 'deletion_log'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    -- FORCE applies the policy to the table owner too (and so to SECURITY DEFINER functions). connector_jobs is
    -- the exception: lt.due_job_tenants() must see which tenants have due work (it returns tenant ids only).
    IF tbl <> 'connector_jobs' THEN
      EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    ELSE
      EXECUTE format('ALTER TABLE lt.%I NO FORCE ROW LEVEL SECURITY', tbl);
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON lt.%I', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', tbl);
  END LOOP;
END $$;

ALTER TABLE lt.ingest_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.ingest_audit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_read ON lt.ingest_audit;
DROP POLICY IF EXISTS audit_write ON lt.ingest_audit;
DROP POLICY IF EXISTS audit_purge ON lt.ingest_audit;
CREATE POLICY audit_read ON lt.ingest_audit FOR SELECT USING (tenant_id = lt.current_tenant());
CREATE POLICY audit_write ON lt.ingest_audit FOR INSERT WITH CHECK (tenant_id IS NULL OR tenant_id = lt.current_tenant());
CREATE POLICY audit_purge ON lt.ingest_audit FOR DELETE USING (tenant_id = lt.current_tenant());

-- ---------------------------------------------------------------- grants (least privilege)
REVOKE ALL ON ALL TABLES IN SCHEMA lt FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA lt FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA lt FROM PUBLIC;

-- Helpers needed by RLS policies and checks.
GRANT EXECUTE ON FUNCTION lt.current_tenant(), lt.require_tenant() TO lt_app, lt_ingest, lt_fairlending;

-- lt_ingest: writes evidence only through lt.append_event; runs the connector queue.
GRANT EXECUTE ON FUNCTION lt.append_event(text, text, timestamptz, text, text, jsonb) TO lt_ingest;
GRANT EXECUTE ON FUNCTION lt.connector_enabled(text), lt.due_job_tenants(), lt.auth_api_key(text),
  lt.touch_api_key(uuid), lt.rate_limit_hit(text, int, int) TO lt_ingest;
GRANT SELECT ON lt.encompass_instances, lt.tenants TO lt_ingest;
GRANT SELECT, INSERT ON lt.webhook_receipts TO lt_ingest;
GRANT SELECT, INSERT, UPDATE ON lt.connector_jobs TO lt_ingest;
GRANT INSERT ON lt.dead_letters, lt.ingest_audit TO lt_ingest;

-- lt_app: reads evidence and status, writes checkpoints, notes and holds, runs verification and purge.
GRANT EXECUTE ON FUNCTION lt.verify_chain(), lt.event_hash(text, text, bigint, text, text, timestamptz, text, text, jsonb),
  lt.connector_enabled(text), lt.set_connector_enabled(text, boolean, text), lt.auth_api_key(text), lt.touch_api_key(uuid),
  lt.rate_limit_hit(text, int, int), lt.purge_expired(text, text) TO lt_app;
GRANT SELECT ON lt.tenants, lt.ledger_events, lt.ledger_checkpoints, lt.webhook_receipts, lt.connector_jobs,
  lt.dead_letters, lt.ingest_audit, lt.retention_policies, lt.legal_holds, lt.deletion_log, lt.connector_settings TO lt_app;
GRANT INSERT ON lt.ledger_checkpoints, lt.ingest_audit TO lt_app;
GRANT SELECT, INSERT ON lt.reviewer_notes TO lt_app;
GRANT SELECT, INSERT ON lt.legal_holds TO lt_app;
GRANT UPDATE (released_at) ON lt.legal_holds TO lt_app;

-- lt_fairlending: the only role that can read protected-class monitoring data.
GRANT SELECT ON lt.monitoring_data, lt.tenants TO lt_fairlending;

GRANT USAGE ON ALL SEQUENCES IN SCHEMA lt TO lt_app, lt_ingest;
