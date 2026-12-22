-- LendTrace schema, migration 012: reviewed checkpoints. Depends only on 001.
-- A signed checkpoint that no longer matches keeps verification failing for good, so that a rewrite cannot be buried under
-- newer checkpoints. After an investigation (or a master key rotation) scripts/ops-checkpoint.mjs records the decision here:
-- which checkpoint was reviewed, why, and the new checkpoint that replaces it. The application accepts a review only while
-- its MAC is valid and the replacement still matches the chain, so a later change to the same records fails again.
-- Rows are written by the owner; runtime roles can only read them. The MAC key never enters the database.
CREATE TABLE lt.ledger_checkpoint_reviews (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      text NOT NULL REFERENCES lt.tenants(id),
  checkpoint_id  bigint NOT NULL REFERENCES lt.ledger_checkpoints(id),
  replaced_by    bigint NOT NULL REFERENCES lt.ledger_checkpoints(id),
  reason         text NOT NULL CHECK (length(reason) BETWEEN 5 AND 300),
  mac            text NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (replaced_by > checkpoint_id)
);
CREATE INDEX ledger_checkpoint_reviews_checkpoint ON lt.ledger_checkpoint_reviews (tenant_id, checkpoint_id);
CREATE TRIGGER checkpoint_reviews_no_mutation BEFORE UPDATE OR DELETE ON lt.ledger_checkpoint_reviews
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
CREATE TRIGGER checkpoint_reviews_no_truncate BEFORE TRUNCATE ON lt.ledger_checkpoint_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();
ALTER TABLE lt.ledger_checkpoint_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.ledger_checkpoint_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.ledger_checkpoint_reviews USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
REVOKE ALL ON lt.ledger_checkpoint_reviews FROM PUBLIC;
GRANT SELECT ON lt.ledger_checkpoint_reviews TO lt_app;
