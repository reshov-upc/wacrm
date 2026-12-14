# Fast WhatsApp sends

How a send reaches Meta with as little as possible in front of it, and
how the database still ends up with everything it used to write.

Two endpoints are covered:

- `POST /api/whatsapp/send`: the inbox, used by agents in the dashboard.
- `POST /api/v1/messages`: the public API, used by n8n and other
  automations. It now also takes bulk sends.

The rule for both: only what Meta needs, or what must be refused before
anything is sent, happens before the Meta call. Everything else is
written after the response, in Next.js `after()`.

## Why it was slow

An inbox template send took about 5 s. Before Meta was called, the
route checked the user with Supabase Auth over the network, then ran
five database lookups one after another. After Meta, it waited for
four more writes before answering.

```mermaid
flowchart TD
  A[Browser: POST /api/whatsapp/send] --> B[getUser: Supabase Auth network call]
  B --> C[profiles: role]
  C --> D[accounts: account row]
  D --> E[conversations: route pre-check]
  E --> F[conversations + contact]
  F --> G[whatsapp_config]
  G --> H[message_templates]
  H --> M{{Meta Graph API}}
  M --> I[messages: insert]
  I --> J[pending statuses]
  J --> K[conversations: preview]
  K --> L[flow_runs: pause]
  L --> R[Response]
```

## Inbox send, now

```mermaid
flowchart TD
  A[Browser: POST /api/whatsapp/send] --> B[getClaims: JWT checked locally, no network]
  B --> P
  subgraph P [One parallel round trip]
    direction LR
    P1[profiles: role]
    P2[conversation + contact]
    P3[whatsapp_config]
    P4[message_templates]
  end
  P --> V{Role ok? Conversation in this account?}
  V -- no --> X[403 / 404, nothing sent]
  V -- yes --> M{{Meta Graph API}}
  M --> R[Response: message_id + whatsapp_message_id]
  R -. after .-> W
  subgraph W [after the response]
    W1[contacts: phone fix if needed] --> W2[messages: insert, same id]
    W2 --> W3[pending statuses] --> W4[conversations: preview] --> W5[flow_runs: pause]
  end
```

What changed:

- **Session check:** `getClaims()` verifies the JWT locally against the
  project's cached signing keys (ES256) instead of calling Supabase Auth.
  The same change is in `src/middleware.ts`, so every page and API
  call gets faster.
- **Lookups:** the role, conversation, config and template lookups run
  together. The role check still finishes before Meta is called, so a
  viewer can never send. The conversation must belong to the caller's
  account, or the route answers 404 without calling Meta.
- **Removed:** the duplicate conversation lookup and the account-row
  lookup. The send never used either.
- **Message id:** generated with `crypto.randomUUID()` before the
  insert, so the browser gets the real row id at once. The inbox's
  realtime handler skips a row whose id it already has, so the
  optimistic message isn't duplicated.

Measured on a local dev server, work before Meta went from 1.14 s to
0.25 s. The rest of the request is Meta itself, usually 1 to 1.6 s.

## Public API and n8n: `/api/v1/messages`

The same endpoint as before. Existing callers don't change anything.

```mermaid
flowchart TD
  A[n8n: POST /api/v1/messages] --> K[API key check: memory when warm]
  K --> B{messages array?}
  B -- no --> S[One message]
  B -- yes --> L[Up to 100 messages, 20 at a time]
  L --> S
  S --> T{Template without reply_to?}
  T -- yes --> F
  T -- no --> G[Resolve contact + conversation, then shared send core]
  subgraph F [Fast template path]
    direction LR
    F1[config + template row: memory when warm] --> M{{Meta Graph API}}
    F2[contact + conversation: find or create]
  end
  F --> R[Response: ids per message, or its error]
  G --> R
  R -. after .-> W
  subgraph W [after the response, per message]
    W0[conversation.created webhook, if new] --> W1[messages: insert, same id]
    W1 --> W2[pending statuses] --> W3[conversations: preview] --> W4[flow_runs: pause]
  end
```

### Caches

`src/lib/api/v1/hot-cache.ts` keeps entries in memory for 60 seconds,
per server process and per tenant.

| Cached | Where | Effect |
| --- | --- | --- |
| Active API keys, by hash | `src/lib/auth/api-context.ts` | Every v1 endpoint skips the `api_keys` lookup when warm |
| WhatsApp config, token decrypted | `src/lib/whatsapp/fast-template-send.ts` | No config read or decryption per message |
| Template rows, by name + language | `src/lib/whatsapp/fast-template-send.ts` | No template read per message |

The first call after a cold start or 60 s of quiet does the lookups.
Calls after that reach Meta with no database round trip in front.

### Request

A single message is unchanged:

```json
{ "to": "+919876543210", "type": "template",
  "template": { "name": "hi_message_reply", "language": "en_US" } }
```

Bulk wraps messages in `messages`, 1 to 100 per call:

```json
{
  "messages": [
    { "to": "+919876543210", "type": "template",
      "template": { "name": "hi_message_reply", "language": "en_US" } },
    { "to": "+919812345678", "type": "template",
      "template": { "name": "welcome_message_v2", "language": { "code": "en_US" },
        "components": [ { "type": "body",
          "parameters": [ { "type": "text", "text": "Ravi" } ] } ] } }
  ]
}
```

- `type` defaults to `text`, so bulk templates need `"type": "template"`.
- `language` can be `"en_US"` or Meta's `{ "code": "en_US" }`.
- `components` is Meta's own array, forwarded unchanged. The older
  `params` (array or object) still works.

### Response

A single message returns `201` as before. A batch returns `200` with
one result per message, in request order. One bad number doesn't fail
the batch.

```json
{ "data": { "sent": 1, "failed": 1, "results": [
  { "ok": true, "to": "+919876543210", "message_id": "…", "whatsapp_message_id": "wamid.…",
    "conversation_id": "…", "contact_id": "…", "contact_created": false },
  { "ok": false, "to": "+919812345678",
    "error": { "code": "meta_error", "message": "Meta API error: …" } }
] } }
```

### Rate limit

Unchanged: 120 calls a minute per key. With 100 messages per call that
is up to 12,000 messages a minute, more than Meta's usual per-number
throughput, so Meta is the real limit.

## Database writes

Every write the old code made still happens. Most now run after the
response.

| Write | Inbox send | API template send |
| --- | --- | --- |
| Contact + conversation found or created | n/a (conversation exists) | before the response, alongside Meta |
| `conversation.created` webhook | n/a | after |
| `messages` row, with the returned id | after | after |
| Early statuses (`pending_message_statuses`) | after | after |
| `conversations` preview | after | after |
| `flow_runs` paused for the contact | after | after |
| `contacts.phone` format fix | after, when Meta needed another format | not needed, no format retry |
| Legacy token re-encryption | before Meta, not waited on | skipped; any inbox send does it |

A failure after the response is logged with the WhatsApp message id
and doesn't change the answer, since the customer already has the
message:

- `[send-message] deferred persist failed for wamid …`
- `[fast-template] recording wamid … failed`

If Meta sends but the contact or conversation can't be created, the
API still reports the message as sent, so a retry won't message the
customer twice. Its inbox copy is missing, and the error is logged
as `[v1/messages] sent wamid … but could not open its conversation`.

## Trade-offs

- **Cache delay:** a revoked key, a reconnected number or a re-synced
  template takes up to 60 s to apply. A token Meta rejects (code 190 or
  HTTP 401) is dropped from the cache at once.
- **Inbox lag:** a sent message appears a moment after the response.
- **No number-format retry on the fast path:** the general send core
  retries other number formats when Meta's sandbox rejects a test
  number. The fast template path doesn't; real numbers don't need it.
- **Replies:** a template with `reply_to_message_id` takes the general
  path, because the reply has to be checked against its conversation
  first.

## Testing with curl

Create a key with the `messages:send` scope under **Settings → API keys**.

```bash
KEY='wacrm_live_...'
```

```bash
curl -s -w '\nHTTP %{http_code}  total %{time_total}s\n' -X POST http://nanny.localhost:3003/api/v1/messages -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"messages":[{"to":"+91XXXXXXXXXX","type":"template","template":{"name":"hi_message_reply","language":"en_US"}}]}'
```

Run it twice. The first call fills the caches; the second shows the
warm time, which should be close to Meta's own. Use
`parents.localhost:3003` with a key from that tenant for parents.

Check that each message then appears in the inbox under its
`conversation_id`.

## Files

| File | Role |
| --- | --- |
| `src/app/api/whatsapp/send/route.ts` | Inbox route: starts the role check, defers writes to `after()` |
| `src/lib/whatsapp/send-message.ts` | Shared send core: parallel lookups, account checks, deferred writes |
| `src/lib/auth/account.ts` | `getVerifiedUser()` and `loadMembership()` |
| `src/middleware.ts` | `getClaims()` instead of `getUser()` |
| `src/app/api/v1/messages/route.ts` | Bulk handling and the fast template path |
| `src/lib/whatsapp/fast-template-send.ts` | Cached config and templates, Meta send, recording |
| `src/lib/api/v1/hot-cache.ts` | 60 s per-tenant memory cache |
| `src/lib/auth/api-context.ts` | Cached API key lookup |
| `src/lib/whatsapp/meta-api.ts` | `sendRawTemplateMessage`: forwards Meta's template object |
| `src/lib/whatsapp/template-body.ts` | `pickTemplateRow` for rows fetched in the parallel lookup |
