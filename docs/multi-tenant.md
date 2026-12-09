# One wacrm, several tenants (one Postgres schema each)

A single wacrm process can serve several tenants (for example `nanny` and
`parents`). Each tenant has its own WhatsApp number and its own Postgres
**schema** holding a full copy of the wacrm tables, so their data never
shares a table. All schemas live in the same database; logins
(`auth.users`) and the `chat-media` storage bucket are shared.

## How a request finds its schema

| Entry point | How the tenant is chosen |
| --- | --- |
| Dashboard, `/api/*`, `/api/v1/*` | the request hostname (`Host` / `X-Forwarded-Host`) |
| Meta webhook (`/api/whatsapp/webhook`) | the `phone_number_id` (or WABA id) in the payload, looked up in each tenant's `whatsapp_config` |
| `/embed/start` | the hostname, plus the optional `tenant` claim in the token |
| Cron (`/api/automations/cron`, `/api/flows/cron`) | every tenant, one after the other |

An API key only exists in its own schema, so a Nanny key sent to the
parents host is rejected (401), and the other way round.

## Setup

1. Apply the migrations into each schema (never touches `public`):

   ```bash
   DATABASE_URL=postgres://… node scripts/tenant-migrate.mjs nanny_wacrm
   DATABASE_URL=postgres://… node scripts/tenant-migrate.mjs parents_wacrm
   ```

   On hosted Supabase also list the schemas under Settings → API → Exposed
   schemas.

2. Move existing single-tenant data into the Nanny schema (read-only on
   `public`; dry run unless `--apply`):

   ```bash
   DATABASE_URL=… node scripts/tenant-copy-from-public.mjs nanny_wacrm
   DATABASE_URL=… node scripts/tenant-copy-from-public.mjs nanny_wacrm --apply
   ```

3. Create the owner login for a new schema:

   ```bash
   node scripts/tenant-create-user.mjs parents_wacrm owner@example.com --name Parents
   ```

4. Set `TENANTS` (see `.env.local.example`) and point each hostname at the
   process. Locally `nanny.localhost` and `parents.localhost` resolve to
   127.0.0.1 in browsers.

5. In each tenant's Settings → WhatsApp enter that number's Phone Number ID,
   WABA ID and token. The Meta App, its secret and the webhook URL are
   shared; a number can be connected in only one tenant.

## Notes

- With `TENANTS` unset nothing changes: one implicit tenant on `public`.
- The signup trigger on `auth.users` still writes into `public` only. Create
  tenant users with `tenant-create-user.mjs`; once `public` is retired, drop
  that trigger.
- Code that uses the service-role client must run inside a tenant context
  (`withTenant` for route handlers, `runInTenant` for background work). With
  several tenants and no context it throws instead of guessing a schema.
