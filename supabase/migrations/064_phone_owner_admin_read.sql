-- ============================================================
-- 064: let non-scoped members see who owns which chat
--
-- The embedded inbox shows an admin "Assigned" and "Unassigned" tabs plus a
-- per-agent filter, which needs every phone_owner row of the account.
-- Scoped agents (profiles.inbox_scope = 'assigned') still read only their own
-- rows (phone_owner_select_own, migration 062). Writes stay service_role only.
-- Additive: a new permissive SELECT policy, nothing is dropped.
-- ============================================================

DROP POLICY IF EXISTS phone_owner_select_unscoped ON phone_owner;
CREATE POLICY phone_owner_select_unscoped ON phone_owner FOR SELECT
  USING (NOT is_scoped_agent() AND is_account_member(account_id, 'agent'));
