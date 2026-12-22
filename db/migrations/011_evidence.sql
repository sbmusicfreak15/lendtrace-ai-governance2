-- LendTrace schema, migration 011: external timestamps, write-once archive records and external checks of the ledger.
-- Depends only on 001. Written by lt_app through the application; append-only for everyone.
--
-- These tables are the application's own notes about evidence that lives elsewhere (the timestamp authority's signature,
-- the archive bucket). A database owner could still remove rows here, which is why the archive, not this schema, is
-- what the ledger is compared with (server/evidence/anchor.js). Checking and hashing events is in 001 and 016.

-- ---------------------------------------------------------------- tables
-- RFC 3161 timestamp responses, stored exactly as received after full verification.
CREATE TABLE lt.evidence_timestamps (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  seq         bigint NOT NULL CHECK (seq > 0),
  hash        text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  provider    text NOT NULL CHECK (length(provider) BETWEEN 2 AND 80),
  gen_time    timestamptz NOT NULL,
  serial      text NOT NULL CHECK (serial ~ '^[0-9a-f]{1,80}$'),
  response    bytea NOT NULL CHECK (length(response) BETWEEN 1 AND 65536),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq, hash, serial)  -- with the serial, so that a planted row cannot keep a real timestamp out
);

-- What was written to the archive bucket.
CREATE TABLE lt.evidence_objects (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES lt.tenants(id),
  kind          text NOT NULL CHECK (kind IN ('checkpoint', 'timestamp', 'package')),
  seq           bigint NOT NULL CHECK (seq > 0),
  hash          text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),  -- ledger hash at seq
  object_key    text NOT NULL CHECK (length(object_key) BETWEEN 10 AND 400),
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'), -- of the stored object
  bytes         int NOT NULL CHECK (bytes > 0),
  lock_mode     text NOT NULL CHECK (lock_mode IN ('COMPLIANCE', 'GOVERNANCE', 'BUCKET_DEFAULT', 'ALREADY_STORED')),
  retain_until  timestamptz,
  version_id    text CHECK (length(version_id) <= 1024),
  stored_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, object_key)
);
CREATE INDEX evidence_objects_ref ON lt.evidence_objects (tenant_id, kind, seq);

-- Results of comparing the ledger with the archive's list of checkpoints.
CREATE TABLE lt.evidence_checks (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  at          timestamptz NOT NULL DEFAULT now(),
  ok          boolean NOT NULL,
  compared    int NOT NULL CHECK (compared >= 0),
  complete    boolean NOT NULL,
  newest_seq  bigint,
  problem     text CHECK (length(problem) <= 300)
);
CREATE INDEX evidence_checks_recent ON lt.evidence_checks (tenant_id, id DESC);

-- Differences between ledger and archive that the owner has investigated, for example after a database restore.
-- No runtime role can write here: scripts/evidence-explain.mjs does, as the owner.
CREATE TABLE lt.evidence_exceptions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  seq         bigint NOT NULL,
  hash        text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  reason      text NOT NULL CHECK (length(reason) BETWEEN 5 AND 300),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, seq, hash)
);

-- ---------------------------------------------------------------- append-only, row-level security, grants
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['evidence_timestamps', 'evidence_objects', 'evidence_checks', 'evidence_exceptions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON lt.%I FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation()', tbl || '_no_mutation', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON lt.%I FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation()', tbl || '_no_truncate', tbl);
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', tbl);
    EXECUTE format('REVOKE ALL ON lt.%I FROM PUBLIC', tbl);
    EXECUTE format('GRANT SELECT ON lt.%I TO lt_app', tbl);
  END LOOP;
END $$;
GRANT INSERT ON lt.evidence_timestamps, lt.evidence_objects, lt.evidence_checks TO lt_app;
