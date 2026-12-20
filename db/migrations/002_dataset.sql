-- LendTrace schema, migration 002: the synthetic demo dataset, stored server-side.
-- Applied by scripts/migrate.mjs as the database owner. Rows are written only by the build-time seeder
-- (scripts/seed.mjs, as the owner, one tenant per transaction). Runtime roles can only read:
--   lt_app         SELECT on every table below except ds_monitoring
--   lt_fairlending SELECT on ds_monitoring (protected-class monitoring data) only
--   lt_ingest      no access
-- Every table is tenant-scoped with row-level security ENABLED and FORCED, using the same policy as 001.

-- ---------------------------------------------------------------- seed bookkeeping
CREATE TABLE IF NOT EXISTS lt.ds_meta (
  tenant_id          text PRIMARY KEY REFERENCES lt.tenants(id),
  generator_version  text NOT NULL,
  content_sha256     text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  counts             jsonb NOT NULL,
  seeded_at          timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- reference data
-- AI systems, vendors, policy versions, integrations, thresholds, exam packages, import batches, activity, demo metadata.
CREATE TABLE IF NOT EXISTS lt.ds_reference (
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  kind       text NOT NULL CHECK (kind IN ('ai_system', 'vendor', 'policy_version', 'integration', 'thresholds',
                                           'exam_package', 'import_batch', 'activity', 'meta')),
  ref_id     text NOT NULL,
  ord        int  NOT NULL,
  doc        jsonb NOT NULL,
  PRIMARY KEY (tenant_id, kind, ref_id)
);

-- ---------------------------------------------------------------- applications and decisions
-- Application facts (what the applicant and the LOS supplied). Monitoring data is NOT stored here.
CREATE TABLE IF NOT EXISTS lt.ds_applications (
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  loan_id     text NOT NULL,
  ord         int  NOT NULL,
  product     text NOT NULL,
  branch      text NOT NULL,
  channel     text NOT NULL,
  applied_at  timestamptz NOT NULL,
  doc         jsonb NOT NULL,
  PRIMARY KEY (tenant_id, loan_id)
);
CREATE INDEX IF NOT EXISTS ds_applications_applied ON lt.ds_applications (tenant_id, applied_at);

-- What the decisioning process recorded: AI recommendation, policy evaluation, human review, final decision, notice link.
CREATE TABLE IF NOT EXISTS lt.ds_decisions (
  tenant_id         text NOT NULL,
  loan_id           text NOT NULL,
  ai_system_id      text,
  model_version_id  text,
  ai_recommendation text NOT NULL,
  final_outcome     text NOT NULL,
  review_status     text NOT NULL,
  decided_at        timestamptz,
  doc               jsonb NOT NULL,
  PRIMARY KEY (tenant_id, loan_id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES lt.ds_applications (tenant_id, loan_id) ON DELETE CASCADE
);

-- Protected-class monitoring data (synthetic). Fair-lending role only; never a decision input.
CREATE TABLE IF NOT EXISTS lt.ds_monitoring (
  tenant_id  text NOT NULL,
  loan_id    text NOT NULL,
  cohort     text NOT NULL,
  age_band   text NOT NULL,
  sex        text NOT NULL,
  PRIMARY KEY (tenant_id, loan_id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES lt.ds_applications (tenant_id, loan_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS lt.ds_overrides (
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  override_id  text NOT NULL,
  ord         int  NOT NULL,
  loan_id      text NOT NULL,
  kind         text NOT NULL,
  at           timestamptz NOT NULL,
  doc          jsonb NOT NULL,
  PRIMARY KEY (tenant_id, override_id)
);
CREATE INDEX IF NOT EXISTS ds_overrides_loan ON lt.ds_overrides (tenant_id, loan_id);

CREATE TABLE IF NOT EXISTS lt.ds_notices (
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  notice_id  text NOT NULL,
  ord         int  NOT NULL,
  loan_id    text NOT NULL,
  issued_at  timestamptz,
  doc        jsonb NOT NULL,
  PRIMARY KEY (tenant_id, notice_id)
);
CREATE INDEX IF NOT EXISTS ds_notices_loan ON lt.ds_notices (tenant_id, loan_id);

-- ---------------------------------------------------------------- AI activity events (application-level hash chain)
-- hash/prev_hash are the demo ledger's SHA-256 chain, computed by the generator and verified by the application.
-- (The connector's evidence chain, computed inside the database, stays in lt.ledger_events.)
CREATE TABLE IF NOT EXISTS lt.ds_ai_events (
  tenant_id      text NOT NULL REFERENCES lt.tenants(id),
  seq            bigint NOT NULL CHECK (seq > 0),
  event_id       text NOT NULL,
  event_type     text NOT NULL,
  occurred_at    timestamptz NOT NULL,
  ingested_at    timestamptz NOT NULL,
  loan_id        text,
  case_id        text,
  department     text NOT NULL,
  branch         text,
  system_id      text,
  provider       text,
  model_version  text,
  provenance     text NOT NULL,
  coverage       text NOT NULL,
  hash           text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  prev_hash      text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  doc            jsonb NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  UNIQUE (tenant_id, event_id)
);
CREATE INDEX IF NOT EXISTS ds_ai_events_loan ON lt.ds_ai_events (tenant_id, loan_id) WHERE loan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ds_ai_events_type ON lt.ds_ai_events (tenant_id, event_type, seq);

-- ---------------------------------------------------------------- alerts, complaints, incidents
CREATE TABLE IF NOT EXISTS lt.ds_alerts (
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  alert_id   text NOT NULL,
  ord         int  NOT NULL,
  category   text NOT NULL,
  severity   text NOT NULL,
  status     text NOT NULL,
  raised_at  timestamptz NOT NULL,
  doc        jsonb NOT NULL,
  PRIMARY KEY (tenant_id, alert_id)
);

CREATE TABLE IF NOT EXISTS lt.ds_complaints (
  tenant_id     text NOT NULL REFERENCES lt.tenants(id),
  complaint_id  text NOT NULL,
  ord         int  NOT NULL,
  loan_id       text,
  status        text NOT NULL,
  received_at   timestamptz NOT NULL,
  doc           jsonb NOT NULL,
  PRIMARY KEY (tenant_id, complaint_id)
);

CREATE TABLE IF NOT EXISTS lt.ds_incidents (
  tenant_id      text NOT NULL REFERENCES lt.tenants(id),
  incident_id    text NOT NULL,
  ord         int  NOT NULL,
  status         text NOT NULL,
  severity       text NOT NULL,
  discovered_at  timestamptz NOT NULL,
  doc            jsonb NOT NULL,
  PRIMARY KEY (tenant_id, incident_id)
);

-- ---------------------------------------------------------------- row-level security (enabled and forced)
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['ds_meta', 'ds_reference', 'ds_applications', 'ds_decisions', 'ds_monitoring', 'ds_overrides',
                             'ds_notices', 'ds_ai_events', 'ds_alerts', 'ds_complaints', 'ds_incidents'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON lt.%I', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', tbl);
    EXECUTE format('REVOKE ALL ON lt.%I FROM PUBLIC', tbl);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- grants (read-only, least privilege)
GRANT SELECT ON lt.ds_meta, lt.ds_reference, lt.ds_applications, lt.ds_decisions, lt.ds_overrides, lt.ds_notices,
  lt.ds_ai_events, lt.ds_alerts, lt.ds_complaints, lt.ds_incidents TO lt_app;
GRANT SELECT ON lt.ds_monitoring TO lt_fairlending;
