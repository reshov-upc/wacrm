/**
 * Splits template text into pieces for drawing it the way WhatsApp shows it:
 * plain text runs with WhatsApp's *bold*, _italic_ and ~strike~ applied (the
 * markers themselves hidden), and {{variable}} slots, which carry the style
 * of the text around them (so `*{{1}}*` is a bold slot).
 */
export interface TextStyle {
  bold: boolean;
  italic: boolean;
  strike: boolean;
}

export type TemplateSegment =
  | ({ kind: "text"; text: string } & TextStyle)
  | ({ kind: "var"; key: string } & TextStyle);

const VARIABLE = /\{\{([A-Za-z0-9_]+)\}\}/g;
const MARKERS: [string, keyof TextStyle][] = [
  ["*", "bold"],
  ["_", "italic"],
  ["~", "strike"],
];

export function templateSegments(text: string): TemplateSegment[] {
  // Scan for formatting with every variable blanked out, so the underscore
  // in a named variable ({{customer_name}}) is never read as italics.
  const masked = text.replace(VARIABLE, (m) => "\u0000".repeat(m.length));
  const styles: TextStyle[] = Array.from({ length: text.length }, () => ({
    bold: false,
    italic: false,
    strike: false,
  }));
  const hidden = new Array<boolean>(text.length).fill(false);

  for (const [marker, style] of MARKERS) {
    // Only * needs escaping; with the u flag, \_ and \~ are syntax errors.
    const m = marker === "*" ? "\\*" : marker;
    // An opening marker at the start or after a non-word character, text
    // that doesn't start or end with a space, and a closing marker followed
    // by the end or a non-word character — WhatsApp's own rule, roughly.
    const pattern = new RegExp(
      `(^|[^\\p{L}\\p{N}])${m}(?=\\S)([^${m}\\n]*?\\S)${m}(?=$|[^\\p{L}\\p{N}])`,
      "gu",
    );
    for (const match of masked.matchAll(pattern)) {
      const open = (match.index ?? 0) + match[1].length;
      const close = open + 1 + match[2].length;
      hidden[open] = true;
      hidden[close] = true;
      for (let i = open + 1; i < close; i++) styles[i][style] = true;
    }
  }

  const segments: TemplateSegment[] = [];
  const pushText = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      if (hidden[i]) continue;
      const style = styles[i];
      const last = segments[segments.length - 1];
      if (
        last?.kind === "text" &&
        last.bold === style.bold &&
        last.italic === style.italic &&
        last.strike === style.strike
      ) {
        last.text += text[i];
      } else {
        segments.push({ kind: "text", text: text[i], ...style });
      }
    }
  };

  let cursor = 0;
  for (const match of text.matchAll(VARIABLE)) {
    const start = match.index ?? 0;
    pushText(cursor, start);
    segments.push({ kind: "var", key: match[1], ...styles[start] });
    cursor = start + match[0].length;
  }
  pushText(cursor, text.length);
  return segments;
}
