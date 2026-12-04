-- ============================================================
-- 062_embed_agents.sql — per-agent inbox scope for the embedded wacrm
--
-- Ops agents open wacrm inside the admin app. Each gets their own
-- wacrm user, flagged `inbox_scope = 'assigned'` in their JWT
-- app_metadata (server-set, a user cannot edit it). For such a user:
--
--   * a conversation / contact is visible only when nobody owns the
--     phone (no phone_owner row) or the owner is the caller's email;
--   * every table the embedded inbox does not need is closed.
--
-- Everything is additive. Users without the claim (all existing
-- users) are unaffected: is_scoped_agent() is false for them.
--
-- RESTRICTIVE policies are AND-ed with the existing permissive ones,
-- so the 017 membership policies stay untouched.
-- ============================================================

-- ---- who owns which client phone --------------------------------
-- Kept up to date by the gateway through POST /api/embed/owners.
-- `phone` is digits only with country code, the same form as
-- contacts.phone_normalized.
CREATE TABLE IF NOT EXISTS phone_owner (
  account_id  UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  phone       TEXT NOT NULL CHECK (phone ~ '^[0-9]{8,15}$'),
  agent_email TEXT NOT NULL CHECK (agent_email = lower(agent_email)),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, phone)
);

ALTER TABLE phone_owner ENABLE ROW LEVEL SECURITY;

-- An agent may read only their own rows (the inbox uses this to tell
-- "My chats" from "Unassigned"). No write policy: only service_role.
DROP POLICY IF EXISTS phone_owner_select_own ON phone_owner;
CREATE POLICY phone_owner_select_own ON phone_owner FOR SELECT
  USING (agent_email = lower(auth.jwt() ->> 'email'));

REVOKE INSERT, UPDATE, DELETE ON phone_owner FROM anon, authenticated;

-- ---- helpers ----------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_scoped_agent()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(auth.jwt() -> 'app_metadata' ->> 'inbox_scope', 'all') = 'assigned'
$$;

-- true when nobody owns the phone, or the caller (by JWT email) does.
-- SECURITY DEFINER because agents cannot read other agents' owner rows.
CREATE OR REPLACE FUNCTION public.can_see_phone(p_account UUID, p_phone TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT o.agent_email = lower(auth.jwt() ->> 'email')
       FROM phone_owner o
      WHERE o.account_id = p_account AND o.phone = p_phone),
    TRUE)
$$;

CREATE OR REPLACE FUNCTION public.can_see_contact(p_contact UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT can_see_phone(c.account_id, c.phone_normalized)
       FROM contacts c WHERE c.id = p_contact),
    FALSE)
$$;

ALTER FUNCTION public.is_scoped_agent() OWNER TO postgres;
ALTER FUNCTION public.can_see_phone(UUID, TEXT) OWNER TO postgres;
ALTER FUNCTION public.can_see_contact(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_scoped_agent() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.can_see_phone(UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.can_see_contact(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_scoped_agent() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_see_phone(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.can_see_contact(UUID) TO authenticated, service_role;

-- ---- the rules --------------------------------------------------
-- messages and message_reactions need no policy of their own: their
-- existing policies look the conversation up with EXISTS, and that
-- subquery runs under the caller's RLS, so this one applies to it.
DROP POLICY IF EXISTS scoped_conversations ON conversations;
CREATE POLICY scoped_conversations ON conversations AS RESTRICTIVE FOR ALL
  USING (NOT is_scoped_agent() OR can_see_contact(contact_id))
  WITH CHECK (NOT is_scoped_agent() OR can_see_contact(contact_id));

DROP POLICY IF EXISTS scoped_contacts ON contacts;
CREATE POLICY scoped_contacts ON contacts AS RESTRICTIVE FOR ALL
  USING (NOT is_scoped_agent() OR can_see_phone(account_id, phone_normalized))
  WITH CHECK (NOT is_scoped_agent() OR can_see_phone(account_id, phone_normalized));

DROP POLICY IF EXISTS scoped_contact_tags ON contact_tags;
CREATE POLICY scoped_contact_tags ON contact_tags AS RESTRICTIVE FOR ALL
  USING (NOT is_scoped_agent() OR can_see_contact(contact_id))
  WITH CHECK (NOT is_scoped_agent() OR can_see_contact(contact_id));

-- Close every other table to scoped agents, except the few the
-- embedded inbox reads. A table added later is NOT covered by this
-- loop: supabase/tests/embed_agents.sql fails until it is handled.
DO $$
DECLARE
  t TEXT;
  keep TEXT[] := ARRAY[
    'conversations', 'contacts', 'contact_tags', 'messages', 'message_reactions',
    'tags', 'message_templates', 'quick_replies', 'profiles', 'accounts',
    'notifications', 'member_presence', 'phone_owner',
    -- the send route reads it with the agent's own session; the Meta token in
    -- it is encrypted with a server-side key, same exposure every member has today
    'whatsapp_config'
  ];
BEGIN
  FOR t IN
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
      AND c.relname <> ALL (keep)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS scoped_agent_closed ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY scoped_agent_closed ON public.%I AS RESTRICTIVE FOR ALL USING (NOT is_scoped_agent()) WITH CHECK (NOT is_scoped_agent())',
      t);
  END LOOP;
END $$;

-- ---- moving a fresh embed user into the shared account ----------
-- handle_new_user gives every new auth user a personal account.
-- Mirrors redeem_invitation (047): only a user alone in their own,
-- still-empty personal account is moved; anything else is refused.
-- Called by the wacrm server (service_role) right after createUser.
CREATE OR REPLACE FUNCTION public.embed_join_account(p_user_id UUID, p_account_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old UUID;
BEGIN
  SELECT account_id INTO v_old FROM profiles WHERE user_id = p_user_id;
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'User has no profile' USING ERRCODE = '22023';
  END IF;
  IF v_old = p_account_id THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM accounts WHERE id = v_old AND owner_user_id = p_user_id) THEN
    RAISE EXCEPTION 'User is already in a shared account' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (SELECT 1 FROM profiles WHERE account_id = v_old AND user_id <> p_user_id)
     OR EXISTS (
       SELECT 1 FROM contacts WHERE account_id = v_old
       UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old
       UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old
       LIMIT 1) THEN
    RAISE EXCEPTION 'User account already has data' USING ERRCODE = '23505';
  END IF;

  UPDATE profiles SET account_id = p_account_id, account_role = 'agent'
   WHERE user_id = p_user_id;
  DELETE FROM accounts WHERE id = v_old;
END;
$$;

ALTER FUNCTION public.embed_join_account(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.embed_join_account(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.embed_join_account(UUID, UUID) TO service_role;
