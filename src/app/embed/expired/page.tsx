"use client";

import { useEffect } from "react";
import { EmbedLoading } from "@/components/embed/embed-loading";

// Where the middleware sends a frame of the admin app whose session died (see middleware.ts).
// The admin app answers by loading the frame again from /embed/start with a fresh signed link.
const SESSION_EXPIRED_MESSAGE = "wacrm-embed:session-expired";
// It ignores the message for 30s after a reload, so ask again until it does.
const ASK_AGAIN_MS = 10_000;

export default function EmbedExpiredPage() {
  useEffect(() => {
    // Opened outside the admin app: nothing would answer.
    if (window.parent === window) {
      window.location.replace("/login");
      return;
    }
    const ask = () => window.parent.postMessage({ type: SESSION_EXPIRED_MESSAGE }, "*");
    ask();
    const timer = setInterval(ask, ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, []);
  return <EmbedLoading label="Reconnecting…" />;
}
