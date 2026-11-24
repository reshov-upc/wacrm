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
        setError("Session expired, reopen the chat");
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
    return <div className="flex h-screen items-center justify-center p-6 text-sm text-muted-foreground">{error ?? "Missing conversation"}</div>;
  }
  if (!conversation) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-background">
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
