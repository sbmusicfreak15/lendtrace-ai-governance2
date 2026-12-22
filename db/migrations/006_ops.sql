-- LendTrace schema, migration 006: operational alerts, job runs and error counts.
-- Depends only on 001. Role lt_ops is created by the migration runner before this file runs.
--
-- Two scopes share these tables:
--   * tenant rows   (tenant_id set)   e.g. "ledger verification failed", "dead letters waiting"
--   * platform rows (tenant_id NULL)  e.g. "a scheduled job was missed", "server errors are elevated"
-- The policy is tenant_id IS NOT DISTINCT FROM lt.current_tenant(): inside a tenant context only that tenant's rows
-- are visible, and with no tenant context only platform rows are. Neither view can reach the other. Platform rows
-- must never name a tenant or carry a per-tenant figure; the server builds their text from fixed strings and totals.
--
-- lt_ops writes these tables and nothing else. lt_app can only read them, so code serving pages cannot hide an alert.

GRANT USAGE ON SCHEMA lt TO lt_ops;

-- ---------------------------------------------------------------- alerts
CREATE TABLE lt.ops_alerts (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id             text REFERENCES lt.tenants(id),
  kind                  text NOT NULL CHECK (kind ~ '^[a-z_]{3,40}$'),
  dedupe_key            text NOT NULL CHECK (dedupe_key ~ '^[a-z0-9_:-]{3,80}$'),
  severity              text NOT NULL CHECK (severity IN ('warning', 'critical')),
  title                 text NOT NULL CHECK (length(title) BETWEEN 3 AND 160),
  detail                text NOT NULL DEFAULT '' CHECK (length(detail) <= 600),
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'recovered')),
  occurrences           int NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  opened_at             timestamptz NOT NULL DEFAULT now(),
  last_seen_at          timestamptz NOT NULL DEFAULT now(),
  recovered_at          timestamptz,
  recovery_note         text CHECK (length(recovery_note) <= 300),
  -- delivery to the webhook
  notify_count          int NOT NULL DEFAULT 0,
  last_notified_at      timestamptz,
  recovery_notified_at  timestamptz,
  delivery_failures     int NOT NULL DEFAULT 0,
  last_delivery_error   text CHECK (last_delivery_error ~ '^[a-z0-9_]{1,40}$'),
  next_attempt_at       timestamptz NOT NULL DEFAULT now(),
  claimed_until         timestamptz,
  CHECK ((status = 'recovered') = (recovered_at IS NOT NULL))
);
-- One open alert per condition: this index is what makes deduplication safe under concurrency.
CREATE UNIQUE INDEX ops_alerts_one_open ON lt.ops_alerts ((coalesce(tenant_id, '')), dedupe_key) WHERE status = 'open';
CREATE INDEX ops_alerts_recent ON lt.ops_alerts (tenant_id, opened_at DESC);

-- Append-only history of each alert, written only by a trigger: lt_ops cannot insert here, so it cannot forge history.
CREATE TABLE lt.ops_alert_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text REFERENCES lt.tenants(id),
  alert_id    bigint NOT NULL REFERENCES lt.ops_alerts(id),
  at          timestamptz NOT NULL DEFAULT now(),
  event       text NOT NULL CHECK (event IN ('opened', 'notified', 'delivery_failed', 'recovered', 'recovery_notified')),
  kind        text NOT NULL,
  severity    text NOT NULL,
  title       text NOT NULL,
  detail      text NOT NULL DEFAULT ''
);
CREATE INDEX ops_alert_events_tenant ON lt.ops_alert_events (tenant_id, id);
CREATE TRIGGER ops_alert_events_no_mutation BEFORE UPDATE OR DELETE ON lt.ops_alert_events
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
CREATE TRIGGER ops_alert_events_no_truncate BEFORE TRUNCATE ON lt.ops_alert_events
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

CREATE FUNCTION lt.ops_alert_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v_event text; v_detail text := NEW.detail;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_event := 'opened';
  ELSE
    IF OLD.status = 'recovered' AND (NEW.status <> 'recovered' OR NEW.recovered_at IS DISTINCT FROM OLD.recovered_at
        OR NEW.recovery_note IS DISTINCT FROM OLD.recovery_note OR NEW.detail IS DISTINCT FROM OLD.detail) THEN
      RAISE EXCEPTION 'lt: a recovered alert cannot be changed; raise a new one' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status = 'recovered' AND OLD.status = 'open' THEN v_event := 'recovered'; v_detail := coalesce(NEW.recovery_note, '');
    ELSIF NEW.recovery_notified_at IS DISTINCT FROM OLD.recovery_notified_at THEN v_event := 'recovery_notified'; v_detail := '';
    ELSIF NEW.notify_count > OLD.notify_count THEN v_event := 'notified'; v_detail := '';
    ELSIF NEW.delivery_failures > OLD.delivery_failures THEN v_event := 'delivery_failed'; v_detail := coalesce(NEW.last_delivery_error, '');
    ELSE RETURN NULL;
    END IF;
  END IF;
  INSERT INTO lt.ops_alert_events (tenant_id, alert_id, event, kind, severity, title, detail)
  VALUES (NEW.tenant_id, NEW.id, v_event, NEW.kind, NEW.severity, NEW.title, v_detail);
  RETURN NULL;
END $$;
CREATE TRIGGER ops_alerts_history AFTER INSERT OR UPDATE ON lt.ops_alerts
  FOR EACH ROW EXECUTE FUNCTION lt.ops_alert_history();
CREATE TRIGGER ops_alerts_no_delete BEFORE DELETE ON lt.ops_alerts
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();

-- ---------------------------------------------------------------- job runs
CREATE TABLE lt.ops_job_runs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text REFERENCES lt.tenants(id),   -- NULL: a scheduled run over all tenants
  job          text NOT NULL CHECK (job ~ '^[a-z][a-z0-9-]{1,39}$'),
  trigger      text NOT NULL CHECK (trigger IN ('cron', 'operator')),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  outcome      text NOT NULL DEFAULT 'running' CHECK (outcome IN ('running', 'ok', 'partial', 'failed', 'skipped', 'abandoned')),
  duration_ms  int CHECK (duration_ms >= 0),
  duties       jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{name, outcome, ms, counts}]: totals only, never tenant ids
  CHECK ((outcome = 'running') = (finished_at IS NULL))
);
CREATE INDEX ops_job_runs_recent ON lt.ops_job_runs (job, started_at DESC);

CREATE FUNCTION lt.ops_job_run_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.outcome <> 'running' THEN
    RAISE EXCEPTION 'lt: a finished job run cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ops_job_runs_guard BEFORE UPDATE ON lt.ops_job_runs
  FOR EACH ROW EXECUTE FUNCTION lt.ops_job_run_guard();

-- ---------------------------------------------------------------- error counts (platform-wide totals, no tenant)
CREATE TABLE lt.ops_error_counts (
  minute     timestamptz NOT NULL,
  component  text NOT NULL CHECK (component ~ '^[a-z][a-z0-9_-]{1,39}$'),
  errors     int NOT NULL CHECK (errors > 0),
  PRIMARY KEY (minute, component)
);

-- ---------------------------------------------------------------- dead-letter reviews
-- 001 records dead letters but has no way to close one. A review says what was decided: requeued or acknowledged.
CREATE TABLE lt.ops_dead_letter_reviews (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES lt.tenants(id),
  dead_letter_id  bigint NOT NULL UNIQUE REFERENCES lt.dead_letters(id),
  action          text NOT NULL CHECK (action IN ('requeued', 'acknowledged')),
  reason          text NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  actor           text NOT NULL CHECK (length(actor) <= 80),
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER ops_dead_letter_reviews_no_mutation BEFORE UPDATE OR DELETE ON lt.ops_dead_letter_reviews
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();

-- Dead letters of the current tenant that nobody has reviewed. Counts only.
CREATE FUNCTION lt.ops_open_dead_letters() RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*)::int FROM lt.dead_letters d
  WHERE d.tenant_id = lt.require_tenant()
    AND NOT EXISTS (SELECT 1 FROM lt.ops_dead_letter_reviews r WHERE r.dead_letter_id = d.id)
$$;

-- Reviews every open dead letter of the current tenant. 'requeued' also puts the jobs back in the queue; a job that
-- fails again creates a new dead letter, so the alert comes back. Audited.
CREATE FUNCTION lt.ops_review_dead_letters(p_action text, p_actor text, p_reason text) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE t text := lt.require_tenant(); v_ids bigint[]; n int;
BEGIN
  IF p_action NOT IN ('requeued', 'acknowledged') THEN
    RAISE EXCEPTION 'lt: invalid review action' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.dead_letters:' || t, 0));
  SELECT coalesce(array_agg(d.id), '{}') INTO v_ids FROM lt.dead_letters d
    WHERE d.tenant_id = t AND NOT EXISTS (SELECT 1 FROM lt.ops_dead_letter_reviews r WHERE r.dead_letter_id = d.id);
  n := coalesce(array_length(v_ids, 1), 0);
  IF n = 0 THEN RETURN 0; END IF;
  INSERT INTO lt.ops_dead_letter_reviews (tenant_id, dead_letter_id, action, reason, actor)
    SELECT t, x, p_action, p_reason, left(p_actor, 80) FROM unnest(v_ids) AS x;
  IF p_action = 'requeued' THEN
    UPDATE lt.connector_jobs j SET status = 'queued', attempts = 0, next_attempt_at = now(), locked_until = NULL, updated_at = now()
    WHERE j.tenant_id = t AND j.status = 'dead' AND j.id IN (SELECT d.job_id FROM lt.dead_letters d WHERE d.tenant_id = t AND d.id = ANY (v_ids));
  END IF;
  INSERT INTO lt.ingest_audit (tenant_id, channel, decision, reason, actor, detail)
  VALUES (t, 'admin', 'info', n || ' dead letter(s) ' || p_action || ': ' || p_reason, left(p_actor, 80), jsonb_build_object('count', n, 'action', p_action));
  RETURN n;
END $$;

-- Keeps the small operational tables small. Alerts and their history are kept.
CREATE FUNCTION lt.ops_prune() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n int; m int;
BEGIN
  DELETE FROM lt.ops_error_counts e WHERE e.minute < now() - interval '30 days';
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM lt.ops_job_runs r WHERE r.tenant_id IS NOT DISTINCT FROM lt.current_tenant() AND r.started_at < now() - interval '400 days';
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN n + m;
END $$;

-- ---------------------------------------------------------------- row-level security
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['ops_alerts', 'ops_alert_events', 'ops_job_runs'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id IS NOT DISTINCT FROM lt.current_tenant()) WITH CHECK (tenant_id IS NOT DISTINCT FROM lt.current_tenant())', tbl);
  END LOOP;
END $$;
ALTER TABLE lt.ops_dead_letter_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.ops_dead_letter_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.ops_dead_letter_reviews USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());

-- ---------------------------------------------------------------- grants (least privilege)
REVOKE ALL ON lt.ops_alerts, lt.ops_alert_events, lt.ops_job_runs, lt.ops_error_counts, lt.ops_dead_letter_reviews FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION lt.ops_alert_history(), lt.ops_job_run_guard(), lt.ops_open_dead_letters(),
  lt.ops_review_dead_letters(text, text, text), lt.ops_prune() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION lt.current_tenant(), lt.require_tenant(), lt.rate_limit_hit(text, int, int) TO lt_ops;
GRANT SELECT ON lt.tenants TO lt_ops;
GRANT SELECT, INSERT ON lt.ops_alerts TO lt_ops;
-- What an alert is about (tenant, kind, key, title, opening time) cannot be changed after it is raised.
GRANT UPDATE (severity, detail, status, occurrences, last_seen_at, recovered_at, recovery_note, notify_count, last_notified_at,
  recovery_notified_at, delivery_failures, last_delivery_error, next_attempt_at, claimed_until) ON lt.ops_alerts TO lt_ops;
GRANT SELECT ON lt.ops_alert_events TO lt_ops;
GRANT SELECT, INSERT ON lt.ops_job_runs TO lt_ops;
GRANT UPDATE (finished_at, outcome, duration_ms, duties) ON lt.ops_job_runs TO lt_ops;
GRANT SELECT, INSERT, UPDATE ON lt.ops_error_counts TO lt_ops;
GRANT EXECUTE ON FUNCTION lt.ops_open_dead_letters(), lt.ops_review_dead_letters(text, text, text), lt.ops_prune() TO lt_ops;

GRANT SELECT ON lt.ops_alerts, lt.ops_alert_events, lt.ops_job_runs, lt.ops_error_counts, lt.ops_dead_letter_reviews TO lt_app;
