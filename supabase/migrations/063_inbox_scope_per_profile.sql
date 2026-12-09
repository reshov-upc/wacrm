-- ============================================================
-- 063_inbox_scope_per_profile.sql — inbox scope per schema, not per login
--
-- 062 read the scope from the JWT (auth.users app_metadata). auth.users is
-- shared by every tenant schema, so one person could only have one scope
-- across all accounts. The scope now lives on the profile, which exists
-- once per schema, and is_scoped_agent() reads it from there.
--
-- Additive: the default is 'all', so users without a value are unchanged.
-- ============================================================

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS inbox_scope TEXT NOT NULL DEFAULT 'all'
  CHECK (inbox_scope IN ('all', 'assigned'));

-- Keep today's scoped agents scoped. The reference is quoted so the tenant
-- installer (scripts/tenant-sql.mjs) does not blank it out: this backfill
-- has to run in tenant schemas too.
UPDATE profiles
   SET inbox_scope = 'assigned'
 WHERE user_id IN (
   SELECT id FROM "auth"."users" WHERE raw_app_meta_data ->> 'inbox_scope' = 'assigned'
 );

-- SECURITY DEFINER: the policies that call this run for the agent, and the
-- agent must not need to read profiles to be limited by it.
CREATE OR REPLACE FUNCTION public.is_scoped_agent()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((SELECT p.inbox_scope = 'assigned' FROM profiles p WHERE p.user_id = auth.uid()), FALSE)
$$;

ALTER FUNCTION public.is_scoped_agent() OWNER TO postgres;
