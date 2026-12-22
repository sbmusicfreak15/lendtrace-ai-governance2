-- LendTrace schema, migration 015: which key signed a checkpoint. Depends only on 001.
-- A one-way fingerprint of the signing key, so that "signed with a different key" (a rotated LT_MASTER_KEY, a preview copy
-- of production) can be told apart from "signature altered". It is a label for people, not a control: anyone who can edit
-- the row can edit the label, and a checkpoint whose signature does not verify fails either way.
-- Checkpoints written before this migration have no fingerprint; for them the two cases cannot be told apart.
ALTER TABLE lt.ledger_checkpoints ADD COLUMN key_fingerprint text CHECK (key_fingerprint ~ '^[0-9a-f]{16}$');
