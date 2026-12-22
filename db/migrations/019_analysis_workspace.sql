-- LendTrace schema, migration 019: which records a saved fair-lending run was computed from. Depends on 004 and 005.
-- Recorded actions change decisions, so a run is tied to a position in the workspace: the epoch and the last action it
-- included. The database checks that this action exists. "design" says whether the run used the standard set of outcomes,
-- characteristics and controls, fixed in advance, or something else (exploratory).

ALTER TABLE lt.analysis_runs
  ADD COLUMN IF NOT EXISTS workspace_epoch     int  NOT NULL DEFAULT 1 CHECK (workspace_epoch > 0),
  ADD COLUMN IF NOT EXISTS workspace_seq       int  NOT NULL DEFAULT 0 CHECK (workspace_seq >= 0),
  ADD COLUMN IF NOT EXISTS workspace_action    text,
  ADD COLUMN IF NOT EXISTS workspace_decisions int  NOT NULL DEFAULT 0 CHECK (workspace_decisions >= 0),
  ADD COLUMN IF NOT EXISTS design              text NOT NULL DEFAULT 'exploratory' CHECK (design ~ '^(exploratory|standard-[0-9]{1,3})$');
ALTER TABLE lt.analysis_runs DROP CONSTRAINT IF EXISTS analysis_runs_position;
ALTER TABLE lt.analysis_runs ADD CONSTRAINT analysis_runs_position CHECK ((workspace_seq = 0) = (workspace_action IS NULL));

DROP FUNCTION IF EXISTS lt.record_analysis_run(text, text, text, text, text, int, text, text, text, text, text);
CREATE OR REPLACE FUNCTION lt.record_analysis_run(p_method_version text, p_params text, p_dataset_digest text, p_snapshot_hash text,
  p_snapshot_key_id text, p_rows_selected int, p_results text, p_runtime text, p_created_by text, p_created_role text, p_identity_source text,
  p_design text, p_epoch int, p_seq int, p_action text, p_decisions int)
RETURNS TABLE (out_run_no int, out_results_sha256 text, out_created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  t text := lt.require_tenant();
  v_no int;
BEGIN
  PERFORM p_params::jsonb, p_results::jsonb; -- must be valid JSON
  IF p_seq > 0 AND NOT EXISTS (SELECT 1 FROM lt.actions a WHERE a.tenant_id = t AND a.epoch = p_epoch AND a.seq = p_seq AND a.action_id = p_action) THEN
    RAISE EXCEPTION 'lt: no such workspace position' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.analysis_runs:' || t, 0));
  SELECT coalesce(max(r.run_no), 0) + 1 INTO v_no FROM lt.analysis_runs r WHERE r.tenant_id = t;
  RETURN QUERY
  INSERT INTO lt.analysis_runs AS r (tenant_id, run_no, method_version, params, params_sha256, dataset_digest, snapshot_hash, snapshot_key_id,
    rows_selected, results, results_sha256, runtime, created_by, created_role, identity_source, design, workspace_epoch, workspace_seq, workspace_action, workspace_decisions)
  VALUES (t, v_no, p_method_version, p_params, encode(sha256(convert_to(p_params, 'UTF8')), 'hex'), p_dataset_digest, p_snapshot_hash, p_snapshot_key_id,
    p_rows_selected, p_results, encode(sha256(convert_to(p_results, 'UTF8')), 'hex'), p_runtime, p_created_by, p_created_role, p_identity_source,
    p_design, p_epoch, p_seq, p_action, p_decisions)
  RETURNING r.run_no, r.results_sha256, r.created_at;
END $$;
REVOKE ALL ON FUNCTION lt.record_analysis_run(text, text, text, text, text, int, text, text, text, text, text, text, int, int, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.record_analysis_run(text, text, text, text, text, int, text, text, text, text, text, text, int, int, text, int) TO lt_app;
