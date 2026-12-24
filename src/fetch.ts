import { brand, countFetch, env, envFlag, envInt } from "./brand.js";
import { cacheMode, offlineRefusal } from "./cache-mode.js";
import { decodeBody } from "./charset.js";
import { decodeEntities } from "./entities.js";
import {
  BLOCK_TAGS,
  balancedRegions,
  CHROME_ELEMENTS,
  CHROME_ROLES,
  canonicalHref,
  closeTagRe,
  collapsedLength,
  dropElements,
  dropHidden,
  hiddenNote,
  type HiddenText,
  dropInlineControls,
  dropLandmarks,
  dropLanguageSelectors,
  dropTagCharacters,
  elementsWith,
  firstElementText,
  HIDDEN_ELEMENTS,
  htmlAttributes,
  INLINE_TAGS,
  LOOSE_TAG_RE,
  METADATA_HIDDEN,
  metaContent,
  RAW_TEXT_ELEMENTS,
  type Region,
  TAG_RE,
  TAG_REST,
  tagName,
} from "./html.js";
import { AMBIGUOUS_TYPES } from "./mime.js";
import { defaultRetryMs, isPermanentFailure, maxAttempts, RETRY_AFTER_CAP_MS, retryDelayMs } from "./retry.js";
// `nearestHeading` moved to text.ts — it is a fact about markdown, not about
// HTTP — and is still exported from the package root, so no consumer sees it move.
import { buildMatcher, nearestHeading } from "./text.js";
import { documentBaseUrl, markdownAgainst } from "./markdown.js";
import { extractPdf } from "./pdf.js";
import { extractDocument, docFormatForUrl, docFormatForContentType, sniffDocument, type DocFormat } from "./doc.js";
// Cyclic by design: firecrawl.ts is a CLIENT of this HTTP layer, and this layer
// is where the extraction seam lives. Safe because neither module calls into the
// other at module-evaluation time — only from inside function bodies.
import { type FirecrawlScrape, firecrawlRole, scrapeViaFirecrawl } from "./firecrawl.js";
import { dropSkipChrome, markdownToText } from "./markdown-text.js";
import { githubRawUrl } from "./forge-host.js";
import { challengeHeader, detectHumanCheck, type HumanCheck, type HumanCheckVendor, humanCheckNote } from "./human-check.js";
import type { ProvidedBy } from "./host-page.js";
import { knownVideo, transcribeVideo, transcriptMarkdown } from "./video.js";
// Only the mode is read here; the browser itself (src/browser/read.ts) is
// imported inside the rung, so nothing of it loads unless a page needs it.
import { type BrowserFetchMode, browserFetchModeFor, type HumanHandoff, type HumanOutcome, humanWall, worthRendering } from "./browser/mode.js";
import { challengePage, looksLikeJunkExtraction, readFellShort } from "./junk.js";
import { challengeUrlVendor } from "./challenge-url.js";
import { challengeUrl, usefulChars } from "./walls.js";
import { paidNote, type ReadObstacle, readObstacle, signInNote, signInPage, unknownDoi } from "./obstacle.js";
import { cutAround, DEFAULT_MAX_RESPONSE_BYTES, REDIRECT_STATUS } from "./shared.js";
import { redactUrls } from "./redact.js";
import { declaresPaidContent } from "./structured.js";
import { cutText, trimBlankLines } from "./trim.js";

export { challengePage, looksLikeJunkExtraction, readFellShort };

// ── Tunables ────────────────────────────────────────────────────────────────
//
// All of these were module-load constants before the extraction, which was
// safe only while the env prefix was a compile-time literal. In a vendored
// engine it is not: this module is imported before the consumer can call
// configure(), so a `const X = envInt("UA", …)` would freeze webindex's own
// default prefix and never see the consumer's at all.
//
// Hence functions. See the lazy rule in brand.ts — this is the concrete case
// it exists for. The cost is a call per use; the alternative is silently
// ignoring every tunable a user sets.

const DEFAULT_BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * A realistic desktop-browser User-Agent. Several keyless web endpoints (DDG,
 * Mojeek) serve 403 or empty to obvious bot UAs, so scrapers default to this.
 * Override with `<PREFIX>_UA`.
 */
export function browserUa(): string {
  return env("UA") || DEFAULT_BROWSER_UA;
}

/**
 * The polite, identifying User-Agent for well-behaved JSON/XML APIs (arXiv,
 * Crossref, OpenAlex, Europe PMC). Naming ourselves is what lets them
 * attribute and throttle us courteously instead of blocking outright — so it
 * names the consuming tool, not the shared engine underneath.
 */
export function contactUa(): string {
  const b = brand();
  return `${b.name}/${b.version ?? "1.x"} (+${b.contactUrl ?? `https://github.com/maxgfr/${b.name}`})`;
}

/**
 * The User-Agent an unlabelled request carries, per the brand's declared policy.
 *
 * Two defensible policies, and the choice belongs to the consuming tool rather
 * than to this layer. `browser` (the default) optimises for getting the page:
 * several keyless endpoints serve 403 or empty to anything that admits to being
 * a script. `contact` optimises for being a good citizen — it names the tool and
 * where to complain about it — and pays for that with the occasional refusal,
 * which `fetchAndExtract` answers by retrying once as a browser.
 */
export function defaultUa(): string {
  return brand().defaultUa === "contact" ? contactUa() : browserUa();
}

// Wikimedia's own sites. Their User-Agent policy asks automated clients to name
// themselves and not to copy a browser, and rate-limits those that do not: a
// run reading several articles at once got 429 for one page after another,
// where the same requests under a name of our own are served the same bytes.
const WIKIMEDIA_HOST =
  /(?:^|\.)(?:wikipedia|wikimedia|wiktionary|wikidata|wikibooks|wikinews|wikiquote|wikisource|wikiversity|wikivoyage|mediawiki|wikifunctions)\.org$/i;

/** The User-Agent for one address: the brand's, or its name where the host's policy asks for one. `<PREFIX>_UA` wins everywhere. */
function uaFor(url: string): string {
  if (env("UA")) return defaultUa();
  try {
    return WIKIMEDIA_HOST.test(new URL(url).hostname) ? contactUa() : defaultUa();
  } catch {
    return defaultUa();
  }
}

// Transient statuses worth one retry; a single throttled call would otherwise
// silently zero out a whole high-signal backend (Stack Overflow, GitHub, S2).
const RETRY_STATUS = new Set([429, 503, 502, 504]);

// How long one attempt may take before it is abandoned, when the caller names
// no budget of its own: the whole of it — connection, headers and the body
// download, across redirects — not a silence between two chunks, so a slow but
// steady host is cut off too. A timed-out attempt is not retried (see httpGet),
// so this is also the worst case a hung host costs.
const defaultTimeoutMs = () => envInt("TIMEOUT_MS", 20_000, 1000, 300_000);

/**
 * Polite pause between successive result-page fetches to the same web engine
 * (multi-page pagination). Keyless engines block aggressive scraping, so pages
 * are fetched sequentially with a small gap. Tunable; 0 disables.
 */
export function pageDelayMs(): number {
  return envInt("PAGE_DELAY_MS", 350, 0, 5000);
}

/**
 * Polite pause between a rate-limited scholarly API's per-variant calls
 * (Crossref/OpenAlex/arXiv/Europe PMC), which the registry serialises rather
 * than firing concurrently to avoid tripping their anonymous quotas. Tunable;
 * 0 disables (tests set it to 0 to stay fast).
 */
export function politeDelayMs(): number {
  return envInt("POLITE_DELAY_MS", 400, 0, 5000);
}

export interface HttpResult {
  ok: boolean;
  status: number;
  body: string;
  contentType: string;
  url: string; // final URL after redirects (for post-redirect exclude re-check)
  bytes?: Buffer; // raw body, when opts.binary, or when the response is a complete document (for the extraction ladders)
  /** Retained response bytes, before character decoding. */
  bytesRead?: number;
  /** The name Content-Disposition gives the body, when it gives one — what a download route calls its file. */
  filename?: string;
  /** The body exceeded the cap; its retained prefix is incomplete. */
  truncated?: boolean;
  error?: string;
  /** Cache validators, kept so a stale entry can be revalidated for free. */
  etag?: string;
  lastModified?: string;
  /** True on an explicit 429, or a 403 that carries an exhausted quota header. */
  rateLimited?: boolean;
  /** Retry-After in ms, when the server sent one — its own number, not capped to what httpGet waits out. */
  retryAfterMs?: number;
  /**
   * The server answered, but only with redirects that lead nowhere this client
   * goes: more than 20 of them, or to a URL or a scheme it cannot fetch. Status
   * is 0 as for a failure, yet nothing failed to answer.
   */
  redirectFailed?: boolean;
  /** The vendor whose response header says this is a human check, not the page (challengeHeader). */
  challengedBy?: { by: HumanCheckVendor; signal: string };
}

/**
 * Resolve after `ms`, or as soon as `signal` aborts: early, and never with a
 * rejection — a caller that was cancelled only wants to stop waiting, and
 * checks its signal next.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return signal ? sleepUnlessAborted(ms, signal) : new Promise((r) => setTimeout(r, ms));
}

// By hand, like the signal link in httpGet: timers/promises' own signal option
// rejects rather than resolves.
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * A rate-limit signal: an explicit 429, or a 403 whose remaining-quota header is
 * zero — which is how GitHub's unauthenticated APIs report throttling. Worth
 * separating from a plain 403, because one is "come back later" and the other is
 * "you may never read this", and a caller that retries the second burns the
 * quota it is waiting on.
 */
export function detectRateLimited(status: number, headers: Headers): boolean {
  if (status === 429) return true;
  return status === 403 && headers.get("x-ratelimit-remaining") === "0";
}

/**
 * Parse `Retry-After` — delta-seconds or an HTTP-date — into a millisecond
 * delay, clamped to `capMs`. Returns undefined when the header is absent or
 * unparseable, so a caller can tell "no hint" from "wait zero".
 */
export function parseRetryAfter(headers: Headers, capMs = 5000): number | undefined {
  const h = headers.get("retry-after");
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.min(Math.max(0, secs) * 1000, capMs);
  const when = Date.parse(h);
  if (Number.isFinite(when)) return Math.min(Math.max(0, when - Date.now()), capMs);
  return undefined;
}

// Total attempts for a call: the caller's `retries` (extra tries on top of the
// first) when given, otherwise the env-wide policy. Clamped, because a typo in a
// retry count should cost one extra request, not a hundred.
function attemptsFor(retries: number | undefined): number {
  return retries === undefined ? maxAttempts() : Math.min(4, Math.max(0, Math.trunc(retries))) + 1;
}

type NetworkError = { message?: unknown; code?: unknown; cause?: { message?: unknown; code?: unknown } };

/**
 * Why a request failed, as specifically as the runtime knows it.
 *
 * undici reports every network failure as "fetch failed" and keeps the reason —
 * a refused connection, an unknown host, a redirect loop — on `cause`. Reading
 * only `message` made a typo in a host name, a redirect loop and a dead server
 * indistinguishable, which is the one thing a caller needs to tell apart.
 */
function networkFailure(e: unknown): string {
  const err = e as NetworkError | undefined;
  const code = typeof err?.cause?.code === "string" ? err.cause.code : undefined;
  const detail = typeof err?.cause?.message === "string" && err.cause.message ? err.cause.message : code;
  if (!detail) return typeof err?.message === "string" ? err.message : String(e);
  return code && !detail.includes(code) ? `${code}: ${detail}` : detail;
}

/**
 * Read a Response body, keeping at most `max` bytes and cancelling the transfer
 * the moment the cap is crossed.
 *
 * This exists because `await res.arrayBuffer()` then `.subarray(0, max)` — what
 * this module used to do — caps the VALUE and not the DOWNLOAD: a 2 GB response
 * was fully allocated before being trimmed to 4 MB. A cap that only applies
 * after the bytes are already in memory is not a cap.
 *
 * Falls back to a one-shot read where no readable stream is exposed.
 */
export async function readCapped(res: Response, max: number): Promise<string> {
  return (await readCappedBytes(res, max)).toString("utf8");
}

/** Same streaming cap as `readCapped`, returning the raw bytes. */
export async function readCappedBytes(res: Response, max: number): Promise<Buffer> {
  const reader = res.body?.getReader?.();
  if (!reader) return Buffer.from(await res.arrayBuffer()).subarray(0, max);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const remaining = max - total;
    if (chunk.length >= remaining) {
      chunks.push(chunk.subarray(0, remaining));
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(chunk);
    total += chunk.length;
  }
  return Buffer.concat(chunks);
}

// Read one byte beyond the limit to distinguish an exact-sized body from an
// incomplete prefix. Only retained bytes are exposed in byte accounting.
async function readMeasuredBody(res: Response, max: number): Promise<{ bytes: Buffer; bytesRead: number; truncated: boolean }> {
  const read = await readCappedBytes(res, max + 1);
  const bytes = read.subarray(0, max);
  return { bytes, bytesRead: bytes.length, truncated: read.length > max };
}

/** A response whose content-type names a PDF or an office document — a body only an extractor can read. */
function isBinaryDocument(contentType: string): boolean {
  return /application\/pdf/i.test(contentType) || docFormatForContentType(contentType) !== undefined;
}

const mimeOf = (contentType: string): string => contentType.split(";")[0]!.trim().toLowerCase();

/** The filename a Content-Disposition header names: RFC 6266's `filename*` first, then `filename`. */
function dispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  let name: string | undefined;
  const extended = /filename\*\s*=\s*[^'\s;]*'[^']*'([^;\s]+)/i.exec(header);
  if (extended) {
    try {
      name = decodeURIComponent(extended[1]!);
    } catch {
      name = undefined; // malformed percent-encoding: fall back to the plain parameter
    }
  }
  if (name === undefined) {
    const plain = /filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/i.exec(header);
    name = plain ? (plain[1]?.replace(/\\(.)/g, "$1") ?? plain[2]!.trim()) : undefined;
  }
  // Only the last segment is a name; some servers send a whole path.
  return name?.split(/[\\/]/).pop() || undefined;
}

/** Does this filename announce a PDF or an office document? */
const namesDocument = (filename: string | undefined): boolean =>
  filename !== undefined && (PDF_URL_RE.test(filename) || docFormatForUrl(filename) !== undefined);

/** The request headers that are a credential: sent to the origin they were meant for, and no further. */
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization", "x-api-key", "api-key", "private-token", "x-auth-token"];
const carriesCredential = (headers: Record<string, string>): boolean => CREDENTIAL_HEADERS.some((h) => headers[h] !== undefined);
/** Every hop is asked for, except out of this machine in offline mode: a local service may redirect to the web. */
const notOffline = async (url: string): Promise<boolean> => offlineRefusal(url) === undefined;

// Redirects walked by hand, one request per hop. Two callers need that: a
// crawler's policy must run before each request, redirect hops included
// (authorization failures are returned, not thrown into the network retry
// loop); and a request carrying a credential must not hand it to another
// origin — what the runtime's own redirect handling does with Authorization
// has changed between releases of it.
async function authorizedGet(
  url: string,
  init: RequestInit,
  authorize: (url: string) => Promise<boolean>,
): Promise<{ response: Response } | { failure: HttpResult }> {
  let target = url;
  const fail = (error: string, redirectFailed?: boolean): { failure: HttpResult } => ({
    failure: { ok: false, status: 0, body: "", contentType: "", url: target, error, ...(redirectFailed ? { redirectFailed } : {}) },
  });
  const headers = { ...(init.headers as Record<string, string>) };
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  for (let redirects = 0; ; redirects++) {
    try {
      if (!(await authorize(target))) return fail(offlineRefusal(target) ?? `URL not authorized: ${target}`);
    } catch (e) {
      return fail(`URL authorization failed for ${target}: ${(e as Error).message}`);
    }
    const response = await fetch(target, { ...init, method, body, headers: { ...headers }, redirect: "manual" });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUS.has(response.status) || !location) return { response };
    await response.body?.cancel().catch(() => {});
    if (redirects >= 20) return fail("Too many redirects (maximum 20)", true);
    try {
      const next = new URL(location, target);
      if (!/^https?:$/.test(next.protocol)) return fail(`Unsupported redirect protocol: ${next.protocol}`, true);
      if (next.origin !== new URL(target).origin) for (const h of CREDENTIAL_HEADERS) delete headers[h];
      // As fetch does: a 303, or a 301/302 answering a POST, is followed with a GET and no body.
      if (response.status === 303 ? method !== "HEAD" && method !== "GET" : (response.status === 301 || response.status === 302) && method === "POST") {
        method = "GET";
        body = undefined;
        delete headers["content-type"];
      }
      target = next.href;
    } catch {
      return fail(`Invalid redirect URL from ${target}`, true);
    }
  }
}

// Minimal HTTP GET on Node's built-in fetch (Node ≥18) — no dependencies.
// Times out, sends a UA, caps the body, never throws (errors come back as
// { ok:false }), and retries ONCE on a transient status or network error.
export async function httpGet(
  url: string,
  opts: {
    /** Network budget per attempt, in ms. Default `<PREFIX>_TIMEOUT_MS` (20 s); a timed-out attempt is not retried. */
    timeoutMs?: number;
    accept?: string;
    acceptLanguage?: string;
    maxBytes?: number;
    /** Optional larger cap for a response identified as a document by MIME.
     *  An explicit maxBytes always wins. */
    maxDocumentBytes?: number;
    userAgent?: string;
    binary?: boolean;
    /** Approve the initial URL and every redirect before network access. */
    authorizeUrl?: (url: string) => Promise<boolean>;
    /** Extra request headers, lower-cased. The escape hatch for conditional GET
     *  (`if-none-match`, `if-modified-since`) and for an API that wants auth. */
    headers?: Record<string, string>;
    /** Extra attempts on a transient failure, overriding `<PREFIX>_MAX_ATTEMPTS`.
     *  Per-call because the right number is per-endpoint: a probe wants 0, a
     *  paper download off a flaky mirror wants 2. */
    retries?: number;
    /** Told, BEFORE the wait, that a transient answer (429, 502–504) will be
     *  retried after `waitMs` — so a caller queueing other requests for that
     *  host (crawlSite) holds them for the same window instead of sending them
     *  into it while this one sleeps. */
    onBackOff?: (url: string, waitMs: number) => void;
    /** Abandons the request: an attempt in flight is aborted and none starts
     *  after. Reported as `error: "cancelled"`, never retried — the caller
     *  that cancelled is not waiting for a second try. */
    signal?: AbortSignal;
  } = {},
): Promise<HttpResult> {
  const offline = offlineRefusal(url);
  if (offline) return { ok: false, status: 0, body: "", contentType: "", url, error: offline };
  const attempts = attemptsFor(opts.retries);
  let last: HttpResult = { ok: false, status: 0, body: "", contentType: "", url };
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();
  const cancelled = (): HttpResult => ({ ok: false, status: 0, body: "", contentType: "", url, error: "cancelled" });
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) return cancelled();
    const ctrl = new AbortController();
    // Linked by hand: AbortSignal.any is Node 20, and the bundle runs on 18.
    const onCancel = () => ctrl.abort();
    opts.signal?.addEventListener("abort", onCancel, { once: true });
    let t: ReturnType<typeof setTimeout> | undefined;
    let remainingMs = timeoutMs;
    let startedAt = 0;
    // Recorded rather than inferred from the rejection: an abort surfaces as
    // "This operation was aborted" (or a body-stream error), which names
    // neither a timeout nor how long was waited.
    let timedOut = false;
    const expire = () => {
      timedOut = true;
      ctrl.abort();
    };
    const pauseTimeout = () => {
      if (t === undefined) return;
      clearTimeout(t);
      t = undefined;
      remainingMs -= performance.now() - startedAt;
    };
    const resumeTimeout = () => {
      startedAt = performance.now();
      if (remainingMs <= 0) expire();
      else t = setTimeout(expire, remainingMs);
    };
    try {
      const headers: Record<string, string> = { "user-agent": opts.userAgent ?? uaFor(url), accept: opts.accept ?? "*/*" };
      if (opts.acceptLanguage) headers["accept-language"] = opts.acceptLanguage;
      for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
      const init: RequestInit = {
        signal: ctrl.signal,
        redirect: "follow",
        headers,
      };
      // Crawl-delay and robots checks are policy waits, not network time.
      // Keep one cumulative network budget across redirects, paused while each
      // destination is authorized and resumed for its fetch and response body.
      if (!opts.authorizeUrl) resumeTimeout();
      const requested = opts.authorizeUrl
        ? await authorizedGet(url, init, async (target) => {
            if (offlineRefusal(target)) return false;
            pauseTimeout();
            const allowed = await opts.authorizeUrl!(target);
            if (allowed) resumeTimeout();
            return allowed;
          })
        : carriesCredential(headers) || cacheMode().offline
          ? await authorizedGet(url, init, notOffline)
          : { response: await fetch(url, init) };
      if ("failure" in requested) return requested.failure;
      const res = requested.response;
      const challengedBy = challengeHeader(res.headers);
      const meta = {
        contentType: res.headers.get("content-type") ?? "",
        url: res.url || url,
        etag: res.headers.get("etag") ?? undefined,
        lastModified: res.headers.get("last-modified") ?? undefined,
        rateLimited: detectRateLimited(res.status, res.headers),
        retryAfterMs: parseRetryAfter(res.headers, Number.POSITIVE_INFINITY),
        ...(challengedBy ? { challengedBy } : {}),
      };
      const mime = mimeOf(meta.contentType);
      const filename = dispositionFilename(res.headers.get("content-disposition"));
      // A document by what the headers say: its type, or the name it is served
      // under. An ambiguous type may be one too, so it is read under the same
      // cap — a 10 MB PDF behind `application/octet-stream` must not be cut at
      // the text cap and then refused as incomplete.
      const namedDocument = isBinaryDocument(meta.contentType) || namesDocument(filename);
      const ambiguous = AMBIGUOUS_TYPES.has(mime);
      const declared = Number(res.headers.get("content-length"));
      const documentCap = namedDocument || ambiguous ? opts.maxDocumentBytes : undefined;
      // Declared past the document cap, an ambiguous body cannot be a whole
      // document, and a prefix of one is only ever read as text: the text cap
      // is all of it worth downloading, not the 16 MB the document cap allows.
      const pastDocumentCap = !namedDocument && documentCap !== undefined && declared > documentCap;
      const max = opts.maxBytes ?? (pastDocumentCap ? Math.min(documentCap, DEFAULT_MAX_RESPONSE_BYTES) : documentCap) ?? DEFAULT_MAX_RESPONSE_BYTES;

      // Refuse a body the server has already declared too big, before a single
      // byte of it is read, when its prefix is useless: a document, media that
      // is never text (fetchAndExtract discards it whatever arrives), or the
      // answer to a Range request (declared that large, the range was ignored
      // and the prefix is not the part asked for). Not retried: the size will
      // be the same next time. Any other text body reads its capped prefix
      // below, exactly as it does when the same bytes arrive chunked — whether
      // a long article is readable must not depend on a Content-Length.
      const prefixUseless =
        opts.binary || namedDocument || NON_TEXT_TYPE_RE.test(mime) || Object.keys(opts.headers ?? {}).some((k) => k.toLowerCase() === "range");
      if (Number.isFinite(declared) && declared > max && prefixUseless) {
        ctrl.abort();
        return { ok: false, status: res.status, body: "", bytesRead: 0, truncated: true, ...meta, error: `response too large: ${declared} bytes > ${max} cap` };
      }

      // A transient answer that will be retried: nobody reads its body (a 503
      // page, a rate limiter's HTML), which used to be downloaded in full — up
      // to the document cap — only to be dropped during the back-off. The last
      // attempt's body is still read below: that one is the answer.
      // A human check answers the same however often it is asked: not retried.
      const wait = RETRY_STATUS.has(res.status) && attempt < attempts - 1 && !challengedBy ? retryDelayMs(meta.retryAfterMs) : undefined;
      if (wait !== undefined) {
        await res.body?.cancel();
        last = { ok: false, status: res.status, body: "", bytesRead: 0, truncated: false, ...meta };
        if (wait > 0) opts.onBackOff?.(meta.url, wait);
        // A cancel during the wait ends it, and the loop's first check answers it.
        await sleepUnlessAborted(wait, opts.signal);
        continue;
      }

      // 304 carries no body by definition — reading it is not an error, and the
      // caller (the cache) wants the status, not an empty-body complaint.
      let { bytes, bytesRead, truncated } = res.status === 304 ? { bytes: Buffer.alloc(0), bytesRead: 0, truncated: false } : await readMeasuredBody(res, max);
      countFetch(bytes.length, false);
      // Behind an ambiguous type, the bytes say whether this is a document.
      const sniffed = ambiguous ? sniffDocument(bytes) : undefined;
      if (ambiguous && !namedDocument && !sniffed && opts.maxBytes === undefined && bytes.length > DEFAULT_MAX_RESPONSE_BYTES) {
        // Read under the document cap in case it was one. It is not, so it
        // keeps the text cap it always had.
        bytes = bytes.subarray(0, DEFAULT_MAX_RESPONSE_BYTES);
        bytesRead = bytes.length;
        truncated = true;
      }
      // The raw bytes are kept when the caller asked for them, and ALSO when
      // the body is a PDF or an office document that the URL did not announce:
      // they are already in memory, and handing them over is what spares
      // fetchAndExtract a second full download of the same file.
      //
      // Only complete documents are handed over implicitly. fetchAndExtract
      // allows 16 MB after MIME detection; a caller's explicit cap still wins,
      // and a prefix cut at that cap must never masquerade as a complete file.
      const keepBytes = opts.binary || ((namedDocument || sniffed !== undefined) && !truncated);
      // A binary document's bytes are its payload. Decoding them as text built
      // a mostly-U+FFFD copy as large as the file that nothing ever read; a
      // document that IS text (CSV) is still decoded.
      const binaryBody = opts.binary || sniffed !== undefined || (isBinaryDocument(meta.contentType) && !mime.startsWith("text/"));
      const result: HttpResult = {
        ok: res.ok,
        status: res.status,
        // Decoded per the response's own encoding, not assumed UTF-8. A
        // Windows-1252 page used to come back with every accented character
        // replaced by U+FFFD, and nothing anywhere noticed.
        body: binaryBody ? "" : decodeBody(bytes, meta.contentType),
        bytes: keepBytes ? bytes : undefined,
        bytesRead,
        truncated,
        ...meta,
        ...(filename ? { filename } : {}),
      };
      return result;
    } catch (e) {
      if (!timedOut && opts.signal?.aborted) return cancelled();
      const error = timedOut ? `timed out after ${timeoutMs} ms` : networkFailure(e);
      // The follow path's loop, in undici's words; authorizedGet says its own.
      last = {
        ok: false,
        status: 0,
        body: "",
        contentType: "",
        url,
        error,
        ...(!timedOut && /redirect count exceeded/i.test(error) ? { redirectFailed: true } : {}),
      };
      // A timeout has spent the whole budget the caller granted, and a host
      // silent for that long rarely answers a second time: retrying it made the
      // real worst case attempts × timeout, twice what the caller asked for.
      if (timedOut || isPermanentFailure(e)) break;
      if (attempt < attempts - 1) await sleepUnlessAborted(defaultRetryMs(), opts.signal);
    } finally {
      clearTimeout(t);
      opts.signal?.removeEventListener("abort", onCancel);
    }
  }
  return last;
}

// JSON request helper for the keyless search APIs. Returns parsed JSON or an
// error; never throws; retries once on a transient status / network error.
// `opts.headers` adds/overrides request headers (lower-cased) — the escape hatch
// for an endpoint that needs one this signature doesn't model, e.g. the optional
// `Authorization: Bearer` a Firecrawl Cloud base would want.
export async function httpJson(
  method: string,
  url: string,
  body?: unknown,
  opts: {
    timeoutMs?: number;
    accept?: string;
    acceptLanguage?: string;
    userAgent?: string;
    headers?: Record<string, string>;
    retries?: number;
    /** Response cap in bytes; over it the transfer is cancelled and the call fails. Default 4 MB. */
    maxBytes?: number;
    /**
     * Abandons the request, and any retry after it, as httpGet's does: the
     * answer is `error: "cancelled"`. How an MCP cancel reaches Ollama, Qdrant
     * and the Wayback API.
     */
    signal?: AbortSignal;
  } = {},
): Promise<{
  ok: boolean;
  status: number;
  data: any;
  error?: string;
  bytesRead?: number;
  truncated?: boolean;
  /** Set when the call ended on `timeoutMs` — this caller's own deadline, not the server's failure. */
  timedOut?: boolean;
}> {
  const offline = offlineRefusal(url);
  if (offline) return { ok: false, status: 0, data: undefined, error: offline };
  const attempts = attemptsFor(opts.retries);
  let last: { ok: boolean; status: number; data: any; error?: string; timedOut?: boolean } = { ok: false, status: 0, data: undefined };
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();
  const cancelled = { ok: false, status: 0, data: undefined, error: "cancelled" };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) return cancelled;
    const ctrl = new AbortController();
    const onCancel = () => ctrl.abort();
    opts.signal?.addEventListener("abort", onCancel, { once: true });
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: opts.accept ?? "application/json",
        "user-agent": opts.userAgent ?? uaFor(url),
      };
      if (opts.acceptLanguage) headers["accept-language"] = opts.acceptLanguage;
      for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
      const init: RequestInit = { method, signal: ctrl.signal, headers, body: body === undefined ? undefined : JSON.stringify(body) };
      // A credential (a Firecrawl key, a caller's bearer token) stays on its origin: see authorizedGet.
      const requested = carriesCredential(headers) || cacheMode().offline ? await authorizedGet(url, init, notOffline) : { response: await fetch(url, init) };
      if ("failure" in requested) {
        last = { ok: false, status: 0, data: undefined, error: requested.failure.error };
        break;
      }
      const res = requested.response;
      // A transient answer that will be retried is not read, as in httpGet.
      const wait = RETRY_STATUS.has(res.status) && attempt < attempts - 1 ? retryDelayMs(parseRetryAfter(res.headers, Number.POSITIVE_INFINITY)) : undefined;
      if (wait !== undefined) {
        await res.body?.cancel();
        last = { ok: false, status: res.status, data: undefined };
        await sleepUnlessAborted(wait, opts.signal);
        continue;
      }
      // Streamed under the same cap as httpGet, and cancelled at it. `res.text()`
      // buffered whatever the endpoint sent — Firecrawl, Qdrant, Ollama and the
      // Wayback API all come through here, and a runaway answer from any of
      // them was the one unbounded read left in this module.
      const max = opts.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
      // One byte past the cap, so a body of exactly `max` is answered rather
      // than refused: reading only `max` cannot tell "exactly the cap" from
      // "cut off at the cap", and refusing the former would be a cap of max-1.
      const { bytes, bytesRead, truncated } = await readMeasuredBody(res, max);
      countFetch(bytes.length, false);
      if (truncated) {
        ctrl.abort();
        return { ok: false, status: res.status, data: undefined, bytesRead, truncated, error: `response too large: over the ${max}-byte cap` };
      }
      const text = bytes.toString("utf8");
      let data: any;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = text;
      }
      return { ok: res.ok, status: res.status, data, bytesRead, truncated };
    } catch (e) {
      if (!timedOut && opts.signal?.aborted) return cancelled;
      last = timedOut
        ? { ok: false, status: 0, data: undefined, error: `timed out after ${timeoutMs} ms`, timedOut: true }
        : { ok: false, status: 0, data: undefined, error: networkFailure(e) };
      if (timedOut || isPermanentFailure(e)) break;
      if (attempt < attempts - 1) await sleepUnlessAborted(defaultRetryMs(), opts.signal);
    } finally {
      clearTimeout(t);
      opts.signal?.removeEventListener("abort", onCancel);
    }
  }
  return opts.signal?.aborted ? cancelled : last;
}

// The decoder lives with the shared markup primitives; this is its public name.
export { decodeEntities };

// Formatting a title or snippet can carry — Crossref's <i>/<sub>/<scp>, a
// search backend's highlight <span>s and <a>s — and the MathML/JATS namespaces
// scholarly metadata nests inside it.
const INLINE_FORMAT: ReadonlySet<string> = new Set([...INLINE_TAGS, "br", "scp"]);
const INLINE_FORMAT_TAG = /<(\/?)([a-zA-Z][\w.-]*(?::[\w.-]+)?)(?=[\s/>])([^<>]*)>/g;

// Clean a backend-provided inline field (a title or one-line snippet) that may
// carry escaped or literal markup: decode entities FIRST (so escaped tags like
// `&lt;i&gt;` become real tags), THEN strip the tags, then collapse whitespace.
// Decode-then-strip handles both `R&amp;D` → `R&D` and `&lt;i&gt;P53&lt;/i&gt;`
// → `P53` (and literal `<i>P53</i>` → `P53`).
//
// Only formatting markup goes, and only where it IS markup: a tag with
// attributes, a <br>, a namespaced MathML/JATS tag, or one whose partner is
// in the same string. Everything else in angle brackets is text — `Vec<u8>`,
// `Promise<void>`, and MDN's own titles ("<a>: The Anchor element") all lost
// their subject when every `<…>` was stripped.
export function cleanInline(s: string): string {
  const text = decodeEntities(String(s));
  const opened = new Set<string>();
  const closed = new Set<string>();
  for (const m of text.matchAll(INLINE_FORMAT_TAG)) (m[1] ? closed : opened).add(m[2]!.toLowerCase());
  return text
    .replace(INLINE_FORMAT_TAG, (tag, slash: string, rawName: string, attrs: string) => {
      const name = rawName.toLowerCase();
      if (name.startsWith("mml:") || name.startsWith("jats:")) return "";
      if (!INLINE_FORMAT.has(name)) return tag;
      if (name === "br") return " ";
      const markup = attrs.trim().replace(/\/$/, "") !== "" || name === "wbr" || (slash ? opened : closed).has(name);
      return markup ? "" : tag;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Extract readable text from an HTML page. Zero-dep and intentionally simple:
// drop script/style/head/nav/footer, turn block tags into newlines, keep
// heading structure as markdown markers, decode common entities, collapse
// whitespace. Good enough to ground a report in a page's prose without a DOM.

// A placeholder line that carries a <pre> block past the whitespace cleanup:
// NUL, the block's index, NUL. No page text can forge one, because htmlToText
// first turns the page's own NULs into U+FFFD, as a browser does.
const NUL = "\u0000";
const PRE_SLOT = (i: number) => `\n${NUL}${i}${NUL}\n`;
// A slot once the newlines around it are gone. NUL appears nowhere else: the
// page's own are replaced before anything is set aside.
const PRE_SLOT_INLINE = new RegExp(`${NUL}\\d+${NUL}`, "g");
function preSlotIndex(line: string): number | undefined {
  if (line.length < 3 || line[0] !== NUL || line[line.length - 1] !== NUL) return undefined;
  const i = Number(line.slice(1, -1));
  return Number.isInteger(i) ? i : undefined;
}
// The same placeholder folded INTO a line: a <pre> inside a heading, which
// flattenHeadings keeps to its one `## text` line. Restored there, on that
// line, rather than inside flattenHeadings — the block's text is already
// decoded, and the entity and tag passes after it would decode it again.
function restoreInlinePre(line: string, blocks: readonly string[]): string {
  // Split on NUL: the odd pieces are block indices, the even ones the line.
  const parts = line.split(NUL);
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const code = (blocks[Number(parts[i])] ?? "").replace(/\s+/g, " ").trim();
    out += ` ${code} ${parts[i + 1] ?? ""}`;
  }
  return out.replace(/ {2,}/g, " ").trim();
}

/**
 * Every `<pre>…</pre>` replaced by a placeholder line, its text kept aside
 * verbatim: indentation and blank lines are the meaning of a Python, YAML or
 * TOML sample, and the line cleanup would destroy both. Inner tags are syntax
 * highlighting (Prism, Pygments, GitHub's pl-* spans) and go without a trace.
 */
function setAsidePre(html: string, blocks: string[]): string {
  const open = new RegExp(`<pre(?=[\\s/>])${TAG_REST}`, "gi");
  const close = closeTagRe("pre");
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(html))) {
    close.lastIndex = open.lastIndex;
    const c = close.exec(html);
    if (!c) break; // no </pre> anywhere after: the tag pass handles the rest
    const inner = html.slice(open.lastIndex, c.index);
    const text = decodeEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(LOOSE_TAG_RE, ""))
      .replace(/\r\n?/g, "\n")
      .replace(/^\n/, "") // the newline right after <pre> is not content, per the spec
      .trimEnd();
    blocks.push(text);
    out += html.slice(last, m.index) + PRE_SLOT(blocks.length - 1);
    last = open.lastIndex = c.index + c[0].length;
  }
  return last === 0 ? html : out + html.slice(last);
}

// A heading ends at its own close or at the next heading tag of ANY level —
// where a browser ends it too — so a stray </h3> after <h2> cannot drag the
// article into the heading line.
const HEADING_OPEN = new RegExp(`<h([1-6])(?=[\\s/>])${TAG_REST}`, "gi");
const HEADING_BOUNDARY = /<\/h[1-6]\s*>|<h[1-6](?=[\s/>])/gi;
// A permalink anchor whose whole text is a glyph (Sphinx's ¶ or #, or GitHub's
// icon-only anchor once its SVG is gone). Not part of the title.
const PERMALINK = /<a\b[^<>]*>\s*(?:(?:¶|#|§|🔗|&para;|&#182;|&#x[bB]6;|&sect;)\s*)?<\/a\s*>/gi;

/**
 * Each closed heading as ONE line, `## text`.
 *
 * Emitting the marker at the opening tag and letting the text follow put the
 * marker on a line of its own whenever a template pretty-printed the heading,
 * and `nearestHeading` — which needs `## text` — then lost the section title of
 * every excerpt below it. An unclosed heading is left to the tag pass.
 */
function flattenHeadings(html: string): string {
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  HEADING_OPEN.lastIndex = 0;
  while ((m = HEADING_OPEN.exec(html))) {
    HEADING_BOUNDARY.lastIndex = HEADING_OPEN.lastIndex;
    const b = HEADING_BOUNDARY.exec(html);
    if (!b) break; // no heading tag of any kind after this one
    if (b[0][1] !== "/") continue; // the next heading opens first: unclosed
    const text = html
      .slice(HEADING_OPEN.lastIndex, b.index)
      .replace(PERMALINK, "")
      .replace(TAG_RE, (tag) => (INLINE_TAGS.has(tagName(tag)) ? "" : " "))
      .replace(/\s+/g, " ")
      .trim();
    out += html.slice(last, m.index) + (text ? `\n${"#".repeat(Number(m[1]))} ${text}\n` : "\n");
    last = HEADING_OPEN.lastIndex = b.index + b[0].length;
  }
  return last === 0 ? html : out + html.slice(last);
}

export function htmlToText(html: string, opts: { fullPage?: boolean } = {}): string {
  // Whole-page callers need navigation and footer text even without a main region.
  const hidden = opts.fullPage ? HIDDEN_ELEMENTS : [...HIDDEN_ELEMENTS, ...CHROME_ELEMENTS];
  let s = dropElements(html.includes(NUL) ? html.split(NUL).join("\uFFFD") : html, hidden, RAW_TEXT_ELEMENTS);
  // The same chrome marked up as ARIA landmarks: a breadcrumb, a wiki's table
  // of contents, a docs theme's prev/next bar.
  if (!opts.fullPage) s = dropInlineControls(dropLanguageSelectors(dropLandmarks(s, CHROME_ROLES)));
  const pre: string[] = [];
  // A newline in the source is whitespace, as a browser renders it: only block
  // tags break a line. Kept, a paragraph hard-wrapped in its HTML (the Rust
  // book's) came out in fragments, and every line-based reader after this —
  // snippets, excerpts, the consent filter — saw half-sentences. The <pre>
  // blocks are already set aside, and their slots get their own lines back.
  s = setAsidePre(s, pre)
    .replace(/[\r\n]+/g, " ")
    .replace(PRE_SLOT_INLINE, (slot) => `\n${slot}\n`);
  s = flattenHeadings(s);
  let prevAEnd = -1; // where the last `</a>` ended
  s = s.replace(TAG_RE, (tag: string, at: number) => {
    const closing = tag[1] === "/";
    const name = tagName(tag);
    // `</a><a>` with no whitespace between (tag lists, breadcrumbs): links
    // practically never split a word, so they keep a space. Other inline
    // pairs stay joined: per-letter <span>s spell words.
    const adjacentLinks = name === "a" && !closing && at === prevAEnd;
    // A closing inline tag right after `</a>` (`</a></b><a>`) is still between the links.
    prevAEnd = closing && (name === "a" || (at === prevAEnd && INLINE_TAGS.has(name))) ? at + tag.length : -1;
    if (/^h[1-6]$/.test(name)) {
      return closing ? "\n" : "\n" + "#".repeat(Number(name[1])) + " ";
    }
    // Break on OPENING block tags too, not only closing ones. Unclosed `<li>` and
    // `<td>` are valid HTML and extremely common, and with closing tags alone a
    // whole list or table row collapses onto one line — which then reads as a
    // single sentence to anything scoring lines against a question. Headings
    // return above so their markdown markers are never doubled.
    if (BLOCK_TAGS.has(name) || name === "br" || name === "hr") return "\n";
    // Inline elements add no whitespace, even back to back: a page that wraps
    // every letter in a <span> for an animation spells words with them, and
    // the spaces between words are in its text. Guessing a space at `</a><a>`
    // for a tag list read such a page as "T h i s d o m a i n".
    if (INLINE_TAGS.has(name)) return adjacentLinks ? " " : "";
    return " ";
  });
  // Malformed attributes must not leave tag markup in the extracted prose.
  s = s.replace(LOOSE_TAG_RE, " ");
  s = decodeEntities(s);
  s = s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
  return s
    .split("\n")
    .map((l) => {
      const t = l.trim();
      const slot = preSlotIndex(t);
      if (slot !== undefined) return pre[slot] ?? t;
      return t.includes(NUL) ? restoreInlinePre(t, pre) : t;
    })
    .filter((l) => l.length > 0)
    .join("\n");
}

// Best-effort page title from an HTML document: its `<title>`.
export function htmlTitle(html: string): string | undefined {
  return firstElementText(dropElements(html, METADATA_HIDDEN), "title");
}

/**
 * What to call a fetched page, from a copy with METADATA_HIDDEN out: its
 * `<title>`, else what it tells social cards (`og:title`), else its first
 * `<h1>`. A title-less page — an SPA shell, a generated doc — used to report
 * none, although it names itself plainly.
 */
function pageTitleIn(clean: string): string | undefined {
  return firstElementText(clean, "title") ?? metaContent(clean, ["og:title", "twitter:title"]) ?? firstElementText(clean, "h1");
}

// The URL a page declares for ITSELF — `<link rel="canonical">`, else the
// OpenGraph `og:url`. Only meaningful when the URL we fetched is not itself
// citable (an API endpoint, a redirector): the page names its own address, so
// we don't have to guess one. Extraction strips <head>, hence reading it here.
//
// Read up to the end of <head>, wherever that is, with scripts, styles and
// comments out of the way. A fixed window missed the canonical of every page
// that inlines a large critical stylesheet first, as Next and Gatsby do.
export function htmlCanonicalUrl(html: string): string | undefined {
  return canonicalHref(dropElements(html, ["script", "style", "template"]));
}

// A declared canonical made absolute against the address the page came from.
// A relative one ("/blog/post-slug") is legal and common, and was reported as
// written — which no citation check accepts. Anything that does not resolve
// to http(s) is not an address to cite.
function absoluteCanonical(href: string | undefined, base: string): string | undefined {
  if (!href) return undefined;
  try {
    const u = new URL(href, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

// Readability-lite: isolate the main content region of an HTML page so the
// blunt htmlToText strip isn't diluted by nav/sidebar/footer boilerplate.
// Dependency-free and CONSERVATIVE — when it can't confidently find a main
// region (or that region looks too small versus the whole page) it returns the
// input unchanged, so we never extract LESS than the previous behaviour. The
// strongest matching tier wins: <main> or role="main", then <article>, then
// common content containers.

// Length of the text a reader would see: tags out, whitespace collapsed.
const visibleLength = (h: string) => collapsedLength(h, 0, h.length, true);

// The ARIA landmark for the main region. Sphinx/Read the Docs, MediaWiki,
// Discourse and many CMS themes mark it this way instead of with <main>.
const ROLE_MAIN = /\srole\s*=\s*["']?main(?=["'\s/>])/i;
// The element names that carry it on this page, so each can be balanced by name.
// Case-blind, as ROLE_MAIN and dropLandmarks already are: attribute names are
// in HTML, so `<DIV ROLE="main">` found no tag to balance and the page fell
// through to a weaker tier, sidebar and all.
const ROLE_MAIN_ANY = new RegExp(ROLE_MAIN.source, "gi");

// Words in an id or class that mark a content container, and words that mark
// the chrome around one. `entry-content` and `main-outlet` are content;
// `main-nav` and `sidebar-content` are not, though a bare `\bmain\b` or
// `\bcontent\b` test matched both.
const CONTENT_WORDS = new Set(["content", "article", "post", "entry", "story", "main", "prose"]);
const CHROME_WORDS = new Set([
  "nav",
  "navbar",
  "navigation",
  "menu",
  "header",
  "footer",
  "sidebar",
  "breadcrumb",
  "breadcrumbs",
  "banner",
  "cookie",
  "consent",
  "comment",
  "comments",
  // The plurals only: they name the block that holds them. One "post reply" is a post of a thread.
  "replies",
  "responses",
  "related",
  "share",
  "social",
  "toolbar",
  "widget",
  "meta",
  "ad",
  "ads",
  "promo",
]);

function isContentContainer(open: string): boolean {
  const attrs = htmlAttributes(open);
  for (const token of `${attrs.get("id") ?? ""} ${attrs.get("class") ?? ""}`.toLowerCase().split(/\s+/)) {
    if (token === "markdown-body") return true;
    const words = token.split(/\W+/);
    if (words.some((w) => CONTENT_WORDS.has(w)) && !words.some((w) => CHROME_WORDS.has(w))) return true;
  }
  return false;
}

// What makes two candidates the same KIND of block: tag name and first class,
// digits ignored so WordPress's `post-123` and `post-456` agree.
function blockKind(open: string): string {
  const tag = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(open)?.[1]?.toLowerCase() ?? "";
  const firstClass = (htmlAttributes(open).get("class") ?? "").trim().split(/\s+/)[0]!;
  return `${tag} ${firstClass.replace(/\d+/g, "0")}`;
}

// What a span of the page says, split by role: all of its visible text, the
// part of it inside links, and the prose — text inside a <p> and outside a link.
interface TextStats {
  len: number;
  link: number;
  prose: number;
}

// Elements whose opening implicitly closes an open <p>, as the HTML parser
// does: a paragraph never runs on into the block after it.
const CLOSES_P = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "dl",
  "fieldset",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "pre",
  "section",
  "table",
  "ul",
]);

/**
 * The TextStats of any tag-bounded span of `html`, each in O(log n) after one
 * linear pass: running totals are recorded at every tag, and a span's figures
 * are the difference between the totals at its two ends. Measuring every
 * ancestor of a heading separately would be quadratic on deep nesting.
 */
function textProfile(html: string): (from: number, to: number) => TextStats {
  const at: number[] = [];
  const len: number[] = [];
  const link: number[] = [];
  const prose: number[] = [];
  let inA = false;
  let inP = false;
  let total = 0;
  let linked = 0;
  let para = 0;
  let last = 0;
  for (const m of html.matchAll(LOOSE_TAG_RE)) {
    const n = collapsedLength(html, last, m.index);
    total += n;
    if (inA) linked += n;
    else if (inP) para += n;
    at.push(m.index);
    len.push(total);
    link.push(linked);
    prose.push(para);
    last = m.index + m[0].length;
    const name = tagName(m[0]);
    const closing = m[0][1] === "/";
    if (name === "a") inA = !closing;
    else if (name === "p") inP = !closing;
    else if (!closing && CLOSES_P.has(name)) inP = false;
  }
  // The totals just before the last tag at or before `pos`.
  const index = (pos: number) => {
    let lo = 0;
    let hi = at.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (at[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return (from, to) => {
    if (!at.length) return { len: 0, link: 0, prose: 0 };
    const i = index(from);
    const j = index(to);
    return { len: len[j]! - len[i]!, link: link[j]! - link[i]!, prose: prose[j]! - prose[i]! };
  };
}

// A block that is mostly link text is a list of links — a menu, a row of
// related-article cards — whatever its markup calls it.
const isLinkList = (s: TextStats) => s.len > 0 && s.link > s.len * 0.5;

// The least prose a block needs to count as an article body: a real paragraph,
// not a tagline or a card's one-line excerpt.
const MIN_PROSE = 200;

/**
 * The block of prose the page's headline introduces, with the given link lists
 * (disjoint, in page order) cut out, or undefined when none holds `minProse`
 * characters of prose.
 *
 * The headline is the first <h1> not inside one of the lists. Its ancestors are
 * walked from the innermost out: the first that holds a real body of prose and
 * is not itself a list of links is the article; a wider one replaces it only
 * when it brings substantially more prose (the body sits beside the headline's
 * own wrapper, not inside it). Prose here is text in <p>s and outside links,
 * which a row of cards — a heading, a time, a link — hardly has.
 */
function headlineProse(
  clean: string,
  stats: (from: number, to: number) => TextStats,
  lists: readonly Region[],
  minProse: number,
): { html: string; region: Region } | undefined {
  const firstAtOrAfter = (pos: number) => {
    let lo = 0;
    let hi = lists.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lists[mid]!.from < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const inList = (pos: number) => {
    const k = firstAtOrAfter(pos + 1) - 1;
    return k >= 0 && pos < lists[k]!.to;
  };
  const h1 = [...clean.matchAll(/<h1(?=[\s/>])/gi)].map((m) => m.index).find((pos) => !inList(pos));
  if (h1 === undefined) return undefined;
  const ancestors = ["div", "section", "article", "main"]
    .flatMap((tag) => balancedRegions(clean, tag, () => true))
    .filter((r) => r.start <= h1 && h1 < r.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  // The share of the lists inside an ancestor is a range of them, summed from
  // running totals.
  const cum: TextStats[] = [{ len: 0, link: 0, prose: 0 }];
  for (const r of lists) {
    const s = stats(r.from, r.to);
    const p = cum[cum.length - 1]!;
    cum.push({ len: p.len + s.len, link: p.link + s.link, prose: p.prose + s.prose });
  }
  const measure = (r: Region) => {
    const i = firstAtOrAfter(r.start);
    const j = Math.max(i, firstAtOrAfter(r.end));
    const s = stats(r.start, r.end);
    const cut = { len: cum[j]!.len - cum[i]!.len, link: cum[j]!.link - cum[i]!.link, prose: cum[j]!.prose - cum[i]!.prose };
    return { region: r, i, j, cut: cut.len, len: s.len - cut.len, link: s.link - cut.link, prose: s.prose - cut.prose };
  };
  let best: ReturnType<typeof measure> | undefined;
  for (const r of ancestors) {
    const m = measure(r);
    // Prose must also say more than the lists it would cut: a category page's
    // two-line blurb above its cards is an introduction, not the content.
    if (m.prose < minProse || m.prose < m.cut || isLinkList(m)) continue;
    if (!best || m.prose >= best.prose * 1.3) best = m;
  }
  if (!best) return undefined;
  const { region, i, j } = best;
  let out = "";
  let last = region.start;
  for (const r of lists.slice(i, j)) {
    out += `${clean.slice(last, r.from)} `;
    last = r.to;
  }
  return { html: out + clean.slice(last, region.end), region };
}

// The blocks whose prose is not the page's own: asides, forms, and what readers
// or the site wrote around the text. A page is not judged by its comments.
const SIDE_TAGS = ["aside", "nav", "header", "footer", "form", "dialog"];
const SIDE_WORDS = /comment|repl(?:y|ies)|respon[ds]|discuss|review|related|sidebar|footer|cookie|consent|banner|promo|newsletter/i;

/**
 * Whether the page says much more outside `kept` than inside it: the candidate
 * was a part with a telling name, not the content. A specification anchors its
 * sections by their titles, so that `<div id="content">` is the section ABOUT
 * content, one page out of two hundred; a report has one `<article>` that is a
 * boxed quotation. Counted in prose, side blocks aside (see SIDE_TAGS).
 */
function leavesMostOut(clean: string, kept: readonly Region[], stats: (from: number, to: number) => TextStats, factor: number): boolean {
  let own = 0;
  let outside = stats(0, clean.length).prose;
  for (const r of kept) {
    const s = stats(r.start, r.end);
    own += s.len - s.link;
    outside -= s.prose;
  }
  const limit = Math.max(MIN_PROSE, own * factor);
  // Most pages stop here, on two figures already at hand.
  if (outside <= limit) return false;
  const named = (open: string) => {
    const attrs = htmlAttributes(open);
    return SIDE_WORDS.test(`${attrs.get("id") ?? ""} ${attrs.get("class") ?? ""}`);
  };
  const side = [
    ...SIDE_TAGS.flatMap((tag) => balancedRegions(clean, tag, () => true)),
    ...["div", "section", "ol", "ul"].flatMap((tag) => balancedRegions(clean, tag, named)),
  ].sort((a, b) => a.start - b.start);
  let reach = -1;
  let next = 0;
  for (const r of side) {
    if (r.start < reach) continue;
    // One that holds a kept region is the page's own wrapper, one inside it is
    // counted already. Both lists are in page order: they are walked together.
    while (next < kept.length && kept[next]!.end <= r.start) next++;
    if (next < kept.length && kept[next]!.start < r.end) continue;
    reach = r.end;
    outside -= stats(r.start, r.end).prose;
    if (outside <= limit) return false;
  }
  return true;
}

// A block that says something about the whole page: "this version is no longer
// maintained", above the article of a documentation page.
const NOTICE = /\srole\s*=\s*["']?(?:alert|note)(?=["'\s/>])|\sclass\s*=\s*["'][^"']*\b(?:alert|notice|admonition|callout)\b/i;

// A panel the page says is closed, and that one of its buttons opens.
const CLOSED = /\saria-hidden\s*=\s*["']?true(?=["'\s/>])/i;
const OPENS = /\s(?:aria-controls|data-(?:bs-)?target|popovertarget|commandfor)\s*=\s*["']?#?([\w:.-]+)/gi;

// The two blocks a text stands in alone: a <div> with no other block in it, and
// a <p>, which ends where a block starts or where the one it is in ends, for
// HTML lets its </p> out.
const TEXT_DIV = /<div(?=[\s>])[^<>]*>([^<]*(?:<(?!\/?(?:p|div|ul|ol|table|form|section)(?=[\s/>]))[^<]*)*)<\/div\s*>/gi;
const TEXT_P = new RegExp(`<p(?=[\\s>])[^<>]*>([^<]*(?:<(?!/?(?:p|li|dt|dd|td|th|${[...CLOSES_P].join("|")})(?=[\\s/>]))[^<]*)*)`, "gi");
// A text that ends as a sentence does; and how long a <p> is a paragraph
// without that, rather than the name of a tool.
const SENTENCE_END = /[.!?\u2026\u3002][)"'\u00BB\u201D\u2019]*$/;
const PARAGRAPH = 40;

/**
 * Where the content of `main` starts: at its `<article>`, when that one holds
 * the page's headline and most of its text. What stands before it is the bar of
 * tools — share, print, follow this page, choose a language — whose menus and
 * dialogs a stylesheet closes and a reader never sees. A notice is not, unless
 * it waits in a closed panel, nor a sentence or a paragraph that no button opens:
 * "Retracted: the results are withdrawn." And neither is a part with a heading of its own:
 * a repository's description and topics.
 */
function contentStart(clean: string, main: Region, stats: (from: number, to: number) => TextStats): number {
  const h1 = /<h1(?=[\s/>])/i.exec(clean.slice(main.start, main.end));
  if (!h1) return main.start;
  const at = main.start + h1.index;
  const article = balancedRegions(clean, "article", () => true)
    .filter((r) => r.from >= main.start && r.start <= at && at < r.end)
    .sort((a, b) => a.from - b.from)[0];
  if (!article || stats(article.start, article.end).len * 2 < stats(main.start, main.end).len) return main.start;
  const before = clean.slice(main.start, article.from);
  if (/<h[1-6](?=[\s/>])/i.test(before)) return main.start;
  const regions = (attribute: RegExp, isOne: (open: string) => boolean) =>
    [...elementsWith(before, attribute)].flatMap((tag) => balancedRegions(before, tag, isOne));
  const inside = (panels: Region[], at: number) => panels.some((r) => r.from <= at && at < r.end);
  const closed = regions(new RegExp(CLOSED, "gi"), (open) => CLOSED.test(open));
  const notice = [...before.matchAll(LOOSE_TAG_RE)].find((m) => NOTICE.test(m[0]) && !inside(closed, m.index));
  const ids = new Set([...clean.matchAll(OPENS)].map((m) => m[1]));
  const opened = ids.size ? regions(/\sid\s*=/gi, (open) => ids.has(htmlAttributes(open).get("id"))) : [];
  const said = (block: RegExp, enough: number) =>
    [...before.matchAll(block)].find((m) => {
      const { len, link } = stats(main.start + m.index, main.start + m.index + m[0].length);
      if (link * 2 >= len || inside(closed, m.index) || inside(opened, m.index)) return false;
      return len >= enough || SENTENCE_END.test(decodeEntities(m[1]!.replace(LOOSE_TAG_RE, "")).trim());
    });
  const kept = [notice, said(TEXT_DIV, Number.POSITIVE_INFINITY), said(TEXT_P, PARAGRAPH)];
  return Math.min(article.from, ...kept.flatMap((m) => (m ? [main.start + m.index] : [])));
}

/**
 * The main content region of `html`, or `html` itself when none is found with
 * confidence.
 *
 * Candidates are found and measured on the page WITHOUT its comments, scripts,
 * styles, templates and SVGs, and a region is returned from that cleaned page.
 * Inline scripts count as characters but are not text: a sidebar holding a chat
 * widget's JSON outscored the article, and a `__NEXT_DATA__` blob outside
 * `<main>` inflated the page until the size gate refused the real region.
 *
 * What the page says it does not show is out too, whichever way this returns
 * (see dropHidden): it is found here, on the whole page, because the button that
 * opens a panel is often outside the region that holds it.
 *
 * A candidate that is mostly link text — a row of related-article cards, which
 * news sites mark up as `<article>`s while the story itself sits in a plain
 * `<div>` — does not win on length alone: the prose under the page's `<h1>`
 * does, those lists cut out, when there is enough of it.
 */
export function extractMainHtml(html: string): string {
  return mainContent(html).html;
}

/**
 * extractMainHtml, with what that region held that the page does not show and
 * nothing on it opens: left out, and counted.
 */
export function mainContent(html: string): { html: string; hidden: HiddenText } {
  const rendered = dropElements(html, ["script", "style", "template", "svg"]);
  const { html: clean, leftOut } = dropHidden(rendered);
  // Only what the kept regions held: the rest of the page is left out whether it hides or not.
  const from = (html: string, ...regions: { start: number; end: number }[]) => {
    const held = leftOut.filter((x) => regions.some((r) => x.at >= r.start && x.at <= r.end));
    return { html, hidden: { parts: held.length, chars: held.reduce((n, x) => n + x.chars, 0) } };
  };
  const whole = from(clean === rendered ? html : clean, { start: 0, end: clean.length });
  const roleMainTags = new Set(["main", ...elementsWith(clean, ROLE_MAIN_ANY)]);
  const stats = textProfile(clean);
  // Strongest tier first; the first tier with a candidate decides.
  // `most` is how many times its own text a tier's pick may leave out (see
  // leavesMostOut): <main> is the author's word, an <article> can be one box of
  // the page, and a class name is only a hint.
  const tiers: { tags: string[]; isCandidate: (open: string) => boolean; most: number }[] = [
    { tags: [...roleMainTags], isCandidate: (open) => /^<main[\s/>]/i.test(open) || ROLE_MAIN.test(open), most: Number.POSITIVE_INFINITY },
    { tags: ["article"], isCandidate: () => true, most: 3 },
    { tags: ["div", "section"], isCandidate: isContentContainer, most: 1 },
  ];
  for (const tier of tiers) {
    const regions = tier.tags.flatMap((tag) => balancedRegions(clean, tag, tier.isCandidate)).sort((a, b) => a.start - b.start);
    if (!regions.length) continue;
    // Only an outermost candidate can win — a nested one never has more text
    // than the candidate around it — so only those are measured. They are
    // disjoint, which keeps the measuring linear however deep the nesting goes.
    const outer: (Region & { len: number })[] = [];
    let reach = -1;
    for (const r of regions) {
      if (r.start < reach) continue;
      reach = r.end;
      outer.push({ ...r, len: visibleLength(clean.slice(r.start, r.end)) });
    }
    let best = outer[0]!;
    for (const r of outer) if (r.len > best.len) best = r;
    const linkList = (r: Region) => isLinkList(stats(r.start, r.end));
    // Repeated siblings — the posts of a thread, the entries of a blog index —
    // are the content between them. Keeping only the longest dropped the rest
    // of the thread, very often the question itself. A story beside its
    // comments is two kinds of block and still keeps just the story, and a
    // story beside a row of link cards marked up as it is keeps just the story
    // too: a card is a link, not a post.
    const kind = blockKind(best.open);
    const bestIsList = linkList(best);
    const kept = outer.filter((r) => r === best || (blockKind(r.open) === kind && (bestIsList || !linkList(r))));
    // When what won is itself a list of links — related-article cards, a
    // "most read" rail — while the article sits in no candidate at all, the
    // prose under the page's headline is the content, the lists cut out. A
    // page with no such prose (a homepage of cards) keeps its cards.
    if (bestIsList) {
      const listProse = kept.reduce((n, r) => n + stats(r.start, r.end).prose, 0);
      const prose = headlineProse(clean, stats, outer.filter(linkList), Math.max(MIN_PROSE, listProse + 1));
      if (prose !== undefined) return from(prose.html, prose.region);
    }
    const keptLen = kept.reduce((n, r) => n + r.len, 0);
    // Size gate: a tiny region (short absolutely AND a small share of the page)
    // is probably a wrong match — fall back to the full document. The whole
    // page is only measured when the region is short enough for it to matter.
    if (keptLen < 500 && keptLen < visibleLength(clean) * 0.3) return whole;
    if (Number.isFinite(tier.most) && leavesMostOut(clean, kept, stats, tier.most)) return whole;
    if (kept.length === 1) {
      const start = Number.isFinite(tier.most) ? best.start : contentStart(clean, best, stats);
      return from(clean.slice(start, best.end), { start, end: best.end });
    }
    return from(kept.map((r) => `<div>${clean.slice(r.start, r.end)}</div>`).join("\n"), ...kept);
  }
  return whole;
}

export const PDF_URL_RE = /\.pdf($|[?#])/i;

// A `/pdf/<id>` route that serves a PDF with no extension. arXiv's canonical
// PDF URL — `arxiv.org/pdf/2502.19732`, versioned `…v4` — is the case that
// matters: it is the most common PDF a `research` run ever fetches, and an
// extension test misses every one of them.
const PDF_ROUTE_RE = /\/pdf\/[^/?#]+($|[?#])/i;
// …unless the last segment names a format that is plainly not a PDF, so a
// documentation page living under /pdf/ is not mistaken for one.
const NON_PDF_TAIL_RE = /\.(html?|php|aspx?|jsp|json|xml|txt|md|csv)($|[?#])/i;

/**
 * Is this URL a PDF, judged before the fetch?
 *
 * It decides two things that both matter: whether to request BYTES (an
 * extension-less PDF fetched as text costs a second round-trip once the
 * content-type gives it away), and whether the documented extractor ladder
 * runs in its documented order. `fetchAndExtract` hands a non-PDF to a
 * self-hosted Firecrawl FIRST, so a misjudged PDF silently skips
 * `pdf-inspector` — the ladder's preferred rung — whenever a Firecrawl
 * container happens to be up.
 */
export function looksLikePdfUrl(url: string): boolean {
  if (PDF_URL_RE.test(url)) return true;
  return PDF_ROUTE_RE.test(url) && !NON_PDF_TAIL_RE.test(url);
}
const PDF_FETCH_OPTS = { accept: "application/pdf,*/*", binary: true, maxBytes: 16 * 1024 * 1024 } as const;
// Office documents are binary too, and for the same reason need the raw bytes:
// the default text fetch decodes them as UTF-8, which is lossy and irreversible.
// Same 16 MB ceiling as PDFs — a deck or a spreadsheet is comparable in size.
const DOC_FETCH_OPTS = { accept: "*/*", binary: true, maxBytes: 16 * 1024 * 1024 } as const;

// Which extractor produced a page's text. `undefined` (absent) means the
// built-in regex reader — the historical behaviour and still the fallback for
// every failure path. Part of the on-disk cache key, so a body cleaned by one
// extractor is never served to a run configured for the other (see src/cache.ts).
//
// `pdf-inspector` and `pdftotext` are PDF-only rungs (see backends/pdf/ladder.ts);
// `anydoc` reads office documents (backends/doc/ladder.ts) and PDFs, and
// `builtin` is the office ladder's own OOXML/OpenDocument reader. They are
// reported so a dossier can say which tool read a paper, but PDFs and office
// documents each share a single cache namespace — see the note on
// currentExtractor in src/cache.ts.
//
// `manual-subs`, `auto-subs` and `whisper` are the video transcript rungs
// (src/video/ladder.ts); a YouTube video never reaches the other extractors.
//
// `browser` is a page rendered in the dedicated browser (src/browser/read.ts)
// and read by the same extraction as a fetched one; it has its own cache
// namespace, split by read mode and format like `native`'s.
export type ExtractorId =
  | "native"
  | "firecrawl"
  | "pdf-inspector"
  | "pdftotext"
  | "anydoc"
  | "ocr"
  | "builtin"
  | "manual-subs"
  | "auto-subs"
  | "whisper"
  | "browser";

export interface ExtractResult {
  text: string;
  consentDropped?: number;
  /**
   * Text the page hides from its readers and that nothing on it was seen to
   * open, left out of `text`; the note says so too. Unset when there was none,
   * and under `fullPage`, which keeps it.
   */
  hiddenDropped?: HiddenText;
  title?: string;
  note?: string;
  finalUrl: string;
  status: number;
  extractor?: ExtractorId;
  /**
   * The read was stopped by a human check (Cloudflare, DataDome, a CAPTCHA…):
   * `text` is empty, and that says nothing about the page. Set whatever the
   * status, which is the check's.
   */
  humanCheck?: HumanCheck;
  /**
   * What stood between this read and the page, when something lasting did: a
   * human check, a sign-in, a paywall, a dead link, or a refusal nobody
   * explained. The one field to branch on (see readObstacle).
   */
  obstacle?: ReadObstacle;
  /** The text was brought by the host (readHostPage), not fetched by this engine. */
  provided?: ProvidedBy;
  /** Document type detected from the URL or response, independent of converter. */
  documentType?: "pdf" | "doc" | "video";
  canonical?: string; // the url the page declares for itself (rel=canonical / og:url)
  /**
   * The page's own one-line summary (`<meta name=description>`, else
   * `og:description`).
   *
   * Worth carrying because extraction drops `<head>` entirely, so a caller that
   * finds nothing in the body matching its question has no second-best left —
   * and citing a nav bar is worse than citing the summary the page wrote about
   * itself. Only ever set on the HTML path.
   */
  metaDescription?: string;
  /**
   * The raw HTML, only when the caller asked for it with `keepHtml` and only on
   * the built-in HTML path.
   *
   * Opt-in because it doubles what a page costs in memory, and almost every
   * caller wants the text and nothing else. The one that does not is a caller
   * following LINKS — `crawlSite` — and the alternative for it is a second
   * request for bytes this function already had in hand.
   */
  html?: string;
  // Carried up from the response so a cache can store them and revalidate later.
  // Absent on the Firecrawl path, which does its own fetching and reports no
  // origin validators — an entry written there simply re-downloads when stale.
  etag?: string;
  lastModified?: string;
  /** The response overran the byte cap, so `text` is a prefix of the page, not all of it. */
  truncated?: boolean;
  /**
   * The page declares its own content paid (JSON-LD `isAccessibleForFree:
   * false`), so `text` may be the opening a visitor is shown, not the article.
   */
  paywalled?: true;
  /** On a failed fetch: the origin throttled it (429, or a 403 with an exhausted quota). */
  rateLimited?: boolean;
  /**
   * On a failed fetch: how long the origin asked callers to wait (its
   * Retry-After, in ms), so a caller with a queue can back the whole host off
   * rather than learn the same answer once per URL.
   */
  retryAfterMs?: number;
  /**
   * Only on a read asked to hand its page to a human (`human`) that met a wall
   * one could get past: whether they did (`cleared`), ran out of time
   * (`timeout`), or could not be shown the page at all (`no-window`).
   */
  handoff?: HumanOutcome;
}

// Fetch a URL and return its readable text + a title. Which reader goes first
// depends on which Firecrawl answers (see firecrawlRole):
//
// - a self-hosted Firecrawl (the Docker stack) the user brought up reads every
//   HTML page first (a real browser + main-content markdown, so JS-rendered
//   pages and nav/cookie chrome stop costing us text), and the built-in
//   narrow-then-strip reader is the fallback on ANY failure;
// - Firecrawl Local — running, or installed and startable on the default base —
//   is a RESCUE rung: the built-in reader reads the page first, and Local is
//   asked (and started, if need be) only when that read fell short
//   (readFellShort: refused, a wall, a JavaScript shell, almost no text). Its
//   read is kept only when it is not a wall itself and carries more useful
//   text. A live A/B on eight pages found Local's Markdown the same words in
//   1.2–2× the characters wherever the built-in reader succeeded, and slower.
//
// The browser fallback, when on, comes after both: it renders a page in the
// user's own browser profile, while Local is headless, sandboxed and has its
// cloud off — the cheaper and safer second reader goes first.
//
// Firecrawl's Markdown is brought to the requested format either way: flattened
// to the built-in reader's text shape for `text`, and without the skip-link
// chrome at its top in both (see markdown-text.ts). PDFs skip Firecrawl and go
// straight to the text-layer extractor. Returns a `note` instead of throwing
// when the page can't be fetched or a PDF yields no text.
//
// Note policy: a MISSING Firecrawl is silent — the localhost default not being
// up is the normal case and a per-URL note about it would drown the dossier.
// A Firecrawl that is up and still fails, or one the user asked for explicitly
// and did not get, does emit a note (the caller decides which).
// Hosts whose watch page holds nothing but the player: there, a video that
// cannot be read is the answer, not a cue to read the page instead.
const PURE_VIDEO_HOSTS = new Set(["youtube", "vimeo", "dailymotion"]);

export async function fetchAndExtract(
  url: string,
  opts: {
    acceptLanguage?: string;
    firecrawl?: string;
    /** Extra request headers for the built-in path — how the cache sends
     *  `if-none-match` / `if-modified-since`. Firecrawl does its own fetching and
     *  would ignore these, so a fetch carrying them skips it. */
    headers?: Record<string, string>;
    /** Check the initial URL and each redirect; disables remote extraction. */
    authorizeUrl?: (url: string) => Promise<boolean>;
    /** Network budget for the built-in fetch, in ms (see httpGet). Firecrawl keeps its own. */
    timeoutMs?: number;
    /**
     * Drop consent-banner lines from the extracted text.
     *
     * Opt-in, and applied to the BUILT-IN extractor's HTML only. Never to
     * Firecrawl markdown: main-content extraction has already removed the
     * banner, so all the heuristic could still do there is damage — on a page
     * documenting HTTP cookies it would eat the article.
     */
    stripConsent?: boolean;
    /** Keep all page text through the built-in reader, bypassing isolation and consent filtering. */
    fullPage?: boolean;
    /**
     * `false` reads a video host's URL (YouTube, Vimeo…) as a page instead of
     * sending it to the transcript ladder.
     */
    video?: boolean;
    /**
     * The shape of an HTML page's text. "text" (the default) is htmlToText's:
     * headings kept as `#` lines, everything else flattened. "markdown" is
     * htmlToMarkdown's CommonMark, links and images absolute — the shape
     * Firecrawl returns. Firecrawl's Markdown follows the same choice: in
     * "text" it is flattened to htmlToText's shape (links to their label,
     * images, emphasis and code markers dropped), in "markdown" it is kept,
     * and in both the skip-link chrome at its top ("[Skip to content](#…)", a
     * leading "Navigation" block of links) is dropped — so the answer no longer
     * depends on which extractor ran. PDFs and office documents keep their
     * extractors' text.
     */
    format?: "text" | "markdown";
    /**
     * Carry the raw HTML up in `html`. For a caller that follows links out of
     * the page it just read; see ExtractResult.html for why it is opt-in.
     */
    keepHtml?: boolean;
    /** Passed to httpGet: told before a transient answer is waited out and retried. */
    onBackOff?: (url: string, waitMs: number) => void;
    /**
     * Render the page in the dedicated browser (see src/browser/read.ts):
     * `always` for every web page, ahead of Firecrawl; `fallback` only when the
     * read without it — the built-in reader's, or Firecrawl Local's rescue of
     * it — was refused (HTTP 0/401/402/403/429/503), came back a consent or
     * anti-bot wall, or found almost no text — the better read is kept.
     * `<PREFIX>_BROWSER_FETCH` by default; off unless set. Never with
     * `authorizeUrl`, and never for a PDF, an office document or a video.
     */
    browser?: BrowserFetchMode;
    /**
     * Hand a page that needs a human to the human (see src/browser/read.ts): a
     * page the browser rung renders behind a blocking challenge, or a consent or
     * sign-in wall, is brought up in the visible dedicated browser and waited
     * for until the human gets past it (5 minutes by default), then read from
     * that tab; `handoff` on the result says how it went. It turns the browser
     * rung on in `fallback` when nothing else did, and makes a page the built-in
     * read found walled worth rendering. With no window to show (no display, a
     * CI run) nobody is waited for. Never with what keeps the browser off.
     */
    human?: boolean | HumanHandoff;
    /**
     * Abandons the fetch: the built-in request is aborted, and no extraction
     * ladder starts after it. A Firecrawl request already sent finishes — it is
     * short, and an aborted one would read to the probe as a Firecrawl that is
     * down, for every other caller too.
     */
    signal?: AbortSignal;
  } = {},
): Promise<ExtractResult> {
  const cancelled = (): ExtractResult => ({ text: "", finalUrl: url, status: 0, note: `Fetching ${url} was cancelled.` });
  if (opts.signal?.aborted) return cancelled();
  // Before every reader: yt-dlp, Firecrawl and the browser reach the network
  // without going through httpGet.
  if (offlineRefusal(url)) return { text: "", finalUrl: url, status: 0, note: `Offline: ${url} was not fetched.` };
  // A video — YouTube, Vimeo, Dailymotion and the other hosts knownVideo
  // recognises — is read by the transcript ladder, not as a page: a watch
  // page's HTML holds no transcript, and is often a bot wall. The URL is
  // approved first, as any other would be, since yt-dlp is about to fetch it.
  const video = opts.video === false ? undefined : knownVideo(url);
  if (video) {
    if (opts.authorizeUrl) {
      // The check is the caller's (an address policy, robots.txt, an origin
      // rule), so the note does not say which; one that throws is a refusal
      // too, as it is for a page (authorizedGet), never a rejected read.
      let refusal: string | undefined;
      try {
        if (!(await opts.authorizeUrl(url))) refusal = "the URL is not authorized";
      } catch (e) {
        refusal = `its authorization failed (${(e as Error).message})`;
      }
      if (refusal) return { text: "", finalUrl: url, status: 0, note: `Refused ${url}: ${refusal}.` };
    }
    const t = await transcribeVideo(url, {
      lang: opts.acceptLanguage?.split(/[,;]/)[0]?.trim() || undefined,
      signal: opts.signal,
      knownHostsOnly: true,
    });
    if (opts.signal?.aborted) return cancelled();
    const text = dropTagCharacters(transcriptMarkdown(t));
    // On a host that also carries posts and pages (a tweet, a reel, a talk
    // page), a URL yt-dlp could not read as a video is read as the page it is,
    // saying why — as it was before videos were read here at all. Only the
    // pure video hosts, whose page holds nothing but the player, keep the
    // video's reason.
    if (!text && !PURE_VIDEO_HOSTS.has(video.site)) {
      const page = await fetchAndExtract(url, { ...opts, video: false });
      return { ...page, note: [`No video read at ${redactUrls(url)} (${t.reason ?? "no transcript"}); read as a page.`, page.note].filter(Boolean).join(" ") };
    }
    return {
      text,
      title: t.meta?.title,
      finalUrl: t.meta?.webpageUrl ?? redactUrls(url),
      status: text ? 200 : 0,
      documentType: "video",
      ...(t.via ? { extractor: t.via } : {}),
      ...(t.reason ? { note: `No transcript for ${redactUrls(url)}: ${t.reason}.` } : {}),
    };
  }
  // A GitHub blob page wraps the file in GitHub's interface (Copy path, Blame,
  // the line count), read before the file itself. The raw file is the file:
  // read that, cited by the page's URL. A file with no raw copy (a private
  // repository) falls back to the page; fullPage asked for the page.
  const raw = opts.fullPage ? undefined : githubRawUrl(url);
  if (raw) {
    const file = await fetchAndExtract(raw, opts);
    if (opts.signal?.aborted) return cancelled();
    if (file.status === 304 || file.text.trim()) return { ...file, finalUrl: url };
  }
  const wantsPdf = looksLikePdfUrl(url);
  // An office document skips the HTML Firecrawl path for the same reason a PDF
  // does (see looksLikePdfUrl above): handing it to Firecrawl first would
  // silently bypass the document ladder's preferred rung whenever a container
  // happens to be up. Firecrawl is still reachable — as rung 2, via callback.
  const wantsDoc = wantsPdf ? undefined : docFormatForUrl(url);
  // A public-only caller vets every address the fetch goes to; a browser
  // follows redirects and loads subresources nobody vets, so it never runs.
  // Nor for a revalidation: conditional headers are the cache's question to
  // the origin, which only the fetch can ask.
  const browser = opts.authorizeUrl || opts.headers || wantsPdf || wantsDoc ? "off" : browserFetchModeFor(opts);
  const handoff = (got: { handoff?: HumanOutcome }) => (got.handoff ? { handoff: got.handoff } : {});
  if (browser === "always") {
    const got = await renderInBrowser(url, opts);
    if (got.result) return named(url, got.result, opts);
    const res = await named(url, await readWithoutBrowser(url, opts, wantsPdf, wantsDoc, { page: false }), opts);
    return { ...res, ...stoppedInBrowser(res, got), note: [`${got.note}; read without it.`, got.detail, res.note].filter(Boolean).join(" "), ...handoff(got) };
  }
  const seen = { page: false };
  const res = await named(url, await readWithoutBrowser(url, opts, wantsPdf, wantsDoc, seen), opts);
  // Known to be no page at all: a browser would show the same check, and a person would be asked to pass it for nothing.
  if (res.obstacle?.kind === "dead") return res;
  const walled = opts.human && res.status >= 200 && res.status < 300 ? humanWall(res.text) : undefined;
  const why = browser === "fallback" && seen.page && !opts.signal?.aborted ? (worthRendering(res) ?? (walled ? `read a ${walled}` : undefined)) : undefined;
  if (!why) return res;
  const got = await renderInBrowser(url, opts);
  // The browser's read, unless it is no better: empty, a challenge it was not let through, or a
  // sign-in page where the fetch had some of the page.
  if (got.result?.text.trim() && !(got.result.obstacle?.kind === "sign-in" && res.text.trim()))
    return {
      ...(await named(url, got.result, opts)),
      note: [`Read ${url} in the browser: the built-in fetch ${why}.`, got.result.note].filter(Boolean).join(" "),
    };
  return {
    ...res,
    ...stoppedInBrowser(res, got),
    note: [res.note, got.result ? got.result.note : `${got.note}.`, got.detail].filter(Boolean).join(" ") || undefined,
    ...handoff(got.result ?? got),
  };
}

/**
 * A read with its obstacle named. A check or a bare refusal on an address made
 * of a DOI is looked up first. One the registry does not know, behind a bare
 * refusal, is a dead link. Behind a human check it stays a check and the note
 * says what the registry does: the site has not said there is no such page, and
 * one answer of a third party is not worth an article nobody then looks at.
 */
async function named(url: string, res: ExtractResult, opts: FetchOptions): Promise<ExtractResult> {
  const obstacle = readObstacle(res);
  if (!obstacle) return res;
  if ((obstacle.kind === "check" || obstacle.kind === "refused") && !res.text.trim()) {
    const doi = await unknownDoi(url, opts);
    if (doi && obstacle.kind === "check")
      return {
        ...res,
        note: [res.note, `The DOI registry knows no ${doi}: the link may be wrong, so check it before anybody is asked to pass this check.`]
          .filter(Boolean)
          .join(" "),
        obstacle: { ...obstacle, signals: [...obstacle.signals, "DOI not registered"] },
      };
    if (doi) {
      const { humanCheck: _check, ...read } = res;
      return {
        ...read,
        note: `${url} is a dead link: no such DOI is registered (${doi}). Its site answered with status ${res.status}, as it does for every address.`,
        obstacle: { ...obstacle, kind: "dead", signals: [...obstacle.signals, "DOI not registered"] },
      };
    }
  }
  return { ...res, obstacle };
}

/**
 * The check the browser was stopped at, for a read that could only say it was
 * refused: some sites show theirs to a browser alone. Not for a read that has a
 * text, which a check on the second look takes nothing from.
 */
function stoppedInBrowser(res: ExtractResult, got: { humanCheck?: HumanCheck }): Pick<ExtractResult, "humanCheck" | "obstacle"> {
  const { humanCheck } = got;
  if (!humanCheck || res.text.trim() || res.obstacle?.kind === "check" || res.obstacle?.kind === "dead") return {};
  return { humanCheck, obstacle: readObstacle({ status: humanCheck.status, finalUrl: humanCheck.finalUrl, humanCheck }) };
}

type FetchOptions = NonNullable<Parameters<typeof fetchAndExtract>[1]>;

/**
 * The browser rung: its read, or why there is none (with the browser's own
 * note in `detail`). Loaded on first use. An error page is no read: the fetch
 * returns no text with a failed status, and a rendered 404 or 503 must not
 * pass for the page — nor be cached over a good copy of it.
 */
async function renderInBrowser(
  url: string,
  opts: FetchOptions,
): Promise<
  | { result: ExtractResult; note?: undefined; detail?: undefined; handoff?: undefined; humanCheck?: undefined }
  | { result?: undefined; note: string; detail?: string; handoff?: HumanOutcome; humanCheck?: HumanCheck }
> {
  try {
    const { readRenderedPage } = await import("./browser/read.js");
    const { format, fullPage, stripConsent, keepHtml, signal, timeoutMs, human } = opts;
    const result = await readRenderedPage(url, { format, fullPage, stripConsent, keepHtml, signal, timeoutMs, ...(human ? { human } : {}) });
    if (result.status >= 400)
      return {
        note: `The browser got HTTP ${result.status} for ${url}`,
        detail: result.note,
        ...(result.handoff ? { handoff: result.handoff } : {}),
        ...(result.humanCheck ? { humanCheck: result.humanCheck } : {}),
      };
    return { result };
  } catch (e) {
    return { note: `The browser could not read ${url} (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * Firecrawl's Markdown for a page, in the shape `format` asks for: without the
 * skip-link chrome at its top either way, and flattened to the built-in
 * reader's text shape unless Markdown was asked for.
 */
export function firecrawlText(markdown: string, format: "text" | "markdown" | undefined): string {
  const md = dropSkipChrome(dropTagCharacters(markdown));
  return format === "markdown" ? md : markdownToText(md);
}

/** A Firecrawl scrape as a page read: 2xx/3xx only, its Markdown in the requested format. */
function firecrawlPage(url: string, data: FirecrawlScrape, format: FetchOptions["format"]): ExtractResult | undefined {
  // Firecrawl reports success even for an error page, handing back the
  // origin's 404/403 body as markdown. Accept only a 2xx/3xx: anything else
  // has to fall through to the built-in path so the caller sees the real
  // status and the dead-link (Wayback) rescue still fires.
  if ((data.statusCode ?? 200) >= 400) return undefined;
  const text = firecrawlText(data.markdown, format);
  if (!text.trim()) return undefined;
  // Its browser was stopped where ours may be: the built-in read says by whom.
  if (detectHumanCheck({ url: data.finalUrl || url, status: 200, body: text, contentType: "text/markdown" })) return undefined;
  return { text, title: data.title && dropTagCharacters(data.title), finalUrl: data.finalUrl || url, status: data.statusCode ?? 200, extractor: "firecrawl" };
}

/**
 * Firecrawl, then the built-in fetch and its document ladders: everything but
 * the browser. A self-hosted Firecrawl reads the page first; Firecrawl Local
 * only rescues a read the built-in reader could not make (see firecrawlRole).
 * `seen.page` is set when the answer was a web page or a refusal — what a
 * browser could read better; never for a document or a non-text answer.
 */
async function readWithoutBrowser(
  url: string,
  opts: FetchOptions,
  wantsPdf: boolean,
  wantsDoc: DocFormat | undefined,
  seen: { page: boolean },
): Promise<ExtractResult> {
  // Firecrawl's cleaned markdown cannot recover navigation or consent text.
  // Nor can it revalidate: it fetches on its own, without the conditional
  // headers, and would turn every 304 into a full re-scrape.
  const role = !wantsPdf && !wantsDoc && !opts.authorizeUrl && !opts.fullPage && !opts.headers ? await firecrawlRole(opts) : "off";
  let firecrawlNote: string | undefined;
  if (role === "first" || role === "unreachable") {
    const fc = await scrapeViaFirecrawl(url, opts);
    const page = fc.data && firecrawlPage(url, fc.data, opts.format);
    if (page) {
      seen.page = true;
      return page;
    }
    firecrawlNote = fc.data ? `Firecrawl got HTTP ${fc.data.statusCode} for ${url} — fell back to the built-in extractor.` : fc.why;
  }
  const res = await readNatively(url, opts, wantsPdf, wantsDoc, seen, firecrawlNote);
  if (role !== "rescue" || !seen.page || opts.signal?.aborted) return res;
  return rescueWithFirecrawl(url, opts, res);
}

/**
 * Firecrawl Local's second read of a page the built-in reader's read fell
 * short on (readFellShort) — started first on the default base when installed
 * (scrapeViaFirecrawl → firecrawlReady). Kept only when it is better: not a
 * wall or challenge itself, and more useful text than the built-in read had
 * (none, for a refusal or a wall). Otherwise the built-in read stands, note
 * and all: the rescue never makes a read worse.
 */
async function rescueWithFirecrawl(url: string, opts: FetchOptions, res: ExtractResult): Promise<ExtractResult> {
  const why = readFellShort(res);
  if (!why) return res;
  const fc = await scrapeViaFirecrawl(url, opts);
  const page = fc.data && firecrawlPage(url, fc.data, opts.format);
  if (!page || looksLikeJunkExtraction(page.text)) return res;
  const ok = res.status >= 200 && res.status < 300;
  const had = ok && !looksLikeJunkExtraction(res.text) ? usefulChars(res.text) : 0;
  if (usefulChars(page.text) <= had) return res;
  return {
    ...page,
    title: page.title ?? (ok ? res.title : undefined),
    // What the built-in read found in the page's <head>, which Firecrawl's Markdown has no room for.
    ...(ok && res.canonical ? { canonical: res.canonical } : {}),
    ...(ok && res.metaDescription ? { metaDescription: res.metaDescription } : {}),
    note: `Read ${url} through Firecrawl Local: the built-in fetch ${why}.`,
  };
}

/**
 * An answer with its page as text. One asked for as a document keeps its bytes
 * undecoded, and a site that checks its visitors answers a PDF's address with
 * the same HTML page as any other: unread, it was a plain refusal.
 */
function readable(res: HttpResult): HttpResult {
  if (res.body || !res.bytes?.length || !HTML_TYPE_RE.test(mimeOf(res.contentType))) return res;
  return { ...res, body: decodeBody(res.bytes.subarray(0, DEFAULT_MAX_RESPONSE_BYTES), res.contentType) };
}

/**
 * The built-in fetch and its document ladders. `firecrawlNote` is what a
 * Firecrawl that read first and failed has to say, carried on the answer.
 */
async function readNatively(
  url: string,
  opts: FetchOptions,
  wantsPdf: boolean,
  wantsDoc: DocFormat | undefined,
  seen: { page: boolean },
  firecrawlNote: string | undefined,
): Promise<ExtractResult> {
  const cancelled = (): ExtractResult => ({ text: "", finalUrl: url, status: 0, note: `Fetching ${url} was cancelled.` });
  const base = wantsPdf ? PDF_FETCH_OPTS : wantsDoc ? DOC_FETCH_OPTS : { accept: "text/html,text/plain,*/*", acceptLanguage: opts.acceptLanguage };
  const fetchOpts = {
    ...base,
    maxDocumentBytes: PDF_FETCH_OPTS.maxBytes,
    headers: opts.headers,
    authorizeUrl: opts.authorizeUrl,
    timeoutMs: opts.timeoutMs,
    onBackOff: opts.onBackOff,
    signal: opts.signal,
  };
  if (opts.signal?.aborted) return cancelled();
  let res = await httpGet(url, fetchOpts);
  if (opts.signal?.aborted) return cancelled();
  // A brand that identifies itself honestly gets refused by some hosts. Retry
  // once wearing a browser UA before giving up — but only for a brand that had
  // actually chosen the polite one, since retrying a browser UA with the same
  // browser UA is a wasted round-trip. A 304 is a success and never lands here.
  // A server that named a wait longer than httpGet would sleep through meant
  // it, whatever the UA; asking again at once would be ducking the limit.
  const toldToWait = (res.retryAfterMs ?? 0) > RETRY_AFTER_CAP_MS;
  let asBrowser = brand().defaultUa !== "contact";
  // Never for a human check: another User-Agent there would be a disguise.
  if (!res.ok && !toldToWait && !asBrowser && (res.status === 403 || res.status === 429) && !detectHumanCheck(readable(res))) {
    res = await httpGet(url, { ...fetchOpts, userAgent: browserUa(), acceptLanguage: opts.acceptLanguage ?? "en-US,en;q=0.9" });
    asBrowser = true;
  }
  // A host that parks one User-Agent on an anti-bot challenge often serves the
  // other: fda.gov redirects a browser-like UA to its abuse-detection apology
  // (a 404) and hands a plain client the page. So a read redirected to a
  // challenge is asked once more under the other UA; one both get stays one.
  // Not Google's: it counts an address's requests, whoever they say they are from.
  const parked = challengeUrlVendor(res.url);
  if (!toldToWait && parked && parked !== "google" && !challengeUrl(url)) {
    const again = await httpGet(
      url,
      asBrowser ? { ...fetchOpts, userAgent: contactUa() } : { ...fetchOpts, userAgent: browserUa(), acceptLanguage: opts.acceptLanguage ?? "en-US,en;q=0.9" },
    );
    if (opts.signal?.aborted) return cancelled();
    // An answer replaces the challenge; no answer at all (status 0) does not:
    // what is known is still that the page sits behind one.
    if (again.status !== 0 && !challengeUrl(again.url)) res = again;
  }
  // Whatever its status — Apple's verify-human page is a 200 — a read that
  // ended on a challenge did not reach the page: its text is the challenge's.
  // So does one whose answer IS the check: a 403 or a 200, or an empty 202.
  const check = detectHumanCheck(readable(res));
  if (check) {
    seen.page = true;
    const lead = challengeUrl(res.url)
      ? `Could not read ${url}: it was redirected to an anti-bot challenge (${res.url})`
      : res.ok
        ? `Could not read ${url} (status ${res.status})`
        : `Could not fetch ${url} (status ${res.status})`;
    return {
      text: "",
      finalUrl: res.url,
      status: res.status,
      note: humanCheckNote(lead, check),
      humanCheck: check,
      ...(res.rateLimited ? { rateLimited: true } : {}),
      ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
    };
  }
  // 304 is a SUCCESS with no body: the caller sent validators and the origin
  // confirmed nothing changed. Reported as-is so a cache can serve what it
  // already has; a caller that sent no validators can never see this.
  if (res.status === 304) {
    return { text: "", finalUrl: res.url, status: 304, etag: res.etag ?? opts.headers?.["if-none-match"], lastModified: res.lastModified };
  }
  const door = signInPage(url, readable(res));
  if (!res.ok) {
    // A 2xx refused unread is a document or media declared over its cap
    // (httpGet): not a page, and nothing a browser would read better.
    seen.page = !(res.truncated && res.status >= 200 && res.status < 300);
    const wait = res.retryAfterMs !== undefined ? `, retry after ${Math.ceil(res.retryAfterMs / 1000)} s` : "";
    const why = res.status === 429 ? `rate-limited (HTTP 429${wait})` : `status ${res.status}${res.error ? ", " + res.error : ""}${wait}`;
    return {
      text: "",
      finalUrl: res.url,
      status: res.status,
      note: `Could not fetch ${url} (${why}).${door ? " It asks for an account." : ""}`,
      ...(door ? { obstacle: door } : {}),
      ...(res.rateLimited ? { rateLimited: true } : {}),
      ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
    };
  }
  // Only materialised when the origin actually sent one, so an entry written for
  // a validator-less server keeps exactly the shape it had before.
  const validators = res.etag || res.lastModified ? { etag: res.etag, lastModified: res.lastModified } : {};
  const mime = mimeOf(res.contentType);
  // What the response claims to be — by its URL, its type, or the name it is
  // served under.
  const claimsPdf = wantsPdf || /application\/pdf/i.test(res.contentType) || (res.filename !== undefined && PDF_URL_RE.test(res.filename));
  const claimsDoc = claimsPdf
    ? undefined
    : (wantsDoc ?? docFormatForContentType(res.contentType) ?? (res.filename ? docFormatForUrl(res.filename) : undefined));
  // httpGet leaves a body undecoded exactly when it is a binary document, so an
  // empty body behind retained bytes is one even when nothing claimed it.
  if (res.truncated && (claimsPdf || claimsDoc || (!res.body && res.bytesRead))) {
    return { text: "", finalUrl: res.url, status: res.status, note: `Fetched ${url} but the document exceeds the response size cap.` };
  }
  // …and what its bytes are, which outranks every claim: a download route's
  // octet-stream PDF and a .pdf URL's login page both contradict theirs.
  const sniffed = res.bytes ? sniffDocument(res.bytes) : undefined;
  if (!sniffed && NON_TEXT_TYPE_RE.test(mime)) {
    return { text: "", finalUrl: res.url, status: res.status, note: `Fetched ${url} but it is ${mime}, not a text document.`, ...validators };
  }
  // A document URL answered with a web page — a login wall, a landing page, an
  // abstract. Forced through the document ladder it was blamed on a scanned PDF
  // and the page, often worth having, was thrown away.
  const answeredHtml = !sniffed && (claimsPdf || claimsDoc !== undefined) && HTML_TYPE_RE.test(mime);
  const route: "pdf" | DocFormat | undefined = sniffed ?? (answeredHtml ? undefined : claimsPdf ? "pdf" : claimsDoc);
  if (route === "pdf") {
    // httpGet keeps the raw bytes of anything the origin labelled or the bytes
    // showed to be a PDF, so a content-type-only PDF (no .pdf in the URL) is not
    // downloaded twice. The refetch is only for a response that somehow arrived
    // without them.
    const bytes =
      res.bytes ??
      (await httpGet(url, { ...PDF_FETCH_OPTS, headers: opts.headers, authorizeUrl: opts.authorizeUrl, timeoutMs: opts.timeoutMs, signal: opts.signal })).bytes;
    // The ladder tries pdf-inspector, then an already-running Firecrawl, then
    // pdftotext, then the built-in reader — and refuses rather than hand back
    // text no extractor could vouch for. Firecrawl is injected as a callback so
    // backends/pdf/ stays free of the client (and testable without a container).
    const got = bytes
      ? await extractPdf(bytes, {
          firecrawl: async () => {
            if (opts.authorizeUrl) return undefined;
            const fc = await scrapeViaFirecrawl(url, opts);
            return fc.data && (fc.data.statusCode ?? 200) < 400 ? fc.data.markdown : undefined;
          },
        })
      : { text: "", reason: "empty response body" };
    return {
      text: got.text,
      documentType: "pdf",
      finalUrl: res.url,
      status: res.status,
      // `native` keeps reporting as absent, which is what the cache key and every
      // existing dossier already assume.
      extractor: got.via && got.via !== "native" ? got.via : undefined,
      note: got.text ? firecrawlNote : `Fetched ${url} but could not extract text — ${got.reason}.`,
      ...validators,
    };
  }
  // An office document: because the URL said so, or the content-type, or the
  // Content-Disposition name, or only the bytes. Everything here exists to stop
  // the fall-through below treating a ZIP as prose: a .docx is not HTML, so
  // `res.body` used to become the source text — kilobytes of U+FFFD, cited,
  // with no note saying so.
  if (route) {
    const docFmt = route;
    // Same as the PDF path: the bytes of a content-type-only document are
    // already here; the refetch is the fallback, not the rule.
    const bytes =
      res.bytes ??
      (await httpGet(url, { ...DOC_FETCH_OPTS, headers: opts.headers, authorizeUrl: opts.authorizeUrl, timeoutMs: opts.timeoutMs, signal: opts.signal })).bytes;
    const got = bytes
      ? await extractDocument(bytes, docFmt, {
          firecrawl: async () => {
            if (opts.authorizeUrl) return undefined;
            const fc = await scrapeViaFirecrawl(url, opts);
            return fc.data && (fc.data.statusCode ?? 200) < 400 ? fc.data.markdown : undefined;
          },
        })
      : { text: "", reason: "empty response body" };
    // A format that is already plain text (CSV) keeps its raw body when no
    // converter is available: it was usable before this ladder existed, so
    // refusing it would be a regression rather than a fix.
    if (!got.text && docFmt.textFallback && bytes?.length) {
      return {
        text: dropTagCharacters(decodeBody(bytes, res.contentType)),
        documentType: "doc",
        finalUrl: res.url,
        status: res.status,
        note: firecrawlNote,
        ...validators,
      };
    }
    return {
      text: got.text,
      documentType: "doc",
      finalUrl: res.url,
      status: res.status,
      extractor: got.via,
      note: got.text ? firecrawlNote : `Fetched ${url} but could not extract text — ${got.reason}.`,
      ...validators,
    };
  }
  const ambiguousType = AMBIGUOUS_TYPES.has(mime);
  // Behind a type that says nothing, a NUL in the first kilobyte means binary
  // data — an archive, an image — that no decoding turns into prose.
  if (ambiguousType && res.body.slice(0, 1024).includes("\u0000")) {
    return {
      text: "",
      finalUrl: res.url,
      status: res.status,
      note: `Fetched ${url} but it is binary data (${mime || "no content-type"}), not a text document.`,
      ...validators,
    };
  }
  // A document URL's fetch asked for bytes and got a web page instead.
  const body = !res.body && res.bytes ? decodeBody(res.bytes, res.contentType) : res.body;
  const isHtml = HTML_TYPE_RE.test(mime) || (ambiguousType && /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b|article\b|main\b|p\b|h[1-6]\b)/i.test(body));
  seen.page = isHtml;
  const extracted = isHtml
    ? extractFromHtml(body, res.url, opts)
    : {
        text: dropTagCharacters(trimBlankLines(body)),
        consentDropped: 0,
        hiddenDropped: undefined,
        title: undefined,
        canonical: undefined,
        metaDescription: undefined,
        paywalled: undefined,
      };
  const notDocument = answeredHtml
    ? `${url} looked like ${claimsPdf ? "a PDF" : "an office document"} but the server returned HTML (a login wall or landing page?), so it was read as a web page.`
    : undefined;
  // A prefix read at the byte cap is still worth having, but never silently: a
  // caller quoting the page must be able to tell it did not see the rest.
  const cut = res.truncated ? `Read only the first ${res.bytesRead} bytes of ${url} (the response size cap), so this text is a prefix.` : undefined;
  // Nothing went wrong and there is nothing to read: said, or a caller has only
  // an empty string to tell a page drawn in the browser from one that is blank.
  const blank =
    isHtml && !extracted.text.trim()
      ? `Read ${url} but its HTML holds no text${/<script[\s>]/i.test(body) ? ": its scripts draw the page, and only a browser runs them" : ""}.`
      : undefined;
  const paid = extracted.paywalled && extracted.text ? paidNote(url) : undefined;
  const led = isHtml && door ? signInNote(url, res.url) : undefined;
  const { paywalled, hiddenDropped, ...read } = extracted;
  return {
    ...read,
    ...(paywalled ? { paywalled } : {}),
    ...(hiddenDropped ? { hiddenDropped } : {}),
    finalUrl: res.url,
    status: res.status,
    note: [firecrawlNote, notDocument, cut, blank, led, paid, hiddenNote(hiddenDropped)].filter(Boolean).join(" ") || undefined,
    ...(led ? { obstacle: door } : {}),
    ...(res.truncated ? { truncated: true } : {}),
    ...validators,
  };
}

/**
 * Read an HTML page the way fetchAndExtract reads one: main-content isolation
 * (unless `fullPage`), text or Markdown, consent lines dropped on request, and
 * the title, canonical URL and description off the whole page. `finalUrl` is
 * the address the HTML came from, which relative links and the canonical are
 * resolved against. For a caller that already holds the HTML — a page a
 * browser rendered — and wants the same text a fetch would have given.
 */
export function extractFromHtml(
  html: string,
  finalUrl: string,
  opts: { format?: "text" | "markdown"; fullPage?: boolean; stripConsent?: boolean; keepHtml?: boolean } = {},
): Pick<ExtractResult, "text" | "consentDropped" | "hiddenDropped" | "title" | "canonical" | "metaDescription" | "html" | "paywalled"> {
  const markdown = opts.format === "markdown";
  const { html: main, hidden } = opts.fullPage ? { html, hidden: undefined } : mainContent(html);
  // The base is read off the whole page: its <base href> sits in the <head>
  // that main-content isolation has just cut away. It is applied once — with
  // fullPage, or when isolation keeps the whole document, the <base> is still
  // in `main`, and a relative one (`docs/`) applied twice is a directory off.
  const stripped = markdown ? markdownAgainst(main, documentBaseUrl(html, finalUrl), opts.fullPage) : htmlToText(main, opts);
  const consent = opts.stripConsent && !opts.fullPage ? stripConsentBoilerplate(stripped, { markdown }) : { text: stripped, dropped: 0 };
  // One copy of the page without its scripts, styles and comments, read for
  // all three: each used to make its own pass over the whole page.
  const clean = dropElements(html, METADATA_HIDDEN);
  const title = pageTitleIn(clean);
  const description = metaDescriptionOf(clean);
  return {
    text: dropTagCharacters(consent.text),
    consentDropped: consent.dropped,
    ...(hidden?.parts ? { hiddenDropped: hidden } : {}),
    title: title && dropTagCharacters(title),
    canonical: absoluteCanonical(canonicalHref(clean), finalUrl),
    metaDescription: description && dropTagCharacters(description),
    ...(declaresPaidContent(html) ? { paywalled: true as const } : {}),
    ...(opts.keepHtml ? { html } : {}),
  };
}

export type { HiddenText } from "./html.js";

const HTML_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml)$/;

// Types whose body is never text to cite: media, fonts, compressed archives.
// SVG is XML and stays readable; application/zip is left to sniffDocument,
// because every .docx is one.
const NON_TEXT_TYPE_RE =
  /^(?:image\/(?!svg\+xml$)|audio\/|video\/|font\/|model\/|application\/(?:gzip|x-gzip|x-tar|x-bzip2|x-xz|x-7z-compressed|x-rar-compressed|vnd\.rar|java-archive|wasm|x-msdownload|vnd\.android\.package-archive|x-shockwave-flash|ogg)$)/;

// Statuses where the origin is gone/blocked and a live re-fetch will never
// work, so an archived copy is worth trying (410 Gone, 451 legal, 403 blocked).
export const DEAD_LINK_STATUS = new Set([404, 410, 451, 403]);

// Best-effort dead-link rescue via the Wayback Machine's keyless availability
// API: ask for the closest snapshot of `url`, and if one exists, fetch + extract
// it. Returns the recovered text + the snapshot's timestamp/url, or undefined
// when there is no usable snapshot. The ORIGINAL url stays the source's url;
// callers record the snapshot in meta + a note. Disable with `<PREFIX>_NO_WAYBACK`.
export async function rescueViaWayback(
  url: string,
  opts: { acceptLanguage?: string; firecrawl?: string; authorizeUrl?: (url: string) => Promise<boolean>; signal?: AbortSignal } = {},
): Promise<{ text: string; title?: string; snapshotUrl: string; timestamp: string } | undefined> {
  if (opts.authorizeUrl || envFlag("NO_WAYBACK")) return undefined;
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`;
  const r = await httpJson("GET", api, undefined, { timeoutMs: 10000, userAgent: contactUa(), signal: opts.signal });
  const snap = r.ok ? r.data?.archived_snapshots?.closest : undefined;
  if (snap?.available !== true || typeof snap.url !== "string") return undefined;
  const got = await fetchAndExtract(snap.url, opts);
  if (!got.text?.trim() || looksLikeJunkExtraction(got.text)) return undefined;
  return { text: got.text, title: got.title, snapshotUrl: snap.url, timestamp: String(snap.timestamp ?? "") };
}

// Consent boilerplate that SURVIVES htmlToText — it lives in body <div>/<dialog>
// rather than <nav>/<footer>, so the tag-based stripper keeps it, and on a
// low-keyword page it is exactly what gets picked as the excerpt.
//
// The sibling of looksLikeJunkExtraction, not a rival: that one asks "is this
// whole extraction a wall?" and refuses the page; this one asks "which LINES of
// an otherwise good page are banner?" and drops those. A long article with a
// cookie strip down one side needs the second, and the first will never fire on
// it.
const CONSENT_PATTERNS = [
  /\bcookies?\b/i,
  /\bconsent\b/i,
  /\bgdpr\b/i,
  /\bccpa\b/i,
  /accept all\b/i,
  /reject all\b/i,
  /manage (?:preferences|choices|cookies|settings)/i,
  /privacy (?:policy|preferences|choices)/i,
  /tracking technolog/i,
  /advertising partners/i,
  /legitimate interest/i,
  // FR / DE: the locale layer targets those markets, and their consent
  // managers (Didomi, Usercentrics, OneTrust) speak the local language.
  /\bconsentement\b/i,
  /\brgpd\b/i,
  /\beinwilligung\b/i,
  /\bdsgvo\b/i,
];

// A short line needs a consent action or notice too — merely mentioning
// cookies must not erase an article's prose, headings or list items. Topic
// words (cookie, consent, GDPR, CCPA) are deliberately absent: they already
// count as the hit, and an article ABOUT the GDPR names it in short lines.
const CONSENT_ACTIONS = [
  /\b(?:accept|reject|decline|agree|allow|manage|preferences|settings|choices)\b/i,
  /\b(?:opt[ -]out|we use cookies|this (?:site|website) uses cookies|by continuing)\b/i,
  /\b(?:learn more|privacy policy|cookie policy)\b/i,
];

// The banner speaking about ITSELF: first person using or storing cookies, or
// the "by clicking / by continuing" clause. An article about cookies is written
// in the third person ("a site must obtain consent"), which is what lets a long
// line be judged at all. The gap is bounded so the scan stays linear on a line
// full of "we".
const BANNER_VOICE =
  /\b(?:we|us|our)\b[^.]{0,60}?\b(?:cookies?|partners|consent|tracking)\b|\bby (?:clicking|continuing|using|browsing)\b|\bthis (?:site|website) uses cookies\b|\bnous (?:utilisons|et nos partenaires)\b|\ben cliquant sur\b|\bwir (?:verwenden|nutzen|setzen|und unsere partner)\b|\bmit (?:dem )?klick auf\b/i;

// FR / DE button labels, matched as the WHOLE line. Only multi-word labels: a
// bare "Einstellungen" or "Accepter" is just as likely a heading in the article.
const BUTTON_LABEL =
  /^(?:tout (?:accepter|refuser)|(?:accepter|refuser) tout|accepter et (?:fermer|continuer)|continuer sans accepter|(?:param[ée]trer|g[ée]rer|personnaliser|accepter|refuser) (?:les|mes) cookies|alle (?:cookies )?(?:akzeptieren|ablehnen)|nur (?:notwendige|essenzielle)(?: cookies)?|cookie-einstellungen|einstellungen verwalten|akzeptieren und schlie(?:ß|ss)en)$/i;

// A line this short is a button or a label, not a sentence anyone would cite.
const BUTTON_LENGTH = 40;
// Banner voice is only trusted this far: a paragraph longer than a banner's own
// notice is more likely prose that happens to use "we".
const NOTICE_LENGTH = 400;

/**
 * Drop consent-banner lines from extracted text, and say how many went.
 *
 * Deliberately conservative, because this must never quietly delete the
 * paragraph someone wanted to cite. A line goes when it is:
 *
 * - a known FR/DE button label, the whole line;
 * - button-length and either names two consent topics ("Accept all cookies")
 *   or names one next to a consent action ("Cookie settings");
 * - a notice in the banner's own voice ("We use cookies…", "By clicking…")
 *   that names a consent topic.
 *
 * Counting topic words alone is not enough on a longer line: an article about
 * the GDPR names two of them per sentence, and a recipe says "allow the cookies
 * to cool".
 *
 * `markdown` reads htmlToMarkdown's output: each line is judged by the text a
 * reader sees — a banner's "Accept all cookies" button is a link whose URL
 * would otherwise push it past button length — and fenced code and table rows
 * are never touched, since dropping a table's header row breaks the table.
 */
export function stripConsentBoilerplate(text: string, opts: { markdown?: boolean } = {}): { text: string; dropped: number } {
  if (opts.markdown) return stripConsentMarkdown(text);
  let dropped = 0;
  const kept = text.split("\n").filter((line) => {
    const isBanner = isConsentLine(line.trim());
    if (isBanner) dropped++;
    return !isBanner;
  });
  return { text: kept.join("\n"), dropped };
}

function isConsentLine(t: string): boolean {
  const hits = CONSENT_PATTERNS.reduce((n, re) => n + (re.test(t) ? 1 : 0), 0);
  return (
    BUTTON_LABEL.test(t) ||
    (hits >= 1 && t.length <= BUTTON_LENGTH && (hits >= 2 || CONSENT_ACTIONS.some((re) => re.test(t)))) ||
    (hits >= 1 && t.length < NOTICE_LENGTH && BANNER_VOICE.test(t))
  );
}

// A code fence, under any quote or list indentation: its run, then the rest.
const MD_FENCE = /^[\s>]*(`{3,}|~{3,})(.*)$/;
// A line's block markers: quotes, a list marker, a heading's hashes.
const MD_LINE_START = /^[\s>]*(?:(?:[-+*]|\d{1,9}[.)])\s+)?(?:#{1,6}\s+)?/;
// A link's or an image's destination, balanced parentheses included.
const MD_DESTINATION = /\]\((?:[^()\s\\]|\\.|\([^()\s]*\))*\)/g;
// What is left of Markdown's syntax once destinations are gone.
const MD_MARKUP = /\\(?=[!-/:-@[-`{-~])|!?\[|\]|\*+|`+/g;

/** A Markdown line as a reader sees it. */
function visibleText(line: string): string {
  return line.replace(MD_LINE_START, "").replace(MD_DESTINATION, "]").replace(MD_MARKUP, "").trim();
}

function stripConsentMarkdown(text: string): { text: string; dropped: number } {
  let dropped = 0;
  let fence = "";
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const f = MD_FENCE.exec(line);
    if (fence) {
      // Only a bare run of the same mark, at least as long, closes a fence.
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && !f[2]!.trim()) fence = "";
      kept.push(line);
      continue;
    }
    if (f) fence = f[1]!;
    else if (!line.trim()) {
      // A dropped paragraph leaves its blank lines behind: keep one.
      if (kept.length && kept[kept.length - 1]!.trim()) kept.push(line);
      continue;
    } else if (!/^[\s>]*\|/.test(line) && isConsentLine(visibleText(line))) {
      dropped++;
      continue;
    }
    kept.push(line);
  }
  while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop();
  return { text: kept.join("\n"), dropped };
}

/**
 * The page's `<meta name=description>`, falling back to `og:description`.
 *
 * Read from raw HTML because htmlToText drops `<head>` entirely. Worth having as
 * a last-resort summary for a page whose body has nothing matching the question
 * — better than citing a nav bar.
 */
export function metaDescriptionOf(html: string): string | undefined {
  let og: string | undefined;
  for (const match of html.matchAll(new RegExp(`<meta(?=[\\s/>])${TAG_REST}`, "gi"))) {
    const attrs = htmlAttributes(match[0]);
    const value = attrs.get("content")?.replace(/\s+/g, " ").trim();
    if (!value) continue;
    if (attrs.get("name")?.toLowerCase() === "description") return decodeEntities(value);
    if (attrs.get("property")?.toLowerCase() === "og:description" && og === undefined) og = decodeEntities(value);
  }
  return og;
}

// A sentence ends on its punctuation, perhaps before a closing quote or
// bracket and a citation mark ("…readability.[37]"); a cell or a label does not.
const PROSE_END = /[.!?…:;]["'”’»)\]]*(?:\[[^\]\s]{1,12}\])*$/;

// Query-focused snippet (the lead a caller shows beside a DOSSIER.md): the
// passage of the page that best answers the question, under its heading.
//
// A passage is up to `maxSentences` consecutive sentences of one section. It
// scores each question term it holds once, weighted by how rare the term is on
// THIS page — the subject every sentence names (Node.js on Node's docs, Victor
// Hugo on his article) weighs next to nothing, the term the question is really
// about weighs most — and its section heading's terms once more, whether its
// sentences repeat them or not: a heading names what the lines under it are
// about ("Added in: v17.3.0" under `AbortSignal.timeout(delay)`), where an
// intro sentence that mentions the same words only passes by them. Picking
// the best single sentences instead
// stitched fragments from three sections and missed the line that answers.
// Falls back to the opening sentences when nothing matches.
export function focusedSnippet(text: string, question: string, opts: { maxChars?: number; maxSentences?: number } = {}): string {
  const maxChars = opts.maxChars ?? 360;
  const maxSentences = Math.max(1, opts.maxSentences ?? 3);
  const lines = text.split("\n");
  const matcher = buildMatcher(question);
  const sentences: { text: string; line: number; section: number; terms: ReadonlySet<string>; prose: boolean }[] = [];
  const headingTerms: ReadonlySet<string>[] = [new Set()];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^#{1,6}\s/.test(line)) {
      headingTerms.push(matcher.matchLine(line));
      continue;
    }
    for (const raw of line.split(/(?<=[.!?])\s+/)) {
      const t = raw.trim();
      if (t.length < 20) continue; // skip nav crumbs / fragments
      sentences.push({ text: t, line: i, section: headingTerms.length - 1, terms: matcher.matchLine(t), prose: PROSE_END.test(t) });
    }
  }
  if (!sentences.length) return cutText(lines.slice(0, 4).join(" "), maxChars).trim();

  // How rare each term is here: an inverse document frequency over the sentences.
  const df = new Map<string, number>();
  for (const s of sentences) for (const t of s.terms) df.set(t, (df.get(t) ?? 0) + 1);
  const weight = (t: string) => Math.log(1 + sentences.length / (df.get(t) ?? 0.5));

  let best: { start: number; end: number; score: number; prose: number } | undefined;
  for (let start = 0; start < sentences.length; start++) {
    // A passage opens on a sentence that matches: one that opens on filler
    // spends the budget on it.
    if (!sentences[start]!.terms.size) continue;
    const section = sentences[start]!.section;
    // Terms some sentence of the passage holds, and those a prose one does.
    const held = new Set<string>();
    const inProse = new Set<string>();
    let prose = 0;
    let chars = 0;
    for (let end = start; end < sentences.length && end - start < maxSentences; end++) {
      const s = sentences[end]!;
      if (s.section !== section || (end > start && chars + s.text.length > maxChars)) break;
      chars += s.text.length + 1;
      for (const t of s.terms) {
        held.add(t);
        if (s.prose) inProse.add(t);
      }
      let score = 0;
      // A term only a fragment holds — an infobox cell, a table row, a nav
      // label — counts half: the same words in a sentence say something.
      for (const t of held) score += inProse.has(t) ? weight(t) : weight(t) / 2;
      for (const t of headingTerms[section]!) score += weight(t);
      if (s.prose) prose++;
      // An equal score goes to the passage with more sentences in it (the lead,
      // not the infobox above it), then to the earlier, shorter one.
      if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && prose > best.prose)) best = { start, end, score, prose };
    }
  }
  const { start, end } = best ?? { start: 0, end: Math.min(sentences.length, maxSentences) - 1 };
  const seen = new Set<string>();
  const chosen = sentences.slice(start, end + 1).filter((s) => !seen.has(s.text) && seen.add(s.text));
  const heading = nearestHeading(lines, chosen[0]!.line);
  const passage = chosen.map((s) => s.text).join(" ");
  const lead = heading && !passage.startsWith(heading) ? `${heading} — ` : "";
  // A sentence longer than the snippet is cut around what it matches.
  const from = cutAround(chosen[0]!.text, Math.max(1, maxChars - lead.length), (piece) => matcher.matchLine(piece).size);
  const out = lead + passage.slice(from);
  return cutText(out, maxChars).trim();
}

// Back-compat alias — a short query-focused excerpt. Kept so existing callers
// (gather hydration, dossier digest, generic backend) are unchanged.
export function bestExcerpt(text: string, question: string, maxChars = 360): string {
  return focusedSnippet(text, question, { maxChars, maxSentences: 2 });
}

// Cap an extract's length according to depth, so standard runs stay readable
// and deep runs keep everything. Always keeps whole lines.
export function capExtract(text: string, depth: "summary" | "standard" | "deep"): string {
  const cap = depth === "deep" ? Infinity : depth === "standard" ? 8000 : 4000;
  if (text.length <= cap) return text;
  const slice = cutText(text, cap);
  const lastNl = slice.lastIndexOf("\n");
  return (lastNl > cap * 0.6 ? slice.slice(0, lastNl) : slice) + "\n\n… [truncated]";
}
