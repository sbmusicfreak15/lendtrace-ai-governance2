-- LendTrace schema, migration 018: second approvals.
-- Applied by scripts/migrate.mjs as the database owner. Depends on 001, 002 and 004 (user actions).
--
-- A decision that names a second approver is stored as a proposal (a 'decision.review' action with secondApprover in its
-- payload). It ends with one 'proposal.confirm', 'proposal.decline' or 'proposal.withdraw' action. The application applies
-- the business rules (src/data/store.ts). This trigger is the backstop for the ones that must hold even if that code is
-- wrong: two different people, the one who was named, in time, once, and a truthful note of where both steps came from.

-- The same number as APPROVAL_HOURS in src/data/approvals.ts.
CREATE OR REPLACE FUNCTION lt.second_approval_window() RETURNS interval
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT interval '48 hours' $$;

CREATE OR REPLACE FUNCTION lt.check_second_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE p lt.actions%ROWTYPE; v_origin text;
BEGIN
  IF NEW.type = 'decision.review' THEN
    IF NEW.payload->>'secondApprover' = NEW.actor_user THEN
      RAISE EXCEPTION 'lt: nobody can be their own second approver' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  SELECT a.* INTO p FROM lt.actions a WHERE a.tenant_id = NEW.tenant_id AND a.epoch = NEW.epoch AND a.type = 'decision.review'
    AND a.action_id = regexp_replace(NEW.payload->>'id', '^PRP-', 'JA-') AND a.payload->>'secondApprover' IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lt: no such proposal' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM lt.actions a WHERE a.tenant_id = NEW.tenant_id AND a.epoch = NEW.epoch
      AND a.type IN ('proposal.confirm', 'proposal.decline', 'proposal.withdraw') AND a.payload->>'id' = NEW.payload->>'id') THEN
    RAISE EXCEPTION 'lt: this proposal was already answered' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.at > p.at + lt.second_approval_window() THEN
    RAISE EXCEPTION 'lt: this proposal has expired' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.is_demo <> p.is_demo THEN
    RAISE EXCEPTION 'lt: demo sessions and signed-in people cannot answer each other''s proposals' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.type = 'proposal.withdraw' THEN
    IF NEW.actor_user <> p.actor_user THEN
      RAISE EXCEPTION 'lt: only the proposer can withdraw' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.actor_user = p.actor_user OR NEW.actor_user <> p.payload->>'secondApprover' OR NEW.actor_role <> 'lending_manager' THEN
    RAISE EXCEPTION 'lt: only the named second approver can answer' USING ERRCODE = 'check_violation';
  END IF;
  v_origin := CASE WHEN NOT NEW.is_demo AND NEW.session_ref <> p.session_ref THEN 'signed_in'
                   WHEN NEW.is_demo AND NEW.session_ref = p.session_ref THEN 'demo_same_visit'
                   WHEN NEW.is_demo THEN 'demo_separate_visits' END;
  IF NEW.payload->>'origin' IS DISTINCT FROM v_origin OR v_origin IS NULL THEN
    RAISE EXCEPTION 'lt: the record must state where both steps came from' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION lt.second_approval_window(), lt.check_second_approval() FROM PUBLIC;

DROP TRIGGER IF EXISTS actions_second_approval ON lt.actions;
CREATE TRIGGER actions_second_approval BEFORE INSERT ON lt.actions FOR EACH ROW
  WHEN (NEW.type IN ('decision.review', 'proposal.confirm', 'proposal.decline', 'proposal.withdraw'))
  EXECUTE FUNCTION lt.check_second_approval();

-- Actions recorded before this migration treated a named second approver as enough to decide. Replayed under the new rules
-- they would become proposals, so a synthetic workspace that holds one starts a new run, as it does every night. Nothing is
-- deleted. Workspaces without synthetic data are left alone: a reset is not allowed there.
DO $$
DECLARE t text; had text := current_setting('lt.tenant_id', true);
BEGIN
  FOR t IN SELECT id FROM lt.tenants LOOP
    PERFORM set_config('lt.tenant_id', t, true);
    IF EXISTS (SELECT 1 FROM lt.ds_meta m WHERE m.tenant_id = t) AND EXISTS (SELECT 1 FROM lt.actions a, lt.workspace_head() h
        WHERE a.tenant_id = t AND a.epoch = h.epoch AND a.type = 'decision.review' AND a.payload->>'secondApprover' IS NOT NULL) THEN
      PERFORM lt.start_workspace_epoch('second approvals must now be confirmed', 'migration 018');
    END IF;
  END LOOP;
  PERFORM set_config('lt.tenant_id', coalesce(had, ''), true);
END $$;
