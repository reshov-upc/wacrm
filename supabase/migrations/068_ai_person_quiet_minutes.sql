-- ============================================================
-- 068_ai_person_quiet_minutes.sql — how long the AI bot stays out of a
-- chat after a person's last message there. Set in AI Agents → Setup.
--
-- Capped at 12 h: the bot then answers what was left open, which WhatsApp
-- allows only within 24 h of the customer's message.
-- ============================================================

ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS person_quiet_minutes INTEGER NOT NULL DEFAULT 120;

ALTER TABLE ai_configs
  DROP CONSTRAINT IF EXISTS ai_configs_person_quiet_minutes_check;

ALTER TABLE ai_configs
  ADD CONSTRAINT ai_configs_person_quiet_minutes_check
  CHECK (person_quiet_minutes BETWEEN 15 AND 720);
