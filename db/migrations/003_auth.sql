-- LendTrace schema, migration 003: people sign-in, server-side sessions and the admin audit trail.
-- Applied by scripts/migrate.mjs as the database owner. Depends on 001 only.
--
-- Role lt_auth (created by the migration runner) is the only runtime role that can touch sessions:
--   * With no tenant set, it can read exactly one session: the live one whose token hash it presents in the
--     transaction-local setting lt.session_hash. It cannot list or search sessions that way.
--   * With a tenant set (lt.tenant_id), it sees and changes that tenant's sessions only.
--   * It cannot read the stored token hash back, and it has no access to loan, ledger or dataset tables.
-- lt_app, lt_ingest and lt_fairlending have no access to sessions or sign-in attempts.

GRANT USAGE ON SCHEMA lt TO lt_auth;
GRANT EXECUTE ON FUNCTION lt.current_tenant(), lt.require_tenant() TO lt_auth;
GRANT SELECT ON lt.tenants TO lt_auth;

-- ---------------------------------------------------------------- sessions
CREATE TABLE lt.auth_sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- SHA-256 of a random 256-bit token. The token itself is only ever in the browser's cookie.
  token_hash      text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  tenant_id       text NOT NULL REFERENCES lt.tenants(id),
  -- Carried across rotations, so one visitor's sessions can be told apart from another's.
  family_id       uuid NOT NULL,
  user_id         text NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{3,60}$'),
  user_name       text NOT NULL CHECK (length(user_name) BETWEEN 1 AND 80),
  role            text NOT NULL CHECK (role IN ('system_admin', 'executive', 'compliance_officer', 'risk_manager',
                                                'lending_manager', 'underwriter', 'internal_auditor', 'external_examiner')),
  is_demo         boolean NOT NULL,
  auth_method     text NOT NULL CHECK (auth_method IN ('demo', 'oidc')),
  auth_time       timestamptz NOT NULL,
  amr             text[] NOT NULL DEFAULT '{}',
  client_label    text CHECK (length(client_label) <= 60),
  started_at      timestamptz NOT NULL DEFAULT now(),   -- first sign-in; a persona switch does not reset it
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text CHECK (revoked_reason IN ('signed_out', 'rotated', 'revoked_by_user', 'revoked_by_admin')),
  elevated_until  timestamptz,
  -- A demo session can only ever belong to one of the two synthetic tenants.
  CONSTRAINT demo_tenants_only CHECK (NOT is_demo OR tenant_id IN ('crfcu', 'hcb')),
  CONSTRAINT demo_matches_method CHECK (is_demo = (auth_method = 'demo')),
  CONSTRAINT absolute_maximum CHECK (expires_at > started_at AND expires_at <= started_at + interval '8 hours'),
  CONSTRAINT revoked_with_reason CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX auth_sessions_tenant ON lt.auth_sessions (tenant_id, created_at DESC);
CREATE INDEX auth_sessions_family ON lt.auth_sessions (tenant_id, family_id);

-- What a session is allowed to become. Identity, tenant, role and lifetime are fixed at creation; a revoked
-- session stays revoked; elevation lasts an hour at most; only sessions that ended over a day ago can be deleted.
CREATE FUNCTION lt.guard_auth_session() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF coalesce(OLD.revoked_at, least(OLD.expires_at, OLD.last_seen_at + interval '15 minutes')) > now() - interval '1 day' THEN
      RAISE EXCEPTION 'lt: only sessions that ended more than a day ago can be deleted' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'lt: a revoked session cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.token_hash, NEW.tenant_id, NEW.family_id, NEW.user_id, NEW.role, NEW.is_demo, NEW.auth_method, NEW.auth_time,
      NEW.amr, NEW.started_at, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.token_hash, OLD.tenant_id, OLD.family_id, OLD.user_id, OLD.role, OLD.is_demo, OLD.auth_method, OLD.auth_time,
      OLD.amr, OLD.started_at, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'lt: a session''s identity, tenant, role and lifetime are fixed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.last_seen_at < OLD.last_seen_at OR NEW.last_seen_at > now() + interval '1 minute' THEN
    RAISE EXCEPTION 'lt: invalid last_seen_at' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.elevated_until > now() + interval '60 minutes' THEN
    RAISE EXCEPTION 'lt: elevation lasts 60 minutes at most' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER auth_session_guard BEFORE UPDATE OR DELETE ON lt.auth_sessions
  FOR EACH ROW EXECUTE FUNCTION lt.guard_auth_session();

ALTER TABLE lt.auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.auth_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.auth_sessions
  USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
-- Sign-in lookup, before the tenant is known. The timeouts are enforced here, in the database: an expired, idle
-- or revoked session is not visible at all.
CREATE POLICY session_by_token ON lt.auth_sessions FOR SELECT TO lt_auth USING (
  token_hash = nullif(current_setting('lt.session_hash', true), '')
  AND revoked_at IS NULL
  AND expires_at > now()
  AND last_seen_at > now() - interval '15 minutes'
);

REVOKE ALL ON lt.auth_sessions FROM PUBLIC;
GRANT INSERT, DELETE ON lt.auth_sessions TO lt_auth;
GRANT SELECT (id, tenant_id, family_id, user_id, user_name, role, is_demo, auth_method, auth_time, amr, client_label, started_at,
  created_at, last_seen_at, expires_at, revoked_at, revoked_reason, elevated_until) ON lt.auth_sessions TO lt_auth;
GRANT UPDATE (last_seen_at, revoked_at, revoked_reason, elevated_until) ON lt.auth_sessions TO lt_auth;

-- ---------------------------------------------------------------- sign-in attempts in progress (OIDC)
-- One row per redirect to the identity provider, deleted when the callback uses it, so a callback works once.
-- The nonce and PKCE verifier are stored encrypted; the state and browser binding are stored as hashes.
CREATE TABLE lt.auth_flows (
  state_hash    text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  browser_hash  text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  nonce_enc     text NOT NULL CHECK (nonce_enc LIKE 'v1.%'),
  verifier_enc  text NOT NULL CHECK (verifier_enc LIKE 'v1.%'),
  return_to     text NOT NULL CHECK (return_to ~ '^/([^/\\]|$)' AND length(return_to) <= 300),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
ALTER TABLE lt.auth_flows ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.auth_flows FORCE ROW LEVEL SECURITY;
CREATE POLICY flow_create ON lt.auth_flows FOR INSERT TO lt_auth WITH CHECK (true);
CREATE POLICY flow_by_state ON lt.auth_flows FOR SELECT TO lt_auth
  USING (state_hash = nullif(current_setting('lt.flow_hash', true), '') OR expires_at < now());
CREATE POLICY flow_consume ON lt.auth_flows FOR DELETE TO lt_auth
  USING (state_hash = nullif(current_setting('lt.flow_hash', true), '') OR expires_at < now());
REVOKE ALL ON lt.auth_flows FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON lt.auth_flows TO lt_auth;

-- ---------------------------------------------------------------- admin audit (append-only)
-- Who asked for administrator access and why, and every administrative operation, allowed or refused.
CREATE TABLE lt.admin_audit (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES lt.tenants(id),
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 80),
  actor_name  text CHECK (length(actor_name) <= 80),
  actor_role  text NOT NULL CHECK (length(actor_role) <= 40),
  session_id  uuid,          -- no foreign key: audit rows outlive purged sessions
  family_id   uuid,
  is_demo     boolean NOT NULL DEFAULT false,
  action      text NOT NULL CHECK (action ~ '^[a-z][a-z_.]{2,59}$'),
  target      text CHECK (length(target) <= 120),
  outcome     text NOT NULL CHECK (outcome IN ('allowed', 'refused')),
  reason_enc  text CHECK (reason_enc LIKE 'v1.%'),   -- free text, AES-256-GCM in the application
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id  text CHECK (length(request_id) <= 130)
);
CREATE INDEX admin_audit_tenant_at ON lt.admin_audit (tenant_id, id DESC);
CREATE TRIGGER admin_audit_no_mutation BEFORE UPDATE OR DELETE ON lt.admin_audit
  FOR EACH ROW EXECUTE FUNCTION lt.reject_mutation();
CREATE TRIGGER admin_audit_no_truncate BEFORE TRUNCATE ON lt.admin_audit
  FOR EACH STATEMENT EXECUTE FUNCTION lt.reject_mutation();
ALTER TABLE lt.admin_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.admin_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON lt.admin_audit
  USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant());
REVOKE ALL ON lt.admin_audit FROM PUBLIC;
GRANT SELECT, INSERT ON lt.admin_audit TO lt_auth, lt_app;
REVOKE EXECUTE ON FUNCTION lt.guard_auth_session() FROM PUBLIC;
