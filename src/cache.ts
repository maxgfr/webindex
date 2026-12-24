import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { cacheMode } from "./cache-mode.js";
import { fetchAndExtract, looksLikePdfUrl, type ExtractorId } from "./fetch.js";
import { docFormatForUrl } from "./doc.js";
import { knownVideo } from "./video.js";
import { firecrawlRole } from "./firecrawl.js";
import { providedNote } from "./host-page.js";
import { hiddenNote } from "./html.js";
import { insteadOf, paidNote } from "./obstacle.js";
import { isCheckSpeaking } from "./stand-in.js";
import { canonicalizeUrl, domainOf, fnv1a64 } from "./url.js";
import { isNoWrite, writeFileAtomic } from "./no-write.js";
import { openPrivateTmpDir } from "./private-dir.js";
import { readFrom, redactUrls, shownRead } from "./redact.js";
import { brand, countFetch, env, envInt, envName, userTmpDir } from "./brand.js";
import { type BrowserFetchMode, browserFetchMode, browserFetchModeFor, type HumanHandoff, worthRendering } from "./browser/mode.js";
import { readFellShort } from "./junk.js";

// Opt-in on-disk fetch cache (--cache). The in-process hydrate cache only spans
// ONE gather; the deep tier fans out N separate `gather` processes (one per
// sub-question) that re-fetch overlapping URLs. This cache spans processes: a
// URL fetched by sub-question 1 is served from disk to sub-question 2.
//
// Zero-dependency (node:fs only). Keyed by canonical URL, so tracking-param /
// case variants of the same page share an entry. Only SUCCESSFUL extractions
// are cached — a failed/empty fetch always re-tries. Entries expire by TTL and a
// corrupt/expired entry is ignored (and overwritten), never thrown.

type Extract = Awaited<ReturnType<typeof fetchAndExtract>>;
export interface CacheEntry extends Extract {
  cachedAt: number; // ms epoch when written (threaded by the caller so TTL is testable)
  // Cache validators from the response that produced this entry. Their whole
  // point is what happens when the TTL expires: without them a stale entry is
  // worthless and the page is downloaded again in full, and with them the
  // revalidation costs a request header and a 304 with no body at all.
  etag?: string;
  lastModified?: string;
  /**
   * `firecrawl`: set on built-in text written while a self-hosted Firecrawl was
   * up but failed on this page. Lookups that predict Firecrawl read it too;
   * otherwise every call for the TTL paid for the same failed scrape plus a
   * fresh download.
   *
   * `native`: set on Firecrawl Local's read of a page the built-in reader's
   * read fell short on (its rescue, see fetchAndExtract). Lookups that predict
   * the built-in reader with the rescue available read it too, the way the
   * browser fallback's lookups read "browser"; a Firecrawl entry without it —
   * one a self-hosted Firecrawl wrote reading first — is never served to them.
   */
  fallbackFrom?: "firecrawl" | "native";
  /**
   * Set on a built-in read stored while Firecrawl Local's rescue was available,
   * that the rescue would retry (readFellShort): Local was tried and did no
   * better, or could not start. Served until its TTL like any other entry; one
   * without it is not served while the rescue is available, so a thin read
   * cached before Local was installed is read again, and rescued.
   */
  firecrawlTried?: true;
  /**
   * Set on a built-in or Firecrawl read stored while the browser fallback was
   * on, that the fallback would retry: the browser was tried and did no better.
   * Served until its TTL like any other entry, rather than rendered again on
   * every call.
   */
  browserTried?: true;
}

// 24h default; override with `<PREFIX>_CACHE_TTL_MS` (0 = always stale → refetch).
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function cacheDir(): string {
  // `<PREFIX>_CACHE_DIR` wins, then the brand's declared cacheDir, then a
  // per-brand directory under the OS temp dir. Namespacing by brand matters:
  // three skills sharing one engine must not share one cache, or a `--lang de`
  // run in one would be served the body another cached under a different
  // extraction stack.
  //
  // The default is per USER too, where the platform has uids, so two users of
  // one machine never share a cache. The name alone protects nothing: the uid
  // is public, so another user can still create the directory first — as a
  // symlink into your project for `cache clean` to sweep, or pre-filled with
  // entries for you to be served. What it holds is only used once it proves to
  // be yours (see openCacheDir). An explicit directory is taken as given: a
  // shared volume is a choice.
  return namedCacheDir() ?? userTmpDir("cache");
}

/** The directory the operator or the brand named, if either did. */
const namedCacheDir = (): string | undefined => env("CACHE_DIR") ?? brand().cacheDir;

// domain prefix (debuggability) + 64-bit hash of the canonical URL AND the
// Accept-Language the fetch will send. Locale is part of the key because many
// sites serve a different body per language: without it, a `--lang de` run would
// be served the English body an earlier `--lang en` run cached, silently breaking
// the skill's "search the audience's language" rule.
//
// The EXTRACTOR is part of the key because the same URL yields materially
// different text depending on who read it — the built-in regex reader vs
// Firecrawl's browser-rendered main-content markdown. Without it, bringing
// Firecrawl up would be a no-op for a whole TTL: every page an earlier native
// run cached would be served from disk and shadow the better extraction.
//
// A consent-stripped or full-page read is keyed apart as well (the optional
// `variant`): the built-in reader extracts different text for the same page
// under each, and whichever setting wrote the entry used to be served to both
// for the whole TTL. So is a Markdown read of any of them, which is a different
// document again. A plain text read adds nothing to the key, so its path is
// what it always was.
//
// The key is made of the whole address, a signature or a token included: two
// pages that differ by one are two entries. What the entry says of its address
// is masked (see shownRead), and only the hash of the key names its file.
//
// A fragment is no part of it (canonicalizeUrl): it names a place in a page. In
// a browser it can also name the page, where a script draws what it routes to
// (`#/orders`, `#!about`, `#token=one`): a "browser" read is keyed by that one,
// and so is the text a host brings, which its own browser may have drawn.
//
// Entries written under an older key simply miss and get overwritten — no
// migration needed.
const ROUTE = /^[^#]*(#(?:[!/]|(?!:~:)[^=&#]+=).*)$/s;
export function cachePath(url: string, acceptLanguage = "", extractor: CacheNamespace = "native", variant: CacheVariant = ""): string {
  const canon = canonicalizeUrl(url) + (extractor === "browser" || extractor === HOST_CACHE_NS ? (ROUTE.exec(url.trim())?.[1] ?? "") : "");
  const domain = domainOf(url).replace(/[^a-z0-9.-]/gi, "_") || "url";
  // "browser" reads dropped overlays and consent panels from 1.28 on, and
  // Firecrawl's Markdown is now shaped to the requested format (see
  // firecrawlText) where it used to be stored as it came: what was read before
  // is keyed apart, and never served.
  const ns = extractor === "browser" ? "browser\u0000no-overlays" : extractor === "firecrawl" ? "firecrawl\u0000shaped" : extractor;
  const key = `${canon}\u0000${acceptLanguage}\u0000${ns}${variant ? `\u0000${variant}` : ""}`;
  return join(cacheDir(), `${domain}-${fnv1a64(key).toString(16)}.json`);
}

// Only the built-in reader applies these: Firecrawl's markdown skips both, and a
// document has no banner to strip — so only the "native" namespace is split by
// them (see entryPaths), and one PDF entry serves every kind of request. The
// browser rung extracts with the built-in reader, so "browser" is split too.
//
// The output format splits it the same way, and for the same reason: the
// built-in reader writes the same page as text or as Markdown. So does
// Firecrawl's namespace, by format alone: its Markdown is flattened for a text
// read (see firecrawlText). A document's text is one thing either way.
type CacheRead = "" | "consent" | "full";
type CacheVariant = CacheRead | "md" | `${Exclude<CacheRead, "">}-md`;
const TEXT_VARIANTS: readonly CacheVariant[] = ["", "consent", "full"];
const MARKDOWN_VARIANTS: readonly CacheVariant[] = ["md", "consent-md", "full-md"];
const PLAIN: readonly CacheVariant[] = [""];

function variantOf(opts: { stripConsent?: boolean; fullPage?: boolean; format?: "text" | "markdown" }): CacheVariant {
  // fullPage wins, as it does in fetchAndExtract: it turns the consent filter off.
  const read: CacheRead = opts.fullPage ? "full" : opts.stripConsent ? "consent" : "";
  if (opts.format !== "markdown") return read;
  return read ? `${read}-md` : "md";
}

/** The variants that hold the same format as `variant`: the fallback a hole may take, never the other shape. */
const sameFormat = (variant: CacheVariant): readonly CacheVariant[] => (MARKDOWN_VARIANTS.includes(variant) ? MARKDOWN_VARIANTS : TEXT_VARIANTS);

// The cache-key namespace a fetch made RIGHT NOW would use: Firecrawl when a
// self-hosted one is configured AND answering (the probe is memoised per
// process, so this costs a single refused connection at worst), else the
// built-in reader — Firecrawl Local included, which only rescues the pages the
// built-in reader cannot read (`rescue`, see firecrawlRole). Resolved before
// the cache is consulted so the lookup and the write that follows it agree on
// the key — and so bringing Firecrawl up or down immediately switches
// namespace instead of being masked by yesterday's entries. Starts nothing:
// Firecrawl Local is started by the read that needs it, not by this guess.
//
// PDFs are the exception and share one namespace. They go through the extractor
// ladder, whose winning rung depends on which tools happen to be installed and
// is only known AFTER extraction — a pre-fetch prediction cannot name it, so
// filing PDFs under the rung that won would miss the cache on every single run.
// The rung is still reported on the source itself; it just isn't part of the key.
// Office documents share one namespace for exactly the same reason, and are
// resolved the same way: the ladder in backends/doc/ladder.ts picks its rung
// from what is installed, which no pre-fetch prediction can name.
const PDF_CACHE_NS = "pdf" as const;
const DOC_CACHE_NS = "doc" as const;
// A video's transcript rung is only known after the ladder has run, exactly as
// a PDF's is, so every transcript shares one namespace too.
const VIDEO_CACHE_NS = "video" as const;
/** Text the host brought for a page (storeHostPage): apart from what this engine read itself, which it never replaces. */
const HOST_CACHE_NS = "host" as const;
type CacheNamespace = ExtractorId | typeof HOST_CACHE_NS | typeof PDF_CACHE_NS | typeof DOC_CACHE_NS | typeof VIDEO_CACHE_NS;

async function currentExtractor(
  opts: { firecrawl?: string; fullPage?: boolean; browser?: BrowserFetchMode },
  url: string,
): Promise<{ ns: CacheNamespace; rescue: boolean }> {
  if (looksLikePdfUrl(url)) return { ns: PDF_CACHE_NS, rescue: false };
  if (knownVideo(url)) return { ns: VIDEO_CACHE_NS, rescue: false };
  if (docFormatForUrl(url)) return { ns: DOC_CACHE_NS, rescue: false };
  // Every web page goes to the browser then, full-page reads included.
  if (browserFetchMode(opts.browser) === "always") return { ns: "browser", rescue: false };
  // A full-page read never goes to Firecrawl, so it must never be served Firecrawl's text.
  if (opts.fullPage) return { ns: "native", rescue: false };
  const role = await firecrawlRole(opts);
  return role === "first" ? { ns: "firecrawl", rescue: false } : { ns: "native", rescue: role === "rescue" };
}

// Older entries for extensionless documents were filed under the converter.
// Keep reading those alongside the format namespaces so upgrading keeps both
// online and offline caches usable.
const DOCUMENT_NAMESPACES: CacheNamespace[] = [PDF_CACHE_NS, DOC_CACHE_NS, VIDEO_CACHE_NS, "pdf-inspector", "pdftotext", "anydoc", "ocr"];
const WRITTEN_NAMESPACES: CacheNamespace[] = ["native", "firecrawl", "browser", ...DOCUMENT_NAMESPACES, HOST_CACHE_NS];
/**
 * The variant `ns` files `variant` under: all of it for the built-in reader's
 * namespaces, the format alone for Firecrawl's, nothing for a document's. For the
 * host's, the format and whether it is the whole page: its article serves a read
 * with or without the consent banner, never one of everything on the page.
 */
function variantKey(ns: CacheNamespace, variant: CacheVariant): CacheVariant {
  if (ns === "native" || ns === "browser") return variant;
  if (ns === HOST_CACHE_NS && (variant === "full" || variant === "full-md")) return variant;
  if (ns === "firecrawl" || ns === HOST_CACHE_NS) return MARKDOWN_VARIANTS.includes(variant) ? "md" : "";
  return "";
}

function namespaceFor(result: Extract, predicted: CacheNamespace): CacheNamespace {
  // A video host's page read as a page (no video on it) is a page: filed where
  // pages are, with its format and read mode, not under the video namespace.
  if (predicted === VIDEO_CACHE_NS && result.documentType !== "video") return result.extractor ?? "native";
  return (
    result.documentType ??
    (predicted === PDF_CACHE_NS || predicted === DOC_CACHE_NS || predicted === VIDEO_CACHE_NS ? predicted : (result.extractor ?? "native"))
  );
}

/**
 * The stored entry for a URL under ANY namespace, newest first.
 *
 * Offline cannot ask `currentExtractor` which namespace to look in — that
 * question is answered by probing Firecrawl, which needs the network the caller
 * just said not to use. And rejecting a page the cache demonstrably holds over
 * which extractor produced it would defeat the point of the switch. So offline
 * looks everywhere and serves the freshest thing it finds.
 */
function readAnyNamespace(read: CacheReader, namespaces = WRITTEN_NAMESPACES, variants: readonly CacheVariant[] = PLAIN): CacheEntry | undefined {
  const found: [CacheNamespace, CacheVariant, number][] = [];
  for (const ns of namespaces) {
    for (const variant of new Set(variants.map((v) => variantKey(ns, v)))) {
      const at = read.meta(ns, variant)?.entry.cachedAt;
      if (at !== undefined) found.push([ns, variant, at]);
    }
  }
  // Newest first, ties in the order asked (a stable sort): the body of the
  // newest is read, and an older one's only when the newest holds no text.
  for (const [ns, variant] of found.sort((a, b) => b[2] - a[2])) {
    const hit = read.entry(ns, variant);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * The requested read of the page if the cache has one, else any read of it in
 * the same format — better than a hole. Not the other format: text handed to a
 * caller that asked for Markdown is the shape mismatch `format` exists to end.
 */
function readAnyCopy(url: string, acceptLanguage: string, variant: CacheVariant): CacheEntry | undefined {
  const read = cacheReader(url, acceptLanguage);
  return readAnyNamespace(read, WRITTEN_NAMESPACES, [variant]) ?? readAnyNamespace(read, WRITTEN_NAMESPACES, sameFormat(variant));
}

function ttlMs(): number {
  // The brand's declared TTL is the default, because how long a page stays fresh
  // is a product decision: a tool that re-runs the same question all day wants a
  // week, a search tool wants a day. `<PREFIX>_CACHE_TTL_HOURS` is accepted
  // alongside `_MS` — hours is the unit consumers' users already have exported,
  // and breaking those variables to adopt this module would be a poor trade.
  //
  // Hours are read as a float, not through envInt: truncating first turned
  // `0.5` into a TTL of 0 — always stale — and `1.5` into one hour.
  const fallback = brand().cacheTtlMs ?? DEFAULT_TTL_MS;
  const hours = env("CACHE_TTL_HOURS");
  if (hours !== undefined) {
    const h = Number(hours);
    return Number.isFinite(h) ? Math.round(Math.max(0, h) * 3600_000) : fallback;
  }
  return envInt("CACHE_TTL_MS", fallback);
}

export { type CacheMode, cacheMode, resetCacheMode, setCacheMode } from "./cache-mode.js";

/**
 * Is this entry still inside the TTL?
 *
 * Strictly less-than, so a TTL of 0 means what it is documented to mean: always
 * stale, always refetch. With `<=` it instead meant "fresh for the millisecond
 * it was written in", which is indistinguishable from working until two calls
 * land in the same tick — and then the entry is served and the refetch the
 * operator asked for silently does not happen.
 */
export function isCacheFresh(entry: CacheEntry, now = Date.now()): boolean {
  return typeof entry.cachedAt === "number" && now - entry.cachedAt < ttlMs();
}

/**
 * Conditional-request headers for a stale entry, so revalidating it costs a
 * request header and a 304 instead of the whole body again.
 *
 * Empty when the entry has no validators — the origin never sent any, so there
 * is nothing to ask about and the caller must re-fetch normally.
 */
export function revalidationHeaders(entry: Pick<CacheEntry, "etag" | "lastModified">): Record<string, string> {
  const h: Record<string, string> = {};
  if (entry.etag) h["if-none-match"] = entry.etag;
  if (entry.lastModified) h["if-modified-since"] = entry.lastModified;
  return h;
}

// An entry is TWO files: the metadata as JSON, and the extracted text beside it
// as raw bytes.
//
// The split is not tidiness. A single JSON blob means every read parses the
// whole page out of a string literal and every write escapes it back into one —
// for a multi-megabyte document that is two full passes and a second copy in
// memory, paid on a code path whose entire purpose is to be cheaper than the
// network. The text is also the one field nothing ever inspects without wanting
// all of it, so it gains nothing from living in the structured half.
function entryPaths(url: string, acceptLanguage: string, extractor: CacheNamespace, variant: CacheVariant): { meta: string; body: string } {
  const meta = cachePath(url, acceptLanguage, extractor, variantKey(extractor, variant));
  return { meta, body: meta.replace(/\.json$/, ".body") };
}

/** An entry's metadata, and where its body is: all that choosing between copies needs. */
interface CacheMeta {
  entry: CacheEntry;
  body: string;
}

/**
 * One read of the cache for one URL. The directory is checked once, each
 * entry's metadata is read once, and a body only when that entry is the one
 * wanted — a lookup weighs up to a dozen namespaces, and reading each body
 * first (one per namespace holding the page, megabytes for a document) was
 * most of what a cache hit cost.
 *
 * An entry is read whatever its age. Freshness is the CALLER's decision: a
 * stale entry is not worthless, because its validators can turn the refetch
 * into a 304. Still none for missing / corrupt / empty-text entries, which
 * carry nothing worth revalidating.
 */
interface CacheReader {
  meta(ns: CacheNamespace, variant: CacheVariant): CacheMeta | undefined;
  entry(ns: CacheNamespace, variant: CacheVariant): CacheEntry | undefined;
}

function cacheReader(url: string, acceptLanguage = ""): CacheReader {
  const open = entryDir(false) !== undefined;
  const metas = new Map<string, CacheMeta | undefined>();
  const entries = new Map<string, CacheEntry | undefined>();
  const keyOf = (ns: CacheNamespace, variant: CacheVariant) => `${ns}\u0000${variantKey(ns, variant)}`;
  const meta = (ns: CacheNamespace, variant: CacheVariant): CacheMeta | undefined => {
    const key = keyOf(ns, variant);
    if (!metas.has(key)) metas.set(key, open ? readCacheMeta(url, acceptLanguage, ns, variant) : undefined);
    return metas.get(key);
  };
  return {
    meta,
    entry(ns, variant) {
      const key = keyOf(ns, variant);
      if (!entries.has(key)) {
        const m = meta(ns, variant);
        entries.set(key, m && readCacheBody(m));
      }
      return entries.get(key);
    },
  };
}

function readCacheMeta(url: string, acceptLanguage: string, extractor: CacheNamespace, variant: CacheVariant): CacheMeta | undefined {
  const { meta, body } = entryPaths(url, acceptLanguage, extractor, variant);
  if (!existsSync(meta)) return undefined;
  try {
    const entry = JSON.parse(readFileSync(meta, "utf8")) as CacheEntry;
    return typeof entry.cachedAt === "number" ? { entry, body } : undefined;
  } catch {
    return undefined; // corrupt entry — ignore, it will be overwritten on the next success
  }
}

function readCacheBody({ entry, body }: CacheMeta): CacheEntry | undefined {
  try {
    // Entries written before the body moved out still carry `text` inline.
    // Reading both shapes means upgrading the engine does not silently discard a
    // warm cache directory — the entry is rewritten in the new shape on its next
    // touch or refresh.
    const text = existsSync(body) ? readFileSync(body, "utf8") : entry.text;
    if (!text?.trim()) return undefined; // only successes are cached; ignore anything else
    // The pair is two renames, not one: a body another process wrote for the
    // same URL in between is not the one these validators describe.
    const { bodyHash, ...rest } = entry as CacheEntry & { bodyHash?: string };
    if (bodyHash !== undefined && bodyHash !== hashBody(text)) return undefined;
    return { ...rest, text };
  } catch {
    return undefined;
  }
}

/** What ties an entry's metadata to its body. Short: it guards a pairing, not against tampering. */
const hashBody = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

function writeCache(url: string, res: Extract, now: number, acceptLanguage = "", extractor: CacheNamespace = "native", variant: CacheVariant = ""): void {
  // Under no-write the cache degrades to READ-only rather than being disabled:
  // a plan-phase run is still served by whatever an earlier normal run left
  // here, it just never leaves a trace of its own. Deliberately not routed
  // through writeArtifact — a cache entry is not an artifact anyone wants
  // streamed back to them.
  if (isNoWrite()) return;
  const { meta, body } = entryPaths(url, acceptLanguage, extractor, variant);
  // The note is not stored: it describes the run that fetched the page (a
  // Firecrawl fallback, say), and replaying it on every hit for a day misreports
  // a run that did no such thing. What it said about the content is kept as a
  // field (`truncated`) and restated when the entry is served.
  const { text, note: _note, ...rest } = res as CacheEntry;
  const write = () => {
    if (!entryDir(true)) return; // refused: the run goes on uncached
    // Body first: a reader that catches the pair mid-write sees either the old
    // metadata (pointing at a body that is at worst the new one for the same
    // URL) or no metadata at all. The reverse order can publish metadata for a
    // body that is not there yet. Each file lands by rename, so a reader — the
    // deep tier's sibling processes share this directory — never sees a
    // half-written body either.
    writeFileAtomic(body, text ?? "");
    writeFileAtomic(meta, JSON.stringify({ ...shownRead(rest), cachedAt: now, bodyHash: hashBody(text ?? "") }));
  };
  try {
    write();
  } catch {
    // The directory may have been removed under us (`cache clean`, a tmp
    // sweeper): forget that it existed and try once more before giving up.
    ensured.delete(cacheDir());
    try {
      write();
    } catch {
      /* a cache write must never break a run */
    }
  }
}

// mkdir once per directory per process, not once per entry written. The set
// is invalidated on a failed write, which is how a directory removed mid-run
// gets recreated.
const ensured = new Set<string>();
function ensureDir(dir: string): void {
  if (ensured.has(dir)) return;
  mkdirSync(dir, { recursive: true });
  ensured.add(dir);
}

/**
 * The cache directory, when this run may read or write it: `dir` when it may,
 * `refused` saying why it may not, neither when the default one does not exist
 * yet (and `create` was not asked for).
 *
 * A named directory is used as given. The default one is used only once it
 * proves to be the caller's: `<tmp>/<brand>-<uid>` and `cache` inside it must
 * each be a real directory — no symbolic link — that belongs to the caller and
 * that no other user may write. Whoever can write either one can plant an entry
 * at the path cachePath computes, and it is served as the page. Nobody else can
 * move a directory of ours out of the sticky temp dir, or write inside one of
 * ours once it is private, so what is checked here stays true.
 *
 * Created one level at a time, 0700 whatever the umask (mkdir only ever takes
 * bits away from the mode it is given), and never through a link: `mkdir -p`
 * follows a planted `<brand>-<uid>` symlink and makes `cache` wherever it
 * points. One of the caller's own that others may only READ — what an earlier
 * engine made with the umask's mode — is made private rather than refused:
 * every page cached in it was readable by every user of the machine.
 *
 * Checked on every use rather than once per process: a tmp sweeper can remove
 * the directory under a long-lived MCP server, and whoever creates it next
 * must not inherit the verdict.
 */
function openCacheDir(create: boolean): { dir?: string; refused?: string } {
  const dir = cacheDir();
  if (namedCacheDir() !== undefined || typeof process.getuid !== "function") {
    if (create) ensureDir(dir);
    return { dir };
  }
  return openPrivateTmpDir(dir, create);
}

// Each refusal is announced once per process, as an unknown ladder rung is:
// a run that asked for the cache and silently got none would read as a cache
// that never fills.
const announced = new Set<string>();

/** The directory entries are read from and written to, announcing a refusal. */
function entryDir(create: boolean): string | undefined {
  const { dir, refused } = openCacheDir(create);
  if (refused && !announced.has(refused)) {
    announced.add(refused);
    process.emitWarning(`the fetch cache is not used: ${refused}. Remove it, or set ${envName("CACHE_DIR")} to a directory only you can write.`);
  }
  return dir;
}

/**
 * Restamp an entry after a 304, keeping every stored field and the body.
 *
 * Deliberately a full re-write rather than a metadata-only patch: an entry read
 * from the old single-blob shape has no body file yet, and touching only the
 * metadata would strand it with neither an inline text nor a sidecar.
 */
function touchCache(url: string, entry: CacheEntry, now: number, acceptLanguage = "", extractor: CacheNamespace = "native", variant: CacheVariant = ""): void {
  writeCache(url, entry, now, acceptLanguage, extractor, variant);
}

// fetchAndExtract with an optional on-disk cache in front. `enabled` false ⇒
// byte-identical to calling fetchAndExtract directly (no disk I/O). `now` is the
// current epoch ms, threaded in by the caller so this stays testable/pure w.r.t.
// the clock.
export async function cachedFetchAndExtract(
  url: string,
  opts: {
    acceptLanguage?: string;
    firecrawl?: string;
    stripConsent?: boolean;
    fullPage?: boolean;
    /** "markdown" reads an HTML page as CommonMark; cached apart from its text (see fetchAndExtract). */
    format?: "text" | "markdown";
    timeoutMs?: number;
    signal?: AbortSignal;
    /** The browser rung (see fetchAndExtract); its reads are cached under their own namespace. */
    browser?: BrowserFetchMode;
    /** Hand a walled page to the human (see fetchAndExtract); a cached copy the browser could improve is not served. */
    human?: boolean | HumanHandoff;
  } = {},
  enabled = false,
  now = Date.now(),
): Promise<Extract & { cached?: boolean }> {
  const { refresh, offline } = cacheMode();
  // `offline` turns the cache on for READING even when the caller did not ask
  // for it: "don't use the network" and "don't use the cache" together leave
  // nothing at all, which is never what an operator meant.
  if (!enabled && !offline) return fetchAndExtract(url, opts);
  const lang = opts.acceptLanguage ?? "";
  const variant = variantOf(opts);
  const served = (stored: CacheEntry, note?: string): Extract & { cached?: boolean } => {
    const entry = readFrom(url, stored);
    countFetch(Buffer.byteLength(entry.text), true);
    // A note stored by an older engine is dropped for the reason writeCache
    // no longer stores one.
    const { note: _stored, browserTried: _tried, firecrawlTried: _rescued, ...rest } = entry;
    const about = [
      note,
      entry.provided && providedNote(url, entry.provided, entry.finalUrl),
      opts.fullPage && entry.provided?.extracted === "article" && "It is the article alone, not the whole page asked for.",
      entry.truncated && `The cached text of ${url} is a prefix: the page overran the response size cap.`,
      entry.paywalled && paidNote(url),
      hiddenNote(entry.hiddenDropped),
    ]
      .filter(Boolean)
      .join(" ");
    return { ...rest, cached: true, ...(about ? { note: about } : {}) };
  };

  if (offline) {
    const stored = readAnyCopy(url, lang, variant);
    if (stored) return served(stored);
    const { refused } = openCacheDir(false);
    if (refused) return { text: "", finalUrl: url, status: 0, note: `Offline: the cache is not used — ${refused}.` };
    return { text: "", finalUrl: url, status: 0, note: `Offline: ${url} is not in the cache (drop --offline, or warm it with a normal run).` };
  }

  const { ns, rescue } = await currentExtractor(opts, url);
  // Cache successes only, filed under the extractor that ACTUALLY produced the
  // text — a Firecrawl run that fell back to the built-in reader for one page
  // must not leave that page sitting in Firecrawl's namespace, nor Firecrawl
  // Local's rescue of one page sit in the built-in reader's. PDFs keep the
  // shared namespace resolved above, for the reason documented there. The
  // fallback is marked either way, so the next lookup — still predicting the
  // same extractor — can find it instead of paying for the same read again.
  const fallback = browserFetchModeFor(opts) === "fallback";
  // `unconditional`: the result of a plain fetch, which ran the browser
  // fallback (when on) and Firecrawl Local's rescue (when available) if the
  // read needed them — so a read they could not improve is marked as tried.
  const store = (result: Extract, unconditional = false): void => {
    const target = namespaceFor(result, ns);
    let entry: CacheEntry | Extract =
      ns === "firecrawl" && target === "native"
        ? { ...result, fallbackFrom: "firecrawl" as const }
        : ns === "native" && target === "firecrawl"
          ? { ...result, fallbackFrom: "native" as const }
          : result;
    if (unconditional && fallback && wouldRender(entry as CacheEntry)) entry = { ...entry, browserTried: true as const };
    if (unconditional && rescue && wouldRescue(entry as CacheEntry)) entry = { ...entry, firecrawlTried: true as const };
    writeCache(url, entry, now, lang, target, variant);
  };
  // --refresh does not read, but it still writes: the point is to replace what
  // is there, not to stop caching for the run.
  const hit = refresh ? undefined : lookup(url, lang, ns, variant, fallback, rescue);
  if (hit && isCacheFresh(hit, now)) return served(hit);
  // Brought by the host because this engine was stopped at the page: asking the
  // page again within the TTL would only meet the same check.
  const given = refresh ? undefined : cacheReader(url, lang).entry(HOST_CACHE_NS, variant);
  if (given && isCacheFresh(given, now) && given.cachedAt > (hit?.cachedAt ?? 0)) return served(given);

  // Stale but revalidatable: ask the origin whether anything changed. A 304
  // answers with headers and no body, which is the entire point — the previous
  // behaviour re-downloaded the full page every time the TTL rolled over, even
  // for a document that had not moved in a year.
  let res: Extract | undefined;
  // A sign-in page the read was led to has text, and it is not this page's: kept,
  // it replaced the article for the whole TTL once the session or the free reads ran out.
  const isPage = (r: Extract) => !!r.text?.trim() && r.obstacle?.kind !== "sign-in";
  const revalidate = hit ? revalidationHeaders(hit) : {};
  if (hit && Object.keys(revalidate).length) {
    const probe = await fetchAndExtract(url, { ...opts, headers: revalidate });
    // A redirect that leads elsewhere now has the new address answer about the
    // validators of the old one: no change there says nothing of this text.
    const address = (u: string) => canonicalizeUrl(redactUrls(u)); // as it was kept
    const moved = probe.status === 304 && !!hit.finalUrl && address(probe.finalUrl) !== address(hit.finalUrl);
    if (probe.status === 304 && !moved) {
      // A 304 may carry fresh validators (RFC 9110). Restamping the old ones
      // made the next revalidation miss and download the whole page again.
      const renewed: CacheEntry = { ...hit, etag: probe.etag ?? hit.etag, lastModified: probe.lastModified ?? hit.lastModified };
      touchCache(url, renewed, now, lang, namespaceFor(hit, ns), variant);
      return served(renewed);
    }
    // Changed (or the origin ignored the validators) — the body we just pulled
    // IS the fresh one, so use it rather than paying for a second request.
    if (isPage(probe)) {
      store(probe);
      return probe;
    }
    // Only an unconditional refetch can do better after a 412 (the validators
    // themselves were refused) or a 2xx with nothing readable. A 5xx, a 429, a
    // 404 or a timeout would come back the same, and asking again doubled the
    // load on a struggling origin and the wait before the stale copy below.
    if (probe.humanCheck || probe.text?.trim() || (!moved && probe.status !== 412 && !(probe.status >= 200 && probe.status < 300))) res = probe;
  }

  const unconditional = res === undefined;
  res ??= await fetchAndExtract(url, opts);
  if (isPage(res)) {
    store(res, unconditional);
    return res;
  }
  // The origin gave us nothing. A stale copy of the page beats a hole in the
  // output: the caller can see from the note exactly how old what it is reading
  // is, which it cannot do with an empty string. Looked up across namespaces
  // because the copy we hold may have been written by the other extractor, and
  // it is still this page's text.
  const stale = hit ?? readAnyCopy(url, lang, variant);
  const got = res.text?.trim() ? "led to a sign-in page" : `returned ${res.status || "no response"}`;
  if (stale) return served(stale, `${url} ${got}; served the cached copy from ${new Date(stale.cachedAt).toISOString()}.`);
  return res;
}

/**
 * Keep a host's text (readHostPage) where a fetched page is kept: later reads of
 * the URL through the cache get it, marked `provided`, for the TTL. It is filed
 * apart from this engine's own reads, so it never replaces one, and any later
 * successful read is preferred to it once it is newer. The article of a page is
 * kept apart from the whole of it (see ProvidedBy), and a text that does not say
 * which it is never replaces the whole. False when nothing was
 * stored: no text, not a host's text, a check, a sign-in form or an error in the
 * page's place, one brought for another address than
 * `url` (or where its tool ended), or a cache this run may not write.
 */
export function storeHostPage(url: string, read: Extract, opts: { acceptLanguage?: string; format?: "text" | "markdown"; now?: number } = {}): boolean {
  if (!read.text.trim() || !read.provided || isNoWrite()) return false;
  const page = (u: string) => canonicalizeUrl(u).replace(/^http:/, "https:");
  if (![read.provided.url, read.finalUrl].some((u) => u && page(u) === page(url))) return false;
  if (isCheckSpeaking(read.text) || insteadOf(url, read)) return false;
  const lang = opts.acceptLanguage ?? "";
  const { extracted } = read.provided;
  const [article, whole] = [false, true].map((fullPage) => variantOf({ fullPage, format: opts.format })) as [CacheVariant, CacheVariant];
  const stored = (variant: CacheVariant) => cacheReader(url, lang).entry(HOST_CACHE_NS, variant)?.provided;
  // A text that came as text does not say how much of the page it is: it serves
  // either request, but takes the place of no page known to be whole.
  const variants = extracted ? [extracted === "page" ? whole : article] : stored(whole)?.extracted === "page" ? [article] : [article, whole];
  for (const variant of variants) writeCache(url, read, opts.now ?? Date.now(), lang, HOST_CACHE_NS, variant);
  return stored(variants[0]!) !== undefined;
}

// The entry a lookup made now may serve: its own namespace (or a document's),
// and — when Firecrawl is predicted — the built-in text of a page Firecrawl
// failed on, which is still the best this page has. With Firecrawl Local's
// rescue available, the same the other way round: Local's read of a page the
// built-in reader fell short on (marked `fallbackFrom: "native"`), and not a
// built-in read the rescue would retry that it was never tried on. With the browser as a
// fallback, a page that needed it was filed under "browser", which is only
// ever written for such a page (or by `always`): that copy is as good. And a
// built-in or Firecrawl read the fallback would have retried (a refusal, a
// wall, almost no text) is not served at all: fetchAndExtract runs again, with
// the browser, and the better read is what gets stored. Otherwise a page cached
// once without the fallback kept its thin read for the whole TTL.
function lookup(
  url: string,
  acceptLanguage: string,
  ns: CacheNamespace,
  variant: CacheVariant,
  browserFallback = false,
  rescue = false,
): CacheEntry | undefined {
  const read = cacheReader(url, acceptLanguage);
  let own = lookupOwn(read, ns, variant);
  if (rescue) {
    if (own && wouldRescue(own)) own = undefined;
    const rescued = read.entry("firecrawl", variant);
    if (rescued?.fallbackFrom === "native" && (!own || rescued.cachedAt > own.cachedAt)) own = rescued;
  }
  const best = browserFallback && own && wouldRender(own) ? undefined : own;
  const rendered = browserFallback ? read.entry("browser", variant) : undefined;
  return rendered && (!best || rendered.cachedAt > best.cachedAt) ? rendered : best;
}

/** A built-in read of a web page that Firecrawl Local's rescue would retry (readFellShort), and has not. */
const wouldRescue = (entry: CacheEntry): boolean =>
  !entry.firecrawlTried && !entry.documentType && (entry.extractor ?? "native") === "native" && readFellShort(entry) !== undefined;

/** A web page read without the browser that the fallback would send to it (worthRendering). */
const wouldRender = (entry: CacheEntry): boolean =>
  !entry.browserTried && !entry.documentType && ["native", "firecrawl"].includes(entry.extractor ?? "native") && worthRendering(entry) !== undefined;

function lookupOwn(read: CacheReader, ns: CacheNamespace, variant: CacheVariant): CacheEntry | undefined {
  const best = readAnyNamespace(read, [...new Set([ns, ...DOCUMENT_NAMESPACES])], [variant]);
  // ...and found there again, in its own variant.
  if (ns === VIDEO_CACHE_NS && !best) return read.entry("native", variant);
  if (ns !== "firecrawl") return best;
  const fallback = read.entry("native", variant);
  return fallback?.fallbackFrom === "firecrawl" && (!best || fallback.cachedAt > best.cachedAt) ? fallback : best;
}

export interface CacheStats {
  dir: string;
  entries: number;
  bytes: number;
  fresh: number;
  stale: number;
  ttlMs: number;
  oldest?: string; // ISO
  newest?: string; // ISO
  /**
   * Why the default directory is not used, when it is not: it is a symbolic
   * link, belongs to another user, or other users may write it. The cache then
   * reads and writes nothing, and every fetch goes to the network.
   */
  refused?: string;
}

// The only files stats and eviction ever look at: the names this module writes
// — `<domain>-<hex>.json`, its `.body`, and the `<either>.<pid>.<n>.tmp` a
// writer killed mid-write leaves behind. The directory is whatever
// `<PREFIX>_CACHE_DIR` says, and one typo there must not make a cleanup
// reach for somebody's package.json. Parsed by hand rather than by one
// pattern, which keeps the check linear on any name.
type OwnFile = { kind: "json" | "body" | "tmp"; stem: string };
const WRITER_TMP = /\.\d+\.\d+\.tmp$/;

function ownFile(name: string): OwnFile | undefined {
  const tmp = WRITER_TMP.exec(name);
  const base = tmp ? name.slice(0, tmp.index) : name;
  const ext = base.endsWith(".json") ? "json" : base.endsWith(".body") ? "body" : undefined;
  if (!ext) return undefined;
  const stem = base.slice(0, -5);
  const dash = stem.lastIndexOf("-");
  if (dash < 1 || !/^[0-9a-f]{1,16}$/.test(stem.slice(dash + 1)) || !/^[\w.-]+$/.test(stem.slice(0, dash))) return undefined;
  return { kind: tmp ? "tmp" : ext, stem };
}

// …and a `.json` of that shape counts as an entry only when it parses into one.
// Anything else — unreadable, or valid JSON of some other shape — is left alone:
// a name that merely looks like ours is not proof that we wrote it.
function readEntryMeta(abs: string): CacheEntry | undefined {
  try {
    const entry = JSON.parse(readFileSync(abs, "utf8")) as CacheEntry | null;
    return entry && typeof entry.cachedAt === "number" && typeof entry.finalUrl === "string" ? entry : undefined;
  } catch {
    return undefined;
  }
}

// A writer lands the body, then the metadata, each by rename. Between the two,
// the body is an "orphan" and its temp file is live, so a stale-only clean waits
// this long before calling either abandoned.
const ORPHAN_GRACE_MS = 10 * 60 * 1000;

function sizeOf(abs: string): number {
  try {
    return statSync(abs).size;
  } catch {
    return 0; // vanished between readdir and stat
  }
}

/**
 * What is on disk right now: how many entries, how much space, how many are
 * still fresh.
 *
 * A cache nobody can inspect is a cache nobody trusts — "is this stale answer
 * coming from disk?" was previously only answerable by deleting the directory
 * and watching whether the run got slower.
 */
export function cacheStats(now = Date.now()): CacheStats {
  const dir = cacheDir();
  const out: CacheStats = { dir, entries: 0, bytes: 0, fresh: 0, stale: 0, ttlMs: ttlMs() };
  const { refused } = openCacheDir(false);
  if (refused) return { ...out, refused };
  if (!existsSync(dir)) return out;
  let oldest = Number.POSITIVE_INFINITY;
  let newest = 0;
  for (const name of readdirSync(dir)) {
    const own = ownFile(name);
    if (!own) continue;
    const abs = join(dir, name);
    // Size is summed over metadata, bodies and leftover temp files alike.
    // Counting only the `.json` half would report a few kilobytes for a
    // directory holding hundreds of megabytes of page text — a disk-usage
    // number that is not disk usage.
    if (own.kind !== "json") {
      out.bytes += sizeOf(abs);
      continue;
    }
    const entry = readEntryMeta(abs);
    if (!entry) continue;
    out.bytes += sizeOf(abs);
    out.entries++;
    if (isCacheFresh(entry, now)) out.fresh++;
    else out.stale++;
    if (entry.cachedAt < oldest) oldest = entry.cachedAt;
    if (entry.cachedAt > newest) newest = entry.cachedAt;
  }
  if (out.entries) {
    out.oldest = new Date(oldest).toISOString();
    out.newest = new Date(newest).toISOString();
  }
  return out;
}

/**
 * Drop stale entries, or every entry with `all`. Returns how many went.
 *
 * Nothing else ever removes anything: before this, the only eviction was the TTL
 * deciding not to READ an entry, so a long-lived cache directory grew without
 * bound and kept bodies for pages nobody would look at again. The same sweep
 * takes this module's own debris — a body whose metadata never landed, a
 * killed writer's temp file — immediately with `all`, and once it is old
 * enough to be abandoned otherwise. Nothing it did not write is touched.
 */
export function cacheClean(all = false, now = Date.now()): number {
  const dir = cacheDir();
  if (isNoWrite() || !openCacheDir(false).dir || !existsSync(dir)) return 0;
  const names = readdirSync(dir);
  const present = new Set(names);
  const remove = (name: string): boolean => {
    try {
      rmSync(join(dir, name), { force: true });
      return true;
    } catch {
      return false; // a failed unlink is not a failed run
    }
  };
  const abandoned = (name: string): boolean => {
    try {
      return all || now - statSync(join(dir, name)).mtimeMs > ORPHAN_GRACE_MS;
    } catch {
      return false;
    }
  };
  let removed = 0;
  for (const name of names) {
    const own = ownFile(name);
    if (!own) continue;
    if (own.kind === "json") {
      const entry = readEntryMeta(join(dir, name));
      if (!entry || (!all && isCacheFresh(entry, now)) || !remove(name)) continue;
      // The body is half the entry; leaving it behind is exactly the unbounded
      // growth this function exists to stop, and it would be the larger half.
      remove(`${own.stem}.body`);
      removed++;
    } else if (own.kind === "body" ? !present.has(`${own.stem}.json`) && abandoned(name) : abandoned(name)) {
      remove(name);
    }
  }
  return removed;
}
