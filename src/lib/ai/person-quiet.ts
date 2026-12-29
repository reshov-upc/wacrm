/** How long the bot stays out of a chat after a person's last message there,
 *  until the account sets its own (`ai_configs.person_quiet_minutes`). */
export const DEFAULT_QUIET_MINUTES = 120

/** The choices in AI Agents → Setup. Migration 068 allows 15 to 720. */
export const QUIET_MINUTES_OPTIONS = [15, 30, 60, 120, 180, 300, 480, 720]

/** "30 minutes", "2 hours", in the app's language. */
export function formatQuietTime(minutes: number, locale: string): string {
  const inHours = minutes % 60 === 0
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: inHours ? 'hour' : 'minute',
    unitDisplay: 'long',
  }).format(inHours ? minutes / 60 : minutes)
}
