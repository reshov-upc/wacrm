import type { Conversation, Contact, Tag } from "@/types";

/**
 * Conversation select that embeds the contact plus its tags, so the Inbox
 * can filter conversations by contact tag without a second round-trip.
 * `contact_tags(tags(*))` returns the join rows; {@link normalizeConversation}
 * flattens them onto `contact.tags`.
 */
export const CONVERSATION_SELECT =
  "*, contact:contacts(*, contact_tags(tags(*)))";

/** Raw shape returned by {@link CONVERSATION_SELECT} before flattening. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on rows fetched with {@link CONVERSATION_SELECT}; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: (contact_tags ?? [])
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

function lastActivityMs(c: Conversation): number {
  return new Date(c.last_message_at ?? c.created_at).getTime() || 0;
}

/** Newest message first. The list is only sorted by the database when it loads; live messages reorder it here. */
export function newestFirst(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((a, b) => lastActivityMs(b) - lastActivityMs(a));
}

/** The latest `updated_at` of these rows ("" for none). Postgres timestamps in one timezone sort as text. */
export function latestUpdate(conversations: Conversation[]): string {
  return conversations.reduce((latest, c) => (c.updated_at > latest ? c.updated_at : latest), "");
}

/**
 * Adds rows read again from the database to the list. A row we already have in this version or a
 * newer one (from a live event) is left alone, so it can't undo an unread badge the agent just cleared.
 */
export function mergeChangedConversations(
  prev: Conversation[],
  rows: Conversation[],
  activeId: string | undefined,
): Conversation[] {
  const known = new Map(prev.map((c) => [c.id, c]));
  const changed = new Map(
    rows.filter((row) => !((known.get(row.id)?.updated_at ?? "") >= row.updated_at)).map((row) => [row.id, row]),
  );
  if (changed.size === 0) return prev;
  const merge = (c: Conversation, row: Conversation): Conversation => ({
    ...c,
    ...row,
    contact: row.contact ?? c.contact,
    // The open chat is being read right now.
    unread_count: row.id === activeId ? 0 : row.unread_count,
  });
  const added = [...changed.values()].filter((row) => !known.has(row.id));
  return [...added, ...prev.map((c) => (changed.has(c.id) ? merge(c, changed.get(c.id)!) : c))];
}

export interface ContactFilters {
  /** Tag ids; a conversation matches if its contact has ANY of them (OR). */
  tagIds: string[];
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * Empty `tagIds` and null `company` are no-ops, so the default (no filters)
 * always matches. Tags use OR logic, consistent with Broadcast audiences.
 */
export function matchesContactFilters(
  conversation: Conversation,
  { tagIds, company }: ContactFilters,
): boolean {
  if (tagIds.length > 0) {
    const contactTagIds = conversation.contact?.tags ?? [];
    if (!contactTagIds.some((t) => tagIds.includes(t.id))) return false;
  }

  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}
