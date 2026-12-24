// HTML scanning primitives shared by the readers of markup: htmlToText and
// extractMainHtml in fetch.ts, extractTables, pageMetadata.
//
// Internal on purpose — index.ts does not re-export this module, so nothing
// here is public API and it can change with its callers. What it holds is the
// part each reader kept re-deriving and getting subtly different: which tags
// break a line, what one tag looks like, and how to drop a whole element
// without a DOM.
//
// Every pattern here is linear on adversarial input. That is the constraint
// that shaped them, and the comments say where it bites.

import { decodeEntities } from "./entities.js";

// Tags whose opening or closing marks a line break in extracted text.
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "p",
  "div",
  "section",
  "article",
  "li",
  "tr",
  "td",
  "th",
  "ul",
  "ol",
  "pre",
  "blockquote",
  "table",
  "caption",
  "dl",
  "dt",
  "dd",
  "header",
  "footer",
  "nav",
  "aside",
  "main",
  "search",
  "figure",
  "figcaption",
  "details",
  "summary",
  "address",
  "form",
  "fieldset",
  "legend",
  "hgroup",
  "center",
  "dialog",
  "menu",
]);

// Phrasing elements, which a browser renders with no whitespace of their own:
// H<sub>2</sub>O is "H2O", and "Perry White</a>, said" has no space before the
// comma. Anything neither block nor inline (img, input, button, an unknown or
// custom element) is safest read as a space.
export const INLINE_TAGS: ReadonlySet<string> = new Set([
  "a",
  "abbr",
  "acronym",
  "b",
  "bdi",
  "bdo",
  "big",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "nobr",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr",
]);

// What a tag holds after its name, to the `>` that ends it: a `>` inside a quoted
// attribute value does not. A quote opens a value after a "=" and nowhere else,
// as in a browser: paired with the next one on the page, the stray quote of
// `<a href="x"">` hid this tag and every one up to there.
export const TAG_REST = `[^<>=]*(?:=(?:\\s*(?:"[^"]*"|'[^']*')|(?!\\s*["']))[^<>=]*)*>`;

// One tag, opening or closing. The unquoted runs exclude `<` as well as `>`, and that is what keeps
// the scan linear: prose like "if a<b then" has no `>` after its `<`, and a
// run allowed to cross `<` read from EVERY such `<` to the end of the page —
// O(n²), a minute of CPU for one hostile megabyte.
export const TAG_RE = new RegExp(`<[a-zA-Z!/?]${TAG_REST}`, "g");
// The fallback for a tag whose quotes never balance. Stops at the next `<` for
// the same reason.
export const LOOSE_TAG_RE = /<[a-zA-Z!/?][^<>]*>/g;

/** The lower-cased element name of a tag, "" for a comment or a doctype. */
export const tagName = (tag: string): string => /^<\/?([a-zA-Z][^\s/>]*)/.exec(tag)?.[1]?.toLowerCase() ?? "";

// An end tag closes its element whatever follows its name: `</script foo="1">`
// read as no end tag at all took the rest of the page with it.
const closeTagSource = (name: string): string => `</${name}(?=[\\s/>])[^<>]*>`;

// `</name>` regexes, compiled once per element name.
const CLOSE_TAG_RE = new Map<string, RegExp>();
export function closeTagRe(name: string): RegExp {
  let re = CLOSE_TAG_RE.get(name);
  if (!re) CLOSE_TAG_RE.set(name, (re = new RegExp(closeTagSource(name), "gi")));
  return re;
}

/**
 * The attributes of one tag, names lower-cased, first occurrence winning.
 *
 * A name only starts where the previous character is a delimiter: without the
 * lookbehind, a tag holding one long unbroken run and no `=` was re-scanned from
 * every character of the run.
 */
export function htmlAttributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tag.matchAll(/(?<![^\s"'<>/=])([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// RCDATA, stepped over whole: a browser reads everything up to `</title>` as
// text, so a "<script>" written in a title opens nothing. Taken for an opener,
// it paired with the head's real </script> and deleted the title and the
// canonical after it.
const RCDATA_ELEMENTS: ReadonlySet<string> = new Set(["title"]);

// Foreign elements, the only ones a trailing "/>" closes in HTML: `<svg/>` is
// empty, where `<script/>` still runs to its `</script>`.
const SELF_CLOSING_FOREIGN: ReadonlySet<string> = new Set(["svg", "math"]);

// What a head may hold. The first tag that is none of these ends a head whose
// </head> was omitted, as a browser ends it (`<body` included).
const HEAD_CONTENT: ReadonlySet<string> = new Set(["title", "meta", "link", "base", "style", "script", "noscript", "template"]);
const HEAD_RAW: ReadonlySet<string> = new Set(["title", "style", "script", "noscript", "template"]);

/** Where a head with no `</head>` ends, or -1 when its own content never closes. */
function implicitHeadEnd(html: string, from: number): number {
  const re = new RegExp(TAG_RE.source, "g");
  re.lastIndex = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[0];
    if (tag[1] === "/" || tag[1] === "!" || tag[1] === "?") continue;
    const name = tagName(tag);
    if (!HEAD_CONTENT.has(name)) return m.index;
    if (!HEAD_RAW.has(name) || tag.endsWith("/>")) continue;
    const close = closeTagRe(name);
    close.lastIndex = re.lastIndex;
    const c = close.exec(html);
    if (!c) return -1;
    re.lastIndex = c.index + c[0].length;
  }
  return -1;
}

/**
 * Replace every comment and every `<name …>…</name>` element among `names`
 * with a space, content and all.
 *
 * Comments and elements go in ONE left-to-right pass, so whichever opens first
 * owns the text up to its own close. Two separate passes get one of the two
 * orders wrong: comments first lets a script containing "<!--" swallow the
 * prose after it; elements first lets "<!-- <script> -->" pair with a real
 * </script> further down and delete the article in between.
 *
 * The pass steps over every other tag whole, quoted values and all, so an
 * opener QUOTED in an attribute — alt="how a <script> tag works" — is text, as
 * it is to a browser. Searched for bare, it ran to the end of the page. The
 * bare opener is still the fallback for a tag that never closes, such as a
 * script cut off by a size cap inside its own tag.
 *
 * Linear by construction. The close is searched forward from its opener, and a
 * search that fails proves no close exists anywhere after it — so that name is
 * never searched for again, rather than once per opener (which is what made the
 * lazy `[\s\S]*?</nav>` regex quadratic on a page of unclosed openers). An
 * element in `toEof` with no close runs to the end of the input instead, the
 * browser's own rule for a raw-text element such as a script cut off by a size
 * cap; the others keep their content, as they always did.
 */
export function dropElements(html: string, names: readonly string[], toEof: ReadonlySet<string> = new Set()): string {
  // Nothing to drop is the common case for a second pass over a copy already
  // cleaned, and for a fragment: one scan for an opener, not one per tag.
  if (!new RegExp(`<!--|<(?:${names.join("|")})(?=[\\s/>])`, "i").test(html)) return html;
  const drop = new Set(names);
  const open = new RegExp(`<!--|${TAG_RE.source}|<(${names.join("|")})(?=[\\s/>])`, "gi");
  const unclosed = new Set<string>();
  // Names whose close was searched for and is absent: never searched again.
  const noClose = new Set<string>();
  let nested = true;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(html))) {
    const tag = m[0];
    const name = m[1]?.toLowerCase() ?? (tag === "<!--" ? "!--" : tag[1] === "/" ? "" : tagName(tag));
    const opaque = !drop.has(name) && RCDATA_ELEMENTS.has(name);
    if ((name !== "!--" && !drop.has(name) && !opaque) || unclosed.has(name)) continue;
    let end: number;
    if (!m[1] && SELF_CLOSING_FOREIGN.has(name) && tag.endsWith("/>")) {
      // `<svg/>` is a whole, empty element: its close is the NEXT svg's.
      end = m.index + tag.length;
    } else if (name === "!--") {
      // From +2, so the degenerate `<!-->` closes itself as the spec says.
      const close = html.indexOf("-->", m.index + 2);
      end = close < 0 ? -1 : close + 3;
    } else {
      let c: RegExpExecArray | null = null;
      if (!noClose.has(name)) {
        const close = closeTagRe(name);
        close.lastIndex = open.lastIndex;
        c = close.exec(html);
        if (!c) noClose.add(name);
        else if (name === "template" && nested) {
          // Nothing in a template renders, a template inside it included.
          const outer = templateClose(html, open.lastIndex);
          if (outer) c = outer;
          else nested = false; // one that never balances: the first close, and never searched again
        }
      }
      end = c ? c.index + c[0].length : toEof.has(name) ? html.length : name === "head" ? implicitHeadEnd(html, open.lastIndex) : -1;
    }
    if (end < 0) {
      unclosed.add(name);
      continue;
    }
    if (!opaque) {
      out += html.slice(last, m.index) + " ";
      last = end;
    }
    open.lastIndex = end; // an opaque element is kept, only stepped over
  }
  return last === 0 ? html : out + html.slice(last);
}

const TEMPLATE_PIECE = new RegExp(`<!--|<(template|script|style)(?=[\\s/>])|${closeTagSource("template")}`, "gi");

/** The end tag that matches a <template> opened just before `from`, those of the templates inside it passed over. */
function templateClose(html: string, from: number): RegExpExecArray | undefined {
  let depth = 1;
  TEMPLATE_PIECE.lastIndex = from;
  for (let m = TEMPLATE_PIECE.exec(html); m; m = TEMPLATE_PIECE.exec(html)) {
    const name = m[1]?.toLowerCase();
    if (name === "template") depth++;
    else if (name === undefined && m[0] !== "<!--") {
      if (--depth === 0) return m;
    } else {
      // A tag shown in a comment, a script or a style is none.
      const close = name ? closeTagRe(name) : COMMENT_END;
      close.lastIndex = m.index + 2;
      if (!close.exec(html)) return undefined;
      TEMPLATE_PIECE.lastIndex = close.lastIndex;
    }
  }
  return undefined;
}
const COMMENT_END = /-->/g;

export interface Region {
  /** Just past the opening tag. */
  start: number;
  /** At the matching close tag. */
  end: number;
  /** At the opening tag. */
  from: number;
  /** Just past the matching close tag. */
  to: number;
  /** The opening tag itself. */
  open: string;
}

/**
 * Every `<tag>` element whose opening tag passes `isCandidate`, as the span
 * between its opening tag and its MATCHING close.
 *
 * One pass with a stack: push on open, pop on close. A lazy `[\s\S]*?</tag>`
 * truncates a container at its first nested close, and re-scanning forward from
 * each candidate to balance it by hand costs a pass per candidate — quadratic
 * on a page of thousands of unclosed ones. An element that never closes yields
 * no region.
 */
export function balancedRegions(html: string, tag: string, isCandidate: (open: string) => boolean): Region[] {
  const re = new RegExp(`<${tag}(?=[\\s/>])${TAG_REST}|${closeTagSource(tag)}`, "gi");
  const stack: { start: number; from: number; open?: string }[] = [];
  const out: Region[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[0][1] === "/") {
      const top = stack.pop();
      if (top?.open) out.push({ start: top.start, end: m.index, from: top.from, to: re.lastIndex, open: top.open });
    } else {
      stack.push({ start: re.lastIndex, from: m.index, open: isCandidate(m[0]) ? m[0] : undefined });
    }
  }
  return out;
}

const TAG_OPEN = /<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/y;

/**
 * The names of the elements whose opening tag matches `attribute`, a global
 * pattern for one attribute with the whitespace before it.
 *
 * Found from the attribute back to its tag: a page has thousands of tags and a
 * dozen roles, and starting from the tags read every one of them to its end.
 */
export function elementsWith(html: string, attribute: RegExp): Set<string> {
  const names = new Set<string>();
  let last = 0;
  for (const m of html.matchAll(attribute)) {
    // Only back to the previous match: with no tag opening in between, this
    // one is in the tag already looked at, or in none.
    const open = html.slice(last, m.index).lastIndexOf("<");
    const at = last + open;
    last = m.index;
    if (open < 0 || html.slice(at, m.index).includes(">")) continue;
    TAG_OPEN.lastIndex = at;
    const name = TAG_OPEN.exec(html)?.[1];
    if (name) names.add(name.toLowerCase());
  }
  return names;
}

/**
 * Remove every element whose ARIA `role` is one of `roles`, content and all.
 *
 * The names of the elements carrying such a role are found first, then each
 * name is balanced in one stack pass, so a `<div role="navigation">` holding
 * nested divs ends at its own close. Where such elements nest, the outermost
 * goes. One whose close never comes is left in place: guessing where it ends
 * could take the article with it.
 */
export function dropLandmarks(html: string, roles: readonly string[]): string {
  const role = `\\srole\\s*=\\s*["']?(?:${roles.join("|")})(?=["'\\s/>])`;
  const hasRole = new RegExp(role, "i");
  const names = elementsWith(html, new RegExp(role, "gi"));
  if (!names.size) return html;
  const regions = [...names].flatMap((name) => balancedRegions(html, name, (open) => hasRole.test(open))).sort((a, b) => a.from - b.from);
  let out = "";
  let last = 0;
  for (const r of regions) {
    if (r.from < last) continue; // inside one already dropped
    out += `${html.slice(last, r.from)} `;
    last = r.to;
  }
  return last === 0 ? html : out + html.slice(last);
}

// Elements with no content: they open nothing, so they hide nothing.
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const STYLE_ATTR = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/i;
const DISPLAY = /(?:^|;)\s*display\s*:\s*([^;!]*)(!\s*important)?/gi;

/**
 * Whether a style shows nothing. The last `display` is the one that counts,
 * unless an earlier one is `!important`: MediaWiki's accents are written
 * `display:none; display:inline-block`, and they are on screen.
 */
function displaysNone(style: string): boolean {
  let value = "";
  let important = false;
  for (const m of style.matchAll(DISPLAY)) {
    if (important && !m[2]) continue;
    value = m[1]!;
    important = m[2] !== undefined;
  }
  return value.trim().toLowerCase() === "none";
}
const HIDDEN_ATTR = /\shidden(?=[\s/>=])/i;
// What names the element it opens: a tab, an accordion's button, a link to a note.
const OPENER_ATTRS = ["aria-controls", "aria-owns", "data-target", "data-bs-target", "popovertarget", "commandfor", "href"];
// A tag that may carry one, and one that may hide: reading the attributes of
// every tag of the page was most of this pass, and few hold either.
const MAY_OPEN = /aria-(?:controls|owns)|data-(?:bs-)?target|popovertarget|commandfor|href\s*=\s*["']?#/i;
const MAY_HIDE = /hidden|display|^<dialog/i;
// Holding one of these, an element is the page rather than a part of it put
// away: hidden until a script has run, against a flash or a frame.
const PAGE_ELEMENTS: ReadonlySet<string> = new Set(["html", "body", "main", "article", "h1"]);

/**
 * Whether a tag says its element is not shown: the `hidden` attribute,
 * `display:none` in its own style, or a `<dialog>` without `open`.
 */
function saysHidden(tag: string): boolean {
  if (/^<dialog(?=[\s>])/i.test(tag) && !/\sopen(?=[\s>=])/i.test(tag.replace(/"[^"]*"|'[^']*'/g, '""'))) return true;
  const style = STYLE_ATTR.exec(tag);
  if (style && displaysNone(style[1] ?? style[2] ?? style[3] ?? "")) return true;
  // With the quoted values out, so that `title="a hidden trap"` hides nothing.
  // `until-found` is text the browser's own search opens.
  return HIDDEN_ATTR.test(tag.replace(/"[^"]*"|'[^']*'/g, '""')) && !/\shidden\s*=\s*["']?until-found/i.test(tag);
}

// A handler written on an element: `onclick="document.getElementById('more')…"`.
const HANDLER = /\son[a-z]+\s*=/i;
const HANDLER_NAMES = /(["'`])#?([\w:-]{1,100})\1/g;
/** The title of what comes under it: a question, a term, a section's heading. */
const TITLES: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "dt"]);
// How a class says which one of a set is on screen, alone or at the end of a name ("tab--active").
const STATE_CLASS =
  /(?:^|[-_])(?:active|inactive|current|selected|open|opened|closed|collapsed|expanded|show|shown|visible|invisible|hidden|hide|first|last|next|prev)$/i;

/**
 * What the elements of one set share: their name and their classes, but for the
 * one that says which is on screen. Undefined without a class: two paragraphs
 * are no set.
 */
function kindOf(tag: string): string | undefined {
  const names = (htmlAttributes(tag).get("class") ?? "").split(/\s+/).filter((c) => c && !STATE_CLASS.test(c));
  return names.length ? `${tagName(tag)} ${names.sort().join(" ")}` : undefined;
}

/** Text of a page its readers are not shown, and that was left out of what was read. */
export interface HiddenText {
  parts: number;
  /** Characters of them all, whitespace apart. */
  chars: number;
}

/** What a read that left hidden text out says of it. */
export const hiddenNote = (hidden: HiddenText | undefined): string | undefined =>
  hidden?.parts
    ? `Left out ${hidden.parts} hidden part${hidden.parts === 1 ? "" : "s"} of the page (${hidden.chars} characters) that nothing on it was seen to open; a full-page read keeps ${hidden.parts === 1 ? "it" : "them"}.`
    : undefined;

/** A hidden element that was left out: where, in what is left of the page, and how much text it held. */
export interface LeftOut {
  at: number;
  chars: number;
}

/**
 * Remove every element the page says it does not show: `hidden`, or
 * `display:none` in its own `style`. A reader never sees that text, and an
 * agent given it cannot tell: error messages waiting for an error, a modal's
 * form, and whatever somebody wanted the agent alone to read.
 *
 * What is removed is counted (`leftOut`), so that a reader is told: whether a
 * script would have shown a part cannot always be told from the page.
 *
 * Kept, because the page itself shows how a reader gets to it, or because it is
 * all there is:
 * - a panel something outside it opens by its id: a tab, an accordion, a note,
 *   the rest of an article behind a button whose handler names it;
 * - one of a set shown in turn: a tab's pane, a slide or a step beside one of
 *   the same class that is on screen;
 * - the answers of a FAQ: two or more alike, each the only thing under a title;
 * - an element holding MathML: Wikipedia shows an image of each formula and
 *   hides the only text of it;
 * - an element holding the page's own body, or most of its text;
 * - every one of them, when together they hold most of the page: slides, steps
 *   or tabs a script shows one at a time, each a small part, were all removed
 *   and the page came back empty.
 *
 * What a stylesheet hides by class cannot be told from here, and neither
 * `opacity` nor `visibility` is read: pages start their paragraphs with them
 * and reveal each one on scroll. An element that never closes is left alone.
 *
 * One pass over the tags, and only on a page that hides something.
 */
export function dropHidden(html: string): { html: string; leftOut: LeftOut[] } {
  const asIs = { html, leftOut: [] };
  if (!/\shidden(?=[\s/>=])|display\s*:\s*none|<dialog(?=[\s>])/i.test(html)) return asIs;
  interface Open {
    name: string;
    from: number;
    /** Where its text starts in `gaps`. */
    gap: number;
    hides: boolean;
    keep: boolean;
    id?: string;
    /** The element around it, and its place among that one's children. */
    parent?: Open;
    nth: number;
    /** Where its children open. */
    children: number[];
    /** The kinds of its children that are on screen, once asked. */
    shown?: Set<string>;
  }
  const root: Open = { name: "", from: -1, gap: 0, hides: false, keep: false, nth: 0, children: [] };
  const stack: Open[] = [];
  // How many elements of each name are on the stack, and the ones that hide.
  const open = new Map<string, number>();
  const hiding: Open[] = [];
  // Named by an attribute or by a handler: the first and the last tag that does.
  // One inside the element closes it (a modal's own cross) and opens nothing.
  const opened = new Map<string, { first: number; last: number }>();
  const handled = new Map<string, { first: number; last: number }>();
  const named = (by: typeof opened, id: string, at: number) => {
    const seen = by.get(id);
    if (seen) seen.last = at;
    else by.set(id, { first: at, last: at });
  };
  const ids: { at: number; id: string }[] = [];
  const hidden: { el: Open; from: number; to: number; gap: number; gapEnd: number; chrome: boolean }[] = [];
  // The text between the tags, as pairs of offsets: counted at the end, and only
  // as far as a hidden element asks.
  const gaps: number[] = [];
  let last = 0;
  for (const m of html.matchAll(TAG_RE)) {
    gaps.push(last, m.index);
    const tag = m[0];
    last = m.index + tag.length;
    const name = tagName(tag);
    if (!name) continue;
    if (tag[1] !== "/") {
      const hides = MAY_HIDE.test(tag) && saysHidden(tag);
      const opens = MAY_OPEN.test(tag);
      const handles = HANDLER.test(tag);
      const attrs = opens || hides || handles || (hiding.length && tag.includes("=")) ? htmlAttributes(tag) : undefined;
      for (const a of opens ? OPENER_ATTRS : []) {
        const v = attrs!.get(a);
        if (v && (a !== "href" || v[0] === "#")) for (const ref of v.split(/\s+/)) named(opened, ref.replace(/^#/, ""), m.index);
      }
      if (handles) {
        for (const [a, v] of attrs!) {
          if (!a.startsWith("on")) continue;
          for (const [, , ref] of decodeEntities(v).matchAll(HANDLER_NAMES)) named(handled, ref!, m.index);
        }
      }
      const id = attrs?.get("id");
      if (id && (hides || hiding.length)) ids.push({ at: m.index, id });
      // Told to the nearest hiding element, which tells the one around it as it closes.
      if (hiding.length && (name === "math" || PAGE_ELEMENTS.has(name))) hiding.at(-1)!.keep = true;
      if (VOID_ELEMENTS.has(name) || tag.endsWith("/>")) continue;
      const parent = stack.at(-1) ?? root;
      const el: Open = {
        name,
        from: m.index,
        gap: gaps.length,
        hides,
        keep: PAGE_ELEMENTS.has(name) || attrs?.get("role")?.toLowerCase() === "tabpanel",
        parent,
        nth: parent.children.push(m.index) - 1,
        children: [],
        ...(id ? { id } : {}),
      };
      stack.push(el);
      if (hides) hiding.push(el);
      open.set(name, (open.get(name) ?? 0) + 1);
      continue;
    }
    // As in dropLanguageSelectors: close the nearest one of this name, and
    // skip a stray close without a walk down the stack.
    if (!open.get(name)) continue;
    let el: Open;
    do {
      el = stack.pop()!;
      open.set(el.name, open.get(el.name)! - 1);
      if (!el.hides) continue;
      hiding.pop();
      if (el.keep && hiding.length) hiding.at(-1)!.keep = true;
    } while (el.name !== name);
    // A menu's closed list goes with the menu, whatever is hidden.
    const chrome = CHROME_ELEMENTS.includes(el.name) || CHROME_ELEMENTS.some((c) => open.get(c));
    if (el.hides && !el.keep) hidden.push({ el, from: el.from, to: last, gap: el.gap, gapEnd: gaps.length, chrome });
  }
  gaps.push(last, html.length);
  // Characters of text up to each gap, counted once however many hidden elements
  // nest around them, and no further than one of them asks.
  const upTo = [0];
  const textTo = (gap: number): number => {
    for (let k = upTo.length - 1; k * 2 < gap; k++) upTo.push(upTo[k]! + countVisible(html, gaps[k * 2]!, gaps[k * 2 + 1]!));
    return upTo[gap / 2]!;
  };
  /** Whether the page holds at least `n` characters of text. */
  const holds = (n: number) => {
    let gap = (upTo.length - 1) * 2;
    while (upTo.at(-1)! < n && gap < gaps.length) textTo((gap += 2));
    return upTo.at(-1)! >= n;
  };

  const tagAt = (at: number): string => {
    TAG_AT.lastIndex = at;
    return TAG_AT.exec(html)?.[0] ?? "";
  };
  const shownIn = (parent: Open): Set<string> => {
    if (!parent.shown) {
      parent.shown = new Set();
      for (const at of parent.children) {
        const tag = tagAt(at);
        const kind = saysHidden(tag) ? undefined : kindOf(tag);
        if (kind) parent.shown.add(kind);
      }
    }
    return parent.shown;
  };
  /** Its kind, when it is the only thing under a title: what a reader clicks the title for. */
  const answers = ({ parent, nth, from }: Open): string | undefined => {
    const [before, after] = [parent!.children[nth - 1], parent!.children[nth + 1]].map((at) => (at === undefined ? "" : tagAt(at)));
    if (!before || !TITLES.has(tagName(before)) || saysHidden(before) || (after && !TITLES.has(tagName(after)))) return undefined;
    const tag = tagAt(from);
    return kindOf(tag) ?? tagName(tag);
  };
  const alike = new Map<string, number>();
  for (const h of hidden) {
    const kind = answers(h.el);
    if (kind) alike.set(kind, (alike.get(kind) ?? 0) + 1);
  }
  const outside = (by: { first: number; last: number } | undefined, { from, to }: { from: number; to: number }) =>
    by !== undefined && (by.first < from || by.last >= to);
  const reachable = ({ el, from, to }: (typeof hidden)[number]): boolean => {
    if (el.id && outside(handled.get(el.id), { from, to })) return true;
    const kind = kindOf(tagAt(from));
    if (kind && shownIn(el.parent!).has(kind)) return true;
    return (alike.get(answers(el) ?? "") ?? 0) > 1;
  };

  // Opened by nothing but itself, a hidden element's own id says no way in.
  const shut = new Set(hidden.filter((h) => h.el.id && !outside(opened.get(h.el.id), h)).map((h) => h.from));
  const reached = ids.filter((i) => opened.has(i.id) && !shut.has(i.at));
  const leftOut: LeftOut[] = [];
  let out = "";
  let at = 0;
  let next = 0;
  let dropped = 0;
  for (const r of hidden.sort((a, b) => a.from - b.from)) {
    while (next < reached.length && reached[next]!.at < r.from) next++;
    // Most of the page is not a part of it: it waits for a script.
    if (r.from < at || (reached[next] && reached[next]!.at < r.to) || reachable(r)) continue;
    const text = textTo(r.gapEnd) - textTo(r.gap);
    if (!holds(text * 2)) continue;
    out += html.slice(at, r.from);
    // What stood on both sides of an inline element touches on the screen, in the
    // middle of a word or a number too; "<" stays apart, or it would open a tag.
    if (!INLINE_TAGS.has(r.el.name) || out.endsWith("<")) out += " ";
    at = r.to;
    dropped += text;
    if (text && !r.chrome) leftOut.push({ at: out.length, chars: text });
  }
  return at === 0 || !holds(dropped * 2) ? asIs : { html: out + html.slice(at), leftOut };
}
const TAG_AT = new RegExp(TAG_RE.source, "y");

// A flag's subdivision (Scotland's is six tags and an end) is all these are for.
const MAX_FLAG_TAGS = 7;

/**
 * Text without Unicode tag characters (U+E0000 to U+E007F): a second alphabet
 * that no font draws and every tokenizer reads, so a sentence written in it is
 * on the page for an agent and for nobody else. Those that follow a black flag
 * are kept: they spell the flags of England, Scotland and Wales.
 */
export function dropTagCharacters(text: string): string {
  if (!text.includes("\udb40")) return text;
  return text.replace(/(\u{1f3f4}?)([\u{e0000}-\u{e007f}]+)/gu, (all, flag: string, tags: string) => (flag && [...tags].length <= MAX_FLAG_TAGS ? all : flag));
}

const PRE_BUTTON = /<pre(?=[\s/>])|<\/pre\s*>|<button(?=[\s/>])/gi;
const EDIT_LINKS = "mw-editsection";

/**
 * Take out the controls a page plants INSIDE its text: the copy button of a
 * code block, whose label ran on from the last line of code (`}copy`), and
 * MediaWiki's section edit links, which ended every heading of a Wikipedia
 * article in `[edit]`, `[modifier | modifier le code]` or `[编辑]`.
 *
 * A button anywhere else stays: an accordion's is the title of what it opens.
 */
export function dropInlineControls(html: string): string {
  let s = html;
  if (s.includes(EDIT_LINKS)) {
    const marked = (open: string) => open.includes(EDIT_LINKS) && (htmlAttributes(open).get("class") ?? "").split(/\s+/).includes(EDIT_LINKS);
    s = cut(s, balancedRegions(s, "span", marked));
  }
  if (!/<button(?=[\s/>])/i.test(s)) return s;
  const close = closeTagRe("button");
  const buttons: Pick<Region, "from" | "to">[] = [];
  // Those of the block being read: taken out once it closes. A <pre> that never
  // does holds, as far as anyone can tell, the rest of the page and its accordions.
  let found: typeof buttons = [];
  let inPre = false;
  let end = { from: -1, to: -1 }; // the next </button>, searched for once per close
  const closePre = /<\/pre\s*>/gi;
  let preEnd = -1; // the next </pre>, searched for once per close too
  PRE_BUTTON.lastIndex = 0;
  for (let m = PRE_BUTTON.exec(s); m; m = PRE_BUTTON.exec(s)) {
    const name = m[0].toLowerCase();
    if (name !== "<button") {
      if (inPre && name !== "<pre") buttons.push(...found);
      found = [];
      inPre = name === "<pre";
    } else if (inPre) {
      if (end.from < m.index) {
        close.lastIndex = PRE_BUTTON.lastIndex;
        const c = close.exec(s);
        const from = c ? c.index : Number.POSITIVE_INFINITY;
        end = { from, to: from + (c?.[0].length ?? 0) };
      }
      // One that never closes must not take the code after it along.
      if (preEnd < m.index) {
        closePre.lastIndex = m.index;
        preEnd = closePre.exec(s)?.index ?? Number.POSITIVE_INFINITY;
      }
      if (preEnd <= end.from) continue;
      found.push({ from: m.index, to: end.to });
      PRE_BUTTON.lastIndex = end.to;
    }
  }
  return cut(s, buttons);
}

/** `html` without these spans, given in page order; one inside another goes with it. */
function cut(html: string, spans: readonly Pick<Region, "from" | "to">[]): string {
  let out = "";
  let last = 0;
  for (const r of [...spans].sort((a, b) => a.from - b.from)) {
    if (r.from < last) continue;
    out += html.slice(last, r.from);
    last = r.to;
  }
  return last === 0 ? html : out + html.slice(last);
}

// The elements a language selector is built from.
const SELECTOR_CONTAINERS: ReadonlySet<string> = new Set(["div", "ul", "ol", "menu", "nav", "section", "aside", "details"]);
// Content no selector holds: a container with one of these is more than a selector.
const SELECTOR_BLOCKERS: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "table", "article", "main", "pre", "blockquote"]);
const HREFLANG_ATTR = /\shreflang\s*=/i;
// A selector offers more choices than this; two "read it in" links are prose.
const MIN_LANGUAGE_LINKS = 3;
// Text a selector may hold beside its language links: "163 languages", "Edit links".
const MAX_SELECTOR_TEXT = 80;

interface SelectorNode {
  from: number;
  to: number;
  links: number;
  lang: number;
  text: number;
  blocks: number;
  parent: SelectorNode | undefined;
}

/**
 * Remove every language selector: a block whose links mostly carry `hreflang`
 * (the other versions of this page), with its label and its edit link.
 *
 * A selector is found from the inside out. The smallest container whose links
 * are mostly `hreflang` is one; it widens to its parent only while the parent
 * still is one, holds no heading, paragraph or table, and adds almost no text
 * of its own. So "163 languages" above the list goes with it, and the article
 * of a stub, which has fewer links than the page has languages, never does.
 * Whatever the site: MediaWiki's dropdown, a docs theme's language menu.
 *
 * One pass over the tags; the counts of a container are differences of running
 * totals taken at its open and its close.
 */
export function dropLanguageSelectors(html: string): string {
  let seen = 0;
  for (let i = html.indexOf("hreflang"); i >= 0 && seen < MIN_LANGUAGE_LINKS; i = html.indexOf("hreflang", i + 8)) seen++;
  if (seen < MIN_LANGUAGE_LINKS) return html;

  const totals = { links: 0, lang: 0, text: 0, blocks: 0 };
  const stack: { name: string; node: SelectorNode; at: typeof totals }[] = [];
  // How many elements of each name are on the stack.
  const open = new Map<string, number>();
  const done: SelectorNode[] = [];
  let inLangLink = false;
  let last = 0;
  const re = new RegExp(TAG_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (!inLangLink) totals.text += countVisible(html, last, m.index);
    last = re.lastIndex;
    const tag = m[0];
    const closing = tag[1] === "/";
    const name = tagName(tag);
    if (name === "a") {
      if (closing) inLangLink = false;
      else {
        totals.links++;
        if (HREFLANG_ATTR.test(tag)) {
          totals.lang++;
          inLangLink = true;
        }
      }
    } else if (!closing && SELECTOR_BLOCKERS.has(name)) totals.blocks++;
    if (!SELECTOR_CONTAINERS.has(name)) continue;
    if (!closing) {
      if (tag.endsWith("/>")) continue;
      stack.push({ name, node: { from: m.index, to: -1, links: 0, lang: 0, text: 0, blocks: 0, parent: stack.at(-1)?.node }, at: { ...totals } });
      open.set(name, (open.get(name) ?? 0) + 1);
      continue;
    }
    // Close the nearest open element of this name; any left open inside it
    // never closed. A close with no open element of its name is skipped
    // without a walk down the stack: searched every time, a run of stray
    // </div> under thousands of open <ul> was quadratic.
    if (!open.get(name)) continue;
    let i = stack.length - 1;
    while (stack[i]!.name !== name) i--;
    // Each element leaves the stack once, so the walk is paid for by the pushes.
    for (let j = i; j < stack.length; j++) open.set(stack[j]!.name, open.get(stack[j]!.name)! - 1);
    const { node, at } = stack[i]!;
    stack.length = i;
    Object.assign(node, {
      to: re.lastIndex,
      links: totals.links - at.links,
      lang: totals.lang - at.lang,
      text: totals.text - at.text,
      blocks: totals.blocks - at.blocks,
    });
    done.push(node);
  }

  const isSelector = (n: SelectorNode | undefined): n is SelectorNode =>
    !!n && n.to >= 0 && n.lang >= MIN_LANGUAGE_LINKS && n.lang * 2 > n.links && n.blocks === 0 && n.text <= MAX_SELECTOR_TEXT;
  // The outermost selector above each one, outermost first: an element
  // closes after everything inside it, so in reverse close order a parent is
  // settled before its children, and each takes its parent's answer rather
  // than climbing — a climb per node was quadratic on deeply nested selectors.
  const outermost = new Map<SelectorNode, SelectorNode>();
  const targets = new Set<SelectorNode>();
  for (let k = done.length - 1; k >= 0; k--) {
    const n = done[k]!;
    if (!isSelector(n)) continue;
    const top = isSelector(n.parent) ? (outermost.get(n.parent) ?? n.parent) : n;
    outermost.set(n, top);
    targets.add(top);
  }
  if (!targets.size) return html;
  let out = "";
  let at = 0;
  for (const r of [...targets].sort((a, b) => a.from - b.from)) {
    if (r.from < at) continue;
    out += `${html.slice(at, r.from)} `;
    at = r.to;
  }
  return out + html.slice(at);
}

/** Characters of `html[from, to)` that are not whitespace: a container's own text, roughly. */
function countVisible(html: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    const c = html.charCodeAt(i);
    if (c > 32) n++;
  }
  return n;
}

// What `\s` and trim() call whitespace.
const isSpace = (c: number): boolean =>
  c <= 32
    ? c === 32 || (c >= 9 && c <= 13)
    : c >= 160 &&
      (c === 0xa0 ||
        c === 0x1680 ||
        (c >= 0x2000 && c <= 0x200a) ||
        c === 0x2028 ||
        c === 0x2029 ||
        c === 0x202f ||
        c === 0x205f ||
        c === 0x3000 ||
        c === 0xfeff);

/**
 * The length of `html` between two offsets with its whitespace collapsed and
 * its ends trimmed, and its tags read as spaces when `tags` is set. Counted in
 * place: a page is measured in thousands of pieces, and copying each one twice
 * to read its length was a sixth of an extraction.
 */
export function collapsedLength(html: string, from = 0, to = html.length, tags = false): number {
  let n = 0;
  let gap = false;
  for (let i = from; i < to; i++) {
    const c = html.charCodeAt(i);
    if (isSpace(c)) {
      gap = true;
      continue;
    }
    if (tags && c === 60) {
      let j = i + 1;
      while (j < to && html.charCodeAt(j) !== 60 && html.charCodeAt(j) !== 62) j++;
      if (j < to && html.charCodeAt(j) === 62) {
        gap = true;
        i = j;
        continue;
      }
    }
    if (gap && n) n++;
    gap = false;
    n++;
  }
  return n;
}

// ARIA landmarks that mark page chrome, as <nav> and <footer> do by name: the
// site's navigation, its header and its footer.
export const CHROME_ROLES: readonly string[] = ["navigation", "banner", "contentinfo"];

// Never prose, whatever the page: dropped with everything inside. A <select>'s
// options are a form widget — a size picker, a list of every country — and
// read as a run-on sentence of noise.
export const HIDDEN_ELEMENTS: readonly string[] = ["script", "style", "noscript", "head", "svg", "template", "select", "datalist"];
// Page chrome, dropped too unless the caller asked for the whole page.
export const CHROME_ELEMENTS: readonly string[] = ["nav", "footer"];
// Raw-text elements run to the end of the document when their close never
// comes. Not <head>: omitting </head> is legal and common.
export const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set(["script", "style"]);

// ── What a page says about itself ───────────────────────────────────────────
// Its title, its canonical, its meta tags: read off ONE copy of the page with
// what never names it taken out, rather than a fresh dropElements pass over the
// whole page for each — fetchAndExtract and pageMetadata both read all three.

// Never where a page names itself: an icon's <svg><title> ("Search icon")
// was the title of every SPA shell whose <head> had none.
export const METADATA_HIDDEN: readonly string[] = ["script", "style", "template", "svg"];

/**
 * The text of the first `<name>` element in `html`, markup out, entities
 * decoded, whitespace collapsed. The close is searched once, forward from the
 * opener, so an unclosed one costs one pass rather than a lazy regex's pass
 * per opener.
 */
export function firstElementText(html: string, name: string): string | undefined {
  const open = new RegExp(`<${name}(?=[\\s/>])${TAG_REST}`, "i").exec(html);
  if (!open) return undefined;
  const close = closeTagRe(name);
  close.lastIndex = open.index + open[0].length;
  const c = close.exec(html);
  if (!c) return undefined;
  const inner = html.slice(open.index + open[0].length, c.index).replace(TAG_RE, (tag) => (INLINE_TAGS.has(tagName(tag)) ? "" : " "));
  return decodeEntities(inner).replace(/\s+/g, " ").trim() || undefined;
}

const META_TAGS = new RegExp(`<meta(?=[\\s/>])${TAG_REST}`, "gi");
const HEAD_LINKS = new RegExp(`<(link|meta)(?=[\\s/>])${TAG_REST}`, "gi");

// The first `<meta>` content among `keys` (name or property, lower-case), by
// the order of `keys` rather than of the document.
export function metaContent(html: string, keys: readonly string[]): string | undefined {
  const found = new Map<string, string>();
  for (const m of html.matchAll(META_TAGS)) {
    const attrs = htmlAttributes(m[0]);
    const key = (attrs.get("property") ?? attrs.get("name"))?.toLowerCase();
    const value = attrs.get("content")?.trim();
    if (key && value && keys.includes(key) && !found.has(key)) found.set(key, decodeEntities(value).replace(/\s+/g, " ").trim());
  }
  return keys.map((k) => found.get(k)).find(Boolean);
}

/**
 * The URL a page declares for ITSELF, in a copy with scripts, styles and
 * comments already out: `<link rel="canonical">`, else the OpenGraph `og:url`.
 * Read up to the end of <head>, wherever that is. A fixed window missed the
 * canonical of every page that inlines a large critical stylesheet first, as
 * Next and Gatsby do.
 */
export function canonicalHref(clean: string): string | undefined {
  const end = clean.search(/<\/head\s*>|<body(?=[\s/>])/i);
  const head = end < 0 ? clean : clean.slice(0, end);
  let og: string | undefined;
  for (const m of head.matchAll(HEAD_LINKS)) {
    const attrs = htmlAttributes(m[0]);
    if (m[1]!.toLowerCase() === "link") {
      const href = attrs.get("href")?.trim();
      if (href && (attrs.get("rel") ?? "").toLowerCase().split(/\s+/).includes("canonical")) return decodeEntities(href);
    } else if (og === undefined && attrs.get("property")?.toLowerCase() === "og:url") {
      og = attrs.get("content")?.trim() || undefined;
    }
  }
  return og && decodeEntities(og);
}
