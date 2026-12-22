-- LendTrace schema, migration 017: an access review is checked against who has access when it is completed, and alerts
-- caused only by demo visitors stay in the demo. Depends on 001, 006, 008 and 009.
--
-- A review is a list made on one day and completed on another. In between, people get another role, sign in for the
-- first time, add a passkey, or lose access. 008 did not look again, so a completed review could certify a role the
-- person no longer had. Now the list is compared with the present: every difference becomes a new entry that needs its
-- own decision, the entry it replaces stays on record, and completion is refused while any difference is left.

-- ---------------------------------------------------------------- who has access now
/* Everyone of the current tenant who can get in, or could before their access was removed. One definition, used for
   the page, for the list a review starts with and for the comparison. Someone invited who has not signed in yet has a
   way in; someone with neither a sign-in, a passkey nor an open invitation has none and is not listed. */
CREATE FUNCTION lt.access_people()
RETURNS TABLE (user_id text, user_name text, role text, first_seen_at timestamptz, last_signin_at timestamptz, passkeys jsonb, removed boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH holders AS (
    SELECT u.user_id, u.user_name, u.role,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('label', k.label, 'synced', k.device_type = 'multiDevice', 'createdAt', k.created_at, 'lastUsedAt', k.last_used_at) ORDER BY k.created_at, k.id), '[]')
         FROM lt.passkey_credentials k WHERE k.tenant_id = u.tenant_id AND k.user_id = u.user_id AND k.removed_at IS NULL) AS keys,
      (SELECT jsonb_build_object('kind', i.kind, 'createdAt', i.created_at, 'expiresAt', i.expires_at, 'waiting', i.needs_confirmation AND i.confirmed_at IS NULL)
         FROM lt.passkey_invitations i WHERE i.tenant_id = u.tenant_id AND i.user_id = u.user_id AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > now()) AS invitation
    FROM lt.passkey_users u WHERE u.tenant_id = lt.current_tenant())
  SELECT coalesce(h.user_id, p.user_id), coalesce(p.user_name, h.user_name), coalesce(h.role, p.role), p.first_seen_at, p.last_signin_at,
    CASE WHEN h.user_id IS NOT NULL THEN jsonb_build_object('passkeys', h.keys, 'invitation', h.invitation) END,
    lt.access_removed(coalesce(h.user_id, p.user_id), false, NULL)
  FROM (SELECT * FROM lt.signin_people s WHERE s.tenant_id = lt.current_tenant()) p FULL JOIN holders h ON h.user_id = p.user_id
  WHERE p.user_id IS NOT NULL OR h.keys <> '[]' OR h.invitation IS NOT NULL
$$;

/* What matters about passkeys and an invitation when two lists are compared: which ones, and whether an invitation
   still waits for its second person. When a passkey was last used is not a change of access. */
CREATE FUNCTION lt.passkeys_compared(p jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN p IS NOT NULL THEN jsonb_build_object(
    'passkeys', (SELECT jsonb_agg(jsonb_build_array(extract(epoch FROM (k ->> 'createdAt')::timestamptz), k ->> 'label') ORDER BY (k ->> 'createdAt')::timestamptz, k ->> 'label') FROM jsonb_array_elements(p -> 'passkeys') k),
    'invitation', CASE WHEN jsonb_typeof(p -> 'invitation') = 'object' THEN jsonb_build_array(p #> '{invitation,kind}', extract(epoch FROM (p #>> '{invitation,createdAt}')::timestamptz), p #> '{invitation,waiting}') END) END
$$;

-- ---------------------------------------------------------------- entries that replace earlier ones
ALTER TABLE lt.access_review_entries DROP CONSTRAINT access_review_entries_review_id_user_id_key;
ALTER TABLE lt.access_review_entries ADD COLUMN revision int NOT NULL DEFAULT 1 CHECK (revision > 0);
-- Why the entry was added after the review started. NULL: it was there from the start.
ALTER TABLE lt.access_review_entries ADD COLUMN change text
  CHECK (change IN ('new_person', 'role_changed', 'passkeys_changed', 'access_restored', 'access_ended'));
ALTER TABLE lt.access_review_entries ADD CONSTRAINT access_review_entries_revision UNIQUE (review_id, user_id, revision);
ALTER TABLE lt.access_review_entries ADD COLUMN added_at timestamptz;   -- NULL: made before this migration
ALTER TABLE lt.access_review_entries ALTER COLUMN added_at SET DEFAULT now();
ALTER TABLE lt.access_review_entries ADD CONSTRAINT replaced_for_a_reason CHECK (revision = 1 OR change IS NOT NULL);
-- Set by the guard below. False for reviews completed before this migration: nothing compared them.
ALTER TABLE lt.access_review_completions ADD COLUMN compared boolean NOT NULL DEFAULT false;

/* Differences between a review and the present, one row per person, as the entry that would settle it.
   'access_ended' needs no decision: the person can no longer get in, and removing them has its own record. */
CREATE FUNCTION lt.access_review_drift(p_review uuid)
RETURNS TABLE (user_id text, user_name text, role text, first_seen_at timestamptz, last_signin_at timestamptz, passkeys jsonb, revision int, change text, was_role text)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  WITH r AS (SELECT * FROM lt.access_reviews x WHERE x.id = p_review AND x.tenant_id = lt.current_tenant()),
  listed AS (
    SELECT DISTINCT ON (e.user_id) e.*, e.change IS DISTINCT FROM 'access_ended' AND d.decision IS DISTINCT FROM 'removed' AS in_use
    FROM lt.access_review_entries e JOIN r ON r.id = e.review_id LEFT JOIN lt.access_review_decisions d ON d.entry_id = e.id
    ORDER BY e.user_id, e.revision DESC),
  present AS (
    SELECT p.user_id, p.user_name, p.role, p.first_seen_at, p.last_signin_at, p.passkeys FROM r, lt.access_people() p WHERE NOT r.is_demo AND NOT p.removed
    UNION ALL -- the demo's staff list is fixed; only removing and restoring can change it
    SELECT l.user_id, l.user_name, l.role, l.first_seen_at, l.last_signin_at, l.passkeys FROM r, listed l WHERE r.is_demo AND NOT lt.access_removed(l.user_id, true, r.family_id)),
  compared AS (
    SELECT coalesce(p.user_id, l.user_id) AS uid, coalesce(p.user_name, l.user_name) AS uname, coalesce(p.role, l.role) AS urole, coalesce(p.first_seen_at, l.first_seen_at) AS f, coalesce(p.last_signin_at, l.last_signin_at) AS s,
      CASE WHEN p.user_id IS NOT NULL THEN p.passkeys ELSE l.passkeys END AS k, coalesce(l.revision, 0) + 1 AS rev, l.role AS was,
      CASE WHEN l.user_id IS NULL THEN 'new_person'
           WHEN p.user_id IS NULL THEN CASE WHEN l.in_use THEN 'access_ended' END
           WHEN NOT l.in_use THEN 'access_restored'
           WHEN p.role <> l.role THEN 'role_changed'
           WHEN lt.passkeys_compared(p.passkeys) IS DISTINCT FROM lt.passkeys_compared(l.passkeys) THEN 'passkeys_changed' END AS why
    FROM listed l FULL JOIN present p ON p.user_id = l.user_id)
  SELECT uid, uname, urole, f, s, k, rev, why, was FROM compared WHERE why IS NOT NULL ORDER BY urole, uname, uid
$$;

/* Anything that can change the list above holds this lock (shared) until it commits; completing a review takes it
   exclusively before comparing. So a sign-in with a new role is either seen by the comparison or happens after it. */
CREATE FUNCTION lt.note_access_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('lt.access:' || NEW.tenant_id, 0));
  RETURN NEW;
END $$;
CREATE TRIGGER signin_people_noted BEFORE INSERT OR UPDATE ON lt.signin_people FOR EACH ROW EXECUTE FUNCTION lt.note_access_change();
CREATE TRIGGER access_changes_noted BEFORE INSERT ON lt.access_changes FOR EACH ROW EXECUTE FUNCTION lt.note_access_change();
CREATE TRIGGER passkey_users_noted BEFORE INSERT OR UPDATE ON lt.passkey_users FOR EACH ROW EXECUTE FUNCTION lt.note_access_change();
CREATE TRIGGER passkey_credentials_noted BEFORE INSERT OR UPDATE OF removed_at ON lt.passkey_credentials FOR EACH ROW EXECUTE FUNCTION lt.note_access_change();
CREATE TRIGGER passkey_invitations_noted BEFORE INSERT OR UPDATE ON lt.passkey_invitations FOR EACH ROW EXECUTE FUNCTION lt.note_access_change();

-- 008's rules, plus: decisions go to a person's latest entry only, and only while it still describes them; completion
-- needs a decision on every latest entry and no difference from the present.
CREATE OR REPLACE FUNCTION lt.guard_access_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE e lt.access_review_entries%ROWTYPE; n int;
BEGIN
  IF TG_TABLE_NAME = 'access_reviews' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('lt.review:' || NEW.tenant_id || coalesce(NEW.family_id::text, ''), 0));
    IF EXISTS (SELECT 1 FROM lt.access_reviews r WHERE r.tenant_id = NEW.tenant_id AND r.family_id IS NOT DISTINCT FROM NEW.family_id
               AND NOT EXISTS (SELECT 1 FROM lt.access_review_completions c WHERE c.review_id = r.id)) THEN
      RAISE EXCEPTION 'lt: a review is already open' USING ERRCODE = 'LT002';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('lt.review:' || NEW.review_id::text, 0));
  IF EXISTS (SELECT 1 FROM lt.access_review_completions c WHERE c.review_id = NEW.review_id) THEN
    RAISE EXCEPTION 'lt: the review is complete' USING ERRCODE = 'LT003';
  END IF;
  IF TG_TABLE_NAME = 'access_review_entries' THEN
    SELECT coalesce(max(x.revision), 0) INTO n FROM lt.access_review_entries x WHERE x.review_id = NEW.review_id AND x.user_id = NEW.user_id;
    IF NEW.revision <> n + 1 THEN RAISE EXCEPTION 'lt: an entry follows the latest one for this person' USING ERRCODE = 'LT008'; END IF;
  ELSIF TG_TABLE_NAME = 'access_review_decisions' THEN
    SELECT * INTO e FROM lt.access_review_entries x WHERE x.id = NEW.entry_id AND x.review_id = NEW.review_id AND x.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'lt: no such entry in this review' USING ERRCODE = 'LT004'; END IF;
    IF e.user_id = NEW.by_id THEN RAISE EXCEPTION 'lt: nobody reviews their own access' USING ERRCODE = 'LT005'; END IF;
    IF e.change = 'access_ended' OR EXISTS (SELECT 1 FROM lt.access_review_entries x WHERE x.review_id = NEW.review_id AND x.user_id = e.user_id AND x.revision > e.revision) THEN
      RAISE EXCEPTION 'lt: this entry takes no decision' USING ERRCODE = 'LT008';
    END IF;
    -- A second decision on the same entry is left to the primary key, which names the reason better.
    IF NOT EXISTS (SELECT 1 FROM lt.access_review_decisions d WHERE d.entry_id = e.id)
       AND EXISTS (SELECT 1 FROM lt.access_review_drift(NEW.review_id) x WHERE x.user_id = e.user_id) THEN
      RAISE EXCEPTION 'lt: this person''s access changed since the entry was made' USING ERRCODE = 'LT007';
    END IF;
  ELSIF TG_TABLE_NAME = 'access_review_completions' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('lt.access:' || NEW.tenant_id, 0));
    IF EXISTS (SELECT 1 FROM lt.access_review_drift(NEW.review_id)) THEN
      RAISE EXCEPTION 'lt: access changed since the review was made' USING ERRCODE = 'LT007';
    END IF;
    IF EXISTS (SELECT 1 FROM lt.access_review_entries x WHERE x.review_id = NEW.review_id AND x.change IS DISTINCT FROM 'access_ended'
               AND NOT EXISTS (SELECT 1 FROM lt.access_review_entries y WHERE y.review_id = x.review_id AND y.user_id = x.user_id AND y.revision > x.revision)
               AND NOT EXISTS (SELECT 1 FROM lt.access_review_decisions d WHERE d.entry_id = x.id)) THEN
      RAISE EXCEPTION 'lt: every entry needs a decision first' USING ERRCODE = 'LT006';
    END IF;
    NEW.compared := true;
  END IF;
  RETURN NEW;
END $$;

REVOKE EXECUTE ON FUNCTION lt.access_people(), lt.passkeys_compared(jsonb), lt.access_review_drift(uuid), lt.note_access_change(), lt.guard_access_review() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.access_people(), lt.passkeys_compared(jsonb), lt.access_review_drift(uuid) TO lt_auth;

-- ---------------------------------------------------------------- alerts caused only by demo visitors
-- Shown in the demo, never sent to the webhook, and not shown or exported to an institution's own people.
ALTER TABLE lt.ops_alerts ADD COLUMN demo boolean NOT NULL DEFAULT false;       -- fixed when raised: lt_ops cannot update it
ALTER TABLE lt.ops_alerts ADD CONSTRAINT demo_alerts_are_not_sent CHECK (NOT demo OR (notify_count = 0 AND recovery_notified_at IS NULL));
ALTER TABLE lt.ops_alert_events ADD COLUMN demo boolean NOT NULL DEFAULT false;
-- The history trigger (006) copies columns by name, so this one fills in the new column.
CREATE FUNCTION lt.mark_demo_alert_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  NEW.demo := coalesce((SELECT a.demo FROM lt.ops_alerts a WHERE a.id = NEW.alert_id), false);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION lt.mark_demo_alert_event() FROM PUBLIC;
CREATE TRIGGER ops_alert_events_demo BEFORE INSERT ON lt.ops_alert_events FOR EACH ROW EXECUTE FUNCTION lt.mark_demo_alert_event();

-- Refused demo sign-ins are counted apart, so they can neither open nor feed the alert about real ones.
ALTER TABLE lt.signin_failure_counts ADD COLUMN demo_failures int NOT NULL DEFAULT 0 CHECK (demo_failures >= 0);
ALTER TABLE lt.signin_failure_counts DROP CONSTRAINT signin_failure_counts_failures_check;
ALTER TABLE lt.signin_failure_counts ADD CONSTRAINT signin_failure_counts_failures_check CHECK (failures >= 0);

-- Open dead letters of the current tenant by origin: notifications built by the demo's own sender, and everything else.
CREATE FUNCTION lt.ops_open_dead_letters_by_origin() RETURNS TABLE (n int, demo_n int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*) FILTER (WHERE w.source IS DISTINCT FROM 'mock')::int, count(*) FILTER (WHERE w.source = 'mock')::int
  FROM lt.dead_letters d JOIN lt.connector_jobs j ON j.id = d.job_id
    LEFT JOIN lt.webhook_receipts w ON w.tenant_id = d.tenant_id AND w.event_id = j.receipt_event_id
  WHERE d.tenant_id = lt.require_tenant() AND NOT EXISTS (SELECT 1 FROM lt.ops_dead_letter_reviews r WHERE r.dead_letter_id = d.id)
$$;
REVOKE EXECUTE ON FUNCTION lt.ops_open_dead_letters_by_origin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lt.ops_open_dead_letters_by_origin() TO lt_ops;
