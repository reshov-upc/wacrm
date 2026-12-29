"use client";

import { useEffect, useState } from "react";

/**
 * Whether the admin app shows this frame. It sends `wacrm-embed:active` when the
 * frame is shown or hidden (a preloaded frame starts hidden); opened as a plain
 * page it counts as shown.
 */
export function useFrameActive() {
  const [active, setActive] = useState(true);
  useEffect(() => {
    if (window.parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== "wacrm-embed:active") return;
      setActive(Boolean(event.data.active));
    };
    window.addEventListener("message", onMessage);
    // Let the admin app know it can now tell us whether the frame is shown.
    window.parent.postMessage({ type: "wacrm-embed:ready" }, "*");
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return active;
}
