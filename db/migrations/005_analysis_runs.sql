-- LendTrace schema, migration 005: saved fair-lending regression runs. Depends on 001 only.
--   * Append-only: runtime roles have no INSERT/UPDATE/DELETE privilege; triggers reject changes for the owner too.
--   * One write path, lt.record_analysis_run (EXECUTE for lt_app). It takes the tenant from the transaction, numbers the
--     run, sets the time and computes the hashes of the stored text itself, so a caller cannot supply a mismatched hash.
--   * Results are aggregates. Loan-level monitoring data is never passed here; the size limits keep it that way in bulk.
--   * lt_fairlending keeps its single purpose (reading monitoring data) and gets nothing here.

CREATE TABLE IF NOT EXISTS lt.analysis_runs (
  tenant_id         text NOT NULL REFERENCES lt.tenants(id),
  run_no            int  NOT NULL CHECK (run_no > 0),
  method_version    text NOT NULL CHECK (method_version ~ '^[a-z0-9.-]{3,60}$'),
  -- canonical JSON kept as text: jsonb would reformat numbers and break the hash
  params            text NOT NULL CHECK (length(params) <= 8000),
  params_sha256     text NOT NULL,
  dataset_digest    text NOT NULL CHECK (dataset_digest ~ '^[0-9a-f]{64}$'),
  snapshot_hash     text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  snapshot_key_id   text NOT NULL CHECK (snapshot_key_id ~ '^[a-z0-9]{1,8}$'),
  rows_selected     int  NOT NULL CHECK (rows_selected >= 0),
  results           text NOT NULL CHECK (length(results) <= 200000),
  results_sha256    text NOT NULL,
  runtime           text NOT NULL CHECK (length(runtime) <= 80),
  created_by        text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 80),
  created_role      text NOT NULL CHECK (created_role ~ '^[a-z_]{3,40}$'),
  -- 'demo' = role and user chosen in the demo, not authenticated; 'session' = signed-in user
  identity_source   text NOT NULL CHECK (identity_source IN ('demo', 'session')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_no),
  CHECK (params_sha256 = encode(sha256(convert_to(params, 'UTF8')), 'hex')),
  CHECK (results_sha256 = encode(sha256(convert_to(results, 'UTF8')), 'hex'))
);

ALTER TABLE lt.analysis_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.analysis_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON lt.analysis_runs;
CREATE POLICY tenant_isolation ON lt.analysis_runs USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());

DROP TRIGGER IF EXISTS analysis_runs_no_mutation ON lt.analysis_runs;
CREATE TRIGGER analysis_runs_no_mutation BEFORE UPDATE OR DELETE ON lt.analysis_runs
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
DROP TRIGGER IF EXISTS analysis_runs_no_truncate ON lt.analysis_runs;
CREATE TRIGGER analysis_runs_no_truncate BEFORE TRUNCATE ON lt.analysis_runs
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

CREATE OR REPLACE FUNCTION lt.record_analysis_run(p_method_version text, p_params text, p_dataset_digest text, p_snapshot_hash text,
  p_snapshot_key_id text, p_rows_selected int, p_results text, p_runtime text, p_created_by text, p_created_role text, p_identity_source text)
RETURNS TABLE (out_run_no int, out_results_sha256 text, out_created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t text := lt.require_tenant();
  v_no int;
BEGIN
  PERFORM p_params::jsonb, p_results::jsonb; -- must be valid JSON
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.analysis_runs:' || t, 0));
  SELECT coalesce(max(r.run_no), 0) + 1 INTO v_no FROM lt.analysis_runs r WHERE r.tenant_id = t;
  RETURN QUERY
  INSERT INTO lt.analysis_runs AS r (tenant_id, run_no, method_version, params, params_sha256, dataset_digest, snapshot_hash, snapshot_key_id,
    rows_selected, results, results_sha256, runtime, created_by, created_role, identity_source)
  VALUES (t, v_no, p_method_version, p_params, encode(sha256(convert_to(p_params, 'UTF8')), 'hex'), p_dataset_digest, p_snapshot_hash, p_snapshot_key_id,
    p_rows_selected, p_results, encode(sha256(convert_to(p_results, 'UTF8')), 'hex'), p_runtime, p_created_by, p_created_role, p_identity_source)
  RETURNING r.run_no, r.results_sha256, r.created_at;
END $$;

REVOKE ALL ON lt.analysis_runs FROM PUBLIC;
REVOKE ALL ON FUNCTION lt.record_analysis_run(text, text, text, text, text, int, text, text, text, text, text) FROM PUBLIC;
GRANT SELECT ON lt.analysis_runs TO lt_app;
GRANT EXECUTE ON FUNCTION lt.record_analysis_run(text, text, text, text, text, int, text, text, text, text, text) TO lt_app;

INSERT INTO lt.retention_policies (record_type, retain_days, purgeable, basis) VALUES
  ('analysis_run', NULL, false, 'Kept as evidence; the institution and its counsel set the retention period')
ON CONFLICT (record_type) DO NOTHING;
