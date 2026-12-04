"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AuthProvider } from "@/hooks/use-auth";
import { createClient } from "@/lib/supabase/client";
import { CONVERSATION_SELECT, normalizeConversation } from "@/lib/inbox/conversations";
import { useRealtime } from "@/hooks/use-realtime";
import { MessageThread } from "@/components/inbox/message-thread";
import {
  applyMessageUpdate,
  applyRealtimeInsert,
  mergeFetchedPage,
  prependOlderMessages,
} from "@/lib/inbox/optimistic-messages";
import type { Conversation, ConversationStatus, Message } from "@/types";

const POLL_INTERVAL_MS = 5000;
const POLL_PAGE_SIZE = 30;

/**
 * Chat panel meant to be framed inside the admin app: just the thread and
 * composer for one conversation (`?c=<id>`, set by /embed/start from the signed phone token).
 * Reuses the inbox's MessageThread, so sending text / templates / media
 * works exactly like the main inbox.
 */
export default function EmbedChatPage() {
  return (
    <Suspense fallback={null}>
      <AuthProvider>
        <EmbedChat />
      </AuthProvider>
    </Suspense>
  );
}

function EmbedChat() {
  const params = useSearchParams();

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
  const conversationId = params.get("c");

  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [resyncToken, setResyncToken] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // /embed/start already resolved phone -> conversation; just load it.
  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    (async () => {
      const { data, error: loadError } = await createClient()
        .from("conversations")
        .select(CONVERSATION_SELECT)
        .eq("id", conversationId)
        .maybeSingle();
      if (cancelled) return;
      if (loadError || !data) {
        setError("This chat isn't assigned to you, or the session expired. Reopen it.");
        return;
      }
      setConversation(normalizeConversation(data));
    })();
    return () => {
      cancelled = true;
    };
  }, [conversationId]);


  const { isConnected } = useRealtime({
    channelName: `embed-chat-${conversationId ?? "pending"}`,
    enabled: !!conversationId,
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
  const [active, setActive] = useState(true);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== "wacrm-embed:active") return;
      setActive(Boolean(event.data.active));
    };
    window.addEventListener("message", onMessage);
    // Let the admin app know it can now tell us whether the panel is shown.
    window.parent?.postMessage({ type: "wacrm-embed:ready" }, "*");
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Tell the admin app which business number this chat is on, for its panel title.
  useEffect(() => {
    fetch("/api/whatsapp/health", { cache: "no-store" })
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

  if (error || !conversationId) {
    return <div className="flex h-dvh items-center justify-center p-6 text-sm text-muted-foreground">{error ?? "Missing conversation"}</div>;
  }
  if (!conversation) {
    return (
      <div className="flex h-dvh items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div
      className="wa-embed fixed inset-x-0 top-0 flex h-dvh w-full overflow-hidden bg-background"
      style={viewportHeight ? { height: viewportHeight } : undefined}
    >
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
        resyncToken={resyncToken}
        onRefresh={() => setResyncToken((n) => n + 1)}
      />
    </div>
  );
}
