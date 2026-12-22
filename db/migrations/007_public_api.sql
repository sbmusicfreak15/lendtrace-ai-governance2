-- LendTrace schema, migration 007: public API (/v1).
-- Depends only on 001. Adds:
--   * API key metadata for rotation, expiry, per-key limits and attribution (secrets are still stored only as SHA-256)
--   * key administration functions for the dedicated role lt_keys (created by the migration runner)
--   * idempotency records with expiry and purge
--   * a rate limiter that reports what is left, for the RateLimit-* response headers
--
-- Every function here is explicitly revoked from PUBLIC: PostgreSQL grants EXECUTE on new functions to PUBLIC, and
-- per-schema default privileges (001) cannot take that away. search_path lists pg_temp last: when it is left out,
-- PostgreSQL searches it first, and a caller could shadow a type or table with a temporary one.

-- ---------------------------------------------------------------- API key metadata
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS family_id uuid NOT NULL DEFAULT gen_random_uuid(); -- same for a key and its rotations
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS rotated_from uuid REFERENCES lt.api_keys(id);
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS rate_limit_per_minute int CHECK (rate_limit_per_minute BETWEEN 1 AND 6000);
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE lt.api_keys ADD COLUMN IF NOT EXISTS revoked_by text;
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_one_successor ON lt.api_keys (rotated_from) WHERE rotated_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS api_keys_tenant ON lt.api_keys (tenant_id, created_at DESC);

-- Same signature as in 001. An expired key (including a rotated key whose overlap has ended) now reads as revoked,
-- so every existing endpoint honours expiry without a code change.
CREATE OR REPLACE FUNCTION lt.auth_api_key(p_prefix text)
RETURNS TABLE (key_id uuid, tenant_id text, secret_hash text, role text, revoked boolean, is_demo boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.id, k.tenant_id, k.secret_hash, k.role,
         k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= now()), k.is_demo
  FROM lt.api_keys k WHERE k.prefix = p_prefix
$$;

-- What /v1 needs to know about the calling key, in one lookup.
CREATE OR REPLACE FUNCTION lt.auth_api_key_v1(p_prefix text)
RETURNS TABLE (key_id uuid, tenant_id text, secret_hash text, role text, revoked boolean, is_demo boolean,
               family_id uuid, label text, rate_limit_per_minute int, created_at timestamptz, expires_at timestamptz,
               last_used_at timestamptz, rotated boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.id, k.tenant_id, k.secret_hash, k.role,
         k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= now()), k.is_demo,
         k.family_id, k.label, k.rate_limit_per_minute, k.created_at, k.expires_at, k.last_used_at,
         EXISTS (SELECT 1 FROM lt.api_keys n WHERE n.rotated_from = k.id)
  FROM lt.api_keys k WHERE k.prefix = p_prefix
$$;

-- ---------------------------------------------------------------- key administration (role lt_keys only)
-- The tenant always comes from lt.tenant_id. The application generates the secret and passes only its hash, so the
-- secret never reaches the database, its logs or its statement history. No function returns a hash.
CREATE OR REPLACE FUNCTION lt.keys_list()
RETURNS TABLE (key_id uuid, prefix text, role text, label text, is_demo boolean, rate_limit_per_minute int, created_at timestamptz,
               created_by text, expires_at timestamptz, revoked_at timestamptz, revoked_by text, last_used_at timestamptz,
               rotated_from uuid, rotated_to uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.id, k.prefix, k.role, k.label, k.is_demo, k.rate_limit_per_minute, k.created_at, k.created_by, k.expires_at,
         k.revoked_at, k.revoked_by, k.last_used_at, k.rotated_from,
         (SELECT n.id FROM lt.api_keys n WHERE n.rotated_from = k.id)
  FROM lt.api_keys k WHERE k.tenant_id = lt.require_tenant()
  ORDER BY k.created_at DESC, k.id
$$;

-- outcome: ok | limit_reached
CREATE OR REPLACE FUNCTION lt.keys_create(p_prefix text, p_secret_hash text, p_role text, p_label text,
  p_rate_limit int, p_expires_in_days int, p_actor text)
RETURNS TABLE (outcome text, out_key_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant(); v_id uuid; v_active int;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.api_keys:' || t, 0));
  SELECT count(*) INTO v_active FROM lt.api_keys k
    WHERE k.tenant_id = t AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now());
  IF v_active >= 50 THEN RETURN QUERY SELECT 'limit_reached'::text, NULL::uuid; RETURN; END IF;
  INSERT INTO lt.api_keys (tenant_id, prefix, secret_hash, role, label, rate_limit_per_minute, expires_at, created_by)
  VALUES (t, p_prefix, p_secret_hash, p_role, p_label, p_rate_limit, now() + make_interval(days => p_expires_in_days), left(p_actor, 80))
  RETURNING id INTO v_id;
  INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, detail)
  VALUES (t, 'admin', 'info', 'API key created', left(p_actor, 80), jsonb_build_object('prefix', p_prefix, 'role', p_role));
  RETURN QUERY SELECT 'ok'::text, v_id;
END $$;

-- Issues a successor with the same role, label, limit and lifetime, and lets the old key live for the overlap only.
-- outcome: ok | not_found | not_active | already_rotated
CREATE OR REPLACE FUNCTION lt.keys_rotate(p_key_id uuid, p_prefix text, p_secret_hash text, p_overlap_seconds int, p_actor text)
RETURNS TABLE (outcome text, out_key_id uuid, old_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant(); k lt.api_keys%ROWTYPE; v_id uuid; v_old timestamptz;
BEGIN
  IF p_overlap_seconds IS NULL OR p_overlap_seconds < 0 OR p_overlap_seconds > 604800 THEN
    RAISE EXCEPTION 'lt: overlap must be between 0 and 7 days' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO k FROM lt.api_keys x WHERE x.id = p_key_id AND x.tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::timestamptz; RETURN; END IF;
  IF EXISTS (SELECT 1 FROM lt.api_keys n WHERE n.rotated_from = k.id) THEN
    RETURN QUERY SELECT 'already_rotated'::text, NULL::uuid, NULL::timestamptz; RETURN;
  END IF;
  IF k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= now()) THEN
    RETURN QUERY SELECT 'not_active'::text, NULL::uuid, NULL::timestamptz; RETURN;
  END IF;
  INSERT INTO lt.api_keys (tenant_id, prefix, secret_hash, role, label, is_demo, family_id, rotated_from, rate_limit_per_minute, expires_at, created_by)
  VALUES (t, p_prefix, p_secret_hash, k.role, k.label, k.is_demo, k.family_id, k.id, k.rate_limit_per_minute,
          now() + (k.expires_at - k.created_at), left(p_actor, 80))
  RETURNING id INTO v_id;
  UPDATE lt.api_keys x SET expires_at = least(x.expires_at, now() + make_interval(secs => p_overlap_seconds))
    WHERE x.id = k.id RETURNING x.expires_at INTO v_old;
  INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, detail)
  VALUES (t, 'admin', 'info', 'API key rotated', left(p_actor, 80),
          jsonb_build_object('oldPrefix', k.prefix, 'newPrefix', p_prefix, 'overlapSeconds', p_overlap_seconds));
  RETURN QUERY SELECT 'ok'::text, v_id, v_old;
END $$;

-- outcome: ok | not_found. Revoking a revoked key is a no-op that still answers ok.
CREATE OR REPLACE FUNCTION lt.keys_revoke(p_key_id uuid, p_actor text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant(); k lt.api_keys%ROWTYPE;
BEGIN
  SELECT * INTO k FROM lt.api_keys x WHERE x.id = p_key_id AND x.tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF k.revoked_at IS NULL THEN
    UPDATE lt.api_keys x SET revoked_at = now(), revoked_by = left(p_actor, 80) WHERE x.id = k.id;
    INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, detail)
    VALUES (t, 'admin', 'info', 'API key revoked', left(p_actor, 80), jsonb_build_object('prefix', k.prefix));
  END IF;
  RETURN 'ok';
END $$;

-- ---------------------------------------------------------------- idempotency records
-- One completed response per (tenant, API key family, Idempotency-Key). Only a hash of the caller's key is kept.
-- Records are written in the same transaction as the events they describe, so neither exists without the other.
CREATE TABLE IF NOT EXISTS lt.idempotency_records (
  tenant_id        text NOT NULL REFERENCES lt.tenants(id),
  key_family       uuid NOT NULL,
  key_hash         text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  request_hash     text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response_status  int  NOT NULL CHECK (response_status BETWEEN 200 AND 299),
  response_body    text NOT NULL CHECK (octet_length(response_body) <= 1048576),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, key_family, key_hash)
);
CREATE INDEX IF NOT EXISTS idempotency_expiry ON lt.idempotency_records (tenant_id, expires_at);
ALTER TABLE lt.idempotency_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.idempotency_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON lt.idempotency_records;
CREATE POLICY tenant_isolation ON lt.idempotency_records USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
REVOKE ALL ON lt.idempotency_records FROM PUBLIC;

-- Deletes the current tenant's expired records (at most p_max). Called on every write and by the daily worker.
CREATE OR REPLACE FUNCTION lt.purge_idempotency(p_max int DEFAULT 5000) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant(); n int;
BEGIN
  DELETE FROM lt.idempotency_records r WHERE r.ctid = ANY (ARRAY(
    SELECT x.ctid FROM lt.idempotency_records x WHERE x.tenant_id = t AND x.expires_at <= now() LIMIT p_max FOR UPDATE SKIP LOCKED));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Takes a transaction-scoped lock on the key, then returns the completed record if there is one. A concurrent request
-- with the same key waits here until the first commits (and then sees its record) or rolls back (and then runs).
CREATE OR REPLACE FUNCTION lt.idempotency_begin(p_family uuid, p_key_hash text)
RETURNS TABLE (request_hash text, response_status int, response_body text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.idem:' || t || ':' || p_family::text || ':' || p_key_hash, 0));
  RETURN QUERY SELECT r.request_hash, r.response_status, r.response_body FROM lt.idempotency_records r
    WHERE r.tenant_id = t AND r.key_family = p_family AND r.key_hash = p_key_hash AND r.expires_at > now();
END $$;

CREATE OR REPLACE FUNCTION lt.idempotency_complete(p_family uuid, p_key_hash text, p_request_hash text, p_status int, p_body text, p_ttl_seconds int)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant();
BEGIN
  DELETE FROM lt.idempotency_records r WHERE r.tenant_id = t AND r.key_family = p_family AND r.key_hash = p_key_hash AND r.expires_at <= now();
  INSERT INTO lt.idempotency_records (tenant_id, key_family, key_hash, request_hash, response_status, response_body, expires_at)
  VALUES (t, p_family, p_key_hash, p_request_hash, p_status, p_body, now() + make_interval(secs => least(greatest(p_ttl_seconds, 1), 604800)));
  PERFORM lt.purge_idempotency(100);
END $$;

-- ---------------------------------------------------------------- rate limiter with remaining quota
-- Same fixed windows and table as lt.rate_limit_hit, but reports what is left. Counters carry their own expiry, so that a
-- longer window (a daily cap, a lockout) is never deleted while open. 010 adds the same column; either may run first.
ALTER TABLE lt.rate_limits ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour';
CREATE OR REPLACE FUNCTION lt.rate_limit_take(p_bucket text, p_limit int, p_window_seconds int)
RETURNS TABLE (allowed boolean, remaining int, reset_seconds int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_start timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
        v_hits int;
BEGIN
  INSERT INTO lt.rate_limits AS r (bucket, window_start, hits, expires_at)
  VALUES (p_bucket, v_start, 1, v_start + make_interval(secs => p_window_seconds) + interval '1 minute')
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = r.hits + 1
  RETURNING r.hits INTO v_hits;
  IF random() < 0.01 THEN
    DELETE FROM lt.rate_limits x WHERE x.expires_at < now();
  END IF;
  RETURN QUERY SELECT v_hits <= p_limit, greatest(p_limit - v_hits, 0),
    greatest(1, ceil(extract(epoch FROM v_start + make_interval(secs => p_window_seconds) - now()))::int);
END $$;

-- ---------------------------------------------------------------- duplicate events
-- The ledger keeps the first version of an event id. This tells a caller whether a repeat carried the same content,
-- without letting lt_ingest read the ledger. The encrypted summary is ignored (each encryption differs).
CREATE OR REPLACE FUNCTION lt.event_payload_matches(p_event_id text, p_payload jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT (e.payload - 'summaryEnc') = (p_payload - 'summaryEnc') FROM lt.ledger_events e
                   WHERE e.tenant_id = lt.require_tenant() AND e.event_id = p_event_id), false)
$$;

-- ---------------------------------------------------------------- reads by subject
CREATE INDEX IF NOT EXISTS ledger_events_subject ON lt.ledger_events (tenant_id, subject_ref, seq) WHERE subject_ref IS NOT NULL;

-- ---------------------------------------------------------------- grants (least privilege)
REVOKE EXECUTE ON FUNCTION lt.auth_api_key(text), lt.auth_api_key_v1(text), lt.keys_list(),
  lt.keys_create(text, text, text, text, int, int, text), lt.keys_rotate(uuid, text, text, int, text), lt.keys_revoke(uuid, text),
  lt.purge_idempotency(int), lt.idempotency_begin(uuid, text), lt.idempotency_complete(uuid, text, text, int, text, int),
  lt.rate_limit_take(text, int, int), lt.event_payload_matches(text, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION lt.auth_api_key_v1(text), lt.rate_limit_take(text, int, int), lt.idempotency_begin(uuid, text),
  lt.idempotency_complete(uuid, text, text, int, text, int), lt.event_payload_matches(text, jsonb) TO lt_ingest;
GRANT EXECUTE ON FUNCTION lt.purge_idempotency(int) TO lt_app;

-- lt_keys can administer the current tenant's keys through these functions and can do nothing else.
GRANT USAGE ON SCHEMA lt TO lt_keys;
GRANT EXECUTE ON FUNCTION lt.current_tenant(), lt.require_tenant(), lt.keys_list(), lt.keys_create(text, text, text, text, int, int, text),
  lt.keys_rotate(uuid, text, text, int, text), lt.keys_revoke(uuid, text) TO lt_keys;
