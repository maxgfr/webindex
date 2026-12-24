// Firecrawl's Markdown, brought to the shapes the built-in reader writes.
//
// A page read through Firecrawl comes back as Markdown, whatever the caller
// asked for. In `--format text` that meant link targets, image URLs and
// emphasis markers on every line — 1.2 to 2 times the characters of the same
// page read by the built-in reader, for the same words — and a first line or
// two of chrome the built-in reader drops ("[Skip to content](#start)",
// "[Jump to content](…)", a "### Navigation" block of links). Two pure steps:
//
//   - `dropSkipChrome` removes that chrome from the TOP of the page, in both
//     formats. Conservative by construction: only leading lines, only what is
//     worded as a skip link or is a navigation heading over nothing but links,
//     and it stops at the first line that is anything else.
//   - `markdownToText` flattens Markdown into htmlToText's shape: headings kept
//     as `#` lines, every other block one line per paragraph, list item or
//     table cell, links reduced to their label, images dropped, emphasis and
//     code markers removed, code blocks kept literally, no blank lines.
//
// No regular expression here backtracks over a line: links, images and code
// spans are read by a scanner that never looks further than the bracket or the
// backtick run it is closing, and the regexes that remain are anchored and
// have no nested quantifiers.

import { decodeMarkdownEntities } from "./entities.js";

// ── Inline scanning ─────────────────────────────────────────────────────────

// The longest link label and destination looked for. Far past any real one.
const LABEL_MAX = 2000;
const DESTINATION_MAX = 8000;

/** The index just past the `]` closing the `[` at `open`, or -1. Nesting kept to a few levels. */
function closeBracket(s: string, open: number): number {
  let depth = 0;
  // Bounded, so a line of unclosed brackets costs a fixed scan per bracket.
  const stop = Math.min(s.length, open + LABEL_MAX);
  for (let i = open; i < stop; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") {
      if (++depth > 4) return -1;
    } else if (c === "]") {
      if (--depth === 0) return i + 1;
    } else if (c === "\n") return -1;
  }
  return -1;
}

/** The index just past the `)` closing a link destination opened at `open` (a `(`), or -1. */
function closeDestination(s: string, open: number): number {
  let depth = 0;
  let quote = "";
  const stop = Math.min(s.length, open + DESTINATION_MAX);
  for (let i = open; i < stop; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "\n") return -1;
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    // A title: `(url "title")`. Only after whitespace, so a quote inside a URL stays part of it.
    if ((c === '"' || c === "'") && /\s/.test(s[i - 1] ?? "")) {
      quote = c;
      continue;
    }
    if (c === "(") {
      if (++depth > 8) return -1;
    } else if (c === ")") {
      if (--depth === 0) return i + 1;
    }
  }
  return -1;
}

/** A reference after a label — `[ref]` or `[]` — or -1. */
function closeReference(s: string, open: number): number {
  if (s[open] !== "[") return -1;
  const end = s.indexOf("]", open);
  if (end < 0 || end - open > LABEL_MAX || s.slice(open + 1, end).includes("[")) return -1;
  return end + 1;
}

// Characters the scanner sets aside while emphasis markers are removed, and
// puts back after: a code span's text and an escaped character are literal.
const LITERAL_OPEN = "\uE000";
const LITERAL_CLOSE = "\uE001";
const AUTOLINK = /^<([a-z][a-z0-9+.-]{1,31}:[^<>\s]*)>/i;
const INLINE_HTML = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/;
const HTML_COMMENT_END = "-->";
const ASCII_PUNCT = /[!-/:-@[-`{-~]/;

/** One link or image starting at `i` (a `[`, or the `!` of `![`): where it ends and its label, or undefined. */
function linkAt(s: string, i: number): { end: number; label: string; image: boolean } | undefined {
  const image = s[i] === "!";
  const open = image ? i + 1 : i;
  const close = closeBracket(s, open);
  if (close < 0) return undefined;
  const label = s.slice(open + 1, close - 1);
  if (s[close] === "(") {
    const end = closeDestination(s, close);
    if (end > 0) return { end, label, image };
  }
  const ref = closeReference(s, close);
  if (ref > 0) return { end: ref, label, image };
  return undefined;
}

/**
 * Links reduced to their label, images dropped, code spans and escapes set
 * aside as literals, autolinks to their address, inline HTML and comments
 * dropped. Adjacent links keep a space between them, as htmlToText's do.
 */
function scanInline(s: string, literals: string[], depth = 0): string {
  // A literal is written as its index between the markers: one non-space
  // token to the emphasis rules, whatever it holds.
  const literal = (text: string): string => `${LITERAL_OPEN}${literals.push(text) - 1}${LITERAL_CLOSE}`;
  let out = "";
  let lastLinkEnd = -1;
  const unclosed = new Set<number>();
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && ASCII_PUNCT.test(s[i + 1]!)) {
      out += literal(s[i + 1]!);
      i += 2;
      continue;
    }
    if (c === "`") {
      let n = 0;
      while (s[i + n] === "`") n++;
      const fence = "`".repeat(n);
      // A closing run must be exactly as long as the opening one. A length
      // already found unclosed from an earlier point is unclosed from here too.
      let close = unclosed.has(n) ? -1 : s.indexOf(fence, i + n);
      while (close >= 0) {
        let m = close;
        while (s[m] === "`") m++;
        if (m - close === n) break;
        close = s.indexOf(fence, m);
      }
      if (close < 0) {
        unclosed.add(n);
        out += fence;
        i += n;
        continue;
      }
      let code = s.slice(i + n, close);
      if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      out += literal(code);
      i = close + n;
      continue;
    }
    if ((c === "[" || (c === "!" && s[i + 1] === "[")) && depth < 4) {
      const link = linkAt(s, i);
      if (link) {
        if (!link.image) {
          const label = scanInline(link.label, literals, depth + 1);
          if (label.trim()) out += (lastLinkEnd === i && out && !/\s$/.test(out) ? " " : "") + label;
        }
        i = lastLinkEnd = link.end;
        continue;
      }
    }
    if (c === "<") {
      const rest = s.slice(i, i + 2048);
      if (rest.startsWith("<!--")) {
        const end = s.indexOf(HTML_COMMENT_END, i + 4);
        i = end < 0 ? s.length : end + HTML_COMMENT_END.length;
        continue;
      }
      const auto = AUTOLINK.exec(rest);
      if (auto) {
        out += auto[1]!.replace(/^mailto:/i, "");
        i += auto[0].length;
        continue;
      }
      const tag = INLINE_HTML.exec(rest);
      if (tag) {
        out += /^<br\b/i.test(tag[0]) ? " " : "";
        i += tag[0].length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

// Emphasis markers: a run of `*` or `_` (up to three) or `~~` that opens on a
// non-space or closes after one. `_` only at a word's edge, as CommonMark has
// it, so snake_case survives; a `*` with space on both sides is arithmetic.
const STAR_EMPHASIS = /(?<![\\*])\*{1,3}(?=[^\s*])|(?<=[^\s*])\*{1,3}(?!\*)/g;
const UNDERSCORE_EMPHASIS = /(?<![\p{L}\p{N}_])_{1,3}(?=[^\s_])|(?<=[^\s_])_{1,3}(?![\p{L}\p{N}_])/gu;
const STRIKE = /~~(?=\S)|(?<=\S)~~/g;
const LITERALS = /\uE000(\d+)\uE001/g;

/** One line's inline Markdown as plain text. */
export function inlineText(s: string): string {
  const literals: string[] = [];
  const flat = scanInline(s, literals).replace(STAR_EMPHASIS, "").replace(UNDERSCORE_EMPHASIS, "").replace(STRIKE, "");
  return decodeMarkdownEntities(flat)
    .replace(LITERALS, (_, i: string) => literals[Number(i)] ?? "")
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
}

// ── Blocks ──────────────────────────────────────────────────────────────────

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/;
const ATX_CLOSE = /[ \t]+#+[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*\S+/;
const BLOCKQUOTE = /^ {0,3}>[ \t]?/;
const LIST_MARKER = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const TASK_BOX = /^\[[ xX]\][ \t]+/;
const TABLE_DELIMITER = /^[ \t]*(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;
const FRONT_MATTER_LINE = /^(?:[\w-]+:(?:[ \t].*)?|[ \t]+\S.*|- .*)?$/;

/** A table row's cells, split on the pipes that are not escaped or inside a code span. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let code = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && line[i + 1] === "|") {
      cell += "|";
      i++;
      continue;
    }
    if (c === "`") code = code ? 0 : 1;
    if (c === "|" && !code) {
      cells.push(cell);
      cell = "";
      continue;
    }
    cell += c;
  }
  cells.push(cell);
  // The pipes at a row's edges open and close it; they hold no cell.
  if (line.trim().startsWith("|")) cells.shift();
  if (line.trim().endsWith("|") && !line.trim().endsWith("\\|")) cells.pop();
  return cells;
}

/** Leading YAML front matter's extent (`---` … `---`), as line indexes, when the text opens with one. */
function frontMatter(lines: readonly string[]): { start: number; end: number } | undefined {
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < Math.min(lines.length, 60); i++) {
    if (lines[i]!.trim() === "---") return i > 1 ? { start: 0, end: i } : undefined;
    if (!FRONT_MATTER_LINE.test(lines[i]!)) return undefined;
  }
  return undefined;
}

/**
 * Markdown flattened to the built-in reader's text shape (see htmlToText): one
 * line per heading (`#` kept), paragraph, list item and table cell, links to
 * their label, images gone, emphasis and code markers gone, fenced code kept
 * line for line, no blank lines.
 */
export function markdownToText(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  // The paragraph being gathered: CommonMark joins a paragraph's lines into one.
  let para: string[] = [];
  const flush = (): void => {
    if (!para.length) return;
    const text = inlineText(para.join(" "));
    if (text) out.push(text);
    para = [];
  };
  const front = frontMatter(lines);
  let fence: string | undefined;
  let table = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (front && i <= front.end) {
      if (i > front.start && i < front.end && line.trim()) out.push(line.trim());
      continue;
    }
    if (fence !== undefined) {
      const close = FENCE.exec(line);
      if (close && close[1]![0] === fence[0] && close[1]!.length >= fence.length && !line.trim().slice(close[1]!.length).trim()) fence = undefined;
      else out.push(line);
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      flush();
      fence = open[1];
      continue;
    }
    if (!line.trim()) {
      flush();
      table = false;
      continue;
    }
    // A setext underline turns the paragraph above it into a heading.
    const setext = SETEXT.exec(line);
    if (setext && para.length) {
      const text = inlineText(para.join(" "));
      para = [];
      if (text) out.push(`${setext[1]![0] === "=" ? "#" : "##"} ${text}`);
      continue;
    }
    if (THEMATIC_BREAK.test(line) || REFERENCE_DEFINITION.test(line)) {
      flush();
      continue;
    }
    // Block containers: quotes and list items prefix their lines; the text stays.
    let container = false;
    for (let guard = 0; guard < 8; guard++) {
      const quote = BLOCKQUOTE.exec(line);
      if (quote) {
        line = line.slice(quote[0].length);
        container = true;
        continue;
      }
      const item = LIST_MARKER.exec(line);
      if (item) {
        line = line.slice(item[0].length).replace(TASK_BOX, "");
        container = true;
        // A list item is a block of its own: it never continues the paragraph above.
        flush();
        continue;
      }
      break;
    }
    if (!line.trim()) continue;
    const atx = ATX.exec(line);
    if (atx) {
      flush();
      table = false;
      const text = inlineText(atx[2]!.replace(ATX_CLOSE, ""));
      if (text) out.push(`${atx[1]} ${text}`);
      continue;
    }
    // A table: a header row over a delimiter row, then every row with a pipe
    // until one without. One line per cell, as htmlToText writes a <td>.
    if (!container && line.includes("|") && (table || (TABLE_DELIMITER.test(lines[i + 1] ?? "") && lines[i + 1]!.includes("|")))) {
      flush();
      table = true;
      if (TABLE_DELIMITER.test(line)) continue;
      for (const cell of tableCells(line)) {
        const text = inlineText(cell);
        if (text) out.push(text);
      }
      continue;
    }
    table = false;
    if (container) flush();
    para.push(line.trim());
    if (container) flush();
  }
  flush();
  return out.join("\n");
}

// ── Skip-link chrome at the top ─────────────────────────────────────────────

// A skip link's label, as accessibility templates word it. Whole label only.
const SKIP_LABEL =
  /^(?:(?:skip|jump)(?: directly)? to (?:the )?(?:main |page |primary )?(?:content|navigation|nav|search|menu|footer|main)(?: content)?|skip navigation|skip to main|(?:aller|passer|accéder) (?:directement )?au (?:contenu|menu)(?: principal)?|(?:direkt )?zum inhalt(?: springen)?|(?:saltar|ir) al contenido(?: principal)?)$/i;
// A navigation heading: "Navigation", "Navigation menu", "Site navigation".
const NAV_HEADING = /^ {0,3}#{1,6}[ \t]+(?:site |main |primary )?navigation(?: menu)?[ \t]*#*[ \t]*$/i;
// What may sit between the links of a navigation line: separators and breadcrumbs.
const NAV_FILLER = /^[\s|·•»›/>–—-]*$/;
// Words a navigation list carries beside its links (Python's "Theme" switcher).
const NAV_WORD_MAX = 24;

/** A line's links and what is left of it once they are gone, for a line that has at least one link. */
function linksOf(line: string): { labels: string[]; rest: string } | undefined {
  const labels: string[] = [];
  let rest = "";
  for (let i = 0; i < line.length; ) {
    if (line[i] === "[" || (line[i] === "!" && line[i + 1] === "[")) {
      const link = linkAt(line, i);
      if (link) {
        labels.push(link.image ? "" : inlineText(link.label));
        i = link.end;
        continue;
      }
    }
    rest += line[i];
    i++;
  }
  return labels.length ? { labels, rest } : undefined;
}

/** A line, list marker and emphasis aside. */
const bare = (line: string): string => line.replace(LIST_MARKER, "").trim();

/** A line that is nothing but skip links ("[Skip to content](#main)"), or a skip link's words alone. */
function isSkipLine(line: string): boolean {
  const t = bare(line);
  const links = linksOf(t);
  if (links) return NAV_FILLER.test(links.rest) && links.labels.every((l) => SKIP_LABEL.test(l));
  return t.length <= 48 && SKIP_LABEL.test(inlineText(t));
}

/** A line of a navigation block: list item or not, links and separators, or one short word beside them. */
function isNavLine(line: string): boolean {
  const t = bare(line);
  if (!t) return true;
  const links = linksOf(t);
  if (links) return NAV_FILLER.test(links.rest) || inlineText(links.rest).length <= NAV_WORD_MAX;
  // A list item with no link: a separator or a single short word ("Theme |").
  return LIST_MARKER.test(line) && (NAV_FILLER.test(t) || (inlineText(t).length <= NAV_WORD_MAX && !/[.!?]$/.test(t)));
}

/**
 * Markdown without the skip-link chrome at its top: lines that are only skip
 * links ("[Skip to content](#start)", "- [Skip to search](#search)"), the same
 * words as plain text ("Skip to main content"), and a leading "Navigation"
 * heading whose block holds nothing but links. Only ever the leading lines —
 * it stops at the first line that is anything else — and a navigation block
 * is dropped only when it ends at a heading, so no body text goes with it.
 */
export function dropSkipChrome(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  for (;;) {
    while (i < lines.length && !lines[i]!.trim()) i++;
    if (i >= lines.length) break;
    if (isSkipLine(lines[i]!)) {
      i++;
      continue;
    }
    if (NAV_HEADING.test(lines[i]!)) {
      let j = i + 1;
      let links = 0;
      while (j < lines.length && !ATX.test(lines[j]!) && isNavLine(lines[j]!)) {
        if (linksOf(bare(lines[j]!))) links++;
        j++;
      }
      // Only a block of links that ends where a heading starts: anything else
      // means the "Navigation" heading was over something that is not links.
      if (links > 0 && j < lines.length && ATX.test(lines[j]!)) {
        i = j;
        continue;
      }
    }
    break;
  }
  return i === 0 ? md : lines.slice(i).join("\n");
}
