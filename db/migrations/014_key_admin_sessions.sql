-- LendTrace schema, migration 014: API key administration from a signed-in session.
-- Depends on 003 (lt.admin_audit) and 007 (role lt_keys). The entry in the admin audit trail is written in the same
-- transaction as the key change, so lt_keys may add entries for the current tenant. It cannot read, change or delete them.
GRANT INSERT ON lt.admin_audit TO lt_keys;
