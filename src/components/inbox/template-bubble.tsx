"use client";

import { Fragment, useEffect, useRef } from "react";
import type { MessageTemplate, TemplateButton } from "@/types";
import {
  Copy,
  ExternalLink,
  FileText,
  ImageIcon,
  Phone,
  Reply,
  Video,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  templateSegments,
  type TemplateSegment,
} from "@/lib/whatsapp/template-format";

/**
 * A template drawn the way the customer sees it in WhatsApp: a white bubble
 * with a tail, bold header, body, grey footer and time, and the buttons
 * under a divider. In `edit` mode every {{variable}} becomes a field typed
 * straight into the message, where the value will appear.
 */

export interface TemplateValues {
  body: string[];
  header: string;
  buttons: Record<number, string>;
}

interface TemplateBubbleProps {
  template: MessageTemplate;
  /** Time shown in the bubble's corner. */
  time: string;
  /** Body variable keys, in the order `values.body` follows. */
  bodyKeys?: string[];
  headerKey?: string | null;
  /** Indexes of URL buttons whose link ends in a variable. */
  urlButtonIndexes?: number[];
  /** Present in edit mode: the values typed so far. */
  values?: TemplateValues;
  onChange?: (values: TemplateValues) => void;
  /** Enter on the last field. */
  onSubmit?: () => void;
  labels: {
    valueFor: (variable: string) => string;
    link: string;
    image: string;
    video: string;
    document: string;
  };
}

const BUTTON_ICONS: Record<TemplateButton["type"], LucideIcon> = {
  QUICK_REPLY: Reply,
  URL: ExternalLink,
  PHONE_NUMBER: Phone,
  COPY_CODE: Copy,
};

export function TemplateBubble({
  template,
  time,
  bodyKeys = [],
  headerKey = null,
  urlButtonIndexes = [],
  values,
  onChange,
  onSubmit,
  labels,
}: TemplateBubbleProps) {
  const editing = !!values && !!onChange;
  const rootRef = useRef<HTMLDivElement>(null);

  // Opening a template to fill puts the cursor in its first blank. A
  // fine pointer only: on phones the keyboard would cover the message.
  useEffect(() => {
    if (!editing || !window.matchMedia("(pointer: fine)").matches) return;
    rootRef.current?.querySelector<HTMLElement>("[data-slot]")?.focus();
    // Only when the bubble first appears, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Enter moves to the next field, or sends from the last one.
  function next(from: HTMLElement) {
    const slots = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>("[data-slot]") ?? []),
    ];
    const after = slots[slots.indexOf(from) + 1];
    if (after) after.focus();
    else onSubmit?.();
  }

  // Draws text pieces; `slotFor` turns a variable into a field (or null to
  // leave it as a {{chip}}). A variable used twice is typed once: later
  // copies just mirror the value.
  function renderSegments(
    segments: TemplateSegment[],
    slotFor: (key: string) => { value: string; set: (v: string) => void } | null,
  ) {
    const seen = new Set<string>();
    return segments.map((seg, i) => {
      const style = cn(
        seg.bold && "font-semibold",
        seg.italic && "italic",
        seg.strike && "line-through",
      );
      if (seg.kind === "text") {
        return (
          <span key={i} className={style || undefined}>
            {seg.text}
          </span>
        );
      }
      const slot = editing ? slotFor(seg.key) : null;
      const variable = `{{${seg.key}}}`;
      if (!slot) {
        return (
          <span
            key={i}
            className={cn(
              "rounded bg-[#e7f3ef] px-1 text-[#008069] dark:bg-[#00a884]/15 dark:text-[#00a884]",
              style,
            )}
          >
            {variable}
          </span>
        );
      }
      if (seen.has(seg.key)) {
        return (
          <span
            key={i}
            className={cn(
              "rounded px-0.5",
              slot.value
                ? "bg-[#d9fdd3] dark:bg-[#005c4b]"
                : "bg-[#e7f3ef] text-[#8696a0] dark:bg-[#00a884]/15",
              style,
            )}
          >
            {slot.value || variable}
          </span>
        );
      }
      seen.add(seg.key);
      return (
        <InlineField
          key={i}
          value={slot.value}
          onChange={slot.set}
          placeholder={variable}
          label={labels.valueFor(variable)}
          onEnter={next}
          className={style}
        />
      );
    });
  }

  const bodySlot = (key: string) => {
    const index = bodyKeys.indexOf(key);
    if (index < 0 || !values || !onChange) return null;
    return {
      value: values.body[index] ?? "",
      set: (v: string) => {
        const body = [...values.body];
        body[index] = v;
        onChange({ ...values, body });
      },
    };
  };
  const headerSlot = (key: string) =>
    key === headerKey && values && onChange
      ? { value: values.header, set: (v: string) => onChange({ ...values, header: v }) }
      : null;

  const headerType = template.header_type;
  const buttons = template.buttons ?? [];

  return (
    <div
      ref={rootRef}
      className="relative w-full rounded-[7.5px] rounded-tl-none bg-white text-[14.2px] leading-[19px] text-[#111b21] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)] dark:bg-[#202c33] dark:text-[#e9edef]"
    >
      {/* The tail, as WhatsApp draws it on a received message. */}
      <svg
        viewBox="0 0 8 13"
        aria-hidden
        className="absolute top-0 -left-2 h-[13px] w-2 fill-white dark:fill-[#202c33]"
      >
        <path d="M1.533 3.568 8 12.193V1H2.812C1.042 1 .474 2.156 1.533 3.568z" />
      </svg>

      <div className="px-[9px] pt-[6px] pb-[8px]">
        {headerType === "text" && template.header_content && (
          <p className="mb-1 break-words text-[15px] font-bold">
            {renderSegments(templateSegments(template.header_content), headerSlot)}
          </p>
        )}
        {headerType && headerType !== "text" && (
          <HeaderMedia
            type={headerType}
            url={template.header_media_url}
            labels={labels}
          />
        )}

        <p className="whitespace-pre-wrap break-words">
          {renderSegments(templateSegments(template.body_text), bodySlot)}
        </p>

        <div className="mt-1 flex items-end justify-between gap-3">
          <span className="min-w-0 break-words text-[13px] text-[#667781] dark:text-[#8696a0]">
            {template.footer_text}
          </span>
          <span className="shrink-0 text-[11px] text-[#667781] dark:text-[#8696a0]">
            {time}
          </span>
        </div>
      </div>

      {buttons.length > 0 && (
        <div className="border-t border-[#e9edef] dark:border-[#313d45]">
          {buttons.map((button, i) => {
            const Icon = BUTTON_ICONS[button.type];
            const editableUrl =
              editing && button.type === "URL" && urlButtonIndexes.includes(i);
            return (
              <div
                key={i}
                className="border-t border-[#e9edef] first:border-t-0 dark:border-[#313d45]"
              >
                <div className="flex items-center justify-center gap-1.5 px-3 py-[10px] text-[14px] font-medium text-[#008069] dark:text-[#00a884]">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="truncate">{button.text}</span>
                </div>
                {editableUrl && values && onChange && (
                  <p className="-mt-1 break-all px-3 pb-2 text-center text-[12px] text-[#667781] dark:text-[#8696a0]">
                    {labels.link}:{" "}
                    {button.url.split(/(\{\{1\}\})/).map((part, j) =>
                      part === "{{1}}" ? (
                        <InlineField
                          key={j}
                          value={values.buttons[i] ?? ""}
                          onChange={(v) =>
                            onChange({ ...values, buttons: { ...values.buttons, [i]: v } })
                          }
                          placeholder="{{1}}"
                          label={labels.valueFor(`${button.text} {{1}}`)}
                          onEnter={next}
                        />
                      ) : (
                        <Fragment key={j}>{part}</Fragment>
                      ),
                    )}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function HeaderMedia({
  type,
  url,
  labels,
}: {
  type: "image" | "video" | "document";
  url?: string;
  labels: TemplateBubbleProps["labels"];
}) {
  if (type === "image" && url) {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- Meta-hosted sample media, any host
      <img
        src={url}
        alt=""
        className="mb-1.5 max-h-48 w-full rounded-[6px] object-cover"
      />
    );
  }
  const Icon = type === "image" ? ImageIcon : type === "video" ? Video : FileText;
  const label =
    type === "image" ? labels.image : type === "video" ? labels.video : labels.document;
  return (
    <div className="mb-1.5 flex h-28 w-full flex-col items-center justify-center gap-1 rounded-[6px] bg-[#f0f2f5] text-[12px] text-[#667781] dark:bg-[#111b21] dark:text-[#8696a0]">
      <Icon className="h-7 w-7" />
      {label}
    </div>
  );
}

/**
 * A blank typed into the message itself. Uncontrolled while focused (React
 * never re-renders its text, so the caret doesn't jump); outside changes,
 * such as starting over, are copied in.
 */
function InlineField({
  value,
  onChange,
  placeholder,
  label,
  onEnter,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  onEnter: (from: HTMLElement) => void;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.textContent !== value) {
      ref.current.textContent = value;
    }
  }, [value]);

  return (
    <span
      ref={ref}
      data-slot
      role="textbox"
      aria-label={label}
      tabIndex={0}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      data-placeholder={placeholder}
      // Meta rejects parameters with line breaks, so a value stays on one line.
      onInput={(e) => onChange((e.currentTarget.textContent ?? "").replace(/\s*\n\s*/g, " "))}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onEnter(e.currentTarget);
        }
      }}
      className={cn(
        "inline-block min-w-[2.5ch] max-w-full cursor-text rounded-[4px] px-1 align-baseline whitespace-pre-wrap break-words outline-none",
        "bg-[#d9fdd3] ring-1 ring-[#00a884]/50 focus:bg-white focus:ring-2 focus:ring-[#00a884] dark:bg-[#005c4b] dark:focus:bg-[#111b21]",
        "empty:bg-[#fff6d6] empty:ring-[#e9b200]/70 empty:before:text-[#8696a0] empty:before:content-[attr(data-placeholder)] dark:empty:bg-[#3b3520]",
        className,
      )}
    />
  );
}
