"use client";

import { useEffect } from "react";
import { EmbedLoading } from "@/components/embed/embed-loading";

// Where the middleware sends a frame of the admin app whose session died (see middleware.ts).
// The admin app answers by loading the frame again from /embed/start with a fresh signed link.
const SESSION_EXPIRED_MESSAGE = "wacrm-embed:session-expired";

export default function EmbedExpiredPage() {
  useEffect(() => {
    window.parent?.postMessage({ type: SESSION_EXPIRED_MESSAGE }, "*");
  }, []);
  return <EmbedLoading label="Reconnecting…" />;
}
