import { brand } from "./brand.js";
import { qualifiedKeys, qualifiedKeysIn } from "./qualified.js";
import { foldTerm, isStopword, type KeywordMatcher, subtokens } from "./text.js";
import { trimTrailing } from "./trim.js";
import { canonicalizeUrl, domainOf, fnv1a64Words, normalizeDoi } from "./url.js";
import { MAX_IDENT } from "./shared.js";

// Ranking: turning a pool of candidates into a reading order.
//
// This layer used to be disclaimed in the README ("BM25, RRF, near-duplicate
// collapse, diversification — not here yet"). It was not absent, it was written
// three times: a full BM25F index and SimHash collapse in one consumer, a
// reduced BM25 in another, and `rrf` typed out identically in two of them.
// Retrieval is the same problem everywhere — which of these fifty candidates
// should someone read first — so it belongs with the retrieval primitives.
//
// EVERY function here is generic over the caller's own item type. The engine
// never sees an evidence model: a consumer's source object satisfies `Ranked`
// structurally, keeps its own fields, and gets these back unchanged. That is the
// line the charter draws — how a tool numbers, stores and cites its sources
// stays its business.

/**
 * The minimum a candidate must expose to be ranked: where it came from and how
 * good the caller currently thinks it is. `text` is optional because only the
 * content-similarity passes need it.
 */
export interface Ranked {
  url: string;
  score: number;
  text?: string;
}

// ── Fusion ──────────────────────────────────────────────────────────────────

/**
 * Reciprocal Rank Fusion: merge several ranked lists into one ranking without
 * comparable cross-list scores.
 *
 * The problem it solves is that a keyless web engine's "score" and a scholarly
 * API's "relevance" are not the same quantity and cannot be added. RRF only
 * reads POSITION, so it needs no calibration: an item's contribution from each
 * list is `1/(k + rank)`, and `k` damps the tail so rank 40 cannot outvote a
 * couple of top-tens.
 *
 * An item counts ONCE per list, at its best rank, as in Cormack et al. Callers
 * key by canonical URL or DOI, so tracking-param variants, pagination overlap
 * and abs/pdf twins inside one engine's list share a key — summed, one engine
 * repeating a URL counted as much as two engines agreeing on it.
 */
export function rrf<T>(lists: T[][], keyOf: (item: T) => string, k = 60): Map<string, number> {
  const score = new Map<string, number>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((item, idx) => {
      const key = keyOf(item);
      if (seen.has(key)) return;
      seen.add(key);
      score.set(key, (score.get(key) ?? 0) + 1 / (k + idx + 1));
    });
  }
  return score;
}

/**
 * Code-unit order for tie-breaks. `localeCompare` reads the ICU default locale
 * from LANG, so "aa" sorted after "ab" under da_DK and two machines produced two
 * orders from one input — "deterministic" has to hold across machines.
 */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ── Identity ────────────────────────────────────────────────────────────────

/**
 * The arXiv id inside a URL, so `abs/`, `pdf/` and `html/` variants of the SAME
 * paper collapse to one identity even when the backend supplied no metadata.
 * Handles modern (2405.12345) and legacy (math.GT/0309136) ids, any arxiv.org
 * subdomain, and strips a version suffix and a trailing `.pdf`.
 */
export function arxivIdFromUrl(url: string): string | undefined {
  let host: string;
  let path: string;
  try {
    const u = new URL(url.trim());
    host = u.hostname.toLowerCase();
    // A trailing slash ("abs/2405.12345v2/") is the same page.
    path = trimTrailing(u.pathname, "/");
  } catch {
    return undefined;
  }
  if (!/(^|\.)arxiv\.org$/.test(host)) return undefined;
  const modern = /\/(?:abs|pdf|html|format)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(path);
  if (modern) return modern[1]!.toLowerCase();
  const legacy = /\/(?:abs|pdf|html|format)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?$/i.exec(path);
  if (legacy) return legacy[1]!.toLowerCase();
  return undefined;
}

/**
 * The DOI inside a URL — a doi.org resolver link, or a publisher landing page
 * that carries the DOI in its path (`dl.acm.org/doi/…`, `/doi/full/…`,
 * `link.springer.com/article/10.1007/…`, bioRxiv's `/content/10.1101/…v1`) or
 * its query (PLOS's `?id=10.1371/…`). Returned normalised, so a DOI-in-path
 * collapses with a bare one.
 */
export function doiFromUrl(url: string): string | undefined {
  let host: string;
  let path: string;
  let search: string;
  try {
    const u = new URL(url.trim());
    host = u.hostname.toLowerCase();
    path = u.pathname;
    search = u.search;
  } catch {
    return undefined;
  }
  const decode = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  if (/(^|\.)(dx\.)?doi\.org$/.test(host)) {
    const doi = normalizeDoi(decode(trimTrailing(path.replace(/^\/+/, ""), "/")));
    return /^10\.\d{4,9}\//.test(doi) ? doi : undefined;
  }
  const m = /\/doi(?:\/(?:abs|full|pdf|epdf|e?pub))?\/(10\.\d{4,9}\/[^\s?#]+)/i.exec(path);
  if (m) return normalizeDoi(trimTrailing(decode(m[1]!), "/"));
  // No /doi/ segment: a DOI anywhere in the path or the query, after a slash
  // or an `=`. The page's own suffixes are not part of it: `.pdf`, and on
  // bioRxiv/medRxiv (10.1101) the version and the `.full`/`.abstract` views.
  const loose = /(?:^|[/=])(10\.\d{4,9}\/[^\s?#&]+)/.exec(`${path}${search}`);
  if (!loose) return undefined;
  let doi = normalizeDoi(trimTrailing(decode(loose[1]!), "/")).replace(/\.pdf$/, "");
  if (doi.startsWith("10.1101/")) doi = doi.replace(/\.(?:full|abstract|supplementary-material|article-info|article-metrics)$/, "").replace(/v\d+$/, "");
  return doi;
}

/**
 * Drop duplicates by canonical URL, keeping the best-scored copy. Survivors keep
 * their input order, so a caller that already ranked its list does not have to
 * re-sort after de-duplicating.
 */
export function dedupeByUrl<T extends Ranked>(items: readonly T[]): { items: T[]; dropped: number } {
  const best = new Map<string, T>();
  const order: string[] = [];
  let dropped = 0;
  for (const it of items) {
    const key = canonicalizeUrl(it.url);
    const prev = best.get(key);
    if (!prev) {
      best.set(key, it);
      order.push(key);
    } else {
      dropped++;
      if (it.score > prev.score) best.set(key, it);
    }
  }
  return { items: order.map((k) => best.get(k)!), dropped };
}

// ── BM25F ───────────────────────────────────────────────────────────────────
//
// Lexical relevance with TF saturation, IDF over the candidate pool, field
// weighting (title > headings > body) and a bounded proximity bonus. Preferred
// over binary keyword coverage because a single repeated term saturates instead
// of dominating, and covering more DISTINCT query terms is what wins.

export interface Bm25Doc {
  id: string;
  title: string;
  headings: string;
  body: string;
}

export interface Bm25Index {
  idf: Map<string, number>;
  avgdl: number;
  N: number;
  queryTerms: string[];
  k1: number;
  b: number;
  titleWeight: number;
  headingWeight: number;
}

// Building an index, scoring its documents and reporting their matched terms
// are normally one pipeline. Keep the weighted token stream beside the index
// without exposing mutable cache state on the public Bm25Index shape.
interface CachedDocTokens {
  title: string;
  headings: string;
  body: string;
  tokens: string[];
}

const indexTokenCache = new WeakMap<Bm25Index, WeakMap<Bm25Doc, CachedDocTokens>>();

/**
 * Tokenise into canonical terms WITH repetition, so term frequency survives.
 *
 * Shares `foldTerm`, `isStopword` and `subtokens` with `buildMatcher`, which is
 * the point: two scorers that disagree about whether "requests" and "request"
 * — or "RateLimiter" and "rate limiter" — are the same term will disagree about
 * relevance for reasons nobody can debug. An identifier therefore yields its
 * whole folded form AND its inner words (`subtokens: false` keeps the whole
 * form only).
 *
 * Chinese and Japanese, written without spaces, come back as overlapping
 * character bigrams; a lone ideograph is kept as a unigram.
 */
export function bm25Tokenize(text: string, opts: { subtokens?: boolean } = {}): string[] {
  return tokenize(text, opts.subtokens !== false);
}

// Anything that is not part of a word splits. Combining marks ARE part of it:
// leaving \p{M} out split every Devanagari, Thai or Tamil word at each vowel
// sign or virama, and the fragments mostly fell under two characters — a Hindi
// question kept one meaningless piece.
const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;
const NON_ASCII = /[^\p{ASCII}]/u;
// Chinese and Japanese put no space between words, so a whole clause used to be
// ONE token and a natural question matched nothing. Overlapping bigrams are
// Lucene's CJKBigramFilter answer: deterministic, no dictionary, no ICU data.
// Script_Extensions, so the prolonged-sound mark ー (Common) stays in its run.
const CJK_CHAR = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/u;
const CJK_RUNS = /([\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]+)/u;
// Where an identifier has inner words: RateLimiter, rate_limiter, http2Client.
const IDENT_BOUNDARY = /_|[\p{Ll}\p{N}]\p{Lu}|\p{Lu}\p{Lu}\p{Ll}|\p{L}\p{N}|\p{N}\p{L}/u;

// Whether each UTF-16 unit is part of a word: 0 not asked yet, else IN or OUT.
// Ranking a set of pages reads every character of them two or three times, and
// splitting on the pattern above was most of that time; asked once per
// character met, it is a quarter of it.
const IN_WORD = 1;
const OUT_OF_WORD = 2;
const wordUnits = new Uint8Array(0x10000);

/** The runs of word characters in `text`: what splitting it on everything else gives, without the empty pieces. */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    let kind = wordUnits[unit]!;
    let width = 1;
    if (!kind) {
      const point = text.codePointAt(i)!;
      kind = WORD_CHAR.test(String.fromCodePoint(point)) ? IN_WORD : OUT_OF_WORD;
      // A surrogate pair is asked each time: one half says nothing of the letter.
      if (point > 0xffff) width = 2;
      else if (unit < 0xd800 || unit > 0xdfff) wordUnits[unit] = kind;
    }
    if (kind === IN_WORD) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      out.push(text.slice(start, i));
      start = -1;
    }
    i += width - 1;
  }
  if (start >= 0) out.push(text.slice(start));
  return out;
}

function tokenize(text: string, expand: boolean): string[] {
  if (!text) return [];
  const out: string[] = [];
  const nonAscii = NON_ASCII.test(text);
  // NFC, so "e" plus a combining acute (U+0301) is one letter as a precomposed
  // "é" is, and folds the same way. ASCII is already NFC.
  for (const raw of wordsOf(nonAscii ? text.normalize("NFC") : text)) {
    if (nonAscii && CJK_CHAR.test(raw)) {
      // Captured, so the pieces alternate: Latin or digits, then a CJK run.
      for (const piece of raw.split(CJK_RUNS)) {
        if (!piece) continue;
        if (CJK_CHAR.test(piece)) pushBigrams(piece, out);
        else pushTerm(piece, out, expand);
      }
    } else pushTerm(raw, out, expand);
  }
  return out;
}

function pushTerm(raw: string, out: string[], expand: boolean): void {
  if (raw.length < 2 || isStopword(raw)) return;
  const t = foldCached(raw);
  if (t.length < 2) return;
  out.push(t);
  if (!expand || raw.length > MAX_IDENT) return;
  for (const sub of subtermsCached(raw, t)) out.push(sub);
}

function pushBigrams(run: string, out: string[]): void {
  const chars = Array.from(run);
  if (chars.length === 1) {
    out.push(run);
    return;
  }
  for (let i = 0; i + 1 < chars.length; i++) out.push((chars[i] as string) + (chars[i + 1] as string));
}

// foldTerm is pure and vocabularies repeat: a 300-document pool folds the same
// few thousand surface forms tens of thousands of times. Bounded so a hostile
// corpus cannot grow it without limit — clearing is cheaper than eviction and
// the miss cost is just one fold.
const FOLD_CACHE_MAX = 50_000;
const foldCache = new Map<string, string>();

function foldCached(raw: string): string {
  const hit = foldCache.get(raw);
  if (hit !== undefined) return hit;
  const t = foldTerm(raw);
  if (foldCache.size >= FOLD_CACHE_MAX) foldCache.clear();
  foldCache.set(raw, t);
  return t;
}

// An identifier's folded inner words, by raw token. Code repeats its
// identifiers far more than prose repeats words, and splitting one is four
// regex passes: uncached, a code-heavy pool tokenised four times slower. The
// split drops stopwords, so the cache is only good for the stopword list it was
// filled under.
const NO_SUBTERMS: readonly string[] = [];
const subtermCache = new Map<string, readonly string[]>();
let subtermExtras: { list: readonly string[] | undefined; length: number } = { list: undefined, length: 0 };

function subtermsCached(raw: string, folded: string): readonly string[] {
  const list = brand().extraStopwords;
  if (list !== subtermExtras.list || (list?.length ?? 0) !== subtermExtras.length) {
    subtermCache.clear();
    subtermExtras = { list, length: list?.length ?? 0 };
  }
  const hit = subtermCache.get(raw);
  if (hit !== undefined) return hit;
  let subs = NO_SUBTERMS;
  if (IDENT_BOUNDARY.test(raw)) {
    subs = subtokens(raw)
      .map(foldCached)
      .filter((sub) => sub !== folded && sub.length >= 2);
  }
  if (subtermCache.size >= FOLD_CACHE_MAX) subtermCache.clear();
  subtermCache.set(raw, subs);
  return subs;
}

// Field-weighted token stream: body once, headings ×headingWeight, title
// ×titleWeight — a query term in the title outranks the same term buried deep.
// BM25's matching key of a token: the -ing, -er and -ed endings of a long lowercase word are
// folded, so a question about a "forecaster" meets pages about "forecasting" and "forecasts"
// (and "encoder" meets "encoding"). Without it a relevant page shared none of the question's
// rare terms, ranked low and was flagged off-topic. It is a key, not a token: `bm25Tokenize`,
// SimHash and the keyword lists keep their words, and `queryTerms` / `bm25MatchedTerms` report
// the question's own words. At least five letters stay, so "string", "paper", "nothing" or
// "morning" are left whole; tokens with digits are identifiers or numbers and are left too.
const STEM_CACHE_MAX = 50_000;
const stemCache = new Map<string, string>();

function bm25Stem(t: string): string {
  if (t.length < 7) return t;
  const hit = stemCache.get(t);
  if (hit !== undefined) return hit;
  let out = t;
  if (/^[a-z]+$/.test(t)) {
    for (const suffix of ["ing", "er", "ed"]) {
      if (t.endsWith(suffix) && t.length - suffix.length >= 5) {
        out = t.slice(0, -suffix.length);
        break;
      }
    }
  }
  if (stemCache.size >= STEM_CACHE_MAX) stemCache.clear();
  stemCache.set(t, out);
  return out;
}

function docTokens(doc: Bm25Doc, titleWeight: number, headingWeight: number, queryTerms: readonly string[], body?: readonly string[]): string[] {
  const out = body ? [...body] : bm25Tokenize(doc.body);
  // Appended one by one: push(...tokens) passes each token as an argument, and
  // a field of a few hundred thousand of them is more than a call takes.
  const headings = bm25Tokenize(doc.headings);
  for (let r = 0; r < headingWeight; r++) for (const t of headings) out.push(t);
  const title = bm25Tokenize(doc.title);
  for (let r = 0; r < titleWeight; r++) for (const t of title) out.push(t);
  for (let i = 0; i < out.length; i++) out[i] = bm25Stem(out[i] as string);
  // "vitamin D", when the question has one: looked for in the text, since the
  // tokens have lost its letter.
  const qualified = queryTerms.filter((t) => t.includes(" "));
  if (qualified.length) {
    for (const [text, weight] of [
      [doc.body, 1],
      [doc.headings, headingWeight],
      [doc.title, titleWeight],
    ] as const) {
      const found = qualifiedKeysIn(text, qualified);
      for (let r = 0; r < weight; r++) for (const t of found) out.push(t);
    }
  }
  return out;
}

// Bounded proximity bonus in [0, cap]: "token bucket" adjacent should beat the
// two words scattered across a page. Returns a multiplier addend.
function proximityBonus(tokens: string[], queryTerms: string[], window = 6, cap = 0.1): number {
  if (queryTerms.length < 2) return 0;
  const q = new Set(queryTerms);
  const hits: { pos: number; term: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (q.has(tok)) hits.push({ pos: i, term: tok });
  }
  if (hits.length < 2) return 0;
  let close = 0;
  for (let i = 1; i < hits.length; i++) {
    if (hits[i]!.term !== hits[i - 1]!.term && hits[i]!.pos - hits[i - 1]!.pos <= window) close++;
  }
  return Math.min(cap, cap * (close / Math.max(1, queryTerms.length - 1)));
}

/**
 * Build the index over the candidate pool — the pool IS the corpus, so IDF is
 * relative to what was actually retrieved.
 *
 * Below three documents IDF is too noisy to mean anything, so it degrades to
 * uniform (pure TF). A three-result pool where one term happens to be missing
 * from two of them would otherwise assign that term a huge weight on no evidence.
 *
 * `tokensOf` supplies a body's tokens, exactly as `bm25Tokenize(doc.body)`
 * returns them, when the caller already has them — so a pipeline that also
 * hashes and diversifies the same bodies tokenises each one once.
 */
export function buildBm25Index(
  question: string,
  docs: readonly Bm25Doc[],
  opts: { k1?: number; b?: number; tokensOf?: (doc: Bm25Doc) => readonly string[] } = {},
): Bm25Index {
  const k1 = opts.k1 ?? 1.2;
  const b = opts.b ?? 0.75;
  const titleWeight = 3;
  const headingWeight = 2;
  const queryTerms = [...new Set([...bm25Tokenize(question), ...qualifiedKeys(question)])];
  const N = docs.length;
  const df = new Map<string, number>();
  const tokenCache = new WeakMap<Bm25Doc, CachedDocTokens>();
  let totalLen = 0;
  for (const doc of docs) {
    const toks = docTokens(doc, titleWeight, headingWeight, queryTerms, opts.tokensOf?.(doc));
    tokenCache.set(doc, { title: doc.title, headings: doc.headings, body: doc.body, tokens: toks });
    totalLen += toks.length;
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avgdl = N ? totalLen / N : 0;
  const idf = new Map<string, number>();
  for (const t of queryTerms) {
    if (N < 3) {
      idf.set(t, 1);
      continue;
    }
    const dfi = df.get(bm25Stem(t)) ?? 0;
    idf.set(t, Math.log(1 + (N - dfi + 0.5) / (dfi + 0.5)));
  }
  const index = { idf, avgdl, N, queryTerms, k1, b, titleWeight, headingWeight };
  indexTokenCache.set(index, tokenCache);
  return index;
}

function indexedDocTokens(index: Bm25Index, doc: Bm25Doc): string[] {
  const cache = indexTokenCache.get(index);
  const cached = cache?.get(doc);
  if (cached && cached.title === doc.title && cached.headings === doc.headings && cached.body === doc.body) return cached.tokens;
  const tokens = docTokens(doc, index.titleWeight, index.headingWeight, index.queryTerms);
  cache?.set(doc, { title: doc.title, headings: doc.headings, body: doc.body, tokens });
  return tokens;
}

/** BM25F score of one document against the index (raw, ≥0). */
export function bm25Score(index: Bm25Index, doc: Bm25Doc): number {
  if (!index.queryTerms.length) return 0;
  const toks = indexedDocTokens(index, doc);
  const dl = toks.length;
  if (!dl) return 0;
  const tf = new Map<string, number>();
  for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
  const { k1, b, avgdl } = index;
  const lenNorm = 1 - b + b * (avgdl ? dl / avgdl : 1);
  let score = 0;
  // One contribution per STEM. queryTerms are distinct words, and two of them
  // ("encoder", "encoding") can share a matching key: counted per word, that
  // key scored twice and the proximity bonus divided by a term too many. The
  // two words have the same IDF, which is computed from the stem's frequency.
  const stems: string[] = [];
  for (const term of index.queryTerms) {
    const stem = bm25Stem(term);
    if (stems.includes(stem)) continue;
    stems.push(stem);
    const f = tf.get(stem);
    if (!f) continue;
    const idf = index.idf.get(term) ?? 0;
    score += (idf * (f * (k1 + 1))) / (f + k1 * lenNorm);
  }
  return score * (1 + proximityBonus(toks, stems));
}

/** Which distinct query terms actually occur in a document. */
export function bm25MatchedTerms(index: Bm25Index, doc: Bm25Doc): string[] {
  if (!index.queryTerms.length) return [];
  const present = new Set(indexedDocTokens(index, doc));
  return index.queryTerms.filter((t) => present.has(bm25Stem(t)));
}

/**
 * Drop candidates that share no meaningful term with the query.
 *
 * Two off-topic shapes: an EMPTY overlap, and an overlap that is only numeric —
 * a page whose sole connection to the question is that a PR number happens to
 * contain the same digits as a year. Only active when the query has at least two
 * terms and at least one alphabetic one, since a one-word query carries too
 * little signal to filter on.
 *
 * NEVER drops below `floor`. A genuinely thin pool has to survive its own filter,
 * so the best-ranked "off-topic" candidates are re-admitted until the floor is
 * met. `ranked` must be best-first.
 */
export function applyRelevanceFloor<T>(ranked: readonly T[], matchedOf: (t: T) => string[], queryTerms: string[], floor: number): { kept: T[]; dropped: T[] } {
  const isAlpha = (t: string) => /\p{L}/u.test(t);
  const alphaTerms = queryTerms.filter(isAlpha);
  if (queryTerms.length < 2 || alphaTerms.length < 1) return { kept: [...ranked], dropped: [] };
  const offTopic = (t: T): boolean => {
    const m = matchedOf(t);
    return m.length === 0 || m.every((term) => !isAlpha(term));
  };
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const t of ranked) (offTopic(t) ? dropped : kept).push(t);
  while (kept.length < floor && dropped.length) kept.push(dropped.shift()!);
  return { kept, dropped };
}

/**
 * What fraction of the question's distinctive keywords appear in a text. Cheaper
 * and blunter than BM25 — useful for snippet selection, where "does this line
 * mention the thing at all" is the whole question.
 */
export function contentCoverage(matcher: KeywordMatcher, text: string): number {
  if (!matcher.canonicals.length || !text) return 0;
  const hit = new Set<string>();
  for (const line of text.split("\n")) {
    for (const c of matcher.matchLine(line)) hit.add(c);
    if (hit.size === matcher.canonicals.length) break;
  }
  return hit.size / matcher.canonicals.length;
}

/**
 * Pool-relative recency in 0..1, neutral 0.5 when the item has no year or the
 * pool has no spread.
 *
 * Relative to the RESULT SET rather than wall-clock on purpose: a score computed
 * against "now" changes every day, which would make two runs over identical
 * inputs rank differently and make any golden test rot on a calendar.
 */
export function recencyScore(meta: { year?: number } | undefined, minYear: number, maxYear: number): number {
  const y = typeof meta?.year === "number" ? meta.year : undefined;
  if (y === undefined || maxYear <= minYear) return 0.5;
  const clamped = Math.min(maxYear, Math.max(minYear, y));
  return (clamped - minYear) / (maxYear - minYear);
}

// ── Near-duplicate content ──────────────────────────────────────────────────
//
// Identity dedup collapses the SAME resource. This catches the same CONTENT
// syndicated across different URLs and domains — mirrors, scraper copies, a
// press release reprinted verbatim — which would otherwise each eat a slot.

/**
 * 64-bit SimHash over 3-gram shingles. Near-duplicate documents land a few bits
 * apart; unrelated ones sit around 32.
 *
 * `tokens` hashes words the caller already has instead of tokenising `text`
 * again — a pipeline that indexed a document need not read it a second time.
 * Only hashes built from the same kind of tokens are comparable.
 */
export function simhash(text: string, opts: { tokens?: readonly string[] } = {}): bigint {
  const lanes = new Uint32Array(2);
  // The unexpanded words by default: an identifier's inner words would add
  // shingles, and a hash that moves between engine versions changes what
  // `maxBits` means.
  simhashLanes(opts.tokens ?? tokenize(text, false), lanes);
  return (BigInt(lanes[0]!) << 32n) | BigInt(lanes[1]!);
}

/** SimHash as two 32-bit lanes, [hi, lo] — no BigInt, for the comparison hot path. */
function simhashLanes(toks: readonly string[], out: Uint32Array): void {
  out[0] = 0;
  out[1] = 0;
  if (!toks.length) return;
  // Each shingle is hashed as `${a} ${b} ${c}` — fed to FNV piecewise, which is
  // the same bytes without building the string. The 64 counters are read off
  // two 32-bit words: no BigInt at all. Bit-exact with the BigInt reference
  // (pinned in tests); on a 2 MB page this is the difference between 300 ms
  // and a few ms.
  const v = new Int32Array(64);
  const words = new Uint32Array(2);
  const pieces: string[] = toks.length < 3 ? [""] : ["", " ", "", " ", ""];
  const n = toks.length < 3 ? toks.length : toks.length - 2;
  for (let i = 0; i < n; i++) {
    if (toks.length < 3) pieces[0] = toks[i]!;
    else {
      pieces[0] = toks[i]!;
      pieces[2] = toks[i + 1]!;
      pieces[4] = toks[i + 2]!;
    }
    fnv1a64Words(pieces, words);
    const hi = words[0]!;
    const lo = words[1]!;
    // Counting ones is enough: the reference's ±1 tally is positive exactly
    // when more than half the shingles set the bit.
    for (let b = 0; b < 32; b++) {
      v[b] = v[b]! + ((lo >>> b) & 1);
      v[b + 32] = v[b + 32]! + ((hi >>> b) & 1);
    }
  }
  let lo = 0;
  let hi = 0;
  for (let b = 0; b < 32; b++) {
    if (2 * v[b]! > n) lo |= 1 << b;
    if (2 * v[b + 32]! > n) hi |= 1 << b;
  }
  out[0] = hi;
  out[1] = lo;
}

const MASK32 = 0xffffffffn;

function popcount32(n: number): number {
  let x = n - ((n >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

// Only a negative value is wrapped: a positive one keeps any bits above 64,
// which the distance must still count.
const unsigned64 = (v: bigint): bigint => (v < 0n ? BigInt.asUintN(64, v) : v);

/**
 * How many bits two SimHashes differ by.
 *
 * The 64 bits a SimHash actually has are counted with two 32-bit popcounts, and
 * that is the whole answer for every value `simhash` produces. Anything above
 * 64 bits then falls through to the bit-clearing loop rather than being
 * silently dropped: this is an exported function, a caller may hold a wider
 * bigint, and answering "0 differing bits" for two values that differ is worse
 * than the 3 ns the guard costs.
 *
 * A negative operand is read as the signed 64-bit form of a SimHash — what a
 * signed BIGINT column hands back. Taken as is, it has infinitely many set bits
 * and the clearing loop never reached zero.
 */
export function hammingDistance(a: bigint, b: bigint): number {
  let x = unsigned64(a) ^ unsigned64(b);
  let count = popcount32(Number(x & MASK32)) + popcount32(Number((x >> 32n) & MASK32));
  x >>= 64n;
  while (x) {
    x &= x - 1n;
    count++;
  }
  return count;
}

/**
 * Collapse near-duplicate items by SimHash over their text, keeping the
 * best-scored copy. Items shorter than `minChars` carry too little signal and
 * are never collapsed. Expects best-first input and preserves that order.
 *
 * `duplicates` names each dropped URL and the kept one it duplicated: a mirror
 * is an alternate citation, and the evidence when a collapse was wrong.
 *
 * `tokensOf` hands over words the caller already tokenised (see `simhash`), so
 * a pipeline reads each text once.
 */
export function dedupeNearDuplicates<T extends Ranked>(
  items: readonly T[],
  opts: { maxBits?: number; minChars?: number; tokensOf?: (it: T) => readonly string[] } = {},
): { items: T[]; dropped: number; duplicates: { url: string; of: string }[] } {
  const maxBits = opts.maxBits ?? 3;
  const minChars = opts.minChars ?? 500;
  const better = (a: T, b: T): boolean => (a.score !== b.score ? a.score > b.score : byCodeUnit(a.url, b.url) < 0);
  const kept: { it: T }[] = [];
  // The hashed clusters, as two 32-bit lanes each: comparing numbers with two
  // popcounts, rather than BigInts through an XOR, shifts and a Number
  // conversion per pair, is what the n·kept scan spends its time on.
  const hashed: { it: T }[] = [];
  const his: number[] = [];
  const los: number[] = [];
  const lanes = new Uint32Array(2);
  // Each dropped URL, and the cluster it joined — resolved at the end, because
  // a later, better copy can still displace the one it was collapsed into.
  const dups: { url: string; cluster: { it: T } }[] = [];
  for (const it of items) {
    const text = it.text || "";
    if (text.length < minChars) {
      kept.push({ it });
      continue;
    }
    const tokens = opts.tokensOf ? opts.tokensOf(it) : tokenize(text, false);
    simhashLanes(tokens, lanes);
    const hi = lanes[0]!;
    const lo = lanes[1]!;
    let at = -1;
    for (let k = 0; k < hashed.length; k++) {
      // With no word to hash (a grid of single characters) every hash is the
      // same: only the same text is a copy.
      if (popcount32(his[k]! ^ hi) + popcount32(los[k]! ^ lo) <= maxBits && (tokens.length || hashed[k]!.it.text === text)) {
        at = k;
        break;
      }
    }
    if (at < 0) {
      const cluster = { it };
      kept.push(cluster);
      hashed.push(cluster);
      his.push(hi);
      los.push(lo);
      continue;
    }
    const dup = hashed[at]!;
    if (better(it, dup.it)) {
      dups.push({ url: dup.it.url, cluster: dup });
      dup.it = it;
      his[at] = hi;
      los[at] = lo;
    } else dups.push({ url: it.url, cluster: dup });
  }
  return { items: kept.map((k) => k.it), dropped: dups.length, duplicates: dups.map((d) => ({ url: d.url, of: d.cluster.it.url })) };
}

/**
 * Re-order a ranked list so the top of it says several DIFFERENT things.
 *
 * The failure this fixes is not redundancy in the near-duplicate sense: eight
 * independent pages can each restate the same argument in their own words, be
 * correctly on-topic, and collectively bury the one source that says something
 * else. Relevance ranking has no defence against that, because each one really
 * is relevant.
 *
 * Greedy Maximal Marginal Relevance: at each rank pick the candidate maximising
 * `λ·relevance − (1−λ)·(similarity to what is already ranked)`. Similarity is
 * Jaccard over BM25 tokens — no new extraction, no model, deterministic.
 *
 * It REORDERS ONLY. Every input comes back exactly once: this changes what you
 * read first, never what you have. λ = 0.75 keeps relevance dominant, so
 * diversity breaks ties and demotes redundancy rather than promoting noise —
 * and every item scoring above zero is placed before any item that does not.
 *
 * MMR is quadratic in the pool. `window` bounds it: only the `window` most
 * relevant items are diversified, and the rest follow in relevance order — the
 * top of a long list is where diversity is read, and a 2 000-document pool then
 * costs what a `window`-sized one does.
 */
export function diversify<T extends Ranked>(items: readonly T[], tokensOf: (it: T) => Iterable<string>, lambda = 0.75, opts: { window?: number } = {}): T[] {
  // The best-scored item always leads: the most relevant result is never demoted
  // for being similar to nothing. A pool of two is that sort and nothing more —
  // returned as given, a zero-score item could lead it.
  const sorted = [...items].sort((a, b) => b.score - a.score || byCodeUnit(a.url, b.url));
  if (sorted.length <= 2) return sorted;
  const window = opts.window !== undefined && opts.window > 0 ? Math.floor(opts.window) : sorted.length;
  if (window >= sorted.length) return mmr(sorted, tokensOf, lambda);
  // The tail is lower-scored than all of the window, so the relevant-first
  // rule holds across the seam without further work.
  return [...(window > 2 ? mmr(sorted.slice(0, window), tokensOf, lambda) : sorted.slice(0, window)), ...sorted.slice(window)];
}

// Pairs whose similarities are kept after the normalising pass rather than
// computed twice: 2 048 items is ~2.1 M pairs, 16 MB of doubles.
const PAIR_CACHE_MAX = 2_048;

/** Greedy MMR over items already sorted best-first. */
function mmr<T extends Ranked>(sorted: readonly T[], tokensOf: (it: T) => Iterable<string>, lambda: number): T[] {
  const m = sorted.length;
  let max = 1e-9;
  for (const it of sorted) if (it.score > max) max = it.score;

  // Each token set as a sorted array of interned ids: Jaccard is then a merge
  // of two integer arrays instead of a string-hash lookup per token.
  const ids = new Map<string, number>();
  const sets: Int32Array[] = [];
  for (const it of sorted) {
    const raw: number[] = [];
    for (const t of tokensOf(it)) {
      let id = ids.get(t);
      if (id === undefined) {
        id = ids.size;
        ids.set(t, id);
      }
      raw.push(id);
    }
    const all = Int32Array.from(raw).sort();
    let k = 0;
    for (let j = 0; j < all.length; j++) if (j === 0 || all[j] !== all[j - 1]) all[k++] = all[j]!;
    sets.push(all.subarray(0, k));
  }

  // Similarity is normalised WITHIN the pool. Raw Jaccard between two long
  // documents is small even when they are redundant, so a raw penalty of ~0.06
  // is lost against a relevance range of 0..1. Dividing by the pool's own maximum
  // makes "as similar as anything here gets" equal 1, which is the quantity λ is
  // actually trading against.
  const cache = m <= PAIR_CACHE_MAX ? new Float64Array((m * (m - 1)) / 2) : undefined;
  const pair = (i: number, j: number): number => (i < j ? (i * (2 * m - i - 1)) / 2 + (j - i - 1) : (j * (2 * m - j - 1)) / 2 + (i - j - 1));
  let simMax = 0;
  // Counted through the items holding each token, not by walking every pair of
  // sets: most tokens of a page are on few others, and only those cost anything.
  const holders: number[][] = Array.from({ length: ids.size }, () => []);
  const shared = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const set = sets[i]!;
    shared.fill(0, 0, i);
    for (const t of set) {
      const h = holders[t]!;
      for (let k = 0; k < h.length; k++) shared[h[k]!]!++;
      h.push(i);
    }
    for (let j = 0; j < i; j++) {
      const v = shared[j] ? shared[j]! / (set.length + sets[j]!.length - shared[j]!) : 0;
      if (cache) cache[pair(i, j)] = v;
      if (v > simMax) simMax = v;
    }
  }
  const sim = (i: number, j: number): number => (simMax > 0 ? (cache ? cache[pair(i, j)]! : jaccardSorted(sets[i]!, sets[j]!)) / simMax : 0);

  const out: T[] = [sorted[0]!];
  const remaining: number[] = [];
  for (let i = 1; i < m; i++) remaining.push(i);
  // Running max-similarity to the selected set, updated incrementally — what
  // keeps this O(n²) rather than O(n³).
  const maxSim = new Float64Array(m);
  for (const i of remaining) maxSim[i] = sim(i, 0);
  // Relevant items are placed before any irrelevant one. With similarity
  // normalised to the pool's maximum, any overlap with the picked set can carry
  // the full penalty, so a relevant page with rel < sim/3 went negative while an
  // off-topic page (rel 0, sim 0) sat at 0 and was picked first — promoting
  // noise, and with a `limit` cutting the relevant page altogether. Diversity
  // still reorders freely within each tier.
  let relevantLeft = 0;
  for (const i of remaining) if (sorted[i]!.score > 0) relevantLeft++;

  while (remaining.length) {
    let bestPos = -1;
    let bestVal = Number.NEGATIVE_INFINITY;
    for (let p = 0; p < remaining.length; p++) {
      const it = sorted[remaining[p]!]!;
      if (relevantLeft > 0 && !(it.score > 0)) continue;
      const val = lambda * (it.score / max) - (1 - lambda) * maxSim[remaining[p]!]!;
      if (bestPos < 0 || val > bestVal || (val === bestVal && byCodeUnit(it.url, sorted[remaining[bestPos]!]!.url) < 0)) {
        bestVal = val;
        bestPos = p;
      }
    }
    const picked = remaining.splice(bestPos, 1)[0]!;
    if (sorted[picked]!.score > 0) relevantLeft--;
    out.push(sorted[picked]!);
    for (const i of remaining) {
      const v = sim(i, picked);
      if (v > maxSim[i]!) maxSim[i] = v;
    }
  }
  return out;
}

function jaccardSorted(a: Int32Array, b: Int32Array): number {
  const na = a.length;
  const nb = b.length;
  if (!na || !nb) return 0;
  let i = 0;
  let j = 0;
  let inter = 0;
  while (i < na && j < nb) {
    const x = a[i]!;
    const y = b[j]!;
    if (x === y) {
      inter++;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  return inter / (na + nb - inter);
}

// ── Attribution ─────────────────────────────────────────────────────────────

// The scheme, an optional userinfo ("user@", which is not the host), and a host
// in any script — `domainOf` does the IDN conversion. ASCII-only cut
// "müller.de" to "m", and "https://user@evil.test" read as host "user".
const URL_IN_TEXT = /https?:\/\/(?:[^\s/@?#]+@)?[\p{L}\p{N}.-]+/giu;

// Chinese, Japanese and Thai put no space between a URL and the next word, so
// a host class that must take any script ran on into it: "访问https://
// www.example.org获取" read as host "www.example.org获取", punycoded into a
// top-level label. A last label that starts in ASCII and turns non-ASCII is
// that glue — a top-level label is one or the other — so the host ends there.
// A single-label host is left alone: nothing marks where it would end.
function unglued(match: string): string {
  const hostStart = Math.max(match.indexOf("//") + 2, match.lastIndexOf("@") + 1);
  const dot = match.lastIndexOf(".");
  if (dot <= hostStart) return match;
  const label = match.slice(dot + 1);
  const turn = label.search(/[\u0080-\uffff]/);
  return turn > 0 && /^[A-Za-z0-9]/.test(label) ? match.slice(0, dot + 1 + turn) : match;
}

/**
 * The hosts a text links out to, excluding its own domain and `www.` noise.
 *
 * A page that cites nothing external is not automatically bad, but it is a fact
 * worth surfacing next to a claim — so this reports the set and lets the caller
 * decide what it means.
 */
export function externalHosts(url: string, text: string): Set<string> {
  const self = domainOf(url).replace(/^www\./, "");
  const out = new Set<string>();
  for (const m of text.match(URL_IN_TEXT) ?? []) {
    // A sentence's final period is not part of the host: "see https://mdn.io."
    const h = trimTrailing(domainOf(unglued(trimTrailing(m, "."))), ".").replace(/^www\./, "");
    if (h && h !== self) out.add(h);
  }
  return out;
}

// ── Fusion and coverage over a consumer's own result lists ──────────────────

/** What `fuse` needs from a result: `Ranked` plus an optional metadata bag. */
export interface Fusable extends Ranked {
  meta?: Record<string, unknown>;
}

/**
 * Merge ranked lists (one per backend, or the agent's own web-search hits next
 * to the engines') into one ranking by Reciprocal Rank Fusion over an identity
 * key — canonical URL by default, a DOI or arXiv id when the caller knows one —
 * so the same page surfaced by several lists collapses to one entry. On a
 * collision the copy that already carries text wins and the metadata merges.
 * `meta.foundBy` records how many independent lists surfaced each identity:
 * agreement no single engine can manufacture. Recorded, never scored — RRF
 * already rewards it through rank.
 */
export function fuse<T extends Fusable>(lists: T[][], keyOf: (item: T) => string = (item) => canonicalizeUrl(item.url)): T[] {
  const fused = rrf(lists, keyOf);
  const best = new Map<string, T>();
  const foundBy = new Map<string, number>();
  for (const list of lists) {
    const seenInList = new Set<string>();
    for (const it of list) {
      const key = keyOf(it);
      if (!seenInList.has(key)) {
        seenInList.add(key);
        foundBy.set(key, (foundBy.get(key) ?? 0) + 1);
      }
      const prev = best.get(key);
      if (!prev) {
        best.set(key, { ...it });
      } else if (!prev.text && it.text) {
        best.set(key, { ...it, meta: { ...prev.meta, ...it.meta } });
      } else if (it.meta) {
        prev.meta = { ...it.meta, ...prev.meta };
      }
    }
  }
  for (const [key, it] of best) it.meta = { ...it.meta, foundBy: foundBy.get(key) ?? 1 };
  const merged = [...best.values()];
  for (const it of merged) it.score = fused.get(keyOf(it)) ?? 0;
  merged.sort((a, b) => b.score - a.score || byCodeUnit(a.url, b.url));
  return merged;
}

/** A term below this many of the top sources is under-covered (`underCovered`). */
export const UNDER_COVERED_MIN = 2;

/**
 * How many of the top sources `termCoverage` reads: 10, or one per question term
 * when the question has more. A broad question spreads its facets over the
 * ranking, so a fixed top 10 held by one facet called every other facet
 * under-covered while several sources below rank 10 named it.
 */
export function coverageWindow(nTerms: number): number {
  return Math.max(10, nTerms);
}

/**
 * Per-term coverage of a question's query terms across the TOP sources: how
 * many of them actually contain each term (BM25 tokens of `text`, else
 * `snippet`). Pure and in-memory — what turns "enrich the thin areas" from
 * prose into a worklist.
 */
export function termCoverage(
  items: readonly { text?: string; snippet?: string }[],
  queryTerms: readonly string[],
  top = coverageWindow(queryTerms.length),
): { term: string; sources: number }[] {
  const qualified = queryTerms.filter((t) => t.includes(" "));
  const toks = items.slice(0, Math.min(top, items.length)).map((it) => {
    const text = it.text || it.snippet || "";
    return new Set([...bm25Tokenize(text), ...qualifiedKeysIn(text, qualified)]);
  });
  return queryTerms.map((term) => ({ term, sources: toks.reduce((n, t) => n + (t.has(term) ? 1 : 0), 0) }));
}

/** The enrichment worklist: terms fewer than `min` of the top sources mention. */
export function underCovered(cov: readonly { term: string; sources: number }[], min = UNDER_COVERED_MIN): string[] {
  return cov.filter((c) => c.sources < min).map((c) => c.term);
}
