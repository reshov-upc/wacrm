"use client";

/**
 * Loading screen for the embedded chat and inbox: a WhatsApp-like header and
 * shimmering message bubbles (or chat rows) instead of a bare spinner, so the
 * panel looks alive while the session, conversation and messages load.
 */
export function EmbedLoading({ variant = "chat", label = "Loading chat…" }: { variant?: "chat" | "inbox"; label?: string }) {
  return (
    <div className="flex h-dvh w-full flex-col bg-background" role="status" aria-live="polite" aria-label={label}>
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <div className="h-10 w-10 shrink-0 animate-pulse rounded-full bg-muted" />
        <div className="flex-1 space-y-2">
          <div className="h-3 w-1/3 animate-pulse rounded bg-muted" />
          <div className="h-2.5 w-1/5 animate-pulse rounded bg-muted/70" />
        </div>
      </div>
      {variant === "chat" ? (
        <div className="flex flex-1 flex-col justify-end gap-3 overflow-hidden p-4">
          {[
            ["start", "w-2/3"],
            ["end", "w-1/2"],
            ["start", "w-3/5"],
            ["end", "w-2/5"],
            ["start", "w-1/2"],
          ].map(([side, width], i) => (
            <div
              key={i}
              style={{ animationDelay: `${i * 120}ms` }}
              className={`h-11 animate-pulse rounded-2xl bg-muted ${width} ${side === "end" ? "self-end" : "self-start"}`}
            />
          ))}
        </div>
      ) : (
        <div className="flex-1 space-y-1 overflow-hidden p-2">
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
      )}
      <p className="pb-5 text-center text-xs text-muted-foreground">{label}</p>
    </div>
  );
}
