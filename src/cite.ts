// Reading citations out of a markdown report: the mechanics, never the verdict.
//
// This module moves a documented boundary, so the new one is worth stating
// exactly. Until now this package said citation gates were out of scope, and
// meant it — how a tool numbers its sources, what it counts as grounded and
// where it writes them are product decisions, and folding one in here would
// dictate behaviour rather than share plumbing.
//
// That is still true of the VERDICT. What was never product-specific is the
// reading: which bracketed tokens are citations and which are prose, that a
// `[S1]` inside backticks or a code fence or an HTML comment grounds nothing,
// that a table header row is structure rather than a claim, that a trailing
// "## Sources" listing is the rendered appendix and not evidence of coverage.
// Six skills had their own regex for that, and the subtle cases are exactly
// where independent copies disagree.
//
// So the rule this module holds to, and which its tests pin:
//
//   NOTHING HERE RETURNS A PASS OR A FAIL.
//
// There is no runCheck, no `ok: boolean`, no threshold and no severity. This
// module hands back tokens, masks, claim units and set differences; whether an
// uncited claim is an error or a warning, what coverage is sufficient, and
// whether a missing verdict file is fatal all stay with the skill, because
// those are the sentences its users actually argue about.

import { type Fence, fenceAfter } from "./shared.js";

// ── Tokens ──────────────────────────────────────────────────────────────────

/**
 * A bracketed token that is not a markdown link.
 *
 * The negative lookahead is the whole subtlety: `[see the spec](https://…)` is
 * a link whose text happens to be bracketed, and counting it as a citation
 * makes every linked phrase look grounded.
 *
 * Global, so callers must reset `lastIndex` or use `matchAll`. The helpers
 * below do; a caller reaching for the constant directly should too.
 */
export const TOKEN_RE = /\[([^\]\n]+)\](?!\()/g;

// What TOKEN_RE matches, in one pass. The regex restarts at every `[`, and each
// start runs to the end of the line when no `]` closes it: a line of 60,000 `[`
// took seconds, here and in every helper below.
function* bracketTokens(text: string): Generator<{ index: number; end: number; inner: string }> {
  let i = text.indexOf("[");
  // The next `]` and the next line end, each looked for again only once passed:
  // lines of `[` that a far `]` closes read the rest of the text at every line.
  let close = -1;
  let newline = -1;
  while (i >= 0) {
    if (close < i) close = text.indexOf("]", i + 1);
    if (close < 0) return;
    if (newline < i) newline = (text.indexOf("\n", i) + 1 || text.length + 1) - 1;
    if (newline < close) {
      i = text.indexOf("[", newline);
      continue;
    }
    // Empty, or a link: no other `[` before this same `]` can do better.
    if (close === i + 1 || text[close + 1] === "(") {
      i = text.indexOf("[", close + 1);
      continue;
    }
    yield { index: i, end: close + 1, inner: text.slice(i + 1, close) };
    i = text.indexOf("[", close + 1);
  }
}

/** `[S1]` — the numbered-source shape. */
export const SOURCE_TOKEN = /^S\d+$/;
/** `[E1]` — the numbered-evidence shape. */
export const EVIDENCE_TOKEN = /^E\d+$/;
/** `[src/foo.ts:12]` or `[src/foo.ts:12-40]` — the file-and-line shape. */
export const FILE_LINE_TOKEN = /^(.+?):(\d+)(?:-(\d+))?$/;

/** A `[path:line]` or `[path:start-end]` citation, parsed. Undefined when the token is not one. */
export function parseFileLine(token: string): { path: string; start: number; end: number } | undefined {
  const m = FILE_LINE_TOKEN.exec(token.trim());
  if (!m) return undefined;
  const start = Number(m[2]);
  const end = m[3] === undefined ? start : Number(m[3]);
  // A backwards range is a typo, not a range. Returning it would have callers
  // silently resolve zero lines and report the citation as fine.
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return undefined;
  return { path: m[1] as string, start, end };
}

/** A line without the CR that splitting a CRLF text on "\n" leaves at its end: no pattern here expects one. */
const chomp = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);

// ── Masking: what cannot ground a claim ─────────────────────────────────────

/**
 * Blank HTML comments, preserving line breaks so every later mask still lines
 * up with the original numbering.
 *
 * A citation inside `<!-- [S1] -->` is invisible to the reader, so it must not
 * ground the sentence beside it.
 *
 * An opener shown in a code span or a fence opens nothing: read as one, a report
 * about HTML lost every claim up to the next `-->`, or the end of its fence and
 * with it all that came after. One that never closes is left as it was.
 */
export function stripHtmlComments(text: string): string {
  const lastClose = text.lastIndexOf("-->");
  if (lastClose < 0 || !text.includes("<!--")) return text;
  let out = "";
  let kept = 0; // how far `text` has gone into `out`
  let fence: Fence | undefined;
  let eol = -1;
  let blank = true; // nothing but blanks yet on the line, so a fence can still open
  // One line at a time, and from the end of a comment to the end of its line.
  for (let at = 0; at < text.length; ) {
    if (at > eol) {
      const newline = text.indexOf("\n", at);
      eol = newline < 0 ? text.length : newline;
    }
    const next: Fence | undefined = blank ? fenceAfter(text.slice(at, eol), fence) : fence;
    const comment: number = fence || next ? -1 : commentIn(text, at, eol, lastClose);
    if (comment >= 0) {
      const end: number = text.indexOf("-->", comment + 4) + 3;
      out += text.slice(kept, comment) + text.slice(comment, end).replace(/[^\n]/g, " ");
      blank = end > eol || (blank && text.slice(at, comment).trim() === "");
      kept = at = end;
      continue;
    }
    fence = next;
    at = eol + 1;
    blank = true;
  }
  return out + text.slice(kept);
}

/** Where a comment that closes opens in `text[from, to)`, one line, outside its code spans; -1 when none does. */
function commentIn(text: string, from: number, to: number, lastClose: number): number {
  const line = text.slice(from, to);
  if (!line.includes("<!--")) return -1;
  const token = /`+|<!--/g;
  // Run lengths found with no partner after them: none has one further on either.
  const single = new Set<number>();
  let m: RegExpExecArray | null;
  while ((m = token.exec(line))) {
    if (m[0] === "<!--") return from + m.index + 4 <= lastClose ? from + m.index : -1;
    const n = m[0].length;
    if (single.has(n)) continue;
    const runs = /`+/g;
    runs.lastIndex = token.lastIndex;
    let r = runs.exec(line);
    while (r && r[0].length !== n) r = runs.exec(line);
    if (r) token.lastIndex = runs.lastIndex;
    else single.add(n);
  }
  return -1;
}

/**
 * Remove inline-code spans, so a `` `[S1]` `` shown as an EXAMPLE is not a citation.
 *
 * A span closes on a run of backticks as long as the one that opened it, as in
 * CommonMark. Paired one backtick at a time, ``` ``[S1]`` ``` was two empty
 * spans around a citation that grounded its sentence.
 */
export function stripInlineCode(line: string): string {
  if (!line.includes("`")) return line;
  const runs = [...line.matchAll(/`+|\n/g)].map((m) => ({ at: m.index, len: m[0] === "\n" ? 0 : m[0].length }));
  // The run each one closes on: the next of its length, on the same line.
  const closes = new Array<number>(runs.length).fill(-1);
  let ahead = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const { len } = runs[i]!;
    if (len === 0) {
      ahead = new Map();
      continue;
    }
    closes[i] = ahead.get(len) ?? -1;
    ahead.set(len, i);
  }
  let out = "";
  let from = 0;
  for (let i = 0; i < runs.length; i++) {
    const j = closes[i]!;
    if (j < 0) continue;
    out += `${line.slice(from, runs[i]!.at)} `;
    from = runs[j]!.at + runs[j]!.len;
    i = j;
  }
  return out + line.slice(from);
}

/**
 * Lines inside ``` or ~~~ fences, plus the fence lines themselves.
 *
 * A report that documents its own citation format has `[S1]` in a code block;
 * that is a sample, not a source.
 *
 * A fence closes the way CommonMark closes it (fenceAfter). Flipping on any
 * fence-looking line inverted the mask for a ```` block quoting a ``` sample, or
 * a bash block echoing ~~~ — the sample's citation grounded, the real claim
 * went inert.
 */
export function codeMask(lines: readonly string[]): boolean[] {
  let open: Fence | undefined;
  return lines.map((line) => {
    const before = open;
    open = fenceAfter(line, open);
    return before !== undefined || open !== undefined;
  });
}

// A caller's /g or /y regex keeps `lastIndex` between `test` calls, so each
// later test starts mid-string and misses. Test through a copy that cannot.
function statelessRegExp(re: RegExp): RegExp {
  return re.global || re.sticky ? new RegExp(re.source, re.flags.replace(/[gy]/g, "")) : re;
}

/**
 * Lines belonging to a marked blockquote region: a maximal run of consecutive
 * `>` lines in which any line carries `marker`.
 *
 * The marker is the caller's, because what it MEANS is the caller's. One skill
 * uses `[model-hint]` to flag a passage it knows is unsourced; the engine only
 * needs to know which lines to set aside.
 */
export function markedQuoteMask(lines: readonly string[], marker: RegExp): { mask: boolean[]; regions: number } {
  const mask = new Array<boolean>(lines.length).fill(false);
  const re = statelessRegExp(marker);
  let regions = 0;
  let i = 0;
  while (i < lines.length) {
    if (!/^\s*>/.test(lines[i] as string)) {
      i++;
      continue;
    }
    let j = i;
    let marked = false;
    while (j < lines.length && /^\s*>/.test(lines[j] as string)) {
      if (re.test(lines[j] as string)) marked = true;
      j++;
    }
    if (marked) {
      regions++;
      for (let k = i; k < j; k++) mask[k] = true;
    }
    i = j;
  }
  return { mask, regions };
}

// The WHOLE heading, lowercased and deaccented, in the languages the skills on
// this engine report in. Whole, because a prefix match masked "## Sources and
// methodology" — a section full of claims — as the appendix.
const APPENDIX_TITLE =
  /^(?:sources?|references?(?: bibliographiques)?|bibliograph(?:y|ie)|works cited|citations|quellen(?:angaben)?|literatur(?:verzeichnis)?|fuentes|referencias|fontes|fonti|bibliografia|bronnen|出典|出所|参考文献|参考資料|参考资料|引用文献|情報源|参考来源|资料来源|來源|来源|참고문헌|참고자료|출처)(?:一覧|リスト|列表)?$/;

// What a heading wears around its title: emphasis, a section number, an emoji
// or another symbol. "## **Sources**" and "## 5. Sources" are the same listing
// as "## Sources", and read as anything else each entry of it grounded.
function bareTitle(text: string): string {
  return text
    .replace(/^[\s*_]+|(?<![\s*_])[\s*_]+$/g, "")
    .replace(/^(?:\d{1,3}[.)]|\d{1,3}(?:\.\d{1,3})+[.)]?)\s+/, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/(?<![\s*_:：])[\s*_:：]+$/, "");
}

/** A heading at line `i` — ATX, or setext underlined on the next line — as its level and bare text. */
function headingAt(lines: readonly string[], i: number): { level: number; text: string } | undefined {
  const line = chomp(lines[i] as string);
  // Trimmed in code rather than by `\s*$` around a lazy group: every pattern
  // here stays linear on a line of ten thousand spaces.
  const atx = /^\s{0,3}(#{1,6})(?:\s+(.*))?$/.exec(line);
  if (atx) {
    const text = (atx[2] ?? "")
      .trimEnd()
      .replace(/(?:^|\s)#+$/, "")
      .trimEnd()
      .replace(/\{#[^{}\s]*\}$/, "")
      .trim();
    return { level: (atx[1] as string).length, text };
  }
  // Setext: a line of prose over a run of `=` (level 1) or `-` (level 2). A
  // list item, a quote or a table row over `---` is not a heading.
  const under = i + 1 < lines.length ? /^\s{0,3}(=+|-+)\s*$/.exec(lines[i + 1] as string) : null;
  if (under && line.trim() && !/^\s*(?:[-*+>|]|\d+\.|```|~~~)/.test(line) && !/^\s{4}/.test(line)) {
    return { level: (under[1] as string)[0] === "=" ? 1 : 2, text: line.trim() };
  }
  return undefined;
}

/**
 * Lines belonging to a trailing "## Sources" / "## References" section — from
 * its heading through to the next heading of the same or shallower level.
 *
 * That section is the rendered listing of what was cited, not a place where
 * citing happens. Counting its `[S#]` entries marks every source as cited and
 * pads any coverage number computed downstream, which is the failure mode this
 * exists for.
 *
 * The title is matched whole, accents and case aside, in English, French,
 * German, Spanish, Portuguese, Italian and Dutch ("Références", "Quellen",
 * "Works cited"…), Japanese, Chinese and Korean ("参考文献", "来源", "출처"),
 * with or without emphasis, a section number, a leading symbol, a trailing
 * colon or `{#anchor}`, as an ATX or a setext heading. `headings` adds the caller's own titles; it is tested
 * against the heading text as written, without its `#` markers.
 */
export function appendixMask(lines: readonly string[], opts: { headings?: RegExp } = {}): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  const extra = opts.headings ? statelessRegExp(opts.headings) : undefined;
  const isAppendix = (text: string): boolean => {
    const bare = text.replace(/:$/, "").trimEnd();
    const folded = bareTitle(text)
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      // Back together: NFD took Hangul syllables apart too.
      .normalize("NFC")
      .toLowerCase()
      .replace(/\s+/g, " ");
    return APPENDIX_TITLE.test(folded) || (extra?.test(bare) ?? false);
  };
  // A report documenting its own citation format shows a "# References" in a
  // fence. Read as a heading, it started a level-1 appendix that ran to the end
  // of the report, and every claim after the sample went inert — the case
  // codeMask exists for. A fenced heading neither starts nor ends one.
  const code = codeMask(lines);
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = code[i] ? undefined : headingAt(lines, i);
    if (level && h && h.level <= level) level = 0;
    if (!level && h && isAppendix(h.text)) level = h.level;
    mask[i] = level > 0;
  }
  return mask;
}

/** OR a set of per-line masks together. Length is taken from the first. */
export function orMasks(...masks: readonly boolean[][]): boolean[] {
  const first = masks[0] ?? [];
  return first.map((_, i) => masks.some((m) => m[i] === true));
}

// ── Claim units ─────────────────────────────────────────────────────────────

/**
 * A unit of assertion: one block of prose or one table row, or a list read as a
 * group. Lists stay grouped because an item is often only a claim in the
 * context of its lead-in.
 *
 * `section` is whatever the caller's `sectionTag` returned for the heading this
 * unit sits under — a hook for "this part of the document plays by different
 * rules" without the engine having to know which rules.
 */
export type ClaimUnit = ({ kind: "text"; text: string } | { kind: "list"; items: string[] }) & { section?: string };

export interface ClaimUnitOptions {
  /**
   * Extra lines to set aside, on top of code fences and HTML comments — a
   * marked-quote mask, an appendix mask, or both through `orMasks`.
   */
  exclude?(lines: readonly string[]): boolean[];
  /**
   * A blockquote is its own unit ("unit", the default) or folds into the
   * surrounding prose ("prose").
   *
   * "unit" is the safer reading and the reason it is the default: folding a
   * quotation into the preceding paragraph lets it inherit that paragraph's
   * citation, so a fabricated quote passes on someone else's source.
   */
  blockquotes?: "unit" | "prose";
  /**
   * Drop the header row of a table — the row immediately above the `|---|`
   * separator. It is structure, not an assertion. Default true.
   */
  skipTableHeader?: boolean;
  /**
   * Keep inline-code spans in the STORED text. Structure detection always runs
   * on the stripped form, so a pipe or a bracket inside backticks is never read
   * as a table or a citation either way; this only decides whether a warning
   * that echoes the claim can quote it verbatim. Default false.
   */
  keepInlineCode?: boolean;
  /** Given a heading line's text, the tag to carry on units beneath it. */
  sectionTag?(heading: string): string | undefined;
}

const isHeadingOrRule = (t: string): boolean => /^#{1,6}\s/.test(t) || /^([-*_])\1{2,}$/.test(t);
const isTableSeparator = (line: string): boolean => /\|/.test(line) && /^[\s:|-]+$/.test(line.trim()) && /-/.test(line);
const isTableRow = (line: string): boolean => /\|/.test(line.trim()) && !isTableSeparator(line);
const isListItem = (line: string): boolean => /^\s*([-*+]|\d+\.)\s+\S/.test(line);
// `[S1]: https://…` — a link reference definition: a label, a destination and
// an optional quoted title, nothing else. "[S1]: The study found…" is prose.
const isReferenceDefinition = (line: string): boolean =>
  /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/.test(line);

function tableCells(line: string): string {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim())
    .join(" ");
}

/**
 * Split a markdown document into claim units.
 *
 * Headings, horizontal rules, code fences, HTML comments and table separators
 * are structure and never become units. What remains is what a reader would
 * call an assertion.
 *
 * This is a parser, not a judge: it says what the document asserts, never
 * whether the assertions are grounded.
 */
export function extractClaimUnits(text: string, opts: ClaimUnitOptions = {}): ClaimUnit[] {
  const lines = stripHtmlComments(text).split("\n").map(chomp);
  const code = codeMask(lines);
  const extra = opts.exclude ? opts.exclude(lines) : [];
  const skip = (i: number) => code[i] === true || extra[i] === true;
  const quoteMode = opts.blockquotes ?? "unit";
  const skipHeader = opts.skipTableHeader !== false;
  const stored = (raw: string) => (opts.keepInlineCode ? raw : stripInlineCode(raw));

  const units: ClaimUnit[] = [];
  let prose: string[] = [];
  let section: string | undefined;
  const tag = (u: ClaimUnit): ClaimUnit => (section === undefined ? u : { ...u, section });
  const flush = () => {
    // A paragraph of nothing but code asserts nothing.
    if (prose.some((l) => stripInlineCode(l).trim())) units.push(tag({ kind: "text", text: prose.join(" ") }));
    prose = [];
  };

  let i = 0;
  while (i < lines.length) {
    if (skip(i)) {
      flush();
      i++;
      continue;
    }
    const raw = lines[i] as string;
    const line = stripInlineCode(raw);
    const t = line.trim();

    // A link reference definition renders as nothing, like an HTML comment, so
    // a report listing its sources that way grounded every claim around them.
    // It cannot interrupt a paragraph (CommonMark), so only a line that starts
    // a block is one.
    if (!prose.length && isReferenceDefinition(raw)) {
      i++;
      continue;
    }

    // Blank as written: a line of code alone is a line of the paragraph.
    if (raw.trim() === "" || isHeadingOrRule(t) || isTableSeparator(line)) {
      flush();
      // A heading resets the section tag, so a tagged section ends where the
      // next heading begins rather than running to the end of the document.
      if (/^#{1,6}\s/.test(t)) section = opts.sectionTag?.(t);
      i++;
      continue;
    }

    if (isTableRow(line)) {
      flush();
      const next = i + 1 < lines.length && !skip(i + 1) ? stripInlineCode(lines[i + 1] as string) : "";
      if (!(skipHeader && isTableSeparator(next))) units.push(tag({ kind: "text", text: tableCells(stored(raw)) }));
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      if (quoteMode === "prose") {
        const dequoted = stored(raw)
          .replace(/^\s*>\s?/, "")
          .trim();
        if (dequoted) prose.push(dequoted);
        i++;
        continue;
      }
      // Flush FIRST: without it the quotation joins the paragraph above and
      // inherits its citation.
      flush();
      const quoted: string[] = [];
      while (i < lines.length && !skip(i)) {
        if (!/^\s*>/.test(stripInlineCode(lines[i] as string))) break;
        const dq = stored(lines[i] as string)
          .replace(/^\s*>\s?/, "")
          .trim();
        if (dq) quoted.push(dq);
        i++;
      }
      if (quoted.length) units.push(tag({ kind: "text", text: quoted.join(" ") }));
      continue;
    }

    if (isListItem(line)) {
      flush();
      const items: string[] = [];
      while (i < lines.length && !skip(i)) {
        const rawL = lines[i] as string;
        const l = stripInlineCode(rawL);
        const tt = l.trim();
        if (rawL.trim() === "" || isHeadingOrRule(tt) || isTableSeparator(l) || isTableRow(l)) break;
        if (isListItem(l))
          items.push(
            stored(rawL)
              .replace(/^\s*([-*+]|\d+\.)\s+/, "")
              .trim(),
          );
        // A continuation line belongs to the item above it, not to a new one.
        else if (items.length) items[items.length - 1] += ` ${stored(rawL).trim()}`;
        else items.push(stored(rawL).trim());
        i++;
      }
      units.push(tag({ kind: "list", items }));
      continue;
    }

    if (t || opts.keepInlineCode) prose.push(stored(raw));
    i++;
  }
  flush();
  return units;
}

/** The text a unit asserts: one string for prose, one per item for a list. */
export function unitTexts(unit: ClaimUnit): string[] {
  return unit.kind === "text" ? [unit.text] : unit.items;
}

// ── Reading citations ───────────────────────────────────────────────────────

/**
 * The distinct citation tokens in a piece of text, in order of first
 * appearance.
 *
 * `isCitation` is the caller's, and deliberately has no default: `[S1]`,
 * `[E12]`, `[issue#45]` and `[src/foo.ts:12]` are all citations to the skill
 * that uses them and prose to every other one. The engine will not guess.
 */
export function citationTokensIn(text: string, isCitation: (token: string) => boolean): string[] {
  const masked = stripInlineCode(text);
  const out: string[] = [];
  for (const m of bracketTokens(masked)) {
    for (const tok of citationsInBracket(m.inner, isCitation)) if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

/**
 * The citations one bracket holds. Reports written by a model group them —
 * `[S1, S2]`, `[S1; S2]` — or double the brackets, `[[S1]]` (which the token
 * pattern reads as "[S1"). The parts are taken only if EVERY one passes, so
 * the predicate stays the caller's boundary: `[S1, see also S2]` is prose.
 *
 * The split is tried FIRST: a pattern with a lazy path, FILE_LINE_TOKEN's own,
 * accepts `src/a.ts:12, src/b.ts:40` whole, as path "src/a.ts:12, src/b.ts".
 * A bracket whose parts do not all pass is still read whole, so a path that
 * holds a comma stays one citation.
 */
function citationsInBracket(inner: string, isCitation: (token: string) => boolean): string[] {
  const tok = inner.trim();
  const unwrapped = tok.startsWith("[") ? tok.slice(1).trim() : tok;
  // Split on the separator alone and trim after: `\s*[,;]\s*` is quadratic on
  // a bracket holding a long run of spaces.
  const parts = unwrapped.split(/[,;]/).map((p) => p.trim());
  if (parts.length > 1 && parts.every((p) => isCitation(p))) return parts;
  if (isCitation(tok)) return [tok];
  return unwrapped !== tok && isCitation(unwrapped) ? [unwrapped] : [];
}

/**
 * Every bracketed token in the text, whether or not it is a citation.
 *
 * The counterpart to the function above: a caller that wants to report
 * "3 bracketed tokens I did not recognise" needs the ones the predicate
 * rejected, and re-scanning with an inverted predicate would miss that a token
 * can look like two things at once.
 */
export function bracketedTokensIn(text: string): string[] {
  const masked = stripInlineCode(text);
  const out: string[] = [];
  for (const m of bracketTokens(masked)) {
    const tok = m.inner.trim();
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

/**
 * The citation tokens a document uses to ground its claims, and the ones that
 * appear ONLY where they cannot.
 *
 * The second list is the useful half: a token that exists solely inside a code
 * fence, an HTML comment or an excluded section looks like grounding to a
 * reader skimming the file and grounds nothing. What to do about it — warn,
 * fail, ignore — is the caller's.
 */
export function collectCitations(
  text: string,
  isCitation: (token: string) => boolean,
  opts: ClaimUnitOptions = {},
): { grounding: string[]; inertOnly: string[] } {
  const grounding: string[] = [];
  for (const unit of extractClaimUnits(text, opts)) {
    for (const part of unitTexts(unit)) {
      for (const tok of citationTokensIn(part, isCitation)) if (!grounding.includes(tok)) grounding.push(tok);
    }
  }
  const all: string[] = [];
  for (const m of bracketTokens(text)) {
    for (const tok of citationsInBracket(m.inner, isCitation)) if (!all.includes(tok)) all.push(tok);
  }
  return { grounding, inertOnly: all.filter((t) => !grounding.includes(t)) };
}

/**
 * Cited tokens that resolve to nothing known — a set difference, and nothing
 * more. Whether a dangling citation is fatal is the caller's to decide.
 */
export function danglingTokens(cited: Iterable<string>, known: Iterable<string>): string[] {
  const have = new Set(known);
  const out: string[] = [];
  for (const t of cited) if (!have.has(t) && !out.includes(t)) out.push(t);
  return out;
}

/** Known ids that no claim cites. The inverse of the above, same disclaimer. */
export function uncitedIds(cited: Iterable<string>, known: Iterable<string>): string[] {
  const used = new Set(cited);
  return [...new Set(known)].filter((id) => !used.has(id));
}

// ── Numerals ────────────────────────────────────────────────────────────────

/**
 * Strip digit-group separators — comma, NBSP, narrow and thin spaces,
 * apostrophe, plain space, and dots where they can only group — so "10,000",
 * "10 000", "1'000" and "1.000.000" all read as one number, full-width digits
 * included.
 *
 * Applied to both sides of any containment test, which is the point: a report
 * writing "10,000" and a source writing "10 000" are stating the same figure,
 * and a comparison that says otherwise generates a false accusation.
 *
 * A comma is only a GROUP separator when it is followed by exactly three digits
 * that no further digit follows. Everywhere else it is a DECIMAL comma and
 * becomes a point, because most of the world writes "0,25" for what an English
 * source writes "0.25". Stripping it unconditionally — as this did until the
 * distinction was drawn — turned "0,25" into "025" and "1,5" into "15", so a
 * report accused itself of inventing every figure it had correctly transcribed.
 * That is not a corner case: the skills built on this engine are told to search
 * in the audience's language and report in the user's, so a French report over
 * English sources is the normal path, not the odd one.
 *
 * "1,000" stays ambiguous by construction and is read as one thousand — the
 * three-digit group is the far more common convention in the corpora these
 * tools fetch. NBSP, narrow NBSP and apostrophe are never decimal marks, so
 * they are still stripped between any two digits.
 *
 * The group pass consumes no digit, only the separator. When it consumed the
 * digit before each one, the second comma of "1,000,000" had no free leading
 * digit left, was skipped, and the decimal pass made it "1000.000" — every
 * figure of a million or more was misread.
 */
export function normalizeNumeralText(text: string): string {
  // Full-width digits, and the marks between them, as Japanese and Chinese
  // text writes them. A full-width comma elsewhere is punctuation.
  const narrow = text
    .replace(/([０-９])，(?=[０-９]{3}(?![０-９]))/g, "$1,")
    .replace(/([０-９])．(?=[０-９])/g, "$1.")
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  return (
    raisedPoints(narrow)
      .replace(/(\d)[\u00A0\u202F'](?=\d)/g, "$1")
      // A figure or thin space and a typographic apostrophe group digits too,
      // but also stand between two figures: only before a group of three.
      .replace(/(\d)[\u2006-\u200A\u2019](?=\d{3}(?!\d))/g, "$1")
      // Dots group digits in German, Spanish or Italian. One dot is a decimal
      // point as often ("1.234"), so only two of them, or one before a decimal
      // comma, say which it is. The whole run is taken, then looked at: looking
      // ahead for its end from every group read a page of them again at each one.
      .replace(/(?<![\d.,])\d[\d.,]*/g, (run) => {
        const [, groups = "", decimals] = /^(\d{1,3}(?:\.\d{3})+)(,\d+)?[.,]*$/.exec(run) ?? [];
        // That comma is a decimal one whatever follows it: "1.234,567" is not 1234567.
        if (decimals) return `${groups.replace(/\./g, "")}.${run.slice(groups.length + 1)}`;
        return groups.indexOf(".") !== groups.lastIndexOf(".") && !isAddress(groups) ? groups.replace(/\./g, "") + run.slice(groups.length) : run;
      })
      // A run of groups, matched from the start of its digits (the lookbehind
      // keeps it linear on a long digit run). A plain space groups only after a
      // lead of one to three digits: "2019 150" is two figures, not 2019150.
      // Nor do decimals lead one: "0.5 100" is two figures as well.
      .replace(/(?<![\d.])\d+(?:[, ]\d{3}(?!\d))+/g, (run) => {
        // "2019 150 000": the year stands alone, and what follows it is a figure of its own.
        const year = /^(\d{4,}) (.*)$/s.exec(run);
        if (year) return `${year[1]} ${ungroup(year[2] as string)}`;
        return /^\d{4,}/.test(run) ? run.replace(/,/g, "") : ungroup(run);
      })
      // A decimal point with nothing before it: "p = .04", "(.86)". A year after a word is one a full stop strayed in front of.
      .replace(/(?<![\p{L}\p{N}_.)\]])(?<!\p{L}\s{1,3}(?=\.(?:19|20)\d\d(?!\d)))\.(?=\d)/gu, "0.")
      .replace(/(\d),(?=\d)/g, "$1.")
  );
}

// Four groups that all fit a byte are a network address, not a figure of billions.
const isAddress = (groups: string): boolean => {
  const parts = groups.split(".");
  return parts.length === 4 && parts.every((p) => Number(p) <= 255);
};

// The decimal point of the Lancet and of older British print, "0·94". The same
// sign multiplies ("6 = 2·3"), joins the parts of a formula ("CuSO4·5H2O") and
// writes a power ("2·10⁵"), so each pair is read as a decimal only on what
// stands in it or right beside it, never on how another pair of the text is
// written: it starts with a zero, or its second half does ("1·02"); it is a side
// of a range or of a margin ("1·12–1·60", "12·3 ± 1·4"), or the estimate before
// one ("3·5 (95% CI 2·1–4·8)"); or it carries what only a quantity does: a
// percent sign, a currency, a unit of time or mass, the name of a statistic.
//
// Never one of three factors ("3·5·7"), nor digits that end a word or a formula,
// nor a side of a calculation, which a sign ("−0·94") or a power of ten
// ("3·5 × 10⁹") does not make. A unit between the pair and the sign hides none
// of it: "4·25 kg = 100 kg" multiplies, where "0·94 kg = 940 g" cannot.
const RAISED_PAIR =
  /(?<![\p{L}\p{N}.\u00B7\u2219])(\d+)[\u00B7\u2219](?!10(?:\^|[\u2070\u00B9\u00B2\u00B3\u2074-\u2079\u207B]))(\d+)(?![\d\u00B7\u2219]|\.\d)/gu;
const CALCULATED_AFTER = /^\s{0,3}(?:[=+*\u00F7\u2212]|\u00D7(?!\s?10))/;
const CALCULATED_BEFORE = /(?:[\d)]\s{0,3}[=+\u2212]|[*\u00D7\u00F7])\s{0,3}$/;
const UNIT = String.raw`(?:[%\u2030$\u00A3\u20AC]|\u00B0[CF]?|(?:years?|months?|weeks?|days?|hours?|minutes?|seconds?|kg|mg|\u03BCg|\u00B5g|ng|g|t|mL|ml|cl|dl|L|l|mmol|mol|kPa|Pa|mm\s?Hg|mm|cm|km|m|min|h|s|kJ|J|kcal|kWh|kW|W|N|V|A|Hz|million|billion|euros?|dollars?|pounds?)[\u00B2\u00B3]?(?![\p{L}\p{N}]))(?:\s?(?:\/|per\s)\s?[\p{L}\d]{1,10})?`;
const STATED_AFTER = new RegExp(
  String.raw`^\s{0,3}${UNIT}\s{0,3}(?:[=\u2248]|[+*\u00F7\u2212\u00D7x](?!\s?10[\^\u2070\u00B9\u00B2\u00B3\u2074-\u207B])(?:[^=;,.\n]|[.,]\d){1,40}=)`,
  "u",
);
const STATED_BEFORE = new RegExp(String.raw`\d\s{0,3}${UNIT}\s{0,3}[=\u2248]\s{0,3}$`, "u");
const RANGE_AFTER = /^\s?(?:[\u2013\u00B1]|to\s)\s?\d{1,9}[\u00B7\u2219]\d/;
const RANGE_BEFORE = /(?<![\p{L}\p{N}.\u00B7\u2219])\d{1,9}[\u00B7\u2219]\d{1,9}(?:\s?[\u2013\u00B1]|\sto)\s?$/u;
const INTERVAL_AFTER =
  /^\s?[([,;]\s?(?:\d\d(?:[.\u00B7]\d)?\s?%\s?)?(?:(?:CI|CrI|UI|PI|IQR|range)[\s,:]{0,2})?\d{1,9}[\u00B7\u2219]\d{1,9}(?:\s?\u2013|\sto\s)\s?\d{1,9}[\u00B7\u2219]\d/;
const QUANTITY_AFTER =
  /^\s?(?:[%\u2030\u00B0]|(?:years?|months?|weeks?|days?|hours?|minutes?|seconds?|kg|mg|\u03BCg|\u00B5g|ng|mL|ml|mmol|kPa|mm\s?Hg|million|billion|per)(?![\p{L}\p{N}]))/u;
const QUANTITY_BEFORE =
  /(?:[$\u00A3\u20AC]|(?<![\p{L}\p{N}])(?:a?HR|a?OR|RR|SMD|SD|SE|IQR|[Rr]atio|[Rr]isk|[Mm]ean|[Mm]edian)\s?(?:(?:of|was|is)\s|[=:<>\u2264\u2265]\s?)?)$/u;

function raisedPoints(text: string): string {
  if (!/\d[\u00B7\u2219]\d/.test(text)) return text;
  let out = "";
  let from = 0;
  for (const m of text.matchAll(RAISED_PAIR)) {
    const [pair, whole, decimals] = m as unknown as [string, string, string];
    const after = text.slice(m.index + pair.length, m.index + pair.length + 60);
    const before = text.slice(Math.max(0, m.index - 30), m.index);
    if (CALCULATED_AFTER.test(after) || CALCULATED_BEFORE.test(before)) continue;
    const itself = whole === "0" || /^0\d/.test(decimals);
    if (!itself && (STATED_AFTER.test(after) || STATED_BEFORE.test(before))) continue;
    const said =
      itself || [RANGE_AFTER, INTERVAL_AFTER, QUANTITY_AFTER].some((r) => r.test(after)) || [RANGE_BEFORE, QUANTITY_BEFORE].some((r) => r.test(before));
    if (!said) continue;
    const point = m.index + whole.length;
    out += `${text.slice(from, point)}.`;
    from = point + 1;
  }
  return out + text.slice(from);
}

// The figures of a run of three-digit groups. One number keeps one separator, so
// a run with both is two table cells ("84 200,000": 84, then 200,000), or groups
// closed by a decimal comma, when a group could not stand alone ("1 000 000,500").
function ungroup(run: string): string {
  if (!run.includes(" ") || !run.includes(",")) return run.replace(/[, ]/g, "");
  if (/^\d{1,3}(?: \d{3})+,\d{3}$/.test(run) && / 0| .* /.test(run)) return run.replace(/ /g, "");
  return run.replace(/,/g, "");
}

// `[text](url)` → `text`. By hand, for the reason bracketTokens is.
function unlink(text: string): string {
  let out = "";
  let from = 0;
  let i = text.indexOf("[");
  while (i >= 0) {
    const close = text.indexOf("]", i + 1);
    if (close < 0) break;
    if (close > i + 1 && text[close + 1] === "(") {
      const paren = text.indexOf(")", close + 2);
      if (paren < 0) break;
      out += text.slice(from, i) + text.slice(i + 1, close);
      from = paren + 1;
      i = text.indexOf("[", from);
      continue;
    }
    i = text.indexOf("[", close + 1);
  }
  return out + text.slice(from);
}

function blankTokens(text: string): string {
  let out = "";
  let from = 0;
  for (const m of bracketTokens(text)) {
    out += `${text.slice(from, m.index)} `;
    from = m.end;
  }
  return out + text.slice(from);
}

/**
 * The specific figures a claim asserts, normalised.
 *
 * Digits inside citation tokens, inline code and markdown-link URLs never
 * count — `[S3]` and `/v2/users` are not claims about quantity. A bare single
 * digit is dropped as too weak a signal to check anything with; "two parts" and
 * "3 ways" are prose. Deduped, in order, every one of them unless `max` says
 * otherwise: the default used to stop at 8, and the figures after it went
 * unchecked without a word.
 */
export function extractNumerals(text: string, max = Number.POSITIVE_INFINITY): string[] {
  // Normalise BEFORE matching, not after: the token pattern below never allowed
  // a plain space, so "1 000 requests" used to match as "1" (dropped as a single
  // digit) and "000" — the figure vanished and a phantom took its place.
  // Raised points before the brackets go: "3·5 [2·1–4·8]" is known by what is in them.
  const cleaned = normalizeNumeralText(blankTokens(unlink(raisedPoints(stripInlineCode(text)))));
  const out: string[] = [];
  for (const m of cleaned.matchAll(/\d[\d,\u00A0\u202F']*(?:\.\d+)?%?/g)) {
    const numeric = normalizeNumeralText(m[0] as string).replace(/[,\u00A0\u202F'%]/g, "");
    if (numeric.replace(/\D/g, "").length < 2 && !numeric.includes(".")) continue;
    if (!out.includes(numeric)) out.push(numeric);
    if (out.length >= max) break;
  }
  return out;
}
