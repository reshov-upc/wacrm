-- ============================================================
-- Database test for migration 062 (embedded-inbox agent scope).
--
-- Run against a throwaway database with every migration applied:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/embed_agents.sql
-- Never run it against production. Everything happens inside one
-- transaction that is rolled back, and a failed check aborts with
-- "FAILED: <label>".
--
-- Needs a Supabase-like database (auth.users, auth.jwt(), the
-- anon / authenticated / service_role roles).
-- ============================================================
\set ON_ERROR_STOP on
\set QUIET on
BEGIN;

CREATE FUNCTION pg_temp.check(label TEXT, ok BOOLEAN) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF NOT COALESCE(ok, FALSE) THEN RAISE EXCEPTION 'FAILED: %', label; END IF;
  RAISE NOTICE 'ok: %', label;
END $$;

-- ---- fixtures (as postgres: RLS bypassed) ----------------------
-- handle_new_user gives each user a personal account.
INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-0000-0000-0000000000a0', 'owner@x.com'),
  ('00000000-0000-0000-0000-0000000000a1', 'a@x.com'),
  ('00000000-0000-0000-0000-0000000000a2', 'b@x.com'),
  ('00000000-0000-0000-0000-0000000000a3', 'manager@x.com'),
  ('00000000-0000-0000-0000-0000000000a4', 'outsider@x.com'),
  ('00000000-0000-0000-0000-0000000000a5', 'legacy@x.com');

SELECT account_id AS acct FROM profiles WHERE user_id = '00000000-0000-0000-0000-0000000000a0' \gset

-- 063: the scope lives on the profile (per schema), not in the JWT
UPDATE profiles SET inbox_scope = 'assigned' WHERE email IN ('a@x.com', 'b@x.com', 'outsider@x.com');

-- embed_join_account moves fresh users into the shared account ...
SELECT embed_join_account(id, :'acct') FROM auth.users WHERE email IN ('a@x.com', 'b@x.com', 'manager@x.com', 'legacy@x.com');
SELECT pg_temp.check('joined users land in the shared account as agent',
  (SELECT count(*) = 4 FROM profiles WHERE account_id = :'acct' AND account_role = 'agent'));
SELECT pg_temp.check('their empty personal accounts are gone',
  (SELECT count(*) = 1 FROM accounts WHERE id <> :'acct'));  -- only the outsider's own account is left

-- ... and refuses anyone who already has data of their own.
INSERT INTO contacts (user_id, phone, account_id)
  SELECT user_id, '919111111111', account_id FROM profiles WHERE email = 'outsider@x.com';
DO $$
BEGIN
  PERFORM embed_join_account('00000000-0000-0000-0000-0000000000a4', (SELECT account_id FROM profiles WHERE email = 'owner@x.com'));
  RAISE EXCEPTION 'FAILED: join of a user with data must be refused';
EXCEPTION WHEN SQLSTATE '23505' THEN RAISE NOTICE 'ok: join of a user with data is refused';
END $$;

-- three client phones: p1 owned by A, p2 owned by B, p3 unowned, p4 stored with a "+" and spaces, owned by A
INSERT INTO contacts (user_id, phone, account_id) VALUES
  ('00000000-0000-0000-0000-0000000000a0', '919000000001', :'acct'),
  ('00000000-0000-0000-0000-0000000000a0', '919000000002', :'acct'),
  ('00000000-0000-0000-0000-0000000000a0', '919000000003', :'acct'),
  ('00000000-0000-0000-0000-0000000000a0', '+91 90000 00004', :'acct');
INSERT INTO conversations (user_id, contact_id, account_id)
  SELECT user_id, id, account_id FROM contacts WHERE account_id = :'acct';
INSERT INTO messages (conversation_id, sender_type)
  SELECT id, 'customer' FROM conversations WHERE account_id = :'acct'
  UNION ALL SELECT id, 'customer' FROM conversations WHERE account_id = :'acct';
INSERT INTO tags (user_id, name, account_id) VALUES ('00000000-0000-0000-0000-0000000000a0', 'vip', :'acct');
INSERT INTO contact_tags (contact_id, tag_id)
  SELECT c.id, t.id FROM contacts c, tags t WHERE c.account_id = :'acct';
-- rows in tables that must stay closed to scoped agents
INSERT INTO pipelines (user_id, name, account_id) VALUES ('00000000-0000-0000-0000-0000000000a0', 'sales', :'acct');
INSERT INTO whatsapp_config (user_id, phone_number_id, waba_id, access_token, account_id)
  VALUES ('00000000-0000-0000-0000-0000000000a0', 'pn1', 'waba1', 'encrypted', :'acct');
INSERT INTO phone_owner (account_id, phone, agent_email) VALUES
  (:'acct', '919000000001', 'a@x.com'),
  (:'acct', '919000000002', 'b@x.com'),
  (:'acct', '919000000004', 'a@x.com');

SELECT id AS conv_b FROM conversations WHERE contact_id = (SELECT id FROM contacts WHERE phone = '919000000002') \gset
SELECT id AS conv_a FROM conversations WHERE contact_id = (SELECT id FROM contacts WHERE phone = '919000000001') \gset

-- ---- agent A (scoped) -------------------------------------------
SELECT set_config('test.conv_b', :'conv_b', true);
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a1","email":"A@X.com","role":"authenticated","app_metadata":{"inbox_scope":"assigned"}}', true);

SELECT count(*) AS n FROM conversations \gset a_conv_
SELECT count(*) AS n FROM contacts \gset a_contacts_
SELECT count(*) AS n FROM messages \gset a_msgs_
SELECT count(*) AS n FROM contact_tags \gset a_tags_
SELECT count(*) AS n FROM phone_owner \gset a_owner_
SELECT count(*) AS n FROM conversations WHERE id = :'conv_b' \gset a_b_
SELECT count(*) AS n FROM pipelines \gset a_pipes_
SELECT count(*) AS n FROM tags \gset a_tagdefs_
SELECT count(*) AS n FROM whatsapp_config \gset a_cfg_
WITH u AS (UPDATE conversations SET status = 'closed' WHERE id = :'conv_b' RETURNING 1) SELECT count(*) AS n FROM u \gset a_updb_
WITH u AS (UPDATE conversations SET status = 'closed' WHERE id = :'conv_a' RETURNING 1) SELECT count(*) AS n FROM u \gset a_upda_

DO $$
BEGIN
  INSERT INTO messages (conversation_id, sender_type) VALUES (current_setting('test.conv_b')::uuid, 'agent');
  RAISE EXCEPTION 'FAILED: A must not post into B''s chat';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: A cannot post into B''s chat';
END $$;

-- every table outside the allow-list returns nothing to a scoped agent
CREATE TEMP TABLE leaks(t TEXT);
GRANT ALL ON leaks TO authenticated;
DO $$
DECLARE t TEXT; n BIGINT;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
           WHERE ns.nspname = 'public' AND c.relkind = 'r'
             AND c.relname <> ALL (ARRAY['conversations','contacts','contact_tags','messages','message_reactions',
               'tags','message_templates','quick_replies','profiles','accounts','notifications','member_presence','phone_owner','whatsapp_config'])
  LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
      IF n > 0 THEN INSERT INTO pg_temp.leaks VALUES (t); END IF;
    EXCEPTION WHEN insufficient_privilege THEN NULL;  -- service-only table: closed anyway
    END;
  END LOOP;
END $$;
SELECT count(*) AS n FROM pg_temp.leaks \gset a_leaks_

RESET ROLE;

SELECT pg_temp.check('A sees own + unowned conversations (3, not B''s)', :a_conv_n = 3);
SELECT pg_temp.check('A sees matching contacts (3), "+" phone format matched', :a_contacts_n = 3);
SELECT pg_temp.check('A sees only messages of those chats (6)', :a_msgs_n = 6);
SELECT pg_temp.check('A sees tags only of visible contacts (3)', :a_tags_n = 3);
SELECT pg_temp.check('A reads only own owner rows (2), email case ignored', :a_owner_n = 2);
SELECT pg_temp.check('A cannot see B''s chat by id', :a_b_n = 0);
SELECT pg_temp.check('A cannot update B''s chat', :a_updb_n = 0);
SELECT pg_temp.check('A can update own chat', :a_upda_n = 1);
SELECT pg_temp.check('pipelines closed to scoped agent', :a_pipes_n = 0);
SELECT pg_temp.check('tag definitions still readable', :a_tagdefs_n = 1);
SELECT pg_temp.check('whatsapp_config readable (the send route reads it with the agent session)', :a_cfg_n = 1);
SELECT pg_temp.check('no closed table leaks rows to scoped agent (see pg_temp.leaks)', :a_leaks_n = 0);
SELECT pg_temp.check('the closed-table check is meaningful: a closed table holds rows',
  (SELECT count(*) > 0 FROM pipelines));

-- ---- ownership changes take effect immediately --------------
INSERT INTO phone_owner (account_id, phone, agent_email) VALUES (:'acct', '919000000003', 'b@x.com');
DELETE FROM phone_owner WHERE phone = '919000000001';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a1","email":"a@x.com","role":"authenticated","app_metadata":{"inbox_scope":"assigned"}}', true);
SELECT count(*) AS n FROM conversations \gset a2_conv_
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a2","email":"b@x.com","role":"authenticated","app_metadata":{"inbox_scope":"assigned"}}', true);
SELECT count(*) AS n FROM conversations \gset b_conv_
SELECT count(*) AS n FROM conversations WHERE id = :'conv_a' \gset b_a_
-- manager and an agent without the claim are not limited
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a3","email":"manager@x.com","role":"authenticated","app_metadata":{"inbox_scope":"assigned"}}', true);
SELECT count(*) AS n FROM conversations \gset m_conv_
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a5","email":"legacy@x.com","role":"authenticated","app_metadata":{}}', true);
SELECT count(*) AS n FROM conversations \gset l_conv_
SELECT count(*) AS n FROM pipelines \gset l_pipes_
-- a user of another account
SELECT set_config('request.jwt.claims',
  '{"sub":"00000000-0000-0000-0000-0000000000a4","email":"outsider@x.com","role":"authenticated","app_metadata":{"inbox_scope":"assigned"}}', true);
SELECT count(*) AS n FROM conversations \gset o_conv_
RESET ROLE;

SELECT pg_temp.check('after p3 -> B and p1 unowned: A sees p4 + p1 only (2)', :a2_conv_n = 2);
SELECT pg_temp.check('B sees p2 + p3 + unowned p1 (3)', :b_conv_n = 3);
SELECT pg_temp.check('B now sees p1 (unowned)', :b_a_n = 1);
SELECT pg_temp.check('manager (profile scope all) sees everything (4), whatever the JWT claims', :m_conv_n = 4);
SELECT pg_temp.check('user without the claim is unchanged: sees everything (4)', :l_conv_n = 4);
SELECT pg_temp.check('user without the claim still reads pipelines', :l_pipes_n = 1);
SELECT pg_temp.check('a scoped user of another account sees none of this account', :o_conv_n = 0);

ROLLBACK;
\echo ALL EMBED AGENT CHECKS PASSED
