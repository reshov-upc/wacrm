"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  matchesContactFilters,
  newestFirst,
  normalizeConversations,
} from "@/lib/inbox/conversations";
import { applyInboxFilter, needsPerson, type InboxFilter } from "@/lib/inbox/inbox-filters";
import { withoutBoldStars } from "@/lib/inbox/bold-text";
import { cn } from "@/lib/utils";
import type { Conversation, ConversationStatus, Tag } from "@/types";
import { Search, ChevronDown, X } from "lucide-react";
import { type Locale, format, formatDistanceToNow, isToday, isYesterday, differenceInCalendarDays } from "date-fns";
import { useLocale, useTranslations } from "next-intl";
import { getDateLocale } from "@/i18n/date-locale";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";

interface ConversationListProps {
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  conversations: Conversation[];
  onConversationsLoaded: (conversations: Conversation[]) => void;
  /**
   * Increment to force the fetch effect below to refire. The parent
   * bumps this on realtime reconnect / tab visibility → visible so the
   * list catches up on any events sent while the WS was disconnected
   * or the tab was throttled. Optional so existing callers keep working.
   */
  resyncToken?: number;
  initialFilter?: InboxFilter;
  /** Rendered above the search box (the embedded inbox puts its tabs here). */
  header?: React.ReactNode;
  /** WhatsApp-style timestamps ("10:42", "Yesterday", "Tuesday", "24/11/2026"). */
  whatsappTime?: boolean;
  /**
   * Admin view of the embedded inbox: who owns a chat (the agent's email, or
   * undefined when nobody does). Turns "Unassigned" into an owner-based filter,
   * adds "Assigned" and an agent picker, all in the same chip row.
   */
  ownerOf?: (conversation: Conversation) => string | undefined;
  /** Only chats owned by this agent (email); picked in the header's agent picker. */
  agentFilter?: string;
}

type ListFilter = InboxFilter | "assigned" | "needsReply";

const STATUS_COLORS: Record<ConversationStatus, string> = {
  open: "bg-primary",
  pending: "bg-amber-500",
  closed: "bg-muted-foreground",
};


export function ConversationList({
  activeConversationId,
  onSelect,
  conversations: loadedConversations,
  onConversationsLoaded,
  resyncToken = 0,
  initialFilter = "unread",
  header,
  whatsappTime = false,
  ownerOf,
  agentFilter = "",
}: ConversationListProps) {
  const t = useTranslations("Inbox.conversationList");
  
  const conversations = useMemo(() => newestFirst(loadedConversations), [loadedConversations]);
  const ownerMode = !!ownerOf;
  const FILTER_OPTIONS: { label: string; value: ListFilter }[] = useMemo(() => [
    { label: t("filterAll"), value: "all" },
    { label: t("needsReply"), value: "needsReply" },
    { label: t("filterUnread"), value: "unread" },
    { label: t("filterWaiting"), value: "waiting" },
    ...(ownerMode ? [{ label: "Assigned", value: "assigned" as const }] : []),
    { label: t("filterUnassigned"), value: "unassigned" },
    { label: t("filterExpiring"), value: "expiring" },
    { label: t("filterOpen"), value: "open" },
    { label: t("filterPending"), value: "pending" },
    { label: t("filterClosed"), value: "closed" },
  ], [t, ownerMode]);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ListFilter>(initialFilter);
  const agent = agentFilter;
  // Picking an agent in the header shows their chats (adjusted while rendering, not in an effect).
  const [seenAgent, setSeenAgent] = useState(agentFilter);
  if (seenAgent !== agentFilter) {
    setSeenAgent(agentFilter);
    if (agentFilter) setFilter("assigned");
  }
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const [loading, setLoading] = useState(true);
  // Contact-based filters (issue #272). Tags use OR logic (a conversation
  // matches if its contact carries any selected tag), consistent with
  // Broadcast audience filtering. Company is an exact match on the field.
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [selectedCompany, setSelectedCompany] = useState<string | null>(null);

  // Keep the latest callback in a ref so the fetch effect below can
  // have a stable, empty-dep identity. Previously the fetch useCallback
  // depended on `onConversationsLoaded`, which depends on the parent's
  // `deepLinkConvId` — so every URL change (including one the parent
  // triggered via router.replace after a click) caused a fresh
  // conversations fetch. That extra refetch was the trigger for the
  // deep-link auto-select running a second time and wiping the active
  // thread's messages.
  // Mutation lives in an effect (not render) per React 19's refs rule;
  // the fetch runs once on mount so it's fine to read the slightly
  // older value — the very next render updates the ref for any
  // subsequent async completion.
  const onConversationsLoadedRef = useRef(onConversationsLoaded);
  useEffect(() => {
    onConversationsLoadedRef.current = onConversationsLoaded;
  });

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .order("last_message_at", { ascending: false });

      if (cancelled) return;

      if (error) {
        // Supabase errors have non-enumerable properties — log fields explicitly
        console.error("Failed to fetch conversations:", {
          message: error.message,
          details: error.details,
          hint: error.hint,
          code: error.code,
        });
        setLoading(false);
        return;
      }

      onConversationsLoadedRef.current(normalizeConversations(data ?? []));
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus — catches
    // up on any events sent while the WS was disconnected or throttled.
  }, [resyncToken]);

  // Tag definitions for the filter picker — loaded once so labels/colours
  // stay stable regardless of which conversations happen to be loaded.
  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("tags").select("*").order("name");
      if (!cancelled && data) setTags(data as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Company options are derived from the loaded conversations — there's no
  // separate companies table, and only companies with a live conversation
  // are worth offering as an inbox filter.
  const companies = useMemo(() => {
    const set = new Set<string>();
    for (const c of conversations) {
      const co = c.contact?.company?.trim();
      if (co) set.add(co);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [conversations]);

  const tagsById = useMemo(() => {
    const m = new Map<string, Tag>();
    for (const t of tags) m.set(t.id, t);
    return m;
  }, [tags]);

  // Chats a filter lists, before the search / tag / company narrowing.
  const chatsIn = useCallback(
    (value: ListFilter): Conversation[] => {
      if (ownerOf && value === "assigned") {
        return conversations.filter((c) => {
          const owner = ownerOf(c);
          return !!owner && (!agent || owner === agent);
        });
      }
      if (ownerOf && value === "unassigned") return conversations.filter((c) => !ownerOf(c));
      const result =
        value === "needsReply" ? conversations.filter(needsPerson) : applyInboxFilter(conversations, value as InboxFilter, now);
      return ownerOf && agent ? result.filter((c) => ownerOf(c) === agent) : result;
    },
    [conversations, agent, ownerOf, now],
  );

  // The red number on a filter's corner; 0 shows nothing.
  const badgeCount = (value: ListFilter) =>
    value === "needsReply" || value === "unread" || value === "waiting" || (ownerMode && (value === "assigned" || value === "unassigned"))
      ? chatsIn(value).length
      : 0;

  const filtered = useMemo(() => {
    // Opening a chat marks it read, so keep the open one listed under Unread
    // until another chat or filter is picked.
    let result =
      filter === "unread"
        ? chatsIn("all").filter((c) => c.unread_count > 0 || c.id === activeConversationId)
        : chatsIn(filter);

    // Contact-based filters (tags via OR logic, exact company match).
    if (selectedTagIds.length > 0 || selectedCompany !== null) {
      result = result.filter((c) =>
        matchesContactFilters(c, {
          tagIds: selectedTagIds,
          company: selectedCompany,
        })
      );
    }

    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter((c) => {
        const name = c.contact?.name?.toLowerCase() ?? "";
        const phone = c.contact?.phone?.toLowerCase() ?? "";
        const lastMsg = c.last_message_text?.toLowerCase() ?? "";
        return name.includes(q) || phone.includes(q) || lastMsg.includes(q);
      });
    }

    return result;
  }, [chatsIn, filter, activeConversationId, search, selectedTagIds, selectedCompany]);

  const toggleTag = useCallback((id: string) => {
    setSelectedTagIds((prev) =>
      prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]
    );
  }, []);

  const clearContactFilters = useCallback(() => {
    setSelectedTagIds([]);
    setSelectedCompany(null);
  }, []);

  const hasContactFilters = selectedTagIds.length > 0 || selectedCompany !== null;

  const handleSearchChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setSearch(e.target.value);
    },
    []
  );

  const handleSelect = useCallback(
    (conv: Conversation) => {
      onSelect(conv);
    },
    [onSelect]
  );

  const activeFilter = FILTER_OPTIONS.find((o) => o.value === filter);

  return (
    // w-full on mobile so the list occupies the whole viewport when it's
    // the single pane showing; fixed 320px on desktop where it shares the
    // row with the thread + contact sidebar.
    <div className="wa-list flex h-full w-full flex-col border-r border-border bg-card lg:w-80">
      {header}
      {/* Search + Filter */}
      <div className="wa-search space-y-2 border-b border-border p-3">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={handleSearchChange}
            placeholder={t("searchPlaceholder")}
            className="border-border bg-muted pl-9 text-sm text-foreground placeholder-muted-foreground focus:border-primary/50"
          />
        </div>

        <div className={cn("wa-filters flex items-center gap-1", ownerMode ? "flex-nowrap overflow-x-auto" : "flex-wrap")}>
          {whatsappTime ? (
            FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                data-active={filter === opt.value}
                onClick={() => setFilter(opt.value)}
                className="wa-chip relative shrink-0 whitespace-nowrap"
              >
                {opt.label}
                <CountBadge count={badgeCount(opt.value)} className="absolute -right-1.5 -top-2" />
              </button>
            ))
          ) : (
          <DropdownMenu>
            <DropdownMenuTrigger className="relative inline-flex items-center justify-center h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground rounded-md hover:bg-muted">
                {activeFilter?.label ?? t("filterAll")}
                <ChevronDown className="h-3 w-3" />
                <CountBadge count={badgeCount(filter)} className="absolute -right-1.5 -top-1.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="border-border bg-popover"
            >
              {FILTER_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => setFilter(opt.value)}
                  className={cn(
                    "text-sm",
                    filter === opt.value
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {opt.label}
                  <CountBadge count={badgeCount(opt.value)} className="ml-auto" />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          )}

          {tags.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "wa-chip inline-flex items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedTagIds.length > 0
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("tags")}
                {selectedTagIds.length > 0 && (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                    {selectedTagIds.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                {tags.map((t) => (
                  <DropdownMenuCheckboxItem
                    key={t.id}
                    checked={selectedTagIds.includes(t.id)}
                    onCheckedChange={() => toggleTag(t.id)}
                    className="text-sm text-popover-foreground"
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {companies.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger
                className={cn(
                  "wa-chip inline-flex max-w-40 items-center justify-center h-7 gap-1 px-2 text-xs rounded-md hover:bg-muted",
                  selectedCompany
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <span className="truncate">{selectedCompany ?? t("company")}</span>
                <ChevronDown className="h-3 w-3 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="max-h-64 w-56 border-border bg-popover"
              >
                <DropdownMenuItem
                  onClick={() => setSelectedCompany(null)}
                  className={cn(
                    "text-sm",
                    selectedCompany === null
                      ? "text-primary"
                      : "text-popover-foreground"
                  )}
                >
                  {t("allCompanies")}
                </DropdownMenuItem>
                {companies.map((co) => (
                  <DropdownMenuItem
                    key={co}
                    onClick={() => setSelectedCompany(co)}
                    className={cn(
                      "text-sm",
                      selectedCompany === co
                        ? "text-primary"
                        : "text-popover-foreground"
                    )}
                  >
                    <span className="truncate">{co}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        {hasContactFilters && (
          <div className="flex flex-wrap items-center gap-1">
            {selectedTagIds.map((id) => {
              const tag = tagsById.get(id);
              return (
                <button
                  key={id}
                  onClick={() => toggleTag(id)}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: tag?.color ?? "var(--muted-foreground)" }}
                  />
                  <span className="max-w-24 truncate">{tag?.name ?? t("tags")}</span>
                  <X className="h-3 w-3" />
                </button>
              );
            })}
            {selectedCompany && (
              <button
                onClick={() => setSelectedCompany(null)}
                className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground hover:bg-muted/70"
              >
                <span className="max-w-24 truncate">{selectedCompany}</span>
                <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={clearContactFilters}
              className="px-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {t("clearAll")}
            </button>
          </div>
        )}
      </div>

      {/* Conversation Items.
          `min-h-0` is load-bearing: a flex child defaults to
          min-height:auto, so without it this ScrollArea grows to fit
          every conversation instead of shrinking to the remaining
          space — the list then overflows and gets clipped by the
          parent's overflow-hidden with no scrollbar (issue #229). */}
      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="space-y-1 p-2" role="status" aria-label="Loading chats">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} style={{ animationDelay: `${i * 100}ms` }} className="flex animate-pulse items-center gap-3 rounded-lg p-2">
                <div className="h-12 w-12 shrink-0 rounded-full bg-muted" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-2/5 rounded bg-muted" />
                  <div className="h-2.5 w-4/5 rounded bg-muted/70" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <p className="text-sm text-muted-foreground">{t("noConversations")}</p>
          </div>
        ) : (
          <div className="flex flex-col">
            {filtered.map((conv) => (
              <ConversationItem
                key={conv.id}
                conversation={conv}
                isActive={conv.id === activeConversationId}
                onSelect={handleSelect}
                t={t}
                whatsappTime={whatsappTime}
              />
            ))}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}

function CountBadge({ count, className }: { count: number; className?: string }) {
  if (count === 0) return null;
  return (
    <span
      className={cn(
        "pointer-events-none flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-bold leading-none text-white",
        className,
      )}
    >
      {count}
    </span>
  );
}

interface ConversationItemProps {
  conversation: Conversation;
  isActive: boolean;
  onSelect: (conversation: Conversation) => void;
  t: ReturnType<typeof useTranslations>;
  whatsappTime: boolean;
}

// "10:42" today, "Yesterday", weekday within the week, else dd/MM/yyyy.
function whatsappStamp(iso: string, locale: Locale) {
  const d = new Date(iso);
  if (isToday(d)) return format(d, "HH:mm");
  if (isYesterday(d)) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-1, "day");
  return differenceInCalendarDays(new Date(), d) < 7 ? format(d, "EEEE", { locale }) : format(d, "dd/MM/yyyy");
}

function ConversationItem({
  conversation,
  isActive,
  onSelect,
  t,
  whatsappTime,
}: ConversationItemProps) {
  const dateLocale = getDateLocale(useLocale());
  const contact = conversation.contact;
  // Embedded WhatsApp view: "90191 22895 (Name)" - Indian numbers without +91, grouped 5 + 5.
  const digits = (contact?.phone ?? "").replace(/\D/g, "");
  const local = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  const phoneLabel = !whatsappTime || !local
    ? ""
    : local.length === 10
      ? `${local.slice(0, 5)} ${local.slice(5)}`
      : local;
  const personName = contact?.name && contact.name !== contact.phone ? contact.name : "";
  const displayName = phoneLabel ? personName || phoneLabel : contact?.name || contact?.phone || t("unknown");
  const initials = displayName.charAt(0).toUpperCase();

  const handleClick = useCallback(() => {
    onSelect(conversation);
  }, [onSelect, conversation]);

  const timeAgo = !conversation.last_message_at
    ? ""
    : whatsappTime
      ? whatsappStamp(conversation.last_message_at, dateLocale)
      : formatDistanceToNow(new Date(conversation.last_message_at), {
        locale: dateLocale,
        addSuffix: false,
      });

  return (
    <button
      onClick={handleClick}
      className={cn(
        "wa-item flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-muted/50",
        isActive && "wa-item-active border-l-2 border-primary bg-muted/70",
        conversation.unread_count > 0 && "wa-item-unread"
      )}
    >
      {/* Avatar */}
      <div className="wa-avatar flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium text-foreground">
        {contact?.avatar_url ? (
          <img
            src={contact.avatar_url}
            alt={displayName}
            className="h-full w-full rounded-full object-cover"
          />
        ) : (
          initials
        )}
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="wa-name truncate text-sm font-medium text-foreground">
            {phoneLabel ? (
              <>
                <span className="wa-phone font-semibold">{phoneLabel}</span>
                {personName && <span> ({personName})</span>}
              </>
            ) : (
              displayName
            )}
          </span>
          <span className="wa-time shrink-0 text-[10px] text-muted-foreground">{timeAgo}</span>
        </div>
        <div className="mt-0.5 flex items-center justify-between gap-2">
          <p className="wa-preview truncate text-xs text-muted-foreground">
            {withoutBoldStars(conversation.last_message_text ?? "") || t("noMessagesYet")}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {needsPerson(conversation) && (
              <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-amber-800 dark:text-amber-300">
                {t("needsReply")}
              </span>
            )}
            {conversation.unread_count > 0 && (
              <span className="wa-badge flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground">
                {conversation.unread_count}
              </span>
            )}
            <span
              className={cn(
                "wa-status-dot h-2 w-2 rounded-full",
                STATUS_COLORS[conversation.status]
              )}
              title={conversation.status}
            />
          </div>
        </div>
      </div>
    </button>
  );
}
