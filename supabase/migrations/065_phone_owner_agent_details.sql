-- ============================================================
-- 065: agent name and phone on each owned chat
--
-- The admin inbox's agent picker shows "Name · phone". The gateway already
-- knows both, so it now sends them with every owner (/api/embed/owners).
-- Nullable and additive: older pushes without them leave both NULL and the
-- picker falls back to the profile name or the email.
-- ============================================================

ALTER TABLE phone_owner
  ADD COLUMN IF NOT EXISTS agent_name  TEXT,
  ADD COLUMN IF NOT EXISTS agent_phone TEXT;
