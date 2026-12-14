// ============================================================
// Fast template send for the public API (`POST /api/v1/messages`).
//
// The general send core resolves the contact + conversation first and
// only then calls Meta. A template to a phone number needs neither to
// reach Meta: only the account's WhatsApp credentials and the template
// row. Both are kept warm here (HotCache, 60 s), so the route can call
// Meta straight away, resolve the conversation at the same time, and
// record the message in `after()`.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { HotCache } from '@/lib/api/v1/hot-cache';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  MetaApiError,
  sendRawTemplateMessage,
  sendTemplateMessage,
} from '@/lib/whatsapp/meta-api';
import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import {
  resolveTemplateRow,
  templateBodyParams,
  templateContentText,
  templateHeaderMediaUrl,
  type ResolvedTemplate,
} from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';

interface SendConfig {
  phoneNumberId: string;
  accessToken: string;
}

const configs = new HotCache<SendConfig | null>();
const templates = new HotCache<ResolvedTemplate>();

/** The account's Meta credentials, decrypted once and kept warm. */
async function loadConfig(
  db: SupabaseClient,
  accountId: string
): Promise<SendConfig | null> {
  const cached = configs.get(accountId);
  if (cached !== undefined) return cached;

  const { data } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token')
    .eq('account_id', accountId)
    .maybeSingle();
  const config =
    data?.phone_number_id && data?.access_token
      ? {
          phoneNumberId: data.phone_number_id as string,
          accessToken: decrypt(data.access_token as string),
        }
      : null;
  configs.set(accountId, config);
  return config;
}

async function loadTemplate(
  db: SupabaseClient,
  accountId: string,
  name: string,
  language: string | null
): Promise<ResolvedTemplate> {
  const key = `${accountId}|${name}|${language ?? ''}`;
  const cached = templates.get(key);
  if (cached) return cached;
  const resolved = await resolveTemplateRow(db, accountId, name, language);
  templates.set(key, resolved);
  return resolved;
}

interface TemplateComponent {
  type?: unknown;
  parameters?: unknown;
}

function componentOf(
  components: TemplateComponent[] | null,
  type: string
): TemplateComponent | undefined {
  return components?.find(
    (c) => typeof c?.type === 'string' && c.type.toLowerCase() === type
  );
}

/** Text values of a raw body component's parameters, in order. */
function rawBodyParams(components: TemplateComponent[]): string[] {
  const params = componentOf(components, 'body')?.parameters;
  return (Array.isArray(params) ? params : []).map((p) =>
    p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
      ? (p as { text: string }).text
      : ''
  );
}

/** A raw media header's link, when the caller sent one. */
function rawHeaderLink(components: TemplateComponent[]): string | null {
  const params = componentOf(components, 'header')?.parameters;
  const first = Array.isArray(params) ? params[0] : null;
  if (!first || typeof first !== 'object') return null;
  for (const kind of ['image', 'video', 'document']) {
    const link = (first as Record<string, { link?: unknown } | undefined>)[kind]
      ?.link;
    if (typeof link === 'string') return link;
  }
  return null;
}

export interface FastTemplateInput {
  /** Digits only, as Meta wants them. */
  to: string;
  name: string;
  /** `"en_US"`; the caller may also send Meta's `{ "code": "en_US" }`. */
  language: string | null;
  /** Meta's own `components` array, forwarded unchanged when given. */
  components: TemplateComponent[] | null;
  /** The API's `params` (positional array or structured object). */
  params?: string[];
  messageParams?: unknown;
  /** Caller-supplied text to store instead of the rendered body. */
  contentText?: string | null;
}

export interface FastTemplateSent {
  wamid: string;
  /** What `recordTemplateSend` stores for the inbox. */
  contentText: string | null;
  mediaUrl: string | null;
}

/**
 * Send a template to Meta with nothing in front of it but two cached
 * reads. Throws `SendMessageError` like the send core, so callers map
 * failures the same way.
 */
export async function sendTemplateFast(
  db: SupabaseClient,
  accountId: string,
  input: FastTemplateInput
): Promise<FastTemplateSent> {
  const [config, resolved] = await Promise.all([
    loadConfig(db, accountId),
    loadTemplate(db, accountId, input.name, input.language),
  ]);
  if (!config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  if (!input.components && resolved.malformed) {
    throw new SendMessageError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
      500
    );
  }
  const row: MessageTemplate | null = resolved.row;
  const language = input.language || resolved.language;

  let wamid: string;
  try {
    const result = input.components
      ? await sendRawTemplateMessage({
          phoneNumberId: config.phoneNumberId,
          accessToken: config.accessToken,
          to: input.to,
          template: {
            name: input.name,
            language: { code: language },
            components: input.components,
          },
        })
      : await sendTemplateMessage({
          phoneNumberId: config.phoneNumberId,
          accessToken: config.accessToken,
          to: input.to,
          templateName: input.name,
          language,
          template: row ?? undefined,
          messageParams: (input.messageParams as never) ?? undefined,
          params: input.params ?? [],
        });
    wamid = result.messageId;
  } catch (err) {
    if (err instanceof MetaApiError && (err.code === 190 || err.httpStatus === 401)) {
      // Token rejected: drop it so the next call reloads the config.
      configs.delete(accountId);
    }
    const message = err instanceof Error ? err.message : 'Unknown Meta API error';
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  const bodyParams = input.components
    ? rawBodyParams(input.components)
    : templateBodyParams(input.params, input.messageParams);
  return {
    wamid,
    contentText: templateContentText(row, bodyParams, input.contentText),
    mediaUrl:
      (input.components && rawHeaderLink(input.components)) ||
      templateHeaderMediaUrl(row, input.messageParams),
  };
}

/**
 * Record a fast-sent template in the inbox: the message row (with the
 * id the caller was already given), early statuses, the conversation
 * preview, and the flow pause the send core also applies. Runs in
 * `after()`; a failure is logged with the wamid, since the WhatsApp
 * message itself was already delivered.
 */
export async function recordTemplateSend(
  db: SupabaseClient,
  accountId: string,
  args: {
    messageId: string;
    conversationId: string;
    contactId: string;
    templateName: string;
    sent: FastTemplateSent;
  }
): Promise<void> {
  const { messageId, conversationId, contactId, templateName, sent } = args;
  try {
    const { error } = await db.from('messages').insert({
      id: messageId,
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: null,
      content_type: 'template',
      content_text: sent.contentText,
      media_url: sent.mediaUrl,
      template_name: templateName,
      message_id: sent.wamid,
      status: 'sent',
    });
    if (error) throw new Error(error.message);

    await applyPendingMessageStatuses(db, accountId, sent.wamid);

    const now = new Date().toISOString();
    await db
      .from('conversations')
      .update({
        last_message_text: sent.contentText || '[template]',
        last_message_at: now,
        updated_at: now,
      })
      .eq('id', conversationId);

    const { error: pauseErr } = await db
      .from('flow_runs')
      .update({ status: 'paused_by_agent', ended_at: now, end_reason: 'agent_replied' })
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .eq('status', 'active');
    if (pauseErr) {
      console.error('[flows] pause-on-agent-send failed:', pauseErr.message);
    }
  } catch (err) {
    console.error(
      `[fast-template] recording wamid ${sent.wamid} failed:`,
      err instanceof Error ? err.message : err
    );
  }
}
