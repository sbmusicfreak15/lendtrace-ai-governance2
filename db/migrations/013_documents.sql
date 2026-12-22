-- LendTrace schema, migration 013: documents prepared in the background (reports and evidence packages).
-- Depends only on 001. Role lt_docs is created by the migration runner before this file runs.
--
--   document_jobs       the queue and the record of who asked for what; one row per request
--   document_contents   the finished file, AES-256-GCM ciphertext from the application, deleted when it expires
--   document_downloads  who fetched it and when (append-only)
--
-- lt_docs is the only runtime role with access, and only inside a tenant. It cannot read loans, the ledger, sessions or
-- the dataset: the worker reads those through the roles that already may. It cannot delete anything either; expiry and
-- clean-up run through lt.expire_documents().

GRANT USAGE ON SCHEMA lt TO lt_docs;
GRANT EXECUTE ON FUNCTION lt.current_tenant(), lt.require_tenant() TO lt_docs;

CREATE TABLE lt.document_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        text NOT NULL REFERENCES lt.tenants(id),
  -- Who asked. Only the same person, acting in the same role (and demo visit), may see or fetch the result.
  requested_by     text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 80),
  requested_name   text NOT NULL CHECK (length(requested_name) BETWEEN 1 AND 80),
  requested_role   text NOT NULL CHECK (length(requested_role) <= 40),
  is_demo          boolean NOT NULL,
  family_id        uuid,
  kind             text NOT NULL CHECK (kind IN ('report', 'evidence_package')),
  subject          text NOT NULL CHECK (subject ~ '^[A-Za-z0-9_-]{2,40}$'),   -- report id or complaint id
  params           jsonb NOT NULL DEFAULT '{}'::jsonb,
  fingerprint      text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'expired')),
  attempts         int NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  locked_until     timestamptz,
  error_code       text CHECK (error_code ~ '^[a-z_]{2,40}$'),
  file_name        text CHECK (file_name ~ '^[A-Za-z0-9_.-]{5,120}$'),
  content_sha256   text CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  bytes            int CHECK (bytes > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  expires_at       timestamptz NOT NULL,
  CONSTRAINT demo_has_visit CHECK (is_demo = (family_id IS NOT NULL)),
  CONSTRAINT short_lived CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CONSTRAINT ready_is_described CHECK (status <> 'ready' OR (content_sha256 IS NOT NULL AND bytes IS NOT NULL AND file_name IS NOT NULL)),
  CONSTRAINT failed_has_reason CHECK (status <> 'failed' OR error_code IS NOT NULL)
);
CREATE INDEX document_jobs_mine ON lt.document_jobs (tenant_id, requested_by, created_at DESC);
CREATE INDEX document_jobs_due ON lt.document_jobs (tenant_id, created_at) WHERE status IN ('queued', 'processing');
-- Asking twice for the same thing while it is being prepared gives the same job.
CREATE UNIQUE INDEX document_jobs_one_active ON lt.document_jobs (tenant_id, fingerprint) WHERE status IN ('queued', 'processing');

CREATE TABLE lt.document_contents (
  job_id     uuid PRIMARY KEY REFERENCES lt.document_jobs(id) ON DELETE CASCADE,
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  body_enc   bytea NOT NULL CHECK (octet_length(body_enc) BETWEEN 30 AND 21000000)
);

CREATE TABLE lt.document_downloads (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES lt.tenants(id),
  job_id     uuid NOT NULL,          -- no foreign key: this record outlives the job row
  user_id    text NOT NULL,
  user_name  text NOT NULL,
  role       text NOT NULL,
  is_demo    boolean NOT NULL,
  kind       text NOT NULL,
  subject    text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX document_downloads_job ON lt.document_downloads (tenant_id, job_id);

-- What was asked, by whom and until when is fixed. A finished job never runs again; an expired one never comes back.
CREATE FUNCTION lt.guard_document_job() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.requested_by, NEW.requested_name, NEW.requested_role, NEW.is_demo, NEW.family_id, NEW.kind, NEW.subject,
      NEW.params, NEW.fingerprint, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.requested_by, OLD.requested_name, OLD.requested_role, OLD.is_demo, OLD.family_id, OLD.kind, OLD.subject,
      OLD.params, OLD.fingerprint, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'lt: a document request cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT ((OLD.status = 'queued' AND NEW.status IN ('processing', 'failed', 'expired'))
       OR (OLD.status = 'processing' AND NEW.status IN ('processing', 'queued', 'ready', 'failed', 'expired'))
       OR (OLD.status IN ('ready', 'failed') AND NEW.status = 'expired')) THEN
    RAISE EXCEPTION 'lt: a document job cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'lt: attempts cannot be reset' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER document_job_guard BEFORE UPDATE ON lt.document_jobs FOR EACH ROW EXECUTE FUNCTION lt.guard_document_job();
CREATE TRIGGER document_downloads_guard BEFORE UPDATE OR DELETE ON lt.document_downloads FOR EACH ROW EXECUTE FUNCTION lt.reject_unless_purge();
CREATE TRIGGER document_downloads_no_truncate BEFORE TRUNCATE ON lt.document_downloads FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();

INSERT INTO lt.retention_policies (record_type, retain_days, purgeable, basis) VALUES
  ('document_download', 760, true, 'Illustrative default (25 months); institution to validate')
ON CONFLICT (record_type) DO NOTHING;

-- Current tenant only: deletes the files of expired jobs, then old records. Demo records go after a day, requests by
-- staff after 90 days, and staff downloads after the retention period above.
CREATE FUNCTION lt.expire_documents() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE t text := lt.require_tenant(); n int; v_days int;
BEGIN
  DELETE FROM lt.document_contents c USING lt.document_jobs j WHERE c.tenant_id = t AND j.id = c.job_id AND j.tenant_id = t AND j.expires_at <= now();
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE lt.document_jobs j SET status = 'expired', locked_until = NULL WHERE j.tenant_id = t AND j.status <> 'expired' AND j.expires_at <= now();
  DELETE FROM lt.document_jobs j WHERE j.tenant_id = t AND j.status = 'expired' AND j.expires_at < now() - CASE WHEN j.is_demo THEN interval '1 day' ELSE interval '90 days' END;
  SELECT p.retain_days INTO v_days FROM lt.retention_policies p WHERE p.record_type = 'document_download' AND p.purgeable;
  PERFORM set_config('lt.purge_authorized', 'on', true);
  DELETE FROM lt.document_downloads d WHERE d.tenant_id = t AND d.at < now() - CASE WHEN d.is_demo THEN interval '1 day' ELSE make_interval(days => coalesce(v_days, 36500)) END;
  PERFORM set_config('lt.purge_authorized', 'off', true);
  RETURN n;
END $$;

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['document_jobs', 'document_contents', 'document_downloads'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', tbl);
    EXECUTE format('REVOKE ALL ON lt.%I FROM PUBLIC', tbl);
    EXECUTE format('GRANT SELECT, INSERT ON lt.%I TO lt_docs', tbl);
  END LOOP;
END $$;
GRANT UPDATE (status, attempts, locked_until, error_code, file_name, content_sha256, bytes, finished_at) ON lt.document_jobs TO lt_docs;
REVOKE EXECUTE ON FUNCTION lt.guard_document_job(), lt.expire_documents() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.expire_documents() TO lt_docs;
