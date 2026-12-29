// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import type { MessageTemplate } from '@/types';
import {
  pickTemplateRow,
  resolveTemplateRow,
  type ResolvedTemplate,
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
} from '@/lib/whatsapp/template-body';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  senderId?: string | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API). With a known `accountId` every query is
 * filtered by it; with a pending one (RLS client only) RLS scopes the
 * reads and each row's account is checked before Meta is called.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export interface SendMessageOptions {
  /**
   * Schedules the writes that follow a successful Meta send (message
   * row, early statuses, conversation preview, flow pause, phone fix).
   * The dashboard route passes Next's `after` so the agent gets Meta's
   * answer without waiting on them; the returned `messageId` is minted
   * up front, so it is the id the row lands with. A write that fails
   * there is only logged, since the response has gone. Omitted, the
   * writes run inline and a failed insert surfaces as `db_error`.
   */
  defer?: (task: () => Promise<void>) => void;
}

interface WhatsAppConfigRow {
  id: string;
  account_id: string;
  access_token: string;
  phone_number_id: string;
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  /**
   * The caller's account. A promise lets the caller start its own
   * account + role lookup and have it run alongside the send's lookups
   * (see the batch below); `db` must then be the caller's RLS client.
   */
  accountId: string | Promise<string>,
  params: SendMessageParams,
  options: SendMessageOptions = {}
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    senderId,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
  } = params;

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // The account is either known (the public API, on the service-role
  // client, where every query must filter on it) or still loading: the
  // dashboard route starts the caller's profile + role lookup without
  // waiting, so it runs in this same round trip. Then the lookups go out
  // without the account filter, scoped by the user client's RLS
  // (is_account_member), and every row is checked against the account
  // once it lands. Either way all of it settles before Meta is called,
  // and a role refusal rejects this batch before anything is sent.
  const knownAccountId = typeof accountId === 'string' ? accountId : null;

  // Every lookup the send needs is independent of the others, so they
  // go out as one parallel batch instead of one round trip after
  // another. Results are still checked in the original order below, so
  // a request that fails several checks gets the same error as before.
  const [
    resolvedAccountId,
    { data: conversation, error: convError },
    pickConfig,
    pickTemplate,
    parentLookup,
  ] = await Promise.all([
    accountId,
    // Conversation + contact.
    (async () => {
      const query = db
        .from('conversations')
        .select('*, contact:contacts(*)')
        .eq('id', conversationId);
      return knownAccountId
        ? query.eq('account_id', knownAccountId).single()
        : query.single();
    })(),
    // WhatsApp config. Resolves to a picker that takes the account id.
    (async (): Promise<(account: string) => WhatsAppConfigRow | null> => {
      if (knownAccountId) {
        const { data, error } = await db
          .from('whatsapp_config')
          .select('*')
          .eq('account_id', knownAccountId)
          .single();
        return () => (error || !data ? null : (data as WhatsAppConfigRow));
      }
      const { data, error } = await db.from('whatsapp_config').select('*');
      const rows = (error || !Array.isArray(data) ? [] : data) as WhatsAppConfigRow[];
      return (account) => rows.find((r) => r.account_id === account) ?? null;
    })(),
    // Template row — needed for the send-builder's header + button
    // components AND for the body we persist. The lookup tolerates the
    // en / en_US split so a caller that omits the language still
    // resolves a row (see resolveTemplateRow).
    messageType === 'template' && templateName
      ? (async (): Promise<(account: string) => ResolvedTemplate> => {
          if (knownAccountId) {
            const resolved = await resolveTemplateRow(
              db,
              knownAccountId,
              templateName,
              templateLanguage
            );
            return () => resolved;
          }
          const { data } = await db
            .from('message_templates')
            .select('*')
            .eq('name', templateName);
          const rows = (Array.isArray(data) ? data : []) as {
            account_id?: string;
          }[];
          return (account) =>
            pickTemplateRow(
              rows.filter((r) => r.account_id === account),
              templateLanguage
            );
        })()
      : Promise.resolve(null),
    // Reply target. It must belong to this same conversation, otherwise
    // a caller could quote messages they can't see by guessing UUIDs.
    replyToMessageId
      ? (async () =>
          db
            .from('messages')
            .select('message_id, conversation_id')
            .eq('id', replyToMessageId)
            .eq('conversation_id', conversationId)
            .maybeSingle())()
      : Promise.resolve(null),
  ]);

  if (
    convError ||
    !conversation ||
    (!knownAccountId && conversation.account_id !== resolvedAccountId)
  ) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  const contact = conversation.contact;

  // A contact is addressable by phone number OR by business-scoped user
  // ID. Meta withholds the phone number for a customer who has adopted
  // a WhatsApp username, so those contacts carry only a BSUID and are
  // reached through Meta's `recipient` field instead of `to` (issue
  // #519). Phone stays preferred when we have one: only it supports the
  // trunk-prefix variant retry below.
  const resolvedTarget = resolveContactSendTarget(contact);
  if (!resolvedTarget) {
    throw new SendMessageError(
      'bad_request',
      contact?.phone
        ? 'Invalid phone number format'
        : 'Contact has no phone number or WhatsApp user ID',
      400
    );
  }
  const sendTarget = resolvedTarget.target;
  const hasValidPhone = resolvedTarget.isPhone;
  const sanitizedPhone = hasValidPhone ? sendTarget : '';

  const config = pickConfig(resolvedAccountId);
  if (!config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const accessToken = decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const parent = parentLookup?.data;
    if (parentLookup?.error || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  let templateRow: MessageTemplate | null = null;
  let sendLanguage = templateLanguage || 'en_US';
  if (pickTemplate) {
    const resolved = pickTemplate(resolvedAccountId);
    if (resolved.malformed) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = resolved.row;
    sendLanguage = resolved.language;
  }

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: templateName!,
        language: sendLanguage,
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        contextMessageId,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        kind: messageType as MediaKind,
        link: mediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
    });
    return result.messageId;
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sendTarget;
  try {
    // Variants only make sense for a phone number — a BSUID is opaque
    // and has exactly one correct form, so it gets a single attempt.
    const variants = hasValidPhone ? phoneVariants(sanitizedPhone) : [sendTarget];
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    console.error('[send-message] Meta send failed for all variants:', message);
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  // Meta has the message. Everything below only records it, so it can
  // run after the response (see `SendMessageOptions.defer`). The row id
  // is minted here so the caller gets it before the insert has run.
  const messageId = crypto.randomUUID();

  // Persist the sent message. Field names MUST match the messages
  // schema (see 001_initial_schema.sql).
  // Interactive messages persist the body as content_text (so the
  // conversation-list preview reads sensibly) plus the full structured
  // payload so the thread can re-render the buttons / rows.
  //
  // Templates persist the *substituted* body. The composer pre-renders
  // and posts it as contentText; every other caller (the public API,
  // most importantly) sends none, and storing null there left the
  // Inbox rendering an empty bubble — issue #483.
  const persistedText =
    messageType === 'interactive'
      ? interactivePayload!.body
      : messageType === 'template'
        ? templateContentText(
            templateRow,
            templateBodyParams(templateParams, templateMessageParams),
            contentText
          )
        : (contentText ?? null);

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : persistedText || `[${messageType}]`;

  const persist = async (): Promise<void> => {
    if (hasValidPhone && workingPhone !== sanitizedPhone) {
      console.log(
        `[send-message] Auto-corrected contact phone: ${sanitizedPhone} → ${workingPhone}`
      );
      await db
        .from('contacts')
        .update({ phone: workingPhone })
        .eq('id', contact.id);
    }

    const { error: msgError } = await db.from('messages').insert({
      id: messageId,
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId ?? null,
      content_type: messageType,
      content_text: persistedText,
      media_url:
        messageType === 'template'
          ? templateHeaderMediaUrl(templateRow, templateMessageParams)
          : mediaUrl || null,
      template_name: templateName || null,
      interactive_payload:
        messageType === 'interactive' ? interactivePayload : null,
      message_id: waMessageId,
      status: 'sent',
      reply_to_message_id: replyToMessageId || null,
    });

    if (msgError) {
      console.error('[send-message] error inserting sent message:', msgError);
      throw new SendMessageError(
        'db_error',
        `Message sent to Meta but failed to save to DB: ${msgError.message}`,
        500
      );
    }

    await applyPendingMessageStatuses(
      supabaseAdmin(),
      resolvedAccountId,
      waMessageId
    );

    await db
      .from('conversations')
      .update({
        last_message_text: lastMessageText,
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        // A person answered: the AI bot stays out for a while (see
        // lib/ai/auto-reply.ts) and its handover note is done with. Sends
        // without a sender (the public API's notifications) are not a
        // person and leave the bot alone.
        ...(senderId ? { ai_autoreply_disabled: true, ai_handoff_summary: null } : {}),
      })
      .eq('id', conversationId);

    // Pause any active Flow run for this contact — the agent stepping in
    // is the strongest "yield, human is here" signal. Best-effort.
    try {
      const { error: pauseErr } = await supabaseAdmin()
        .from('flow_runs')
        .update({
          status: 'paused_by_agent',
          ended_at: new Date().toISOString(),
          end_reason: 'agent_replied',
        })
        .eq('account_id', resolvedAccountId)
        .eq('contact_id', contact.id)
        .eq('status', 'active');
      if (pauseErr) {
        console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
      }
    } catch (err) {
      console.error(
        '[flows] pause-on-agent-send threw:',
        err instanceof Error ? err.message : err
      );
    }
  };

  if (options.defer) {
    options.defer(async () => {
      try {
        await persist();
      } catch (err) {
        // The response already told the caller it was sent, and it was:
        // only our record of it is missing. Log loudly with the wamid so
        // the row can be traced and restored.
        console.error(
          `[send-message] deferred persist failed for wamid ${waMessageId}:`,
          err instanceof Error ? err.message : err
        );
      }
    });
  } else {
    await persist();
  }

  return { messageId, whatsappMessageId: waMessageId };
}
