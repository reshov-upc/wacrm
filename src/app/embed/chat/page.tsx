"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { createClient } from "@/lib/supabase/client";
import { CONVERSATION_SELECT, normalizeConversation } from "@/lib/inbox/conversations";
import { useRealtime } from "@/hooks/use-realtime";
import { EmbedLoading } from "@/components/embed/embed-loading";
import { PendingChat } from "@/components/embed/pending-chat";
import type { AiStatePatch } from "@/components/inbox/ai-thread-banner";
import { MessageThread } from "@/components/inbox/message-thread";
import {
  applyMessageUpdate,
  applyRealtimeInsert,
  isTempMessage,
  mergeFetchedPage,
  prependOlderMessages,
} from "@/lib/inbox/optimistic-messages";
import {
  NEEDS_LINK_MESSAGE,
  OPEN_CHAT_FAILED_MESSAGE,
  OPENED_CHAT_MESSAGE,
  createChatFromLink,
  findVisibleChat,
  findVisibleChats,
  parseOpenChatRequest,
  parsePrefetchRequest,
  type OpenChatRequest,
} from "@/lib/embed/open-chat";
import type { Conversation, ConversationStatus, Message } from "@/types";

const POLL_INTERVAL_MS = 5000;
const POLL_PAGE_SIZE = 30;
// Chats this frame has shown or prefetched, ready to show at once, and how many messages each keeps.
const MAX_RECENT_CHATS = 300;
const MAX_RECENT_MESSAGES = 200;
// A prefetched phone isn't fetched again for this long, and a phone found without a chat is
// answered "no chat" at once for this long (its chat is then created through the signed link).
const PREFETCH_FRESH_MS = 60 * 1000;

/**
 * Chat panel meant to be framed inside the admin app: just the thread and
 * composer for one conversation (`?c=<id>`, set by /embed/start from the signed phone token).
 * The admin app keeps this frame and switches it to another client with a
 * `wacrm-embed:open` message (see lib/embed/open-chat.ts) instead of loading
 * it again. Reuses the inbox's MessageThread, so sending text / templates /
 * media works exactly like the main inbox.
 */
export default function EmbedChatPage() {
  return (
    <Suspense fallback={<EmbedLoading />}>
      <AuthProvider>
        <EmbedChat />
      </AuthProvider>
    </Suspense>
  );
}

/** A request from the admin app that hasn't been answered yet. */
type PendingOpen = { requestId: number; conversationId: string };

/** What a chat looked like when last shown (or just looked up): enough to draw it at once. */
type ChatSnapshot = { conversation: Conversation; messages: Message[] };

/**
 * The chat on screen, and what to draw while it refreshes (null: load it first). `created`: just
 * made through the signed link, so it starts with no messages instead of a spinner.
 */
type ShownChat = { conversationId: string; initial: ChatSnapshot | null; phone?: string; created?: boolean };

/** A client with no chat yet, whose empty chat window is shown while the chat is created. */
type WaitingChat = { requestId: number; phone: string; name?: string };

const phoneDigits = (phone: string | null | undefined) => (phone ?? "").replace(/\D/g, "");

function EmbedChat() {
  const params = useSearchParams();
  const { accountId, loading, profileLoading } = useAuth();
  // The account id comes with the profile row.
  const authLoading = loading || profileLoading;

  // The embed has no theme toggle and the WhatsApp look is light only.
  useEffect(() => {
    document.documentElement.dataset.mode = "light";
    document.documentElement.dataset.wa = "1";
  }, []);

  // On iOS the on-screen keyboard doesn't shrink the layout viewport; Safari
  // scrolls the page instead, pushing the header out of view. When opened as a
  // page (not framed; the admin app sizes its own panel), follow the visible
  // viewport so header and composer stay put above the keyboard.
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || window.self !== window.top) return;
    const sync = () => {
      setViewportHeight(vv.height);
      window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, []);

  const [chat, setChat] = useState<ShownChat | null>(() => {
    const id = params.get("c");
    return id ? { conversationId: id, initial: null } : null;
  });
  const conversationId = chat?.conversationId ?? null;
  // Chats shown or prefetched, by their contact's phone (digits), newest last. Only this frame's
  // session filled it, and every chat shown from it is checked again against the database.
  const recentChats = useRef(new Map<string, ChatSnapshot>());
  // Phones a prefetch found no chat for, and when each phone was last prefetched.
  const missingChats = useRef(new Map<string, number>());
  const prefetchedAt = useRef(new Map<string, number>());
  // The request that put the current chat on screen, to report it if the chat then fails to load.
  const shownRequest = useRef<{ requestId: number; conversationId: string } | null>(null);
  // Between an open request and its lookup the old thread is already gone, so
  // one client's messages never sit under another's name.
  const [switching, setSwitching] = useState(false);
  const latestRequest = useRef<number | null>(null);
  const pendingOpen = useRef<PendingOpen | null>(null);
  // The conversation the thread below has finished loading, to answer a repeat request at once.
  const loadedConversation = useRef<string | null>(null);
  // A client with no chat yet: their empty chat window is drawn at once (over the new chat while it
  // loads) and the admin app sends the signed link to create the chat behind it.
  const [waiting, setWaiting] = useState<WaitingChat | null>(null);
  const waitingRef = useRef<WaitingChat | null>(null);
  const setWaitingChat = (next: WaitingChat | null) => {
    waitingRef.current = next;
    setWaiting(next);
  };

  const reply = (type: string, requestId: number) => window.parent?.postMessage({ type, requestId }, "*");

  // Puts a found chat on screen; `snapshot` (when known) is drawn at once while it refreshes.
  const showChat = useCallback(
    (requestId: number, phone: string, id: string, snapshot: ChatSnapshot | null, created = false) => {
      window.history.replaceState(null, "", `${window.location.pathname}?c=${encodeURIComponent(id)}`);
      setSwitching(false);
      shownRequest.current = { requestId, conversationId: id };
      if (id === loadedConversation.current) {
        setWaitingChat(null);
        reply(OPENED_CHAT_MESSAGE, requestId);
        return;
      }
      pendingOpen.current = { requestId, conversationId: id };
      // Another chat from here on: until it loads, no request may be answered as already shown.
      loadedConversation.current = null;
      setChat({ conversationId: id, initial: snapshot, phone, created });
    },
    [],
  );

  // This client has no chat: drop whatever was shown, draw their empty chat window, and ask the
  // admin app for the signed link that creates the chat.
  const showWaiting = useCallback((request: OpenChatRequest) => {
    window.history.replaceState(null, "", window.location.pathname);
    setSwitching(false);
    pendingOpen.current = null;
    shownRequest.current = null;
    loadedConversation.current = null;
    setChat(null);
    setWaitingChat({ requestId: request.requestId, phone: request.phone, name: request.name });
    reply(NEEDS_LINK_MESSAGE, request.requestId);
  }, []);

  // Finds the requested client's chat and shows it (see lib/embed/open-chat.ts).
  const openChat = useCallback(
    async (request: OpenChatRequest, account: string | null) => {
      let id: string | null = null;
      let snapshot: ChatSnapshot | null = null;
      if (request.token) {
        // A signed link (sent after a miss): the chat is created on the server.
        id = await createChatFromLink(request.token, request.phone);
      } else if (account) {
        // One round trip: the chat, its contact and newest messages.
        const found = await findVisibleChat(createClient(), account, request.phone).catch(() => null);
        if (found) {
          const conversation = normalizeConversation(found.conversation as unknown as Parameters<typeof normalizeConversation>[0]);
          snapshot = { conversation, messages: found.messages as unknown as Message[] };
          id = conversation.id;
        }
      }
      // A newer request came in while this one was looking up its chat.
      if (latestRequest.current !== request.requestId) return;
      if (!id && !request.token && account) {
        // Looked up (no error) and none: show the window now, create the chat behind it.
        missingChats.current.set(request.phone, Date.now());
        showWaiting(request);
        return;
      }
      if (!id) {
        setWaitingChat(null);
        reply(OPEN_CHAT_FAILED_MESSAGE, request.requestId);
        return;
      }
      missingChats.current.delete(request.phone);
      showChat(request.requestId, request.phone, id, snapshot, Boolean(request.token));
    },
    [showChat, showWaiting],
  );

  // Keeps a chat's latest state for showing it at once; null forgets it (it failed to load).
  const rememberChat = useCallback((id: string, snapshot: ChatSnapshot | null) => {
    const chats = recentChats.current;
    for (const [phone, known] of chats) if (known.conversation.id === id) chats.delete(phone);
    const phone = phoneDigits(snapshot?.conversation.contact?.phone);
    if (!snapshot || !phone) return;
    chats.set(phone, snapshot);
    while (chats.size > MAX_RECENT_CHATS) chats.delete(chats.keys().next().value as string);
  }, []);

  // The admin app names the clients whose WhatsApp buttons are on screen: read their chats (one
  // query, through this session) so opening any of them is drawn at once. Creates nothing.
  const prefetch = useCallback(
    async (phones: string[], account: string | null) => {
      const now = Date.now();
      const wanted = phones.filter((phone) => now - (prefetchedAt.current.get(phone) ?? 0) > PREFETCH_FRESH_MS);
      if (!account || !wanted.length) return;
      wanted.forEach((phone) => prefetchedAt.current.set(phone, now));
      const found = await findVisibleChats(createClient(), account, wanted).catch(() => null);
      if (!found) {
        wanted.forEach((phone) => prefetchedAt.current.delete(phone));
        return;
      }
      for (const [phone, visible] of found) {
        if (!visible) {
          missingChats.current.set(phone, Date.now());
          continue;
        }
        missingChats.current.delete(phone);
        const conversation = normalizeConversation(visible.conversation as unknown as Parameters<typeof normalizeConversation>[0]);
        // The chat on screen keeps its own, live state.
        if (conversation.id === shownRequest.current?.conversationId) continue;
        rememberChat(conversation.id, { conversation, messages: visible.messages as unknown as Message[] });
      }
      // Bounded like the chats themselves.
      while (prefetchedAt.current.size > MAX_RECENT_CHATS) prefetchedAt.current.delete(prefetchedAt.current.keys().next().value as string);
      while (missingChats.current.size > MAX_RECENT_CHATS) missingChats.current.delete(missingChats.current.keys().next().value as string);
    },
    [rememberChat],
  );

  // The admin app switches this frame to another client's chat. Only the frame's
  // parent may ask. A request that arrives before the session's account is known
  // (right after the frame loads) waits for it.
  const queuedRequest = useRef<OpenChatRequest | null>(null);
  const queuedPrefetch = useRef<string[]>([]);
  useEffect(() => {
    if (window.parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const phones = parsePrefetchRequest(event.data);
      if (phones) {
        if (authLoading) queuedPrefetch.current = [...new Set([...queuedPrefetch.current, ...phones])];
        else void prefetch(phones, accountId);
        return;
      }
      const request = parseOpenChatRequest(event.data);
      if (!request) return;
      latestRequest.current = request.requestId;
      pendingOpen.current = null;
      // The signed link for the client whose empty window is shown: keep it up while the chat is created.
      const creating = Boolean(request.token) && waitingRef.current?.phone === request.phone;
      if (creating) setWaitingChat({ ...waitingRef.current!, requestId: request.requestId });
      else setWaitingChat(null);
      // A chat shown here before is drawn at once and refreshed in place, like picking it in the inbox.
      const recent = request.token ? undefined : recentChats.current.get(request.phone);
      if (recent) {
        showChat(request.requestId, request.phone, recent.conversation.id, recent);
        return;
      }
      // A prefetch just found no chat for this client: show their window now and ask for the signed link.
      const missingSince = request.token ? undefined : missingChats.current.get(request.phone);
      if (missingSince && Date.now() - missingSince < PREFETCH_FRESH_MS) {
        showWaiting(request);
        return;
      }
      // The previous client is cleared before anything else.
      if (!creating) setSwitching(true);
      if (authLoading) queuedRequest.current = request;
      else void openChat(request, accountId);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [accountId, authLoading, openChat, showChat, showWaiting, prefetch]);
  useEffect(() => {
    if (authLoading) return;
    const phones = queuedPrefetch.current;
    queuedPrefetch.current = [];
    if (phones.length) void prefetch(phones, accountId);
    const queued = queuedRequest.current;
    if (!queued) return;
    queuedRequest.current = null;
    void openChat(queued, accountId);
  }, [accountId, authLoading, openChat, prefetch]);

  // The thread answers the pending request once its conversation has loaded (or failed to).
  // A chat drawn at once from what was known is still checked; if that check fails after the
  // admin app was told it opened, the failure is reported against the same request, and the
  // admin app loads the frame again for that client.
  const handleThreadResult = useCallback((id: string, ok: boolean) => {
    loadedConversation.current = ok ? id : null;
    const pending = pendingOpen.current;
    if (!pending || pending.conversationId !== id) {
      const shown = shownRequest.current;
      if (!ok && shown?.conversationId === id) reply(OPEN_CHAT_FAILED_MESSAGE, shown.requestId);
      return;
    }
    pendingOpen.current = null;
    // The created chat has loaded (or failed): it replaces the window drawn while it was made.
    setWaitingChat(null);
    reply(ok ? OPENED_CHAT_MESSAGE : OPEN_CHAT_FAILED_MESSAGE, pending.requestId);
  }, []);

  // The admin app tells us when the panel is opened or hidden via
  // postMessage; opened as a plain page we assume it is on screen.
  const [active, setActive] = useState(true);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== "wacrm-embed:active") return;
      setActive(Boolean(event.data.active));
    };
    window.addEventListener("message", onMessage);
    // Let the admin app know it can now tell us whether the panel is shown, and send open requests.
    window.parent?.postMessage({ type: "wacrm-embed:ready" }, "*");
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Tell the admin app which business number this chat is on, for its panel title.
  useEffect(() => {
    // The route allows a 5-minute private cache; the number rarely changes.
    fetch("/api/whatsapp/health")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.displayPhoneNumber && window.parent?.postMessage({ type: "wacrm-embed:account", phone: d.displayPhoneNumber }, "*"))
      .catch(() => {});
  }, []);

  // WhatsApp-style keyboard handling: when the on-screen keyboard opens, the
  // viewport shrinks from the bottom and would leave the newest messages
  // hidden behind it. If the user was reading the bottom of the thread, keep
  // it pinned to the bottom through the resize (and when the input is focused).
  useEffect(() => {
    const scroller = () => document.querySelector<HTMLElement>(".wa-scroll");
    let pinned = true;
    const distanceFromBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;
    const onScroll = (e: Event) => {
      const el = e.target as HTMLElement;
      if (el.classList?.contains("wa-scroll")) pinned = distanceFromBottom(el) < 80;
    };
    const toBottom = () => {
      const el = scroller();
      if (el && pinned) el.scrollTop = el.scrollHeight;
    };
    const onFocusIn = (e: FocusEvent) => {
      if ((e.target as HTMLElement)?.tagName !== "TEXTAREA") return;
      pinned = true;
      // The keyboard animates in; follow it for a moment.
      [50, 200, 400].forEach((ms) => setTimeout(toBottom, ms));
    };
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("resize", toBottom);
    window.visualViewport?.addEventListener("resize", toBottom);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("resize", toBottom);
      window.visualViewport?.removeEventListener("resize", toBottom);
    };
  }, []);

  // Loaded in the background with no client yet (view=chat): wait for an open request.
  if (!conversationId && !waiting) {
    return <div className="wa-embed h-dvh w-full bg-background" />;
  }
  if (switching) {
    return <EmbedLoading />;
  }

  return (
    <div
      className="wa-embed fixed inset-x-0 top-0 flex h-dvh w-full overflow-hidden bg-background"
      style={viewportHeight ? { height: viewportHeight } : undefined}
    >
      {/* Keyed by conversation: a switch starts the thread from scratch, so nothing typed,
          loaded or subscribed for one client carries over to the next. */}
      {conversationId && (
        <ChatThread
          key={conversationId}
          conversationId={conversationId}
          initial={chat?.initial ?? null}
          created={chat?.created ?? false}
          expectedPhone={chat?.initial ? chat.phone : undefined}
          active={active}
          onResult={handleThreadResult}
          onSnapshot={rememberChat}
        />
      )}
      {/* Drawn over the chat being created until it has loaded, so no loading screen shows. */}
      {waiting && (
        <div className="absolute inset-0 z-10 flex">
          <PendingChat phone={waiting.phone} name={waiting.name} />
        </div>
      )}
    </div>
  );
}

/**
 * One conversation's thread: loads it, keeps it live (realtime plus polling) and renders it.
 * With `initial` it draws that at once and still loads the conversation (the database rules
 * decide whether it may be shown) and its messages, which then replace what was drawn.
 */
function ChatThread({
  conversationId,
  initial,
  created,
  expectedPhone,
  active,
  onResult,
  onSnapshot,
}: {
  conversationId: string;
  initial: ChatSnapshot | null;
  /** Just created: drawn with no messages (not a spinner) while they load. */
  created: boolean;
  /**
   * With `initial`: the client the admin app asked for (digits). That chat was found by this exact
   * number, so the reloaded chat must still have it (a contact's number can change).
   */
  expectedPhone?: string;
  active: boolean;
  onResult: (conversationId: string, ok: boolean) => void;
  onSnapshot: (conversationId: string, snapshot: ChatSnapshot | null) => void;
}) {
  const [conversation, setConversation] = useState<Conversation | null>(initial?.conversation ?? null);
  const [messages, setMessages] = useState<Message[]>(initial?.messages ?? []);
  const hadInitial = useRef(Boolean(initial));
  const [resyncToken, setResyncToken] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // /embed/start or the open request already found the conversation; load (or recheck) it.
  useEffect(() => {
    let cancelled = false;
    // Already drawn: the admin app can show it now.
    if (hadInitial.current) onResult(conversationId, true);
    (async () => {
      const { data, error: loadError } = await createClient()
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .eq("id", conversationId)
        .maybeSingle();
      if (cancelled) return;
      // The chat drawn from what was known must still be this client's: a contact's number can change.
      const otherClient = data && expectedPhone && phoneDigits(normalizeConversation(data).contact?.phone) !== expectedPhone;
      if (loadError || !data || otherClient) {
        setError("This chat isn't assigned to you, or the session expired. Reopen it.");
        onResult(conversationId, false);
        onSnapshot(conversationId, null);
        return;
      }
      setConversation(normalizeConversation(data));
      if (!hadInitial.current) onResult(conversationId, true);
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId, expectedPhone, onResult, onSnapshot]);

  // Keep this chat's latest state for a quick return to it (sent messages only, newest ones).
  useEffect(() => {
    if (!conversation || error) return;
    onSnapshot(conversationId, {
      conversation,
      messages: messages.filter((m) => !isTempMessage(m)).slice(-MAX_RECENT_MESSAGES),
    });
  }, [conversationId, conversation, messages, error, onSnapshot]);

  const { isConnected } = useRealtime({
    channelName: `embed-chat-${conversationId}`,
    onMessageEvent: (event) => {
      if (event.new.conversation_id !== conversationId) return;
      if (event.eventType === "INSERT") {
        setMessages((prev) => applyRealtimeInsert(prev, event.new));
      } else if (event.eventType === "UPDATE") {
        setMessages((prev) => prev.map((m) => (m.id === event.new.id ? { ...m, ...event.new } : m)));
      }
    },
    onConversationEvent: (event) => {
      if (event.new.id === conversationId && event.eventType === "UPDATE") {
        setConversation((prev) => (prev ? { ...prev, ...event.new, contact: prev.contact } : prev));
      }
    },
  });

  // The panel can stay mounted in the background for a long time. Refetch
  // when the realtime socket reconnects (the first connect is covered by the
  // thread's own load) and whenever the page becomes visible again, in case
  // events were missed while it was throttled.
  const wasConnected = useRef(false);
  const initialConnectDone = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnected.current) {
      if (initialConnectDone.current) {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- same reconnect-resync trigger as the main inbox page
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDone.current = true;
      }
    }
    wasConnected.current = isConnected;
  }, [isConnected]);
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") setResyncToken((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Realtime is best-effort (Supabase sometimes accepts the subscription yet
  // never delivers), so while the chat is on screen also poll the newest
  // messages. The admin app tells us when the panel is opened or hidden via
  // postMessage; opened as a plain page we assume it is on screen.
  const polledConversationId = conversation?.id;
  useEffect(() => {
    if (!polledConversationId || !active) return;
    let cancelled = false;
    const poll = async () => {
      if (document.visibilityState === "hidden") return;
      const { data } = await createClient()
        .from("messages")
        .select("*")
        .eq("conversation_id", polledConversationId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(POLL_PAGE_SIZE);
      if (cancelled || !data) return;
      const newest = (data as Message[]).slice().reverse();
      setMessages((prev) => mergeFetchedPage(prev, newest, polledConversationId));
    };
    poll();
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [polledConversationId, active]);

  const handleMessagesLoaded = useCallback(
    (loaded: Message[], id: string) => setMessages((prev) => mergeFetchedPage(prev, loaded, id)),
    [],
  );
  const handleOlder = useCallback((older: Message[]) => setMessages((prev) => prependOlderMessages(prev, older)), []);
  const handleNew = useCallback(
    (msg: Message) => setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg])),
    [],
  );
  const handleUpdate = useCallback(
    (id: string, updates: Partial<Message>) => setMessages((prev) => applyMessageUpdate(prev, id, updates)),
    [],
  );
  const handleStatus = useCallback(
    (_id: string, status: ConversationStatus) => setConversation((prev) => (prev ? { ...prev, status } : prev)),
    [],
  );
  const handleAssign = useCallback(
    (_id: string, agentId: string | null) =>
      setConversation((prev) => (prev ? { ...prev, assigned_agent_id: agentId ?? undefined } : prev)),
    [],
  );

  const handleAiState = useCallback(
    (_id: string, patch: AiStatePatch) => setConversation((prev) => (prev ? { ...prev, ...patch } : prev)),
    [],
  );

  if (error) {
    return <div className="flex h-full w-full items-center justify-center p-6 text-sm text-muted-foreground">{error}</div>;
  }
  if (!conversation) {
    return <EmbedLoading />;
  }

  return (
    <MessageThread
      conversation={conversation}
      contact={conversation.contact ?? null}
      messages={messages}
      onMessagesLoaded={handleMessagesLoaded}
      onOlderMessagesLoaded={handleOlder}
      onNewMessage={handleNew}
      onUpdateMessage={handleUpdate}
      onStatusChange={handleStatus}
      onAssignChange={handleAssign}
      onAiStateChange={handleAiState}
      resyncToken={resyncToken}
      onRefresh={() => setResyncToken((n) => n + 1)}
      keepMessagesWhileLoading={initial !== null || created}
    />
  );
}
