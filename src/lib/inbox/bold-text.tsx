import { Fragment, type ReactNode } from 'react';

// WhatsApp bold: *text* on one line, stars touching the words, not inside a word.
const BOLD = /(?<![\p{L}\p{N}*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\p{L}\p{N}*])/gu;

/** Show WhatsApp's *bold* as bold, like the customer sees it. */
export function boldText(text: string): ReactNode {
  // split() keeps the captured group, so every odd part is a bold one.
  const parts = text.split(BOLD);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? <strong key={i}>{part}</strong> : <Fragment key={i}>{part}</Fragment>,
  );
}

/** The text without the bold stars, for one-line previews. */
export function withoutBoldStars(text: string): string {
  return text.replace(BOLD, '$1');
}
