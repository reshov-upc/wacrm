# Two WhatsApp accounts in the admin app and gateway: plan

Status: **plan only, nothing coded yet.** Written 2026-12-04 against these branches:

| Repo | Branch | State |
|---|---|---|
| `wacrm` | `feat/embed-chat` | Tenant schemas `nanny_wacrm` and `parents_wacrm` work, 4 commits not pushed |
| `upc-gateway` | `feat/wacrm-chat-token` (PR #68) | v2 inbox and owner sync is written but uncommitted |
| `upc-admin-app` | `feat/wacrm-chat-panel` (PR #52) | v2 panel and inbox tab is written but uncommitted |

Everything below that says "today" was read from that code. Anything I could not confirm is marked **(assumption)** and repeated in section 10.

---

## 1. The idea in one minute

- wacrm has **two accounts**: `nanny` (Nanny WhatsApp number) and `parents` (Parents WhatsApp number). Each one is its own Postgres schema and its own **hostname**. The hostname is what picks the account.
- The **gateway** decides who may open which account. It keeps an allow list: for each person, which accounts they can use and how much they see in each (everything, or only their own chats).
- The gateway signs a short-lived link for **one account at a time**. The link points at that account's hostname, and the token says "this is for `nanny`" or "this is for `parents`".
- The **admin app** shows one WhatsApp sidebar item. If the person has both accounts, a switcher appears. Each account is a **separate iframe on a separate hostname**, so one account's chats can never show up inside the other's frame.

```
 Admin app (browser)                    Gateway                         wacrm (one process)
 -------------------                    -------                         -------------------
 login -> GET /accounts  ------------>  allow list (config, no DB)
          <---- [nanny, parents]

 open WhatsApp tab
   POST /embed-url {account:nanny}  -->  check allow list + profile    nanny.chat...  -> schema nanny_wacrm
   POST /embed-url {account:parents} ->  sign token(tenant=parents)    parents.chat... -> schema parents_wacrm
          <---- 2 signed URLs

 <iframe src=nanny.chat.../embed/start?token=..>  ------------------->  verify token, sign agent in, show inbox
 <iframe src=parents.chat.../embed/start?token=..> ------------------> (own cookie, own schema, own data)
```

---

## 2. Who sees what: the allow list

Today the gateway has one flat list, `wacrmConfig.allowedUserIds`, and two roles that see everything (`ADMIN`, `OPS_MANAGER`). It has no idea about accounts. The new shape keeps the same idea (a config value, no new table) and adds the account and the scope per person.

```jsonc
// wacrmConfig (SSM), gateway side. Account ids must equal the tenant ids in wacrm's TENANTS.
{
  "accounts": {
    "nanny":   { "baseUrl": "https://nanny.chat.<domain>",   "embedSharedSecret": "<secret A>" },
    "parents": { "baseUrl": "https://parents.chat.<domain>", "embedSharedSecret": "<secret B>" }
  },
  "allowedUsers": {                                   // everyone except admins (ops managers too), by gateway userId
    "42": { "nanny": "assigned", "parents": "assigned" },   // both, own chats only
    "57": { "parents": "assigned" },                         // parents only
    "63": { "nanny": "all" }                                // nanny only, every chat
  }
}
```

Rules, enforced **in the gateway** (the admin app only hides things, it never decides):

1. `ADMIN` (hard-coded, not configurable) gets every account with scope `all`.
2. Anyone else gets exactly the accounts listed under their id in `allowedUsers`, each with its own scope.
3. Not listed, or listed with no accounts: no WhatsApp at all (sidebar item hidden, `embed-url` returns 403).
4. No support for the old flat config (`baseUrl`, `embedSharedSecret`, `allowedUserIds`). It never shipped (PR #68 is not merged), and the gateway guide bans compatibility code for data that does not exist yet.
5. An unowned chat (no `phone_owner` row) is visible to everyone who has that account, `assigned` scope included. This is what the database rules already do.

### Worked example

| Person | Role | Allow list | Sidebar | Sees |
|---|---|---|---|---|
| Meera (id 42) | OPS_AGENT | nanny: assigned, parents: assigned | WhatsApp with a Nanny / Parents switcher | In Parents: her clients' chats plus chats nobody owns. In Nanny: her nannies' chats plus chats nobody owns. |
| Dev (id 57) | OPS_AGENT | parents: assigned | WhatsApp, no switcher, Parents only | Only his clients plus unowned parents chats. Nanny never loads. |
| Ritu (id 63) | NANNY_AGENT | nanny: all | WhatsApp, Nanny only | Every nanny chat. |
| Admin | ADMIN | (role) | WhatsApp with switcher | Everything in both. Only admins get this by role. |
| Ops manager | OPS_MANAGER | listed like any agent | Whatever their entry says | Not automatic any more. Give them `all` in the accounts they need. |

Concrete data for Meera's case:

```
Ticket T1: client Ravi (91911...), nanny Lata  (91922...), agent Meera
Ticket T2: client Sunita,          nanny Geeta,             agent Meera
Ticket T3: client Anil,            nanny Kavya,             agent Dev

parents_wacrm.phone_owner:  Ravi->meera   Sunita->meera   Anil->dev
nanny_wacrm.phone_owner:    Lata->meera   Geeta->meera    Kavya->dev
```

Meera opens Parents: Ravi, Sunita and any parents chat with no owner. Anil is hidden by the database rules, not by the page. She switches to Nanny: Lata, Geeta and unowned nanny chats. Kavya is hidden. Dev has no Nanny frame at all.

---

## 3. Database reads and writes, step by step

Reads are listed so nothing surprising happens per open. "No wacrm call" means the gateway answers from its own memory or its own database.

### 3.1 App start (once after login)

| Step | Where | Read |
|---|---|---|
| `GET /api/whatsapp-chat/accounts` | gateway | The config in memory plus the session's `role` and `userId`. **No DB read, no wacrm call.** |
| Store result in `appStore.whatsappAccounts` | admin app | none |

Result: `[{ id: "nanny", label: "Nanny", scope: "assigned" }, { id: "parents", label: "Parents", scope: "assigned" }]`. An empty list means hide the sidebar item.

### 3.2 Opening the WhatsApp tab (per account)

| Step | Where | Read or write |
|---|---|---|
| `POST /api/whatsapp-chat/embed-url {account}` | gateway | Config (memory), then `usersService.getUserProfileById` for the email and name (1 SQL read, same as today). Signs the token. No wacrm call. |
| Token claims | gateway | `email`, `name`, `scope` (that account's scope), `tenant` (= account id), `exp` (5 minutes) |
| `GET <account host>/embed/start?token=` | wacrm | Host picks the schema. Verify the token with **that account's** secret and check `claims.tenant === tenant.id`. `ensureAgent`: read `profiles` by email in that schema (first visit also creates the login if missing and inserts the profile). `generateLink` plus `verifyOtp` sets the session cookie for **that host only**. Redirect to `/embed/inbox`. |
| Inbox page load | wacrm browser client | Calls go to Supabase with the schema header for that host. Reads: own `profiles` row, `conversations` with contact, `phone_owner` (own rows only, to split "My chats" from "Unassigned"), `messages` for the open thread, plus realtime on that schema. |
| What the database lets through | wacrm RLS | For a scoped agent: `conversations` and `contacts` where `can_see_phone(account, phone)` is true, meaning no `phone_owner` row or the row's `agent_email` equals the caller's email. Admin and `all` scope see everything. |

A chat opened from a ticket (nanny card, client card) does the same, but the token also carries `phone`. wacrm resolves the conversation id in `/embed/start` (two reads: `contacts` by phone, then `conversations` by contact; falls back to find-or-create the first time) and redirects to `/embed/chat?c=<id>`.

### 3.3 Keeping owners up to date (gateway to wacrm, no browser involved)

| Trigger | Gateway read | wacrm write |
|---|---|---|
| Ops agent assigned to a ticket (exists today for the client) | The ticket row: client phone, nanny phone, agent email | `POST <parents host>/api/embed/owners` with the client phone, and `POST <nanny host>/api/embed/owners` with the nanny phone. Each is signed with **that account's** secret and upserts `phone_owner` in **that schema**. |
| `POST /resync-owners` (admin only) | Every open assigned ticket | Same two pushes, in batches of 500 |

### 3.4 Reply templates (wacrm to gateway, a server-to-server call)

wacrm's embed asks the gateway for the filled-in standard messages for the chat that is open. Today the signature covers `exp.phone.agentEmail` and the gateway has a single secret. New rule: wacrm also sends `account` (its tenant id), the signature covers `exp.phone.agentEmail.account`, and the gateway verifies it with that account's secret. These ticket messages are an extra for the Parents account only; the Nanny account gets none from the gateway.

The main templates for each number are the **Meta templates**. wacrm already syncs them per WhatsApp number into each schema's `message_templates`, so Nanny and Parents each show their own list with no new code.

---

## 4. APIs

### Gateway (`/api/whatsapp-chat`)

| Method | Path | Who | Change |
|---|---|---|---|
| GET | `/accounts` | any logged-in user | **New.** Returns the accounts and scopes the caller may open. |
| POST | `/embed-url` | `WHATSAPP_CHAT_EMBED` permission | **Changed.** Body gains `account` (`nanny` or `parents`). 403 if the caller has no entry for that account. Returns `{ embedUrl, expiresAt, account }`. |
| POST | `/resync-owners` | `ADMIN_WRITE_CONFIG` | **Changed.** Pushes client phones to `parents` and nanny phones to `nanny`. |
| GET | `/templates` | wacrm server, HMAC | **Changed.** Gains `account` and verifies with that account's secret. |

### wacrm (per account hostname)

| Method | Path | Change |
|---|---|---|
| GET | `/embed/start` | Already per tenant. No change. |
| GET | `/embed/inbox`, `/embed/chat` | Already per tenant. Show the account name in the header so the person can tell the frames apart. |
| POST | `/api/embed/owners` | Already per tenant. No change. |
| GET | `/api/embed/templates` | **Fix.** Still uses the global `EMBED_SHARED_SECRET`. Must use `tenant.embedSecret` and send `account` to the gateway. |

### Admin app (client calls)

`WhatsappChatController.getAccounts()` and `getEmbedUrl(phone, name, account)`. Both go through the existing `RESTCall`.

---

## 5. Loading and switching in the WhatsApp tab

Goal you asked for: both accounts load, switching is instant, and the old account never shows through.

```
WhatsApp tab
┌──────────────────────────────────────────┐
│ [ Nanny ]  [ Parents ]    <- switcher (only if 2 accounts)
├──────────────────────────────────────────┤
│  <iframe nanny>   hidden or shown         │
│  <iframe parents> hidden or shown         │
└──────────────────────────────────────────┘
```

1. **Pick the active account.** Last used (`localStorage`, checked against the allowed list), otherwise the first allowed account.
2. **Fetch every allowed URL in parallel.** One `embed-url` call per account.
3. **Mount one iframe per account, each in its own state.** One `useWhatsappEmbed` instance per account, so `embedUrl`, `failed`, `loadedAt` and `reloadKey` are never shared. Each frame is keyed `account + reloadKey`.
4. **Show only the active frame.** The inactive one stays mounted but is hidden and `inert`, and receives `{type:"wacrm-embed:active", active:false}` so wacrm stops polling for it (mechanism already exists).
5. **Switching changes nothing but which frame is shown.** No refetch, no reload, scroll position and open thread are kept.
6. **While an account is still loading, show its own spinner.** Never the other account's frame, never an empty frame.

Why the old account cannot leak:

- **Separate origins.** `nanny.chat...` and `parents.chat...` are different hosts, so cookies, local storage and Supabase sessions are separate.
- **The token is bound to one account.** A nanny token on the parents host is rejected twice: different secret, and `claims.tenant` mismatch.
- **The database rules are per schema.** The data a frame can read comes from its own host's schema.
- **`postMessage` targets only that frame's origin** (already so; the origin now comes from the account's URL).
- **Header label.** Both the admin app header and wacrm's own page show the account name, so a mix-up is visible.
- **Logout or a different user logging in unmounts every frame and clears `lastAccount`.**

Failure behaviour: if one account fails (no profile, 403, wacrm down), its frame shows its own error message and the other account keeps working. A 403 on a given account hides that tab in the switcher.

Link refresh (frames older than 30 minutes get a fresh link when they become active) stays, now per account.

### Chat buttons on cards

`WhatsappChatButton`, `WhatsappChatPanel` and `Contact` get an `account` prop. The call sites decide:

| Where | Account |
|---|---|
| `ServiceNannySummaryCard` (the nanny's phone) | `nanny` |
| `ServiceTicketHeaderCard` (the client's phone) | `parents` |
| Users page (`UsersDashboard`, mixed people) | `CLIENT` role goes to `parents`, every other role to `nanny` (assumption, see section 10) |
| Other `Contact` usages (no `chatName`) | unchanged, plain `wa.me` link |

If the logged-in person does not have that account in `whatsappAccounts`, the button falls back to the plain `wa.me` link, as it does today for roles without access. The server still checks.

---

## 6. One problem to fix first: the scope is stored once, not per account

Right now an agent's scope is written to `auth.users.app_metadata.inbox_scope` (`src/lib/embed/agents.ts`). `auth.users` is **shared by both schemas**. So a person can only have one scope in total. The case "nanny: all, parents: assigned" cannot work today. Worse, with two frames loading at the same time, whichever `/embed/start` runs last overwrites the other.

Meera in the example above (assigned in both) happens to work. Any mixed case does not.

**Fix (new migration 063 in wacrm, applied to all schemas):**

- Add `profiles.inbox_scope text not null default 'all'` (per schema).
- `ensureAgent` writes the scope into that schema's `profiles` row, not into `app_metadata`.
- `is_scoped_agent()` reads it: `exists (select 1 from profiles where id = auth.uid() and inbox_scope = 'assigned')`.
- Keep the `app_metadata` write for now so already issued sessions still work, then remove it.

This needs the existing DB test `supabase/tests/embed_agents.sql` run against both tenant schemas, which has not been done yet.

---

## 7. Changes per repo

### wacrm (small)

1. Migration 063 above, plus `ensureAgent` writing the scope per schema.
2. `api/embed/templates/route.ts`: per-tenant secret, send `account`.
3. Show the account name in the embed header.
4. `TENANTS`: set `embedSecret` and `embedUser` for each tenant (an anchor login per schema).
5. Host it with two hostnames pointing at the same process.

### upc-gateway (medium)

1. Commit the v2 work first (it is on PR #68's branch).
2. `configService`: `wacrmConfig` gets the `accounts`, `fullAccessRoles`, `users` shape, flat form read as `nanny`.
3. `whatsappChatService`: `getEmbedSecret(account)`, `createEmbedUrl` adds `tenant`, `postOwners`, `syncOwner`, `pushOwners` take the account, `verifyTemplatesRequest` verifies per account.
4. `whatsappChatController`: `getAccounts(userId, role)`, `getEmbedUrl` checks the account against the allow list and uses that account's scope, `resyncOwners` splits client and nanny phones.
5. Router and zod: `GET /accounts`, `account` in the embed body, `account` in the templates query.
6. Ticket assignment calls `syncOwner` for the client **and** the nanny.
7. Tests for the allow list (full role, single account, both, none), the signature with an account, and owner splitting.

### upc-admin-app (medium)

1. Commit the v2 work first (PR #52's branch).
2. `appStore.whatsappAccounts` plus a load right after login, cleared on logout.
3. `WhatsappChatController.getAccounts`, `getEmbedUrl(..., account)`.
4. `useWhatsappEmbed(active, account, phone?, name?)`.
5. `WhatsappInboxDashboard`: switcher plus one frame per account (section 5).
6. `WhatsappChatButton`, `WhatsappChatPanel`, `Contact`: `account` prop and the `wa.me` fallback.
7. Sidebar: the WhatsApp item shows only when the role permission passes **and** `whatsappAccounts` is not empty.
8. Design of the switcher comes later; for now plain tabs.

---

## 8. Rollout order

1. Push and host wacrm with `TENANTS`, two hostnames, a secret and an embed anchor login per schema. Re-sync data created in `public` since the copy (the copy script refuses a non-empty target, so a `--replace` option is still needed).
2. Migration 063 on both schemas, then run the DB test against both.
3. Put the new `wacrmConfig` in SSM. The old flat shape still works, so this can go first.
4. Deploy the gateway.
5. Deploy the admin app.
6. Run `resync-owners` once.
7. Test with the three people in section 2 (both, one account, admin).

Note: wacrm v2 requires an `email` claim in the token, so the phone-only tokens from the original versions of PR #68 and PR #52 are rejected. Both PRs must ship with the v2 work, not before it.

---

## 9. Testing checklist

- Meera sees only Ravi and Sunita in Parents, only Lata and Geeta in Nanny, plus unowned chats.
- Dev has no Nanny frame, and `POST /embed-url {account:"nanny"}` as Dev returns 403.
- A nanny token on the parents host returns 401.
- Switching 20 times quickly shows the right account every time, with no flash of the other.
- One account's wacrm down: the other account still works.
- Mixed scope (`nanny: all`, `parents: assigned`) works after migration 063.
- Logging out and in as someone else clears the previous account's frames.
- Reply templates only appear for the parents account.

---

## 10. Decisions (answered 2026-12-04)

1. **Nanny chats with no owner are visible to everyone with Nanny access.** Same as the current database rules. Ownership for a nanny comes from the ticket's selected nanny.
2. **Only `ADMIN` gets both accounts with scope `all`.** Ops managers are listed per person like agents.
3. **Default account** with both: last used, otherwise Nanny.
4. **Users-page contacts are mixed.** First version: `CLIENT` role opens Parents, any other role opens Nanny. **(assumption)** Change it if nannies or staff should map differently.
5. **Unread badge on the switcher:** not decided, left for the design pass.
6. **Allow list lives in SSM config for now**, a database column later.
7. **Templates differ per number and come from Meta by default.** Already how wacrm works (per-schema `message_templates`). The gateway ticket messages are a Parents-only extra.

## 11. First build: what is in and what is deferred

Built 2026-12-04 on the three branches. Checks that ran are in the commit descriptions; the end-to-end flow through a real wacrm login was not run.

In: everything in sections 2 to 7, except the two items below.

Deferred (named so nobody assumes they work):

- **Live nanny owner sync.** The nanny owner is pushed by `resync-owners` (which now includes each open ticket's selected nanny) and when an agent is assigned to a ticket that already has a selected nanny. It is not pushed at the moment a nanny is selected, because that code path sits deep in the ticket repository. Run `resync-owners` after nanny selections until that is added.
- **Hosted migration 063.** Written and tested locally, but not applied to the shared Supabase project until you say so.
