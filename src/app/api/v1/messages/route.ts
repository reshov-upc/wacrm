// ============================================================
// POST /api/v1/messages — send a WhatsApp message via the public API.
//
// The headline public endpoint (issue #245). Unlike the dashboard's
// `/api/whatsapp/send` (which takes an internal `conversation_id`),
// this takes a phone number — what an external automation actually
// has — resolves-or-creates the contact + conversation, then runs the
// same shared send core.
//
// Auth: API key with the `messages:send` scope. Account context (and
// the service-role client) come from `requireApiKey`.
//
// Body (one message):
//   {
//     "to": "+14155550123",                 // required, E.164
//     "type": "text",                        // text|template|image|video|document|audio (default: text)
//     "text": "Hello!",                      // text body, or media caption
//     "media_url": "https://…/file.pdf",     // required for image/video/document/audio
//     "filename": "invoice.pdf",             // optional, document filename
//     "template": {                          // required when type=template
//       "name": "order_update",
//       "language": "en_US",                 // or Meta's { "code": "en_US" }
//       "params": ["A123"] | { "body": [...] },  // array = positional body; object = structured
//       "components": [ ... ]                // or Meta's own components, forwarded as-is
//     },
//     "reply_to_message_id": "<uuid>",       // optional, must be in the same conversation
//     "name": "Jane Doe"                     // optional, names a newly-created contact
//   }
//
// Response (201):
//   { "data": { "message_id", "whatsapp_message_id", "conversation_id",
//               "contact_id", "contact_created" } }
//
// Bulk: { "messages": [ <message>, … ] } with 1..MAX_BATCH messages,
// sent BATCH_CONCURRENCY at a time. Response (200), in request order:
//   { "data": { "sent", "failed", "results": [
//       { "ok": true, "to", "message_id", "whatsapp_message_id",
//         "conversation_id", "contact_id", "contact_created" },
//       { "ok": false, "to", "error": { "code", "message" } } ] } }
//
// Speed: the API key, the WhatsApp config and template rows are cached
// in memory for 60 s. A template (without reply_to_message_id) goes to
// Meta at once, while the contact + conversation resolve alongside;
// the message row and preview are written after the response. Other
// types resolve the conversation first, then defer their writes too.
// ============================================================

import { withTenant } from '@/lib/tenant/context'
import { after } from 'next/server';

import { requireApiKey, type ApiKeyContext } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message';
import { recordTemplateSend, sendTemplateFast } from '@/lib/whatsapp/fast-template-send';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';

// Deferred writes for a full batch run within this budget.
export const maxDuration = 60;

const MAX_BATCH = 100;
const BATCH_CONCURRENCY = 20;

interface SentMessage {
  message_id: string;
  whatsapp_message_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  contact_created: boolean;
}

/** Send one message body. Throws `SendMessageError` on any failure. */
async function sendOne(
  ctx: ApiKeyContext,
  body: Record<string, unknown>
): Promise<SentMessage> {
  const to = typeof body.to === 'string' ? body.to.trim() : '';
  if (!to) {
    throw new SendMessageError('bad_request', "'to' is required", 400);
  }

  const type = typeof body.type === 'string' ? body.type : 'text';

  // Unpack the optional `template` object into the flat params the
  // send core expects. `params` as an array → legacy positional body
  // params; as an object → structured header/body/button params.
  const template =
    body.template && typeof body.template === 'object'
      ? (body.template as Record<string, unknown>)
      : null;
  const templateParams = Array.isArray(template?.params)
    ? (template.params as unknown[]).filter(
        (p): p is string => typeof p === 'string'
      )
    : undefined;
  const templateMessageParams =
    template?.params && !Array.isArray(template.params)
      ? template.params
      : undefined;
  const templateName = typeof template?.name === 'string' ? template.name : null;
  const rawLanguage = template?.language;
  const templateLanguage =
    typeof rawLanguage === 'string'
      ? rawLanguage
      : typeof (rawLanguage as { code?: unknown } | undefined)?.code === 'string'
        ? ((rawLanguage as { code: string }).code)
        : null;
  const components = Array.isArray(template?.components)
    ? (template.components as Record<string, unknown>[])
    : null;
  const contentText = typeof body.text === 'string' ? body.text : null;
  const name = typeof body.name === 'string' ? body.name : null;
  const replyToMessageId =
    typeof body.reply_to_message_id === 'string' ? body.reply_to_message_id : null;

  // Validate the message shape BEFORE resolveConversationByPhone
  // finds-or-creates a contact + conversation, so a bad payload 400s
  // without leaving an orphan contact/conversation behind.
  // Validated by `validateSendMessageParams` below; the cast just bridges
  // the untyped JSON body to the send-core param type.
  const interactivePayload =
    body.interactive_payload && typeof body.interactive_payload === 'object'
      ? (body.interactive_payload as InteractiveMessagePayload)
      : null;

  validateSendMessageParams({
    messageType: type,
    contentText,
    mediaUrl: typeof body.media_url === 'string' ? body.media_url : null,
    templateName,
    interactivePayload,
  });

  const announceConversation = (resolved: {
    conversationCreated: boolean;
    conversationId: string;
    contactId: string;
  }) => {
    if (resolved.conversationCreated) {
      after(() =>
        dispatchWebhookEvent(ctx.supabase, ctx.accountId, 'conversation.created', {
          conversation_id: resolved.conversationId,
          contact_id: resolved.contactId,
        })
      );
    }
  };

  // ---- fast path: a template to a phone number ----------------
  // Meta needs only the cached credentials and template row, so it is
  // called at once while the contact + conversation resolve alongside.
  // A reply needs its conversation first, so it takes the path below.
  if (type === 'template' && templateName && !replyToMessageId) {
    const digits = parseInternationalPhone(to);
    if (!digits) {
      throw new SendMessageError(
        'bad_request',
        "'to' must be an international phone number with a leading + and country code (e.g. +14155550123)",
        400
      );
    }

    const [conversation, meta] = await Promise.allSettled([
      resolveConversationByPhone(ctx.supabase, ctx.accountId, to, name),
      sendTemplateFast(ctx.supabase, ctx.accountId, {
        to: digits,
        name: templateName,
        language: templateLanguage,
        components,
        params: templateParams,
        messageParams: templateMessageParams,
        contentText,
      }),
    ]);
    if (meta.status === 'rejected') throw meta.reason;

    const messageId = crypto.randomUUID();
    if (conversation.status === 'rejected') {
      // Meta already delivered it, so report the send as done (a retry
      // would message the customer twice); only the inbox copy is lost.
      console.error(
        `[v1/messages] sent wamid ${meta.value.wamid} but could not open its conversation:`,
        conversation.reason instanceof Error ? conversation.reason.message : conversation.reason
      );
      return {
        message_id: messageId,
        whatsapp_message_id: meta.value.wamid,
        conversation_id: null,
        contact_id: null,
        contact_created: false,
      };
    }

    const resolved = conversation.value;
    announceConversation(resolved);
    after(() =>
      recordTemplateSend(ctx.supabase, ctx.accountId, {
        messageId,
        conversationId: resolved.conversationId,
        contactId: resolved.contactId,
        templateName,
        sent: meta.value,
      })
    );
    return {
      message_id: messageId,
      whatsapp_message_id: meta.value.wamid,
      conversation_id: resolved.conversationId,
      contact_id: resolved.contactId,
      contact_created: resolved.contactCreated,
    };
  }

  // ---- everything else: resolve, then the shared send core ----
  const resolved = await resolveConversationByPhone(
    ctx.supabase,
    ctx.accountId,
    to,
    name
  );
  announceConversation(resolved);

  const result = await sendMessageToConversation(
    ctx.supabase,
    ctx.accountId,
    {
      conversationId: resolved.conversationId,
      messageType: type,
      contentText,
      mediaUrl: typeof body.media_url === 'string' ? body.media_url : null,
      filename: typeof body.filename === 'string' ? body.filename : null,
      templateName,
      templateLanguage,
      templateParams,
      templateMessageParams,
      interactivePayload,
      replyToMessageId,
    },
    { defer: after }
  );

  return {
    message_id: result.messageId,
    whatsapp_message_id: result.whatsappMessageId,
    conversation_id: resolved.conversationId,
    contact_id: resolved.contactId,
    contact_created: resolved.contactCreated,
  };
}

/** Run `fn` over `items`, at most `limit` at a time, keeping order. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function POSTHandler(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    if (!Array.isArray(body.messages)) {
      return ok(await sendOne(ctx, body), 201);
    }

    const items = body.messages as unknown[];
    if (items.length === 0 || items.length > MAX_BATCH) {
      return fail('bad_request', `'messages' must hold 1 to ${MAX_BATCH} messages`, 400);
    }
    const results = await mapLimited(items, BATCH_CONCURRENCY, async (item) => {
      const message =
        item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
      const to = typeof message.to === 'string' ? message.to : null;
      try {
        return { ok: true as const, to, ...(await sendOne(ctx, message)) };
      } catch (err) {
        if (!(err instanceof SendMessageError)) {
          console.error('[v1/messages] batch item failed:', err);
        }
        return {
          ok: false as const,
          to,
          error:
            err instanceof SendMessageError
              ? { code: err.code, message: err.message }
              : { code: 'internal', message: 'Unexpected error' },
        };
      }
    });
    const sent = results.filter((r) => r.ok).length;
    return ok({ sent, failed: results.length - sent, results });
  } catch (err) {
    if (err instanceof SendMessageError) {
      return fail(err.code, err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
}

export const POST = withTenant(POSTHandler)
