-- LendTrace schema, migration 008: sign-in monitoring and access reviews.
-- Depends on 001 and 003. Role lt_ops (006) is created by the migration runner before any migration runs.
--
-- Everything here belongs to lt_auth. Records are append-only: attempts, access changes, reviews, their entries,
-- decisions and completions can be added and read, never changed. The rules that matter are enforced by triggers, so
-- they hold whatever the application does: a removed person cannot get a session, nobody decides on themselves, and a
-- review cannot be completed with an undecided entry.
--
-- Demo visitors share two synthetic institutions. Their rows carry the visit (family_id) and only ever affect that visit.

-- ---------------------------------------------------------------- sign-in attempts
-- No raw IP address, no user agent, no name. ip_hash, agent_hash and account_hash are HMACs under keys derived from
-- LT_MASTER_KEY, cut to 128 bits: equal values can be recognised, but not turned back without the key.
CREATE TABLE lt.signin_attempts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     text REFERENCES lt.tenants(id),     -- NULL: refused before the institution was known
  at            timestamptz NOT NULL DEFAULT now(),
  outcome       text NOT NULL CHECK (outcome IN ('success', 'failure')),
  reason        text NOT NULL CHECK (reason ~ '^[a-z_]{2,40}$'),
  method        text NOT NULL CHECK (method IN ('demo', 'oidc')),
  is_demo       boolean NOT NULL,
  family_id     uuid,
  user_id       text CHECK (user_id ~ '^[A-Za-z0-9_-]{3,60}$'),   -- only for people who have, or had, access
  account_hash  text CHECK (account_hash ~ '^[0-9a-f]{32}$'),
  ip_hash       text NOT NULL CHECK (ip_hash ~ '^[0-9a-f]{32}$'),
  agent_hash    text NOT NULL CHECK (agent_hash ~ '^[0-9a-f]{32}$'),
  country       text CHECK (country ~ '^[A-Z]{2}$'),
  region        text CHECK (region ~ '^[A-Z0-9]{1,3}$'),
  signals       text[] NOT NULL DEFAULT '{}' CHECK (signals <@ ARRAY['new_location', 'unusual_hour']),
  request_id    text CHECK (length(request_id) <= 130),
  -- Demo people are shared by many visitors, so their location and hours mean nothing.
  CONSTRAINT demo_has_no_signals CHECK (NOT is_demo OR signals = '{}'),
  CONSTRAINT demo_matches_method CHECK (is_demo = (method = 'demo')),
  CONSTRAINT success_is_attributed CHECK (outcome = 'failure' OR (tenant_id IS NOT NULL AND user_id IS NOT NULL))
);
CREATE INDEX signin_attempts_tenant ON lt.signin_attempts (tenant_id, id DESC);
CREATE INDEX signin_attempts_account ON lt.signin_attempts (account_hash, at DESC) WHERE account_hash IS NOT NULL;
CREATE TRIGGER signin_attempts_guard BEFORE UPDATE OR DELETE ON lt.signin_attempts
  FOR EACH ROW EXECUTE FUNCTION lt.reject_unless_purge();
CREATE TRIGGER signin_attempts_no_truncate BEFORE TRUNCATE ON lt.signin_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

-- Refused sign-ins per minute over the whole service: totals only, for the overall burst alert.
CREATE TABLE lt.signin_failure_counts (
  minute    timestamptz PRIMARY KEY,
  failures  int NOT NULL CHECK (failures > 0)
);

INSERT INTO lt.retention_policies (record_type, retain_days, purgeable, basis) VALUES
  ('signin_attempt', 180, true, 'Illustrative default; institution to set')
ON CONFLICT (record_type) DO NOTHING;

-- Deletes expired attempts of the current scope (a tenant, or the unattributed ones when no tenant is set).
CREATE FUNCTION lt.purge_signin_attempts(p_actor text) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE t text := lt.current_tenant(); v_days int; v_cut timestamptz; n int;
BEGIN
  SELECT retain_days INTO v_days FROM lt.retention_policies WHERE record_type = 'signin_attempt' AND purgeable;
  IF v_days IS NULL THEN RETURN 0; END IF;
  v_cut := now() - make_interval(days => v_days);
  PERFORM set_config('lt.purge_authorized', 'on', true);
  DELETE FROM lt.signin_attempts a WHERE a.tenant_id IS NOT DISTINCT FROM t AND a.at < v_cut;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('lt.purge_authorized', 'off', true);
  IF t IS NOT NULL AND n > 0 THEN
    INSERT INTO lt.deletion_log (tenant_id, record_type, cutoff, deleted_count, held_count, run_by) VALUES (t, 'signin_attempt', v_cut, n, 0, left(p_actor, 80));
  END IF;
  IF t IS NULL THEN DELETE FROM lt.signin_failure_counts c WHERE c.minute < now() - interval '30 days'; END IF;
  RETURN n;
END $$;

-- ---------------------------------------------------------------- people seen
-- Everyone who has signed in with an organization's account, kept after their sessions are purged. Written only by the
-- trigger below. This is who LendTrace has seen, not who the identity provider would let in.
CREATE TABLE lt.signin_people (
  tenant_id       text NOT NULL REFERENCES lt.tenants(id),
  user_id         text NOT NULL,
  user_name       text NOT NULL,
  role            text NOT NULL,           -- at the latest sign-in
  first_seen_at   timestamptz NOT NULL,
  last_signin_at  timestamptz NOT NULL,
  signins         int NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, user_id)
);
INSERT INTO lt.signin_people (tenant_id, user_id, user_name, role, first_seen_at, last_signin_at, signins)
  SELECT DISTINCT ON (s.tenant_id, s.user_id) s.tenant_id, s.user_id, s.user_name, s.role,
    min(s.created_at) OVER w, max(s.created_at) OVER w, (count(*) OVER w)::int
  FROM lt.auth_sessions s WHERE NOT s.is_demo
  WINDOW w AS (PARTITION BY s.tenant_id, s.user_id)
  ORDER BY s.tenant_id, s.user_id, s.created_at DESC;

-- ---------------------------------------------------------------- access changes
CREATE TABLE lt.access_changes (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  is_demo    boolean NOT NULL,
  family_id  uuid,                          -- the demo visit it applies to
  user_id    text NOT NULL,
  user_name  text NOT NULL,
  role       text NOT NULL,
  action     text NOT NULL CHECK (action IN ('removed', 'restored')),
  note_enc   text NOT NULL CHECK (note_enc LIKE 'v1.%'),
  by_id      text NOT NULL,
  by_name    text NOT NULL,
  by_role    text NOT NULL,
  review_id  uuid,
  at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT demo_change_has_visit CHECK (is_demo = (family_id IS NOT NULL)),
  CONSTRAINT not_yourself CHECK (by_id <> user_id)
);
CREATE INDEX access_changes_person ON lt.access_changes (tenant_id, user_id, id DESC);

-- The latest change decides. Runs with the caller's tenant.
CREATE FUNCTION lt.access_removed(p_user text, p_demo boolean, p_family uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce((SELECT c.action = 'removed' FROM lt.access_changes c
    WHERE c.tenant_id = lt.current_tenant() AND c.user_id = p_user AND c.is_demo = p_demo AND c.family_id IS NOT DISTINCT FROM CASE WHEN p_demo THEN p_family END
    ORDER BY c.id DESC LIMIT 1), false)
$$;
-- Taken by whoever changes a person's access and by every new session, so the two cannot pass each other.
CREATE FUNCTION lt.lock_person(p_user text) RETURNS void
LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('lt.person:' || coalesce(lt.current_tenant(), '') || ':' || p_user, 0))
$$;

-- A person whose access was removed cannot get a session, whichever code path creates it.
CREATE FUNCTION lt.refuse_removed_person() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM lt.lock_person(NEW.user_id);
  IF lt.access_removed(NEW.user_id, NEW.is_demo, NEW.family_id) THEN
    RAISE EXCEPTION 'lt: access removed' USING ERRCODE = 'LT001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER auth_session_access BEFORE INSERT ON lt.auth_sessions
  FOR EACH ROW EXECUTE FUNCTION lt.refuse_removed_person();

CREATE FUNCTION lt.note_person_seen() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT NEW.is_demo THEN
    INSERT INTO lt.signin_people AS p (tenant_id, user_id, user_name, role, first_seen_at, last_signin_at)
    VALUES (NEW.tenant_id, NEW.user_id, NEW.user_name, NEW.role, now(), now())
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET user_name = excluded.user_name, role = excluded.role, last_signin_at = now(), signins = p.signins + 1;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER auth_session_person AFTER INSERT ON lt.auth_sessions
  FOR EACH ROW EXECUTE FUNCTION lt.note_person_seen();

-- ---------------------------------------------------------------- access reviews
CREATE TABLE lt.access_reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL REFERENCES lt.tenants(id),
  is_demo        boolean NOT NULL,
  family_id      uuid,
  period         text NOT NULL CHECK (period ~ '^\d{4}-Q[1-4]$'),
  role_sources   jsonb NOT NULL,            -- [{group, role}]: the identity provider groups that grant a role here
  started_by     text NOT NULL,
  started_name   text NOT NULL,
  started_role   text NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  due_at         timestamptz NOT NULL DEFAULT now() + interval '14 days',
  CONSTRAINT demo_review_has_visit CHECK (is_demo = (family_id IS NOT NULL))
);
CREATE INDEX access_reviews_tenant ON lt.access_reviews (tenant_id, started_at DESC);

CREATE TABLE lt.access_review_entries (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES lt.tenants(id),
  review_id       uuid NOT NULL REFERENCES lt.access_reviews(id),
  user_id         text NOT NULL,
  user_name       text NOT NULL,
  role            text NOT NULL,
  first_seen_at   timestamptz,
  last_signin_at  timestamptz,
  UNIQUE (review_id, user_id)
);

CREATE TABLE lt.access_review_decisions (
  entry_id   bigint PRIMARY KEY REFERENCES lt.access_review_entries(id),   -- one decision per entry, final
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  review_id  uuid NOT NULL REFERENCES lt.access_reviews(id),
  decision   text NOT NULL CHECK (decision IN ('confirmed', 'removed')),
  note_enc   text NOT NULL CHECK (note_enc LIKE 'v1.%'),
  by_id      text NOT NULL,
  by_name    text NOT NULL,
  by_role    text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lt.access_review_completions (
  review_id       uuid PRIMARY KEY REFERENCES lt.access_reviews(id),
  tenant_id       text NOT NULL REFERENCES lt.tenants(id),
  by_id           text NOT NULL,
  by_name         text NOT NULL,
  by_role         text NOT NULL,
  content_sha256  text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  at              timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION lt.guard_access_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE e lt.access_review_entries%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'access_reviews' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('lt.review:' || NEW.tenant_id || coalesce(NEW.family_id::text, ''), 0));
    IF EXISTS (SELECT 1 FROM lt.access_reviews r WHERE r.tenant_id = NEW.tenant_id AND r.family_id IS NOT DISTINCT FROM NEW.family_id
               AND NOT EXISTS (SELECT 1 FROM lt.access_review_completions c WHERE c.review_id = r.id)) THEN
      RAISE EXCEPTION 'lt: a review is already open' USING ERRCODE = 'LT002';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.review:' || NEW.review_id::text, 0));
  IF EXISTS (SELECT 1 FROM lt.access_review_completions c WHERE c.review_id = NEW.review_id) THEN
    RAISE EXCEPTION 'lt: the review is complete' USING ERRCODE = 'LT003';
  END IF;
  IF TG_TABLE_NAME = 'access_review_decisions' THEN
    SELECT * INTO e FROM lt.access_review_entries x WHERE x.id = NEW.entry_id AND x.review_id = NEW.review_id AND x.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'lt: no such entry in this review' USING ERRCODE = 'LT004'; END IF;
    IF e.user_id = NEW.by_id THEN RAISE EXCEPTION 'lt: nobody reviews their own access' USING ERRCODE = 'LT005'; END IF;
  ELSIF TG_TABLE_NAME = 'access_review_completions' THEN
    IF EXISTS (SELECT 1 FROM lt.access_review_entries x WHERE x.review_id = NEW.review_id
               AND NOT EXISTS (SELECT 1 FROM lt.access_review_decisions d WHERE d.entry_id = x.id)) THEN
      RAISE EXCEPTION 'lt: every entry needs a decision first' USING ERRCODE = 'LT006';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['access_reviews', 'access_review_entries', 'access_review_decisions', 'access_review_completions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON lt.%I FOR EACH ROW EXECUTE FUNCTION lt.guard_access_review()', tbl || '_guard', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['access_changes', 'access_reviews', 'access_review_entries', 'access_review_decisions', 'access_review_completions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON lt.%I FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation()', tbl || '_no_mutation', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON lt.%I FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation()', tbl || '_no_truncate', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['signin_people', 'access_changes', 'access_reviews', 'access_review_entries', 'access_review_decisions', 'access_review_completions'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', tbl);
    EXECUTE format('REVOKE ALL ON lt.%I FROM PUBLIC', tbl);
    EXECUTE format('GRANT SELECT ON lt.%I TO lt_auth', tbl);
    IF tbl <> 'signin_people' THEN EXECUTE format('GRANT INSERT ON lt.%I TO lt_auth', tbl); END IF;
  END LOOP;
END $$;

-- As in 006: with no tenant set, only unattributed attempts are visible.
ALTER TABLE lt.signin_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.signin_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.signin_attempts
  USING (tenant_id IS NOT DISTINCT FROM lt.current_tenant()) WITH CHECK (tenant_id IS NOT DISTINCT FROM lt.current_tenant());

REVOKE ALL ON lt.signin_attempts, lt.signin_failure_counts FROM PUBLIC;
GRANT SELECT, INSERT ON lt.signin_attempts TO lt_auth;
GRANT SELECT, INSERT, UPDATE ON lt.signin_failure_counts TO lt_auth;
REVOKE EXECUTE ON FUNCTION lt.purge_signin_attempts(text), lt.access_removed(text, boolean, uuid), lt.lock_person(text),
  lt.refuse_removed_person(), lt.note_person_seen(), lt.guard_access_review() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.purge_signin_attempts(text), lt.access_removed(text, boolean, uuid), lt.lock_person(text) TO lt_auth;
