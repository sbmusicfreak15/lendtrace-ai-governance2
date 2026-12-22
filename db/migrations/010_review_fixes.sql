-- LendTrace schema, migration 010: fixes from the independent security review.
-- Depends only on 001 and 002. Applied by scripts/migrate.mjs as the database owner.

-- ---------------------------------------------------------------- 1. SECURITY DEFINER functions and pg_temp
-- "SET search_path = pg_catalog" alone still lets PostgreSQL search the caller's temporary schema FIRST for type and
-- table names. A runtime role could create a temporary domain called "text" whose CHECK runs its own function, call a
-- SECURITY DEFINER function, and have that code run as the owner. Naming pg_temp last closes this, and runtime roles
-- have no need for temporary objects at all.
--
-- lt.harden_functions() is owner-only and safe to repeat. The migration runner calls it after every run, so functions
-- added by any other migration, in any order, get the same treatment.
CREATE OR REPLACE FUNCTION lt.harden_functions() RETURNS int
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE f record; path text; n int := 0;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig
           FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
           WHERE s.nspname = 'lt' AND p.prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f.sig);
    SELECT substr(cfg, 13) INTO path FROM unnest(f.proconfig) AS cfg WHERE cfg LIKE 'search\_path=%';
    IF path IS NULL AND NOT f.prosecdef THEN CONTINUE; END IF;
    IF path IS NULL OR path !~ '(^|, )pg_temp$' THEN
      -- path comes from the catalog, already quoted as an identifier list.
      EXECUTE format('ALTER FUNCTION %s SET search_path = %s, pg_temp', f.sig, coalesce(path, 'pg_catalog, lt'));
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

DO $$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $$;

-- ---------------------------------------------------------------- 2. default function privileges
-- 001 revoked PUBLIC's EXECUTE with ALTER DEFAULT PRIVILEGES ... IN SCHEMA lt. PostgreSQL ignores that: per-schema
-- defaults can only add to the global default, which grants EXECUTE to PUBLIC. Every function created after 001 was
-- therefore callable by every runtime role. The global form (for this owner role) is the one that works.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

SELECT lt.harden_functions();

-- ---------------------------------------------------------------- 3. rate-limit windows longer than an hour
-- 001 deleted every counter whose window STARTED more than an hour ago, so a window longer than an hour (a daily cap,
-- a long lockout) was reset at random while still open. Each counter now records when it may be deleted.
ALTER TABLE lt.rate_limits ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour';
CREATE OR REPLACE FUNCTION lt.rate_limit_hit(p_bucket text, p_limit int, p_window_seconds int) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_start timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
        v_hits int;
BEGIN
  INSERT INTO lt.rate_limits (bucket, window_start, hits, expires_at)
  VALUES (p_bucket, v_start, 1, v_start + make_interval(secs => p_window_seconds) + interval '1 minute')
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = lt.rate_limits.hits + 1
  RETURNING hits INTO v_hits;
  IF random() < 0.01 THEN
    DELETE FROM lt.rate_limits WHERE expires_at < now();
  END IF;
  RETURN v_hits <= p_limit;
END $$;

-- ---------------------------------------------------------------- 4. ledger timestamps the hash can represent
-- lt.event_hash formats occurred_at as YYYY-MM-DD..., which is the same text for +infinity and -infinity and for a
-- year AD and BC, so those values could be swapped without breaking the chain. New events must have a normal date.
ALTER TABLE lt.ledger_events DROP CONSTRAINT IF EXISTS ledger_occurred_at_range;
ALTER TABLE lt.ledger_events ADD CONSTRAINT ledger_occurred_at_range
  CHECK (occurred_at >= '1900-01-01 00:00:00+00' AND occurred_at < '2200-01-01 00:00:00+00') NOT VALID;
