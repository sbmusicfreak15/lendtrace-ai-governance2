-- LendTrace schema, migration 009: phishing-resistant sign-in for privileged roles, and passkeys (WebAuthn).
-- Applied by scripts/migrate.mjs as the database owner. Depends on 001, 003 and 008. Same role approach as 003: only
-- lt_auth can touch these tables, one row at a time until the tenant is known, and one tenant at a time after that.

-- ---------------------------------------------------------------- sessions: proof of strong MFA
-- strong_mfa is set at sign-in: always for passkeys, and for SSO when the identity provider's claims proved it
-- (server/mfa.js). lt_auth has no UPDATE grant on it, so a session cannot be upgraded later.
ALTER TABLE lt.auth_sessions ADD COLUMN strong_mfa boolean NOT NULL DEFAULT false;
ALTER TABLE lt.auth_sessions DROP CONSTRAINT auth_sessions_auth_method_check;
ALTER TABLE lt.auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check CHECK (auth_method IN ('demo', 'oidc', 'passkey'));
ALTER TABLE lt.auth_sessions ADD CONSTRAINT strong_mfa_matches_method
  CHECK (NOT (is_demo AND strong_mfa) AND (auth_method <> 'passkey' OR strong_mfa));
GRANT SELECT (strong_mfa) ON lt.auth_sessions TO lt_auth;

-- Same list as STRONG_MFA_ROLES in src/data/permissions.ts, which has the reasons. tests/mfa.test.mjs and the
-- self-test fail if the two differ.
CREATE FUNCTION lt.strong_mfa_roles() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS
$$ SELECT ARRAY['system_admin', 'executive', 'compliance_officer', 'risk_manager', 'lending_manager', 'internal_auditor'] $$;
REVOKE EXECUTE ON FUNCTION lt.strong_mfa_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.strong_mfa_roles() TO lt_auth;

-- The database's own refusal, in case the application's check is ever bypassed.
CREATE FUNCTION lt.guard_privileged_session() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT NEW.is_demo AND NOT NEW.strong_mfa AND NEW.role = ANY (lt.strong_mfa_roles()) THEN
    RAISE EXCEPTION 'lt: this role needs phishing-resistant MFA to sign in' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION lt.guard_privileged_session() FROM PUBLIC;
CREATE TRIGGER auth_session_privileged BEFORE INSERT ON lt.auth_sessions
  FOR EACH ROW EXECUTE FUNCTION lt.guard_privileged_session();

-- Passkey sign-ins are recorded and watched like the others (008).
ALTER TABLE lt.signin_attempts DROP CONSTRAINT signin_attempts_method_check;
ALTER TABLE lt.signin_attempts ADD CONSTRAINT signin_attempts_method_check CHECK (method IN ('demo', 'oidc', 'passkey'));

-- Whether an SSO attempt already asked the provider for strong MFA, so the automatic step-up happens at most once.
ALTER TABLE lt.auth_flows ADD COLUMN strong boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- people who sign in with a passkey
-- One person, one institution, one role. No password, email address or phone number is stored. Their access is removed
-- and restored in lt.access_changes (008), like everyone else's.
CREATE TABLE lt.passkey_users (
  user_id      text PRIMARY KEY CHECK (user_id ~ '^PK-[0-9A-F]{20}$'),
  tenant_id    text NOT NULL REFERENCES lt.tenants(id),
  user_name    text NOT NULL CHECK (length(user_name) BETWEEN 2 AND 80),
  role         text NOT NULL CHECK (role IN ('system_admin', 'executive', 'compliance_officer', 'risk_manager',
                                             'lending_manager', 'underwriter', 'internal_auditor', 'external_examiner')),
  user_handle  text NOT NULL UNIQUE CHECK (user_handle ~ '^[A-Za-z0-9_-]{43}$'),  -- random; what the authenticator stores
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 80),
  UNIQUE (tenant_id, user_id)
);

CREATE TABLE lt.passkey_credentials (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL,
  user_id         text NOT NULL,
  credential_id   text NOT NULL UNIQUE CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 16 AND 1400),
  public_key      bytea NOT NULL,          -- public keys are not secret; there is no private key on the server
  sign_count      bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  transports      text[] NOT NULL DEFAULT '{}',
  device_type     text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),  -- bound to a device, or synced
  backed_up       boolean NOT NULL,
  label           text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz,
  removed_at      timestamptz,
  removed_reason  text CHECK (removed_reason IN ('removed_by_user', 'recovery')),
  FOREIGN KEY (tenant_id, user_id) REFERENCES lt.passkey_users (tenant_id, user_id),
  CONSTRAINT removed_with_reason CHECK ((removed_at IS NULL) = (removed_reason IS NULL))
);
CREATE INDEX passkey_credentials_user ON lt.passkey_credentials (tenant_id, user_id);

-- An invitation creates a person's first passkey, or replaces all of them after a loss (recovery). The link holds a
-- random 256-bit token; only its SHA-256 is stored. It works once, for an hour at most.
-- An invitation into a privileged role does nothing until a second person confirms it, within a day; its hour starts
-- then. The operator's own (scripts/passkey-invite.mjs) are exempt: an institution's first people have nobody to confirm
-- them, and whoever can run that script already has the database.
CREATE TABLE lt.passkey_invitations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL,
  user_id       text NOT NULL,
  token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  kind          text NOT NULL CHECK (kind IN ('first', 'recovery')),
  created_by    text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 80),
  created_at    timestamptz NOT NULL DEFAULT now(),
  needs_confirmation  boolean NOT NULL DEFAULT false,   -- set by the trigger below, whatever is sent
  confirmed_at  timestamptz,
  confirmed_by  text CHECK (length(confirmed_by) BETWEEN 1 AND 80),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '60 minutes',
  used_at       timestamptz,
  cancelled_at  timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES lt.passkey_users (tenant_id, user_id),
  CONSTRAINT short_lived CHECK (expires_at > created_at AND expires_at <= CASE
    WHEN needs_confirmation AND confirmed_at IS NULL THEN created_at + interval '24 hours'
    ELSE coalesce(confirmed_at, created_at) + interval '60 minutes' END),
  CONSTRAINT confirmed_by_someone CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL) AND (needs_confirmation OR confirmed_at IS NULL)),
  CONSTRAINT confirmed_by_another CHECK (confirmed_by NOT IN (created_by, user_id)),
  CONSTRAINT confirmed_before_use CHECK (used_at IS NULL OR confirmed_at IS NOT NULL OR NOT needs_confirmation),
  CONSTRAINT used_or_cancelled CHECK (used_at IS NULL OR cancelled_at IS NULL)
);
CREATE INDEX passkey_invitations_user ON lt.passkey_invitations (tenant_id, user_id, created_at DESC);
-- At most one open invitation per person.
CREATE UNIQUE INDEX passkey_invitations_open ON lt.passkey_invitations (user_id) WHERE used_at IS NULL AND cancelled_at IS NULL;

-- Nobody whose access was removed gets a passkey or an invitation (008 already refuses them a session).
CREATE FUNCTION lt.guard_passkey_insert() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM lt.lock_person(NEW.user_id);
  IF lt.access_removed(NEW.user_id, false, NULL) THEN RAISE EXCEPTION 'lt: access removed' USING ERRCODE = 'LT001'; END IF;
  IF TG_TABLE_NAME = 'passkey_invitations' THEN
    IF lt.access_removed(NEW.created_by, false, NULL) THEN RAISE EXCEPTION 'lt: access removed' USING ERRCODE = 'LT001'; END IF;
    NEW.needs_confirmation := NEW.created_by <> 'operator' AND EXISTS (
      SELECT 1 FROM lt.passkey_users u WHERE u.user_id = NEW.user_id AND u.role = ANY (lt.strong_mfa_roles()));
    NEW.confirmed_at := NULL; NEW.confirmed_by := NULL; NEW.used_at := NULL;
    IF NEW.needs_confirmation THEN NEW.expires_at := NEW.created_at + interval '24 hours'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION lt.guard_passkey_insert() FROM PUBLIC;
CREATE TRIGGER passkey_credentials_access BEFORE INSERT ON lt.passkey_credentials FOR EACH ROW EXECUTE FUNCTION lt.guard_passkey_insert();
CREATE TRIGGER passkey_invitations_access BEFORE INSERT ON lt.passkey_invitations FOR EACH ROW EXECUTE FUNCTION lt.guard_passkey_insert();

-- Ended stays ended: a removed passkey and a used or cancelled invitation cannot come back, and a confirmation is final.
CREATE FUNCTION lt.guard_passkey_rows() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE o jsonb := to_jsonb(OLD); n jsonb := to_jsonb(NEW); k text;
BEGIN
  FOREACH k IN ARRAY ARRAY['removed_at', 'used_at', 'cancelled_at'] LOOP
    IF o ->> k IS NOT NULL AND n IS DISTINCT FROM o THEN
      RAISE EXCEPTION 'lt: % is set, so this row cannot be changed', k USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;
  IF o ->> 'confirmed_at' IS NOT NULL AND (n ->> 'confirmed_at', n ->> 'confirmed_by') IS DISTINCT FROM (o ->> 'confirmed_at', o ->> 'confirmed_by') THEN
    RAISE EXCEPTION 'lt: a confirmation is final' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The end of an invitation moves only at the moment it is confirmed.
  IF n -> 'expires_at' IS DISTINCT FROM o -> 'expires_at' AND (o ->> 'confirmed_at' IS NOT NULL OR n ->> 'confirmed_at' IS NULL) THEN
    RAISE EXCEPTION 'lt: an invitation cannot be extended' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (n ->> 'used_at' IS NOT NULL OR (n ->> 'confirmed_at' IS NOT NULL AND o ->> 'confirmed_at' IS NULL)) AND (o ->> 'expires_at')::timestamptz <= now() THEN
    RAISE EXCEPTION 'lt: this invitation has expired' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION lt.guard_passkey_rows() FROM PUBLIC;
CREATE TRIGGER passkey_credentials_guard BEFORE UPDATE ON lt.passkey_credentials FOR EACH ROW EXECUTE FUNCTION lt.guard_passkey_rows();
CREATE TRIGGER passkey_invitations_guard BEFORE UPDATE ON lt.passkey_invitations FOR EACH ROW EXECUTE FUNCTION lt.guard_passkey_rows();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['passkey_users', 'passkey_credentials', 'passkey_invitations'] LOOP
    EXECUTE format('ALTER TABLE lt.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE lt.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON lt.%I USING (tenant_id = lt.current_tenant()) WITH CHECK (tenant_id = lt.current_tenant())', t);
    EXECUTE format('REVOKE ALL ON lt.%I FROM PUBLIC', t);
  END LOOP;
END $$;
-- Before the tenant is known: exactly the passkey, or the open invitation, that the browser presented.
CREATE POLICY credential_by_id ON lt.passkey_credentials FOR SELECT TO lt_auth
  USING (credential_id = nullif(current_setting('lt.credential_id', true), '') AND removed_at IS NULL);
CREATE POLICY invitation_by_token ON lt.passkey_invitations FOR SELECT TO lt_auth
  USING (token_hash = nullif(current_setting('lt.invitation_hash', true), '')
         AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > now());

GRANT SELECT, INSERT ON lt.passkey_users, lt.passkey_credentials TO lt_auth;
GRANT UPDATE (sign_count, backed_up, last_used_at, removed_at, removed_reason) ON lt.passkey_credentials TO lt_auth;
GRANT INSERT ON lt.passkey_invitations TO lt_auth;
GRANT SELECT (id, tenant_id, user_id, kind, created_by, created_at, needs_confirmation, confirmed_at, confirmed_by, expires_at, used_at, cancelled_at) ON lt.passkey_invitations TO lt_auth;
GRANT UPDATE (confirmed_at, confirmed_by, expires_at, used_at, cancelled_at) ON lt.passkey_invitations TO lt_auth;

-- Access reviews (008) list a person's passkeys and open invitation as they were when the review started. NULL for people
-- who sign in with their organization's account, and for reviews from before this migration.
ALTER TABLE lt.access_review_entries ADD COLUMN passkeys jsonb CHECK (jsonb_typeof(passkeys) = 'object');

-- ---------------------------------------------------------------- WebAuthn challenges in progress
-- Deleted when an answer arrives, right or wrong, so each challenge is good for one attempt. Tenant-free, like
-- lt.auth_flows: subject_hash ties an enrolment challenge to its invitation or session.
CREATE TABLE lt.webauthn_challenges (
  challenge_hash  text PRIMARY KEY CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  browser_hash    text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  purpose         text NOT NULL CHECK (purpose IN ('signin', 'enroll', 'add')),
  subject_hash    text CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  CONSTRAINT subject_unless_signin CHECK ((purpose = 'signin') = (subject_hash IS NULL)),
  CONSTRAINT short_lived CHECK (expires_at <= created_at + interval '5 minutes')
);
-- ---------------------------------------------------------------- growing delay after failed attempts
-- Keyed by a MAC of the network address, or of the browser's own device cookie once it has signed in before. Never
-- by person or passkey, so failing on purpose cannot lock out somebody else, and a delay says nothing about accounts.
CREATE TABLE lt.passkey_throttle (
  bucket          text PRIMARY KEY CHECK (bucket ~ '^[0-9a-f]{64}$'),
  failures        integer NOT NULL CHECK (failures > 0),
  last_failed_at  timestamptz NOT NULL DEFAULT now(),
  blocked_until   timestamptz CHECK (blocked_until <= last_failed_at + interval '15 minutes')
);
ALTER TABLE lt.webauthn_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.webauthn_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY challenge_create ON lt.webauthn_challenges FOR INSERT TO lt_auth WITH CHECK (true);
CREATE POLICY challenge_read ON lt.webauthn_challenges FOR SELECT TO lt_auth
  USING (challenge_hash = nullif(current_setting('lt.challenge_hash', true), '') OR expires_at < now());
CREATE POLICY challenge_consume ON lt.webauthn_challenges FOR DELETE TO lt_auth
  USING (challenge_hash = nullif(current_setting('lt.challenge_hash', true), '') OR expires_at < now());
REVOKE ALL ON lt.webauthn_challenges FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON lt.webauthn_challenges TO lt_auth;

ALTER TABLE lt.passkey_throttle ENABLE ROW LEVEL SECURITY;
ALTER TABLE lt.passkey_throttle FORCE ROW LEVEL SECURITY;
CREATE POLICY throttle_own ON lt.passkey_throttle TO lt_auth
  USING (bucket = nullif(current_setting('lt.throttle_bucket', true), ''))
  WITH CHECK (bucket = nullif(current_setting('lt.throttle_bucket', true), ''));
CREATE POLICY throttle_stale_read ON lt.passkey_throttle FOR SELECT TO lt_auth USING (last_failed_at < now() - interval '1 day');
CREATE POLICY throttle_stale_purge ON lt.passkey_throttle FOR DELETE TO lt_auth USING (last_failed_at < now() - interval '1 day');
REVOKE ALL ON lt.passkey_throttle FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON lt.passkey_throttle TO lt_auth;
