"use client";

import { useTranslations } from "next-intl";
import { SendHorizontal } from "lucide-react";
import { DOODLE_BG_CLASSES } from "@/components/inbox/message-thread";
import { formatPhoneForDisplay } from "@/lib/whatsapp/phone-utils";
import { cn } from "@/lib/utils";

/**
 * The chat window of a client who has no chat yet, drawn at once while the
 * embedded chat creates it in the background. Same header, empty thread and
 * composer as MessageThread, but nothing can be typed or sent until the real
 * chat replaces it, about a second later.
 */
export function PendingChat({ phone, name }: { phone: string; name?: string }) {
  const t = useTranslations("Inbox.messageThread");
  const tComposer = useTranslations("Inbox.composer");
  const displayPhone = formatPhoneForDisplay(`+${phone}`);
  const displayName = name?.trim() || displayPhone;

  return (
    <div className={cn("flex h-full min-w-0 flex-1 flex-col", DOODLE_BG_CLASSES)} aria-busy="true">
      <div className="wa-header flex items-center gap-2 border-b border-border bg-card px-3 py-3 sm:gap-3 sm:px-4">
        <div className="wa-avatar flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium text-foreground">
          {displayName.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <h2 className="truncate text-sm font-semibold text-foreground">{displayName}</h2>
          <p className="truncate text-xs text-muted-foreground">{displayPhone}</p>
        </div>
      </div>
      <div className="wa-scroll flex-1 overflow-y-auto px-4 py-4">
        <div className="flex flex-col items-center justify-center py-12">
          <p className="text-sm text-muted-foreground">{t("noMessagesYet")}</p>
          <p className="text-xs text-muted-foreground">{t("sendTemplateHint")}</p>
        </div>
      </div>
      <div className="wa-composer border-t border-border bg-card p-3">
        <div className="flex items-end gap-2">
          <div className="wa-input min-w-0 flex-1 cursor-wait rounded-xl border border-border bg-muted px-4 py-2.5 text-sm text-muted-foreground">
            {tComposer("typeMessagePlaceholder").replace(/\s*\(.*\)\s*$/, "").replace(/(\.\.\.|…)$/, "")}
          </div>
          <div className="wa-send flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground opacity-40">
            <SendHorizontal className="h-5 w-5" aria-hidden />
          </div>
        </div>
      </div>
    </div>
  );
}
