// Keyword extraction and accent-insensitive matching.
//
// Moved verbatim out of each skill's util.ts, where three drifting copies of it
// lived. Used to score fetched page text against the question so an excerpt
// carries the lines that actually answer it.
//
// Lowercase, drop stopwords (EN, FR and DE question scaffolding), keep identifiers,
// fold accents and plurals, split camelCase/snake_case, compile
// accent-insensitive patterns. Deterministic, no LLM, no dependencies.

import { brand } from "./brand.js";
import { fnv1a64 } from "./url.js";
import { cutAround, type Fence, fenceAfter, MAX_IDENT } from "./shared.js";
import { cutText } from "./trim.js";
import { isQualified, qualifiedTerms, qualifiedWord } from "./qualified.js";

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "do",
  "does",
  "did",
  "how",
  "what",
  "why",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "this",
  "that",
  "these",
  "those",
  "of",
  "in",
  "on",
  "to",
  "for",
  "with",
  "and",
  "or",
  "but",
  "if",
  "then",
  "else",
  "than",
  "as",
  "at",
  "by",
  "from",
  "into",
  "about",
  "it",
  "its",
  "i",
  "you",
  "we",
  "they",
  "he",
  "she",
  "there",
  "here",
  "can",
  "could",
  "should",
  "would",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "have",
  "has",
  "had",
  "not",
  "no",
  "yes",
  "so",
  "such",
  "only",
  "any",
  "some",
  "all",
  "get",
  "set",
  "use",
  "used",
  "using",
  "work",
  "works",
  "working",
  "handle",
  "handled",
  "happen",
  "happens",
  "default",
  "value",
  "values",
  "please",
  "explain",
  "tell",
  "me",
  "my",
  "our",
  "vs",
]);

// French and German question scaffolding: the locale layer targets FR and DE.
// Written in capitals, one of these is an English acronym instead — MIT, DAS,
// IM, DES, UN, CE — and stays a term: "mit" took MIT out of every licence
// question, and out of the ranker's terms with it. English scaffolding in
// capitals ("WHAT IS THE") is still scaffolding.
const LOCALE_STOPWORDS = new Set([
  "le",
  "la",
  "les",
  "de",
  "des",
  "du",
  "un",
  "une",
  "est",
  "sont",
  "que",
  "qui",
  "quoi",
  "quel",
  "quelle",
  "quels",
  "quelles",
  "pour",
  "dans",
  "avec",
  "entre",
  "sur",
  "par",
  "pas",
  "plus",
  "et",
  "ou",
  "où",
  "ce",
  "cette",
  "ces",
  "se",
  "sa",
  "son",
  "ses",
  "leur",
  "leurs",
  "comment",
  "pourquoi",
  "quand",
  "fait",
  "faire",
  "peut",
  "doit",
  "être",
  "avoir",
  "il",
  "elle",
  "nous",
  "vous",
  "ils",
  "elles",
  "au",
  "aux",
  "si",
  "ne",
  // German.
  "der",
  "die",
  "das",
  "und",
  "ist",
  "sind",
  "wie",
  "ein",
  "eine",
  "einen",
  "einem",
  "einer",
  "mit",
  "für",
  "von",
  "zu",
  "den",
  "dem",
  "im",
  "auf",
  "nicht",
  "sich",
  "oder",
  "warum",
  "wann",
  "welche",
  "welcher",
  "welches",
  "kann",
  "wird",
]);

/**
 * Is this term question scaffolding rather than content?
 *
 * Exported because a consumer's own scorer must agree with buildMatcher on what
 * a term IS. A caller's own ranking tokeniser should drop the same words and
 * apply the same folding, so a document ranks against the same vocabulary the
 * excerpt matcher highlights. Two lists that drift apart make the two disagree,
 * and the symptom — a source that scores well but shows an excerpt with no
 * highlight — looks like a bug in neither.
 *
 * Pass the term as written: a French or German stopword in capitals is an
 * English acronym (MIT, DAS, IM) and is not one.
 */
export function isStopword(term: string): boolean {
  const t = term.toLowerCase();
  if (STOPWORDS.has(t)) return true;
  if (LOCALE_STOPWORDS.has(t) && !(term !== t && term === term.toUpperCase())) return true;
  // Read through the brand, at CALL time, so a consumer's extras apply to
  // buildMatcher and to its own tokeniser alike — the two must agree on what a
  // term is, or a document ranks on a word the excerpt never highlights.
  const extra = brand().extraStopwords;
  return extra ? extraStopwordSet(extra).has(t) : false;
}

// Lowercased once per list, not once per token: the tokeniser asks for every
// word it reads, and scanning forty extras per word doubled its cost. Keyed on
// the array and its length, so a list a consumer extends in place is re-read.
const extraSets = new WeakMap<readonly string[], { length: number; set: Set<string> }>();

function extraStopwordSet(extra: readonly string[]): Set<string> {
  const hit = extraSets.get(extra);
  if (hit && hit.length === extra.length) return hit.set;
  const set = new Set(extra.map((w) => w.toLowerCase()));
  extraSets.set(extra, { length: extra.length, set });
  return set;
}

// One question token: a run of letters, combining marks, digits and
// underscores. Splitting on everything else took the subject out of "C++",
// "C#", ".NET" and "HTTP/2", so a run keeps a trailing `+`/`#` pair (C++, C#,
// F#, C++20), a `/2` or `/1.1` version, and .NET its leading dot. The pair
// follows a letter only: after a digit it is "or later" ("Node 18+", "iOS
// 15+"), and "18+" matched no line saying "Node 18". The marks are part of the
// word, as bm25Tokenize has them: Devanagari, Thai and Tamil write vowels as
// combining marks, and splitting at each one left fragments that matched
// nothing.
const TOKEN_RE =
  /(?<![\p{L}\p{M}\p{N}_])\.net(?![\p{L}\p{M}\p{N}_])|[\p{L}\p{M}\p{N}_]+(?:(?<=\p{L})[+#]{1,2}\d*(?![\p{L}\p{M}\p{N}_+#])|\/\d(?:\.\d)?(?![\p{L}\p{M}\p{N}_./]))?/giu;

// Chinese and Japanese put no space between words, so a whole clause was one
// keyword and no page ever matched it. bm25Tokenize reads them as overlapping
// character bigrams, and so does this — the same rule, or the ranker and the
// excerpt matcher disagree about what a term is (see rank.ts).
const CJK_CHAR = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/u;
const CJK_RUNS = /([\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+)/u;

/** A CJK run's overlapping bigrams; a lone ideograph is a word of its own. */
function cjkBigrams(run: string): string[] {
  const chars = Array.from(run);
  if (chars.length === 1) return [run];
  const out: string[] = [];
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
  return out;
}

export function keywords(question: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string, minLength: number): void => {
    const lower = raw.toLowerCase();
    if (raw.length < minLength || isStopword(raw) || seen.has(lower)) return;
    seen.add(lower);
    out.push(raw);
  };
  // NFC, as bm25Tokenize reads it: "e" plus a combining acute is one letter,
  // just as a precomposed "é" is.
  const nonAscii = NON_ASCII.test(question);
  for (const [raw] of (nonAscii ? question.normalize("NFC") : question).matchAll(TOKEN_RE)) {
    if (!nonAscii || !CJK_CHAR.test(raw)) {
      add(raw, 2);
      continue;
    }
    // Captured, so the pieces alternate: Latin or digits, then a CJK run.
    for (const piece of raw.split(CJK_RUNS)) {
      if (!piece) continue;
      if (!CJK_CHAR.test(piece)) add(piece, 2);
      else for (const gram of cjkBigrams(piece)) add(gram, 1);
    }
  }
  return out;
}

// Keywords ordered most-distinctive first (numbers, identifiers, long tokens
// carry more signal). Useful to feed narrow search APIs the few best terms.
export function rankedKeywords(question: string): string[] {
  const base = keywords(question);
  const score = (raw: string): number => {
    let s = 0;
    if (/\d/.test(raw)) s += 3;
    if (/[A-Z]/.test(raw) && !/^[A-Z0-9]+$/.test(raw)) s += 2;
    if (/_/.test(raw)) s += 2;
    if (raw.length >= 8) s += 1.5;
    else if (raw.length >= 5) s += 0.5;
    return s;
  };
  return base
    .map((k, i) => ({ k, s: score(k), i }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.k);
}

const ACCENT_CLASSES: Record<string, string> = {
  a: "aàáâãäåāăą",
  c: "cçćĉċč",
  d: "dďđ",
  e: "eèéêëēĕėęě",
  g: "gĝğġģ",
  i: "iìíîïĩīĭįı",
  l: "lĺļľŀł",
  n: "nñńņň",
  o: "oòóôõöøōŏő",
  r: "rŕŗř",
  s: "sśŝşš",
  t: "tţťŧ",
  u: "uùúûüũūŭůűų",
  y: "yýÿŷ",
  z: "zźżž",
};
const BASE_OF = new Map<string, string>();
for (const [base, cls] of Object.entries(ACCENT_CLASSES)) {
  for (const ch of cls) BASE_OF.set(ch, base);
}

function baseChar(ch: string): string {
  const known = BASE_OF.get(ch);
  if (known) return known;
  const stripped = ch.normalize("NFD").replace(/\p{M}+/gu, "");
  return stripped.length === 1 ? stripped : ch;
}

// ASCII is a fixed point of baseChar (the class tables map each base letter to
// itself, NFD leaves the rest alone), and the overwhelming majority of tokens
// are ASCII. Skip the per-character walk for them: same output, an order of
// magnitude cheaper on the tokenising hot path.
const NON_ASCII = /[\u0080-\uffff]/;

export function deaccent(s: string): string {
  if (!NON_ASCII.test(s)) return s;
  let out = "";
  for (const ch of s) out += baseChar(ch);
  return out;
}

function foldPlural(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (t.length > 4 && /(?:[sxz]|[cs]h)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith("s") && !/(?:ss|us|is)$/.test(t)) return t.slice(0, -1);
  return t;
}

export function foldTerm(raw: string): string {
  return foldPlural(deaccent(raw.toLowerCase()));
}

export function subtokens(raw: string): string[] {
  if (raw.length > MAX_IDENT) return [];
  const spaced = raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2");
  // Marks stay inside their word here too, or a Hindi word "splits" at its vowels.
  const parts = spaced.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  if (parts.length < 2) return [];
  // A word of letters only that the case split leaves with a one-letter piece is a stylised
  // word, not a compound: "DAgger" is no "agger", "iPhone" no "phone", "eBay" no "bay".
  if (/^[\p{L}\p{M}]+$/u.test(raw) && parts.some((p) => p.length === 1)) return [];
  const out: string[] = [];
  for (const p of parts) {
    const lower = p.toLowerCase();
    if (lower.length < 3 || isStopword(p)) continue;
    if (!out.includes(lower)) out.push(lower);
    if (out.length >= 4) break;
  }
  return out;
}

export interface KeywordVariant {
  text: string;
  kind: "original" | "folded" | "subtoken";
}

export interface ExpandedKeyword {
  canonical: string;
  original: string;
  variants: KeywordVariant[];
}

const MAX_PATTERNS = 24;
// A keyword becomes a pattern with one character class per letter. No word is
// this long, and past ~50k characters the pattern is one V8 refuses to compile
// ("regular expression too large") — thrown from matchLine, on the first line read.
const MAX_KEYWORD_CHARS = 256;
const VARIANT_PRIORITY: Record<KeywordVariant["kind"], number> = { original: 0, folded: 1, subtoken: 2 };

export function expandTokens(tokens: string[], max = 8): ExpandedKeyword[] {
  const byCanonical = new Map<string, ExpandedKeyword>();
  for (const raw of tokens) {
    if (byCanonical.size >= max) break;
    if (raw.length > MAX_KEYWORD_CHARS) continue;
    // "vitamins D" is folded on its word, as the ranker folds it.
    const whole = isQualified(raw);
    const canonical = whole ? raw.toLowerCase().replace(qualifiedWord(raw).toLowerCase(), foldTerm(qualifiedWord(raw))) : foldTerm(raw);
    if (!canonical || byCanonical.has(canonical)) continue;
    const plain = deaccent(raw.toLowerCase());
    const variants: KeywordVariant[] = [{ text: raw.toLowerCase(), kind: "original" }];
    if (canonical !== plain) variants.push({ text: canonical, kind: "folded" });
    if (plain.length > 4 && plain.endsWith("ies")) variants.push({ text: plain.slice(0, -1), kind: "folded" });
    // "vitamin" is a keyword of its own, not a spelling of "vitamin D".
    if (!whole) for (const sub of subtokens(raw)) variants.push({ text: sub, kind: "subtoken" });
    byCanonical.set(canonical, { canonical, original: raw, variants });
  }
  const all = [...byCanonical.values()].flatMap((ek, kwIdx) => ek.variants.map((v) => ({ ek, v, kwIdx })));
  all.sort((a, b) => VARIANT_PRIORITY[a.v.kind] - VARIANT_PRIORITY[b.v.kind] || a.kwIdx - b.kwIdx);
  const seen = new Set<string>();
  const kept = new Set<KeywordVariant>();
  for (const { v } of all) {
    if (kept.size >= MAX_PATTERNS) break;
    const key = deaccent(v.text);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.add(v);
  }
  for (const ek of byCanonical.values()) ek.variants = ek.variants.filter((v) => kept.has(v));
  return [...byCanonical.values()];
}

// Ligatures a writer spells either way — "cœur"/"coeur", "Straße"/"Strasse",
// "encyclopædia"/"encyclopaedia" — which no accent class can express, since
// one side is two letters.
const LIGATURE_SPELLING: Record<string, string> = { œ: "oe", æ: "ae", ß: "ss" };
const LIGATURE_OF: Record<string, string> = { oe: "œ", ae: "æ", ss: "ß" };

function charPattern(ch: string): string {
  const cls = ACCENT_CLASSES[baseChar(ch)];
  return cls ? `[${cls}]` : escapeRegExp(ch);
}

export function accentPattern(text: string): string {
  const chars = [...text];
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const spelled = LIGATURE_SPELLING[ch.toLowerCase()];
    if (spelled) {
      out += `(?:${escapeRegExp(ch)}|${charPattern(spelled[0]!)}${charPattern(spelled[1]!)})`;
      continue;
    }
    const next = chars[i + 1];
    const ligature = next && LIGATURE_OF[(ch + next).toLowerCase()];
    if (ligature) {
      out += `(?:${charPattern(ch)}${charPattern(next)}|${ligature})`;
      i++;
      continue;
    }
    out += charPattern(ch);
  }
  return out;
}

export interface KeywordMatcher {
  expanded: ExpandedKeyword[];
  canonicals: string[];
  /**
   * The compiled pattern sources, each with the keyword it attributes to.
   *
   * What makes the matcher usable by something other than this process: a
   * consumer can hand these to ripgrep or any external scanner and still map
   * the hits back to canonicals. Without them the matcher only works line by
   * line in memory, which is the wrong shape for searching a whole repository.
   */
  patterns: { source: string; canonical: string }[];
  /** Map a matched span — as an external scanner reports it — back to its keyword. */
  canonicalOf(span: string): string | undefined;
  /** Which canonicals does this line of text cover? */
  matchLine(line: string): Set<string>;
}

// A keyword this short matches inside unrelated words — "go" in "algorithm"
// and "Google", "js" in "json" — and every such line outscored the passage
// that answered the question. So it must stand as a word: no letter, mark or
// digit before it, no letter or mark after it but a plural "s" (a digit may
// follow: "go1.18", "C++20"). Not a Chinese or Japanese bigram: those sit
// between two letters by nature, since the script has no word boundary.
const SHORT_VARIANT = 3;

function lineRegex(source: string, text: string): RegExp {
  if ([...text].length <= SHORT_VARIANT && !CJK_CHAR.test(text)) {
    try {
      return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${source})s?(?![\\p{L}\\p{M}])`, "iu");
    } catch {
      /* a caller's raw token that is no valid Unicode-mode pattern: match it as before */
    }
  }
  return new RegExp(source, "i");
}

// "vitamin D" as a page may write it. The `\b` keeps it off "vitamin deficiency",
// and is one an external scanner reads too (see `patterns`).
function qualifiedPattern(text: string): string | undefined {
  if (!isQualified(text)) return undefined;
  const word = accentPattern(qualifiedWord(text));
  return text[1] === " " ? `\\b${accentPattern(text[0]!)}[\\s-]${word}` : `${word}[\\s-]${accentPattern(text.slice(-1))}\\b`;
}

function makeMatcher(expanded: ExpandedKeyword[]): KeywordMatcher {
  const variants = expanded.flatMap((ek) =>
    ek.variants.map((v) => ({ text: v.text, source: qualifiedPattern(v.text) ?? accentPattern(v.text), canonical: ek.canonical })),
  );
  const regexes = variants.map(({ text, source, canonical }) => ({ re: lineRegex(source, text), canonical }));
  // Compiled once, not per call: canonicalOf runs per span an external scanner
  // reports, and compiling a pattern each time was 20x the matching.
  const anchored = variants.map(({ source, canonical }) => ({ re: new RegExp(`^(?:${source})$`, "i"), canonical }));
  return {
    expanded,
    canonicals: expanded.map((e) => e.canonical),
    patterns: variants.map(({ source, canonical }) => ({ source, canonical })),
    canonicalOf: (span) => anchored.find(({ re }) => re.test(span))?.canonical,
    matchLine: (line) => {
      const hit = new Set<string>();
      for (const { re, canonical } of regexes) {
        if (!hit.has(canonical) && re.test(line)) hit.add(canonical);
      }
      return hit;
    },
  };
}

export function buildMatcher(question: string, max = 8): KeywordMatcher {
  // A qualified term goes before the word it narrows: past `max`, it is the one to keep.
  const words = keywords(question);
  for (const term of qualifiedTerms(question)) {
    const word = qualifiedWord(term).toLowerCase();
    const at = words.findIndex((w) => w.toLowerCase() === word);
    words.splice(at < 0 ? words.length : at, 0, term);
  }
  return makeMatcher(expandTokens(words, max));
}

/**
 * A matcher over raw tokens, skipping keyword extraction.
 *
 * The fallback for a question with no distinctive keywords left after stopword
 * removal — "what is it for?" reduces to nothing, and a matcher that matches
 * nothing highlights nothing. Searching the words as given is worse than a good
 * query and much better than an empty one. Still accent-folded and
 * subtoken-expanded, so attribution stays consistent with buildMatcher.
 */
export function matcherFromTokens(tokens: string[], max = 8): KeywordMatcher {
  return makeMatcher(expandTokens(tokens.filter(Boolean), max));
}

/**
 * The markdown heading a line sits under, ignoring heading-lookalikes inside
 * fenced code blocks. `anchor` is a 0-based line index.
 *
 * Lives here rather than with the HTTP layer because it is a fact about text:
 * the extractor happens to be what usually produces the markdown, but a caller
 * reading a `.md` off disk has exactly the same question.
 */
export function nearestHeading(lines: string[], anchor: number): string | undefined {
  let heading: string | undefined;
  let fence: Fence | undefined;
  for (let i = 0; i <= anchor && i < lines.length; i++) {
    const line = lines[i]!;
    const before = fence;
    fence = fenceAfter(line, fence);
    if (before || fence) continue;
    const title = atxTitle(line);
    if (title) heading = title;
  }
  return heading;
}

const ATX_OPEN = /^#{1,6}\s+/;
// A closing run of '#' needs whitespace before it, as CommonMark has it: "C#"
// keeps its hash, and so does the "\#" htmlToMarkdown writes for a title that
// ends in one. Found from the end in one pass: `(.+?)\s*#*\s*$` retried its
// tail at every character, quadratic on a long run of spaces.
const ATX_CLOSE = /(?:^|\s)#+$/;
// The escapes htmlToMarkdown writes: a backslash before ASCII punctuation.
const MD_ESCAPE = /\\([!-/:-@[-`{-~])/g;

/** An ATX heading line's title, unescaped; undefined for any other line, and for a heading with none. */
function atxTitle(line: string): string | undefined {
  const open = ATX_OPEN.exec(line);
  if (!open) return undefined;
  let title = line.slice(open[0].length).trimEnd();
  const close = ATX_CLOSE.exec(title);
  if (close) title = title.slice(0, close.index).trimEnd();
  return title ? title.replace(MD_ESCAPE, "$1") : undefined;
}

/** A passage of a document, chosen because it answers the question. */
export interface ExcerptWindow {
  /** First line kept, 0-based. */
  start: number;
  /** One past the last line kept. */
  end: number;
  /** The line the window was centred on. */
  anchor: number;
  /**
   * How many DISTINCT question keywords the anchor line covered.
   *
   * Zero is meaningful and is not an error: it is the top-of-page fallback,
   * emitted when nothing in the document matched. A caller that ranks evidence
   * wants to know it is looking at boilerplate rather than at an answer.
   */
  score: number;
  /** The markdown section the anchor sits under, when there is one. */
  heading?: string;
  snippet: string;
}

/**
 * Find the passages of `text` that answer `question`.
 *
 * This is the half of "turn a page into excerpts" that is the same everywhere:
 * score each line against the question, take the best ones, widen each into a
 * readable window, and stop windows from overlapping. What an excerpt then IS —
 * a citation, an evidence item, a snippet with a section title — is the caller's
 * model and stays with the caller.
 *
 * Three decisions, each taken from whichever copy had it right:
 *
 * - Scoring goes through `buildMatcher`, so accents, plurals and camelCase
 *   subtokens all match. A raw `line.includes(keyword)` misses "Générateur" for
 *   "generateur" and "parseQuery" for "query".
 * - `question` may be a LIST, and a line scores by its best single-question
 *   coverage rather than by the union. A page then gets excerpted around the one
 *   claim it actually supports instead of around a diluted average of all of them.
 * - Windows are de-duplicated by RANGE OVERLAP, not by bucketing line numbers.
 *   Fixed buckets let two near-identical excerpts straddle a boundary and both
 *   survive, which is how the same paragraph ends up quoted twice.
 */
export function excerptWindows(
  text: string,
  question: string | string[],
  opts: { perDoc?: number; before?: number; after?: number; maxChars?: number } = {},
): ExcerptWindow[] {
  const lines = text.split("\n");
  const before = opts.before ?? 3;
  const after = opts.after ?? 12;
  const maxChars = opts.maxChars ?? 1500;
  const perDoc = Math.max(1, opts.perDoc ?? 2);

  const matchers = (Array.isArray(question) ? question : [question]).filter((q) => q.trim()).map((q) => buildMatcher(q));

  const covers = (piece: string): number => {
    let score = 0;
    for (const m of matchers) {
      const cov = m.matchLine(piece).size;
      if (cov > score) score = cov;
    }
    return score;
  };

  const hits: { anchor: number; score: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const score = covers(lines[i]!);
    if (score > 0) hits.push({ anchor: i, score });
  }
  hits.sort((a, b) => b.score - a.score || a.anchor - b.anchor);

  // Nothing matched: hand back the top of the document at score 0 rather than
  // nothing at all. A caller with a pinned URL still needs SOMETHING to show,
  // and the score tells it exactly how much to trust what it got.
  const take = hits.length ? hits : [{ anchor: 0, score: 0 }];

  const out: ExcerptWindow[] = [];
  // The windows as asked for: a snippet cut short leaves no room for a second one beside it.
  const taken: { from: number; to: number }[] = [];
  for (const h of take) {
    if (out.length >= perDoc) break;
    const from = Math.max(0, h.anchor - before);
    const to = Math.min(lines.length, h.anchor + after);
    if (taken.some((w) => from < w.to && to > w.from)) continue;
    // The lines above give way when they leave no room for the one that matched.
    let start = from;
    let size = lines.slice(from, h.anchor + 1).join("\n").length;
    while (start < h.anchor && size > maxChars) size -= lines[start++]!.length + 1;
    const cut = start === h.anchor ? cutAround(lines[start]!, maxChars, covers) : 0;
    const snippet = cutText(lines.slice(start, to).join("\n").slice(cut), maxChars);
    if (!snippet.trim()) continue;
    taken.push({ from, to });
    const end = start + snippet.split("\n").length;
    const heading = nearestHeading(lines, h.anchor);
    out.push({ start, end, anchor: h.anchor, score: h.score, ...(heading ? { heading } : {}), snippet });
  }
  return out;
}

// `s` without its leading and trailing dashes. By hand, not /^-+|-+$/g: that
// pattern retries its trailing branch at every dash of a run that does not end
// the string, so a slug of a prompt-supplied name with a long dash run in it
// took seconds (quadratic).
function trimDashes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 45) start++;
  while (end > start && s.charCodeAt(end - 1) === 45) end--;
  return s.slice(start, end);
}

/**
 * Turn an arbitrary identifier into a filesystem-safe slug —
 * `github.com/expressjs/express` → `github.com-expressjs-express`.
 *
 * Used as an on-disk cache key, which is why the normalisation matters: a
 * repository named as `https://github.com/x/y.git`, `git@github.com:x/y.git`
 * and `github.com/x/y` is ONE repository, and three slugs would mean three
 * clones of it.
 *
 * `max` is a parameter because the two uses want different lengths — a repo
 * identity is short and a research question is not — and truncating a question
 * at a repo's length collides distinct runs.
 *
 * A slug that had to drop letters (anything outside ASCII) or be cut at `max`
 * ends in eight hex digits of a hash of the whole input. Without them
 * `file:///srv/git/项目` and `file:///srv/git/文档` were both `file-srv-git`,
 * and the second repository was handed the first one's checkout. An ASCII
 * input that fits keeps its readable name as it always had.
 */
export function slugify(input: string, opts: { max?: number; fallback?: string } = {}): string {
  const max = opts.max ?? 120;
  const normalized = input
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^git@/, "")
    .replace(/\.git$/, "");
  const s = trimDashes(normalized.replace(/[^a-z0-9._-]+/g, "-"));
  if (!/[\u0080-\uffff]/.test(normalized) && s.length <= max) return s || (opts.fallback ?? "");
  // The hash is of the input as the slug reads it — case and the separators
  // around words ignored, letters kept — so "Düsseldorf" and "DÜSSELDORF "
  // share a key, as "Hebden Bridge" and "HEBDEN BRIDGE " always did, while
  // 项目 and 文档 stay apart.
  const canonical = trimDashes(normalized.replace(/[^\p{L}\p{N}._-]+/gu, "-"));
  const tag = fnv1a64(canonical).toString(16).padStart(16, "0").slice(0, 8);
  // Runs of dashes left where letters were dropped are folded — only for an
  // input that had such letters: every ASCII slug keeps its historical name.
  const readable = /[\u0080-\uffff]/.test(normalized) ? s.replace(/-{2,}/g, "-") : s;
  const head = readable.slice(0, Math.max(0, max - tag.length - 1)).replace(/-+$/, "");
  return head ? `${head}-${tag}` : tag;
}
