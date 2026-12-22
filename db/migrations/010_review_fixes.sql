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
