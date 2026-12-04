// Browser-side tenant schema. The root layout renders
// <meta name="wacrm-schema" content="..."> from the request host, so
// the browser Supabase client and realtime subscriptions use the same
// schema the server picked. Falls back to `public` during SSR.
export function getBrowserSchema(): string {
  if (typeof document === 'undefined') return 'public'
  return (
    document
      .querySelector('meta[name="wacrm-schema"]')
      ?.getAttribute('content') || 'public'
  )
}
