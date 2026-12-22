-- LendTrace schema, migration 016: follow-ups from the independent reviews.
-- Depends on 001, 003, 006, 007, 010 and 012. Works whether or not 004 (user actions) is present, and whichever of the two is
-- applied first: see part 1.

-- ---------------------------------------------------------------- 1. versioned event hash that covers recorded_at
-- Version 1 (001) left out recorded_at, so an owner could change when an event was recorded without breaking the chain.
-- Version 2 covers it, and starts with the number 2, so text of one version can never be read as the other.
-- Existing events keep version 1 and still verify. New events get version 2 from the column default.
ALTER TABLE lt.ledger_events ADD COLUMN hash_version smallint NOT NULL DEFAULT 1 CHECK (hash_version IN (1, 2));
ALTER TABLE lt.ledger_events ALTER COLUMN hash_version SET DEFAULT 2;

-- The exact text that is hashed, for either version.
CREATE FUNCTION lt.event_hash_text(p_version int, p_prev text, p_tenant text, p_seq bigint, p_event_id text, p_type text,
  p_at timestamptz, p_source text, p_subject text, p_payload jsonb, p_recorded_at timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_version
    WHEN 1 THEN jsonb_build_array(p_prev, p_tenant, p_seq, p_event_id, p_type,
      to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_source, p_subject, p_payload)::text
    WHEN 2 THEN jsonb_build_array(2, p_prev, p_tenant, p_seq, p_event_id, p_type,
      to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), p_source, p_subject, p_payload,
      to_char(p_recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text
  END
$$;

-- The nine-argument functions are called by the append functions (001, 004) and by code that checks stored events (004).
-- They now take the version and recorded_at from the stored event at that position. When there is none, the event is
-- being appended in this transaction: version 2, recorded now(), which are the column defaults. So those callers need no
-- change, and it does not matter whether 004 is applied before or after this file.
CREATE OR REPLACE FUNCTION lt.event_hash(p_prev text, p_tenant text, p_seq bigint, p_event_id text, p_type text,
  p_at timestamptz, p_source text, p_subject text, p_payload jsonb) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT encode(sha256(convert_to(lt.event_hash_text(coalesce(s.hash_version, 2), p_prev, p_tenant, p_seq, p_event_id, p_type,
    p_at, p_source, p_subject, p_payload, coalesce(s.recorded_at, now())), 'UTF8')), 'hex')
  FROM (SELECT 1) one LEFT JOIN lt.ledger_events s ON s.tenant_id = p_tenant AND s.seq = p_seq
$$;

-- ---------------------------------------------------------------- 2. verification in batches, from any known position
-- Checks up to p_limit events after p_after, whose hash must be p_prev. Reports the first problem, or the last event
-- checked. Callers loop, so no single statement has to read a whole ledger. Same meaning as 001 checked row by row.
CREATE FUNCTION lt.verify_range(p_after bigint, p_prev text, p_to bigint, p_limit int)
RETURNS TABLE (checked bigint, ok boolean, first_bad_seq bigint, reason text, last_seq bigint, last_hash text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH part AS MATERIALIZED (
    SELECT e.seq, e.prev_hash, e.hash, e.hash_version,
      -- lt.event_hash_text(), written out: a function call for every row would take several times as long.
      encode(sha256(convert_to(CASE e.hash_version
        WHEN 1 THEN jsonb_build_array(e.prev_hash, e.tenant_id, e.seq, e.event_id, e.event_type,
          to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), e.source, e.subject_ref, e.payload)
        ELSE jsonb_build_array(2, e.prev_hash, e.tenant_id, e.seq, e.event_id, e.event_type,
          to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), e.source, e.subject_ref, e.payload,
          to_char(e.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      END::text, 'UTF8')), 'hex') AS calc
    FROM lt.ledger_events e
    WHERE e.tenant_id = lt.require_tenant() AND e.seq > p_after AND e.seq <= p_to ORDER BY e.seq LIMIT p_limit
  ), seen AS (
    SELECT p.*, lag(p.seq, 1, p_after) OVER w AS before_seq, lag(p.hash, 1, p_prev) OVER w AS before_hash,
      lag(p.hash_version, 1, (SELECT b.hash_version FROM lt.ledger_events b WHERE b.tenant_id = lt.current_tenant() AND b.seq = p_after)) OVER w AS before_version,
      row_number() OVER w AS n
    FROM part p WINDOW w AS (ORDER BY p.seq)
  ), judged AS (
    SELECT s.*, CASE
      WHEN s.seq <> s.before_seq + 1 THEN 'sequence gap'
      WHEN s.prev_hash <> s.before_hash THEN 'previous-hash link broken'
      WHEN s.calc <> s.hash THEN 'content does not match stored hash'
      WHEN s.hash_version < s.before_version THEN 'older hash version after a newer one'
    END AS problem FROM seen s
  ), pick AS (
    SELECT j.* FROM judged j ORDER BY (j.problem IS NULL), CASE WHEN j.problem IS NULL THEN -j.seq ELSE j.seq END LIMIT 1
  )
  SELECT coalesce(k.n, 0), k.problem IS NULL, CASE WHEN k.problem IS NOT NULL THEN k.seq END, k.problem::text,
    CASE WHEN k.seq IS NULL THEN p_after WHEN k.problem IS NULL THEN k.seq ELSE k.before_seq END,
    CASE WHEN k.seq IS NULL THEN p_prev WHEN k.problem IS NULL THEN k.hash ELSE k.before_hash END
  FROM (SELECT 1) one LEFT JOIN pick k ON true
$$;

-- The whole ledger in one call, as before. For large ledgers the application uses lt.verify_range() instead.
CREATE OR REPLACE FUNCTION lt.verify_chain()
RETURNS TABLE (checked bigint, ok boolean, first_bad_seq bigint, reason text, head_seq bigint, head_hash text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM lt.verify_range(0, repeat('0', 64), 9223372036854775807, NULL)
$$;

-- Where the rolling re-verification of the whole ledger has got to, one row per tenant. The application signs every
-- row with a key that never enters the database, so a claim that old events were checked cannot be written by hand.
CREATE TABLE lt.ledger_sweeps (
  tenant_id       text PRIMARY KEY REFERENCES lt.tenants(id),
  started_at      timestamptz NOT NULL,                   -- start of the current pass
  position        bigint NOT NULL CHECK (position >= 0),  -- events 1 to position are verified in this pass
  position_hash   text NOT NULL CHECK (position_hash ~ '^[0-9a-f]{64}$'),
  completed_at    timestamptz,                            -- end of the last complete pass
  completed_seq   bigint,                                 -- and the last event it covered
  mac             text NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$'),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((completed_at IS NULL) = (completed_seq IS NULL))
);
ALTER TABLE lt.ledger_sweeps ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.ledger_sweeps FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.ledger_sweeps USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
REVOKE ALL ON lt.ledger_sweeps FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON lt.ledger_sweeps TO lt_app;

-- ---------------------------------------------------------------- 3. repeated event ids: who may learn what differs
-- Saying whether a repeated event matches the stored one lets a caller guess stored content. That is told only to a key
-- that may read events, or to the key (or its rotations) that sent the original, which already knows it.
CREATE TABLE lt.event_origins (
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  event_id    text NOT NULL,
  key_family  uuid NOT NULL,
  PRIMARY KEY (tenant_id, event_id)
);
CREATE TRIGGER event_origins_no_mutation BEFORE UPDATE OR DELETE ON lt.event_origins FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
CREATE TRIGGER event_origins_no_truncate BEFORE TRUNCATE ON lt.event_origins FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();
ALTER TABLE lt.event_origins ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.event_origins FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.event_origins USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
REVOKE ALL ON lt.event_origins FROM PUBLIC;

-- Records the sender of events appended in this same transaction, and of no others.
CREATE FUNCTION lt.note_event_origins(p_key_id uuid, p_event_ids text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO lt.event_origins (tenant_id, event_id, key_family)
  SELECT e.tenant_id, e.event_id, k.family_id FROM lt.ledger_events e JOIN lt.api_keys k ON k.id = p_key_id AND k.tenant_id = e.tenant_id
  WHERE e.tenant_id = lt.require_tenant() AND e.event_id = ANY (p_event_ids) AND e.recorded_at = now()
  ON CONFLICT DO NOTHING
$$;

-- same: the repeat carries the stored content (the encrypted summary is not compared). disclose: the caller may be told.
CREATE FUNCTION lt.compare_event(p_key_id uuid, p_event_id text, p_payload jsonb) RETURNS TABLE (same boolean, disclose boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT (e.payload - 'summaryEnc') = (p_payload - 'summaryEnc'),
    coalesce(k.role IN ('reader', 'system_admin') OR k.family_id = o.key_family, false)
  FROM lt.ledger_events e
  LEFT JOIN lt.api_keys k ON k.id = p_key_id AND k.tenant_id = e.tenant_id
  LEFT JOIN lt.event_origins o ON o.tenant_id = e.tenant_id AND o.event_id = e.event_id
  WHERE e.tenant_id = lt.require_tenant() AND e.event_id = p_event_id
$$;

-- ---------------------------------------------------------------- 4. retention for audit rows without an institution
-- lt.purge_expired() works for one tenant, so rows written before a tenant was known were never deleted. They belong to
-- nobody, so no legal hold can cover them; a row that does name a subject is left alone to be safe.
-- The policies let the function's owner see exactly these rows even if it cannot bypass row-level security (Aurora).
CREATE POLICY audit_unassigned_read ON lt.ingest_audit FOR SELECT TO CURRENT_USER
  USING (tenant_id IS NULL AND current_setting('lt.purge_authorized', true) = 'on');
CREATE POLICY audit_unassigned_purge ON lt.ingest_audit FOR DELETE TO CURRENT_USER
  USING (tenant_id IS NULL AND current_setting('lt.purge_authorized', true) = 'on');
ALTER TABLE lt.deletion_log ALTER COLUMN tenant_id DROP NOT NULL;
CREATE POLICY unassigned_log ON lt.deletion_log FOR INSERT TO CURRENT_USER WITH CHECK (tenant_id IS NULL);
CREATE INDEX ingest_audit_unassigned ON lt.ingest_audit (at) WHERE tenant_id IS NULL;

CREATE FUNCTION lt.purge_unassigned_audit(p_actor text) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_days int; v_cut timestamptz; n int;
BEGIN
  SELECT p.retain_days INTO v_days FROM lt.retention_policies p WHERE p.record_type = 'ingest_audit' AND p.purgeable;
  IF v_days IS NULL THEN RAISE EXCEPTION 'lt: ingest_audit is not purgeable' USING ERRCODE = 'insufficient_privilege'; END IF;
  v_cut := now() - make_interval(days => v_days);
  PERFORM set_config('lt.purge_authorized', 'on', true);
  DELETE FROM lt.ingest_audit a WHERE a.tenant_id IS NULL AND a.subject_ref IS NULL AND a.at < v_cut;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('lt.purge_authorized', 'off', true);
  INSERT INTO lt.deletion_log (tenant_id, record_type, cutoff, deleted_count, held_count, run_by)
  VALUES (NULL, 'ingest_audit', v_cut, n, 0, left(p_actor, 80));
  RETURN n;
END $$;

-- ---------------------------------------------------------------- 5. key limit that rotation cannot pass
-- As in 007, plus the limit of 50 active keys, counting rotated keys that still work. A rotation without an overlap
-- replaces a key and adds none, so a leaked key can always be rotated at once.
-- outcome: ok | not_found | not_active | already_rotated | limit_reached
CREATE OR REPLACE FUNCTION lt.keys_rotate(p_key_id uuid, p_prefix text, p_secret_hash text, p_overlap_seconds int, p_actor text)
RETURNS TABLE (outcome text, out_key_id uuid, old_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE t text := lt.require_tenant(); k lt.api_keys%ROWTYPE; v_id uuid; v_old timestamptz; v_active int;
BEGIN
  IF p_overlap_seconds IS NULL OR p_overlap_seconds < 0 OR p_overlap_seconds > 604800 THEN
    RAISE EXCEPTION 'lt: overlap must be between 0 and 7 days' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.api_keys:' || t, 0)); -- same lock as lt.keys_create
  SELECT * INTO k FROM lt.api_keys x WHERE x.id = p_key_id AND x.tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::timestamptz; RETURN; END IF;
  IF EXISTS (SELECT 1 FROM lt.api_keys n WHERE n.rotated_from = k.id) THEN
    RETURN QUERY SELECT 'already_rotated'::text, NULL::uuid, NULL::timestamptz; RETURN;
  END IF;
  IF k.revoked_at IS NOT NULL OR (k.expires_at IS NOT NULL AND k.expires_at <= now()) THEN
    RETURN QUERY SELECT 'not_active'::text, NULL::uuid, NULL::timestamptz; RETURN;
  END IF;
  IF p_overlap_seconds > 0 THEN
    SELECT count(*) INTO v_active FROM lt.api_keys x
      WHERE x.tenant_id = t AND x.revoked_at IS NULL AND (x.expires_at IS NULL OR x.expires_at > now());
    IF v_active >= 50 THEN RETURN QUERY SELECT 'limit_reached'::text, NULL::uuid, NULL::timestamptz; RETURN; END IF;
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

-- ---------------------------------------------------------------- 6. grants (least privilege)
GRANT EXECUTE ON FUNCTION lt.event_hash_text(int, text, text, bigint, text, text, timestamptz, text, text, jsonb, timestamptz),
  lt.verify_range(bigint, text, bigint, int), lt.purge_unassigned_audit(text) TO lt_app;
GRANT EXECUTE ON FUNCTION lt.note_event_origins(uuid, text[]), lt.compare_event(uuid, text, jsonb) TO lt_ingest;
REVOKE EXECUTE ON FUNCTION lt.event_payload_matches(text, jsonb) FROM lt_ingest; -- replaced by lt.compare_event

-- The kill switch: lt_app serves every page and must not be able to stop (or restart) the connector. lt_ops can.
REVOKE EXECUTE ON FUNCTION lt.set_connector_enabled(text, boolean, text) FROM lt_app;
GRANT EXECUTE ON FUNCTION lt.set_connector_enabled(text, boolean, text) TO lt_ops;

-- A person's use of the switch is written to the admin trail (003) in the same transaction, now as lt_ops.
GRANT INSERT ON lt.admin_audit TO lt_ops;

-- ---------------------------------------------------------------- 7. one checkpoint for every write
-- Checkpoints are now signed after every write, not once a day, so every read of them needs an index.
CREATE INDEX ledger_checkpoints_newest ON lt.ledger_checkpoints (tenant_id, id DESC);
CREATE INDEX ledger_checkpoints_position ON lt.ledger_checkpoints (tenant_id, seq DESC, hash, id);
