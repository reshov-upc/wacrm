"use client";

import { useEffect } from "react";
import { AuthProvider } from "@/hooks/use-auth";
import InboxPage from "@/app/(dashboard)/inbox/page";

/**
 * The inbox for the admin app's WhatsApp tab: the regular inbox page without
 * the dashboard shell. What an agent sees is decided by the database rules
 * (see migration 062), not by this page.
 */
export default function EmbedInboxPage() {
  // Like /embed/chat: no theme toggle, light only.
  useEffect(() => {
    document.documentElement.dataset.mode = "light";
    document.documentElement.dataset.wa = "1";
  }, []);
  return (
    <AuthProvider>
      <div className="wa-embed wa-app">
        <InboxPage />
      </div>
    </AuthProvider>
  );
}
