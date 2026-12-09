"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { MessageTemplate } from "@/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, LayoutTemplate, Loader2, Send } from "lucide-react";
import {
  extractTemplateVariables,
  extractVariableIndices,
} from "@/lib/whatsapp/template-validators";
import { useTranslations } from "next-intl";
import { TemplateBubble, type TemplateValues } from "./template-bubble";

export interface TemplateSendValues {
  body: string[];
  headerText?: string;
  buttonParams?: Record<number, string>;
}

interface TemplatePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (template: MessageTemplate, values: TemplateSendValues) => void;
}

interface UrlButtonSlot {
  index: number;
  text: string;
  url: string;
}

/**
 * Templates may need values for: body variables, a text-header
 * variable, and per-URL-button suffixes. Collect them all so the
 * send-message path doesn't 400 on missing parameters.
 */
function collectVariableSlots(template: MessageTemplate): {
  bodyVars: string[];
  headerVar: string | null;
  urlButtonSlots: UrlButtonSlot[];
} {
  // Positional ({{1}}) or named ({{customer_name}}) — see
  // extractTemplateVariables. Missing a named variable here means the
  // send goes out with no parameters and Meta rejects it (#132000).
  const bodyVars = extractTemplateVariables(template.body_text);
  const headerVar =
    template.header_type === "text" && template.header_content
      ? (extractTemplateVariables(template.header_content)[0] ?? null)
      : null;
  const urlButtonSlots: UrlButtonSlot[] = [];
  (template.buttons ?? []).forEach((b, i) => {
    if (b.type === "URL" && extractVariableIndices(b.url).length > 0) {
      urlButtonSlots.push({ index: i, text: b.text, url: b.url });
    }
  });
  return { bodyVars, headerVar, urlButtonSlots };
}

export function TemplatePicker({
  open,
  onOpenChange,
  onSelect,
}: TemplatePickerProps) {
  const t = useTranslations("Inbox.templatePicker");

  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<MessageTemplate | null>(null);
  const [values, setValues] = useState<TemplateValues>(EMPTY_VALUES);
  // The bubbles show the time the message would arrive: when the picker opened.
  const [time, setTime] = useState("");
  const [timeFor, setTimeFor] = useState(false);
  if (open !== timeFor) {
    setTimeFor(open);
    if (open) setTime(new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  }

  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    (async () => {
      setLoading(true);
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        if (!cancelled) {
          setTemplates([]);
          setLoading(false);
        }
        return;
      }

      // Scope by RLS (message_templates_select → is_account_member), NOT by
      // user_id. Templates are account-owned, so filtering on the caller's
      // user_id hid templates that a teammate created — leaving them unable
      // to send approved templates in a shared account.
      const { data, error } = await supabase
        .from("message_templates")
        .select("*")
        .eq("status", "APPROVED")
        .order("created_at", { ascending: false });

      if (cancelled) return;
      if (error) {
        console.error("Failed to fetch templates:", error);
        setTemplates([]);
      } else {
        setTemplates((data as MessageTemplate[]) ?? []);
      }
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [open]);

  function resetSelection() {
    setSelected(null);
    setValues(EMPTY_VALUES);
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetSelection();
    onOpenChange(next);
  }

  // Every template opens on its own first, so a stray tap while scrolling
  // never sends anything: fill in its blanks (if any), check it, send.
  function pickTemplate(template: MessageTemplate) {
    const picked = collectVariableSlots(template);
    setSelected(template);
    setValues({ ...EMPTY_VALUES, body: new Array(picked.bodyVars.length).fill("") });
  }

  const slots = useMemo(
    () => (selected ? collectVariableSlots(selected) : null),
    [selected],
  );
  const filled = (v: string | undefined) => (v ?? "").trim().length > 0;
  const missing = slots
    ? slots.bodyVars.filter((_, i) => !filled(values.body[i])).length +
      (slots.headerVar !== null && !filled(values.header) ? 1 : 0) +
      slots.urlButtonSlots.filter((s) => !filled(values.buttons[s.index])).length
    : 0;
  const hasBlanks =
    !!slots &&
    (slots.bodyVars.length > 0 || slots.headerVar !== null || slots.urlButtonSlots.length > 0);
  const canConfirm = !!selected && missing === 0;

  function confirm() {
    if (!selected || !canConfirm) return;
    const sendValues: TemplateSendValues = { body: values.body.map((v) => v.trim()) };
    if (values.header.trim()) sendValues.headerText = values.header.trim();
    const buttonEntries = Object.entries(values.buttons).filter(([, v]) => filled(v));
    if (buttonEntries.length > 0) {
      sendValues.buttonParams = Object.fromEntries(
        buttonEntries.map(([k, v]) => [Number(k), v.trim()]),
      );
    }
    onSelect(selected, sendValues);
    handleOpenChange(false);
  }

  const bubbleLabels = {
    valueFor: (variable: string) => t("valueFor", { var: variable }),
    link: t("link"),
    image: t("headerImage"),
    video: t("headerVideo"),
    document: t("headerDocument"),
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden border-border bg-popover p-0 sm:max-w-3xl">
        <DialogHeader className="border-b border-border px-4 pt-4 pb-3 pr-10">
          <DialogTitle className="flex min-w-0 items-center gap-2 text-popover-foreground">
            <LayoutTemplate className="h-4 w-4 shrink-0 text-primary" />
            <span className="truncate">{selected ? selected.name : t("sendTemplate")}</span>
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {selected
              ? hasBlanks
                ? t("tapToFill")
                : t("checkAndSend")
              : t("pickTemplate")}
          </DialogDescription>
        </DialogHeader>

        {/* The chat wallpaper, so each template reads as the message it will be. */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-[#efeae2] px-4 py-4 dark:bg-[#0b141a]">
          {!selected ? (
            loading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-5 w-5 animate-spin text-[#008069]" />
              </div>
            ) : templates.length === 0 ? (
              <div className="mx-auto max-w-sm rounded-lg bg-white/90 p-6 text-center dark:bg-[#202c33]">
                <p className="text-sm text-[#111b21] dark:text-[#e9edef]">{t("noApprovedTemplates")}</p>
                <p className="mt-1 text-xs text-[#667781] dark:text-[#8696a0]">
                  {t("noApprovedTemplatesHint")}
                </p>
              </div>
            ) : (
              // Templates differ a lot in length, so they flow into columns
              // (one on phones, two on wider screens) instead of a grid whose
              // rows would stretch every card to the tallest one.
              <div className="columns-1 gap-4 sm:columns-2">
                {templates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    onClick={() => pickTemplate(template)}
                    className="group mb-4 block w-full break-inside-avoid rounded-lg pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-[#00a884]"
                  >
                    <span className="mb-1.5 flex min-w-0 items-center gap-1.5 pl-1">
                      <span className="truncate text-[12px] font-medium text-[#54656f] dark:text-[#aebac1]">
                        {template.name}
                      </span>
                      <Badge className="shrink-0 border-0 bg-white/70 px-1.5 text-[10px] text-[#54656f] dark:bg-[#202c33] dark:text-[#aebac1]">
                        {template.category}
                      </Badge>
                      {template.language && (
                        <span className="shrink-0 text-[10px] uppercase text-[#667781] dark:text-[#8696a0]">
                          {template.language}
                        </span>
                      )}
                    </span>
                    <span className="block transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:drop-shadow-md">
                      <TemplateBubble template={template} time={time} labels={bubbleLabels} />
                    </span>
                  </button>
                ))}
              </div>
            )
          ) : (
            <div className="mx-auto max-w-md pl-2">
              <TemplateBubble
                key={selected.id}
                template={selected}
                time={time}
                bodyKeys={slots?.bodyVars}
                headerKey={slots?.headerVar}
                urlButtonIndexes={slots?.urlButtonSlots.map((s) => s.index)}
                values={values}
                onChange={setValues}
                onSubmit={confirm}
                labels={bubbleLabels}
              />
            </div>
          )}
        </div>

        <DialogFooter className="m-0 flex-row items-center gap-2 border-t border-border px-4 py-3 sm:justify-between">
          {selected ? (
            <>
              <Button
                variant="outline"
                onClick={resetSelection}
                className="border-border text-popover-foreground hover:bg-muted"
              >
                <ArrowLeft className="h-4 w-4" />
                {t("back")}
              </Button>
              <div className="ml-auto flex items-center gap-3">
                {missing > 0 && (
                  <span className="text-xs text-muted-foreground">
                    {t("fieldsLeft", { count: missing })}
                  </span>
                )}
                <Button
                  disabled={!canConfirm}
                  onClick={confirm}
                  className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                  {t("send")}
                </Button>
              </div>
            </>
          ) : (
            <Button
              variant="outline"
              onClick={() => handleOpenChange(false)}
              className="ml-auto border-border text-popover-foreground hover:bg-muted"
            >
              {t("cancel")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const EMPTY_VALUES: TemplateValues = { body: [], header: "", buttons: {} };
