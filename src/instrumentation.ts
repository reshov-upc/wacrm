/** Runs once when the server starts. */
export async function register() {
  // Production only: a developer's server shares the database with it, and
  // must not answer its customers.
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NODE_ENV !== 'production') return
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  const { restoreLateReplyChecks } = await import('@/lib/ai/late-reply')
  // Not awaited: the server shouldn't wait for this to start serving.
  void restoreLateReplyChecks().catch((err) => console.error('[ai late-reply] restore failed:', err))
}
