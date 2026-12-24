// Being a good guest, and walking a site on purpose.
//
// Two things that belong together, because the second is the reason the first
// finally has to be enforced rather than merely parsed.
//
// The politeness half closes a gap that has been open since robots.txt landed:
// `Robots.crawlDelayMs` is read out of the file and NOTHING has ever applied
// it. Meanwhile src/pool.ts bounds concurrency globally, so ten URLs that
// happen to share a host all leave at once — which is exactly the shape that
// earns a 429, and the shape a `Crawl-delay` exists to prevent. A per-host
// token bucket makes the delay a property of the fetch rather than a number
// sitting in a struct.
//
// The walking half is the caller robots.txt has always been waiting for.
// SKILL.md draws the line: following one citation is not crawling, so `fetch`
// deliberately does not consult robots — but ENUMERATING a site is, and a
// caller that enumerates should ask. `crawlSite` is that caller, so it asks at
// every hop, and it is bounded in four independent ways because an unbounded
// crawl is the one operation here that can inconvenience somebody else's
// server.

import { envFlag, envInt, envName, MAX_TIMER_MS } from "./brand.js";
import { cacheMode } from "./cache-mode.js";
import { decodeEntities, type ExtractResult, fetchAndExtract, type HiddenText, sleep } from "./fetch.js";
import { fetchSitemap, type Sitemap } from "./feed.js";
import { mapLimit } from "./pool.js";
import { dropElements, htmlAttributes, RAW_TEXT_ELEMENTS, TAG_REST } from "./html.js";
import { documentBaseUrl } from "./markdown.js";
import { fetchRobots, isAllowed, type Robots } from "./robots.js";
import { escapeRegExp } from "./text.js";
import { canonicalizeUrl } from "./url.js";
import { type FirecrawlCrawlDoc, type FirecrawlOptions, firecrawlBase, firecrawlEngine, firecrawlReady, runFirecrawlCrawl } from "./firecrawl.js";

// ── Per-host politeness ─────────────────────────────────────────────────────

/** Next allowed departure time per host, in ms since the epoch. */
const nextFree = new Map<string, number>();
/** Until when a host asked us to stay away (Retry-After), in ms since the epoch. */
const holdUntil = new Map<string, number>();

/** Test seam. Never call this from product code — in-flight waiters would bunch up. */
export function resetHostSchedule(): void {
  nextFree.clear();
  holdUntil.clear();
}

// setTimeout holds at most MAX_TIMER_MS; a longer delay fires after 1 ms with a
// warning, so a site asking for a very long wait would get none at all.
async function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  for (let left = ms; left > 0 && !signal?.aborted; left -= MAX_TIMER_MS) await sleep(Math.min(left, MAX_TIMER_MS), signal);
}

/**
 * The floor between two requests to the SAME host, when robots.txt declares no
 * `Crawl-delay` of its own.
 *
 * Deliberately the same knob `httpGet` already used for its inter-request
 * pause, so a consumer that had tuned politeness keeps one number to tune.
 */
export function hostDelayMs(): number {
  return envInt("POLITE_DELAY_MS", 400, 0, 5000);
}

/**
 * The longest `Crawl-delay` a crawl will wait out (`<PREFIX>_MAX_CRAWL_DELAY_MS`,
 * default 60 s). A host that asks for more is not crawled, and a note says so:
 * `Crawl-delay: 3600` honoured literally stalls a walk for an hour per page,
 * and none of the ways of not honouring it is polite.
 */
export function maxCrawlDelayMs(): number {
  return envInt("MAX_CRAWL_DELAY_MS", 60_000, 0, MAX_TIMER_MS);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Forget the hosts whose slot and hold are both in the past: they constrain
 * nothing. Without it a long-lived MCP server kept an entry for every host it
 * ever crawled. Only past a few hundred, so a crawl never pays for it.
 */
function pruneHostSchedule(now: number): void {
  if (nextFree.size + holdUntil.size < HOST_SCHEDULE_PRUNE_AT) return;
  for (const [h, at] of nextFree) if (at <= now && (holdUntil.get(h) ?? 0) <= now) nextFree.delete(h);
  for (const [h, at] of holdUntil) if (at <= now) holdUntil.delete(h);
}
const HOST_SCHEDULE_PRUNE_AT = 512;

/**
 * Wait until this host is willing to hear from us again, then claim the slot.
 *
 * The claim happens BEFORE the await returns, so two concurrent callers for one
 * host serialise instead of both reading the same free time and departing
 * together — which is the bug a naive "sleep if too soon" has, and the one that
 * makes a rate limiter look like it works right up until the pool widens.
 *
 * A back-off (backOffHost) holds every departure, with or without a delay, and
 * is checked again after each sleep: a slot claimed before the server said
 * "not now" must not go out inside the window it asked for.
 *
 * Different hosts never wait on each other: the whole point is to keep
 * concurrency high across a candidate list while staying single-file per site.
 *
 * `signal` ends the wait early, and the caller must then not send: the slot
 * stays claimed, which errs on the polite side, and the time returned is the
 * time actually waited.
 */
export async function awaitHostSlot(url: string, delayMs: number = hostDelayMs(), now: number = Date.now(), signal?: AbortSignal): Promise<number> {
  const host = hostOf(url);
  if (!host) return 0;
  pruneHostSchedule(now);
  const spaced = delayMs > 0;
  let waited = 0;
  let t = now;
  for (;;) {
    const hold = holdUntil.get(host) ?? 0;
    const free = spaced ? Math.max(nextFree.get(host) ?? 0, hold) : hold;
    const wait = Math.max(0, free - t);
    if (spaced) nextFree.set(host, Math.max(free, t) + delayMs);
    if (wait === 0 || signal?.aborted) return waited;
    const started = Date.now();
    await sleepFor(wait, signal);
    if (signal?.aborted) return waited + Math.min(wait, Math.max(0, Date.now() - started));
    waited += wait;
    t = Date.now();
    if ((holdUntil.get(host) ?? 0) <= t) return waited;
  }
}

/**
 * Hold a host's departures for `ms` — what a `Retry-After` means.
 *
 * `httpGet` already honours Retry-After for the request that received it; this
 * is how that answer applies to every OTHER request queued for the same host,
 * which is the difference between backing off and backing off once.
 */
export function backOffHost(url: string, ms: number, now: number = Date.now()): void {
  const host = hostOf(url);
  if (!host || !(ms > 0)) return;
  holdUntil.set(host, Math.max(holdUntil.get(host) ?? 0, now + ms));
}

// ── Walking a site ──────────────────────────────────────────────────────────

export interface CrawlOptions extends FirecrawlOptions {
  /**
   * Ceiling on pages RETURNED. Required in spirit; defaulted low on purpose.
   *
   * A URL that yields no readable text costs a request but no slot, so the walk
   * goes on to the next URL rather than hand back a fraction of the asked-for
   * pages — up to `maxRequests`, which is what keeps a site answering 404s from
   * being asked for every URL its sitemap lists.
   */
  maxPages?: number;
  /**
   * Ceiling on page REQUESTS, failed ones included (default 3 × maxPages).
   * robots.txt and sitemap reads are not counted here: they are bounded on
   * their own, one per origin and a few documents. Firecrawl Local cannot be
   * held to it, so a finite one set here keeps the walk built in.
   */
  maxRequests?: number;
  /**
   * How many links deep to follow. The seed is depth 0. On every ceiling here,
   * `Infinity` is no ceiling and a value that is not a number is the default.
   */
  maxDepth?: number;
  /**
   * Leave the crawl's origin. Off by default — a crawl that wanders is not a
   * site walk. The origin is the seed's, or wherever the seed's own redirect
   * lands (http→https, apex→www): that is the site the caller named.
   */
  crossOrigin?: boolean;
  /**
   * Seed the frontier from the site's sitemap as well as the seed page. Default
   * true. For a seed below the root (`/docs/`, or `/docs`), only the sitemap's
   * entries under that path are taken, after the seed's own links.
   */
  useSitemap?: boolean;
  /** Only follow URLs whose path starts with this (`/docs/`): links and sitemap entries alike. The seed itself is always read. */
  prefix?: string;
  /** Ignore robots.txt. For a site you own, and named so it cannot happen by accident. */
  ignoreRobots?: boolean;
  /**
   * The caller's own policy, asked before every request the crawl makes —
   * each page and each of its redirects, robots.txt, the sitemaps. A URL it
   * refuses is not requested, and a note says so. How a server that refuses
   * private addresses keeps a crawl from walking into them.
   */
  authorizeUrl?: (url: string) => Promise<boolean>;
  /**
   * Per-host delay override. Otherwise robots' own Crawl-delay, else
   * hostDelayMs(). Only a walk whose delay comes out at 0 is handed to
   * Firecrawl Local (see crawlSite).
   */
  delayMs?: number;
  /**
   * Called as each page lands, so a caller can stream rather than wait for the
   * whole walk. Fires in the same order as `pages`: frontier order on the
   * built-in walk, however the fetches interleaved; the order pages finished
   * when Firecrawl Local walked the site (see crawlSite).
   */
  onPage?(page: CrawledPage): void;
  /**
   * Stops the walk: the page requests in flight are abandoned, none starts
   * after, and what was still queued comes back in `pending` with a note. A
   * caller that gave up must not leave a site still being walked for it.
   */
  signal?: AbortSignal;
}

export interface CrawledPage {
  url: string;
  depth: number;
  title?: string;
  text: string;
  extractor: string;
  /** Links found on this page, already absolute and canonicalised. */
  links: string[];
  /** Text the page hides and that `text` leaves out (see ExtractResult). */
  hiddenDropped?: HiddenText;
}

export interface CrawlResult {
  pages: CrawledPage[];
  /** URLs that were in scope but never fetched — the budget ran out. */
  pending: string[];
  /** URLs robots.txt refused. Reported rather than hidden: a silent skip reads as "not there". */
  disallowed: string[];
  notes: string[];
}

// The opening tags that carry a page's links. Quote-aware, and linear for the
// reason TAG_RE in html.ts is: an unquoted run stops at `<` as well as `>`, so
// each opener is one short look. `<a\b[^>]*?\bhref…` rescanned to the end of
// the page from every `<a` start on a page of unclosed ones — 400 KB of `<a x`
// took ten seconds of CPU.
const LINK_TAG_RE = new RegExp(`<(a|area)(?=[\\s/>])${TAG_REST}`, "gi");

// Anchors that are not on the page: inside a script's strings, a style, an
// inert <template>. Comments go in the same pass (see dropElements).
const INERT_ELEMENTS = ["script", "style", "template"];

/**
 * Absolute, canonical links out of a page's HTML: `<a href>` and `<area href>`,
 * resolved against the page's `<base href>` when it has one.
 *
 * Attributes are read by exact name, quoted or not — `href=/about` is valid
 * HTML that minifiers emit everywhere, and a `data-href` is not an `href`.
 */
export function linksFrom(html: string, baseUrl: string): string[] {
  // The first <base href> sets the document's base, wherever it sits relative
  // to the links — the rule the Markdown writer reads it by, so a data: or
  // javascript: base is ignored here too. Taken as the base, it made every
  // relative link fail to resolve and the crawl never followed the page.
  const base = documentBaseUrl(html, baseUrl) ?? baseUrl;
  const hrefs: string[] = [];
  for (const m of dropElements(html, INERT_ELEMENTS, RAW_TEXT_ELEMENTS).matchAll(LINK_TAG_RE)) {
    const href = htmlAttributes(m[0]).get("href");
    if (href !== undefined) hrefs.push(decodeEntities(href).trim());
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of hrefs) {
    if (!raw || raw.startsWith("#")) continue;
    // A mailto:, tel: or javascript: href is not a page. `new URL` would happily
    // accept the first two and hand back something no fetch can use.
    if (/^(mailto|tel|javascript|data):/i.test(raw)) continue;
    try {
      const abs = new URL(raw, base);
      if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
      abs.hash = "";
      const canon = canonicalizeUrl(abs.href);
      if (!seen.has(canon)) {
        seen.add(canon);
        out.push(abs.href);
      }
    } catch {
      /* a malformed href is not a link */
    }
  }
  return out;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host === y.host;
  } catch {
    return false;
  }
}

/** The same site under another spelling: `http:` upgraded to `https:`, or with or without `www.`. */
function sameSite(url: string, origin: string): boolean {
  try {
    const a = new URL(url);
    const b = new URL(origin);
    const bare = (host: string) => host.replace(/^www\./, "");
    const scheme = a.protocol === b.protocol || (b.protocol === "http:" && a.protocol === "https:");
    return scheme && a.port === b.port && bare(a.hostname) === bare(b.hostname);
  } catch {
    return false;
  }
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/**
 * The part of a site a seed names: `/docs/` for `/docs/`, `/docs` or
 * `/docs/intro.html`; `/` for the root. A last segment without an extension
 * reads as a directory, since that is how a section is usually linked.
 */
function sectionOf(url: string): string {
  const path = pathOf(url) || "/";
  const cut = path.lastIndexOf("/");
  const last = path.slice(cut + 1);
  return last && !last.includes(".") ? `${path}/` : path.slice(0, cut + 1);
}

// Links a crawl never spends a request on: images, media, fonts, archives and
// executables are not pages, and at best cost a request to learn so. PDFs and
// office documents are documents, and stay. So do paths ending in .js, .css or
// .map: these come from <a href>, which a script or a stylesheet almost never
// is, while /wiki/Node.js and github.com/vercel/next.js are pages — skipping
// them saved nothing and dropped real ones. A real script costs one request.
const NOT_A_PAGE_RE =
  /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|tiff?|heic|mp3|m4a|aac|ogg|oga|opus|wav|flac|mp4|m4v|mov|avi|wmv|mkv|webm|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|rar|tar|dmg|iso|exe|msi|apk|deb|rpm)$/i;

/**
 * How many pages a crawl keeps in flight at once (`<PREFIX>_CRAWL_CONCURRENCY`,
 * default 4, 1–16). Per-host politeness still serialises DEPARTURES to one
 * host through `awaitHostSlot`; this only lets the responses overlap.
 */
export function crawlConcurrency(): number {
  return envInt("CRAWL_CONCURRENCY", 4, 1, 16);
}

interface Frontier {
  url: string;
  depth: number;
}

/**
 * A whole number from a caller's option, or the default when it is absent or
 * not a number. Infinity is a number — the caller asked for no ceiling — and
 * stays one: read as absent, it quietly became the default.
 */
function whole(n: number | undefined, fallback: number, min: number): number {
  return typeof n === "number" && !Number.isNaN(n) ? Math.max(min, Math.floor(n)) : fallback;
}

const seconds = (ms: number) => `${ms / 1000} s`;

// ── Handing the walk to Firecrawl Local ─────────────────────────────────────

/**
 * The Firecrawl Local instance this crawl may be handed to, or undefined when
 * the built-in walk must do it. Only the bounds Local can keep qualify: no
 * cross-origin walk (it reads robots.txt for the seed's origin only), no
 * caller policy (it follows links and redirects no hook reaches), a finite
 * page budget, and no request ceiling of the caller's own. The caller has
 * already checked the delay (see crawlSite). On the default base an installed
 * Firecrawl Local is started first (firecrawlReady).
 */
async function localCrawlTarget(opts: CrawlOptions, maxPages: number): Promise<{ base: string; version?: string } | undefined> {
  if (opts.crossOrigin || opts.authorizeUrl || opts.signal?.aborted || !Number.isFinite(maxPages) || cacheMode().offline) return undefined;
  if (typeof opts.maxRequests === "number" && Number.isFinite(opts.maxRequests)) return undefined;
  const base = firecrawlBase(opts);
  if (!base || !(await firecrawlReady(base, opts))) return undefined;
  const engine = await firecrawlEngine(base);
  if (engine.kind !== "firecrawl-local") return undefined;
  return { base, ...(engine.version ? { version: engine.version } : {}) };
}

/**
 * robots.txt Disallow rules as the path regexes Local's `excludePaths` takes,
 * so it does not fetch what we would refuse — its own robots.txt reading is
 * for its own agent token, `FirecrawlLocal`, not ours. Only when the group has
 * no Allow rule: an Allow carves an exception a list of exclusions cannot say,
 * and those pages are judged again when they come back anyway.
 */
function robotsExcludes(robots: Robots): string[] {
  if (robots.rules.some((r) => r.allow)) return [];
  return robots.rules
    .filter((r) => r.path !== "")
    .map((r) => {
      const anchored = r.path.endsWith("$");
      const body = (anchored ? r.path.slice(0, -1) : r.path).split("*").map(escapeRegExp).join(".*");
      return `^${body}${anchored ? "$" : ""}`;
    });
}

interface HandOff {
  base: string;
  version?: string;
  opts: CrawlOptions;
  maxPages: number;
  maxDepth: number;
  prefix?: string;
  section: string;
  seedOrigin: string;
  robots: Robots;
  robotsFor: (url: string) => Promise<Robots>;
}

type HandOffResult = { pages: CrawledPage[]; pending: string[]; disallowed: string[]; notes: string[]; origin: string } | { fallback?: string };

/** Links as linksFrom gives them: absolute http(s), no fragment, each page once. */
function cleanLinks(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const href of raw) {
    try {
      const u = new URL(href);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      u.hash = "";
      const canon = canonicalizeUrl(u.href);
      if (seen.has(canon)) continue;
      seen.add(canon);
      out.push(u.href);
    } catch {
      /* not a link */
    }
  }
  return out;
}

/**
 * Walk the site on Firecrawl Local, under this crawl's rules. Returns the walk,
 * or `{ fallback }` when it produced nothing and the built-in walk should run —
 * with a note only when Local was reached, since an instance that vanished
 * between the probe and the POST is the same as no instance.
 */
async function handOffToLocal(seed: string, h: HandOff): Promise<HandOffResult> {
  const { opts, maxPages, maxDepth, prefix } = h;
  const ignoreRobots = opts.ignoreRobots === true || envFlag("NO_ROBOTS");
  // The sitemap seeds Local's frontier ahead of the seed's links, and Local
  // can narrow it only by `includePaths` — which would narrow the links too.
  // So a seed below the root with no prefix goes without it, rather than spend
  // the budget aimed at /docs/ on the shop. A depth-0 or one-page walk has no
  // room for it, as on the built-in walk.
  const wantSitemap = opts.useSitemap !== false && maxDepth > 0 && maxPages > 1 && (prefix !== undefined || h.section === "/");
  const excludes = ignoreRobots ? [] : robotsExcludes(h.robots);
  const body: Record<string, unknown> = {
    url: seed,
    limit: maxPages,
    ...(Number.isFinite(maxDepth) ? { maxDiscoveryDepth: maxDepth } : {}),
    ...(prefix ? { includePaths: [`^${escapeRegExp(prefix)}`] } : {}),
    ...(excludes.length ? { excludePaths: excludes } : {}),
    // Local's own scope keeps a walk under the seed's directory; ours does not
    // (only `prefix` narrows it), so its scope is the whole origin and the
    // prefix goes in `includePaths`, which it does not apply to the seed.
    crawlEntireDomain: true,
    sitemap: wantSitemap ? "include" : "skip",
    ignoreRobotsTxt: ignoreRobots,
    // No `delay`: a walk is only handed over when there is none to wait, and
    // any `delay` at all, 0 included, makes Local fetch one page at a time.
    maxConcurrency: crawlConcurrency(),
    scrapeOptions: { formats: ["markdown", "links"], onlyMainContent: true },
  };

  const pages: CrawledPage[] = [];
  const notes: string[] = [];
  const disallowed: string[] = [];
  const refused = new Set<string>();
  const disallow = (url: string): void => {
    if (refused.has(url)) return;
    refused.add(url);
    disallowed.push(url);
  };
  const seedCanon = canonicalizeUrl(seed);
  let origin = h.seedOrigin;
  // Until the seed's own page is in, which origin the walk is on is not
  // settled (it moves when the seed redirects), so pages wait for it.
  let settled = false;
  const held: FirecrawlCrawlDoc[] = [];
  const read = new Set<string>();
  // The shortest link path known to each URL: what `depth` is, computed from
  // the pages already in. A parent always finishes before Local enqueues its
  // children, so it is known when they arrive.
  const linkDepth = new Map<string, number>();
  // In-scope links of pages that could still lead further: what the walk would
  // have queued, so what is left of it is `pending`.
  const queued = new Map<string, string>();
  const inScope = (url: string): boolean => {
    if (!sameOrigin(url, origin)) return false;
    const path = pathOf(url);
    return (!prefix || path.startsWith(prefix)) && !NOT_A_PAGE_RE.test(path);
  };

  const take = async (doc: FirecrawlCrawlDoc, isSeed: boolean): Promise<void> => {
    const asked = doc.asked;
    if (!doc.page) {
      notes.push(`${asked ?? "a page"}: Firecrawl Local returned no readable text.`);
      return;
    }
    const url = doc.page.finalUrl ?? doc.page.sourceURL ?? asked;
    if (!url) return;
    if (!isSeed && !sameOrigin(url, origin)) {
      notes.push(`${url}: destination is outside the crawl origin.`);
      return;
    }
    if (!ignoreRobots && !isAllowed(await h.robotsFor(url), url)) {
      disallow(url);
      return;
    }
    const canon = canonicalizeUrl(url);
    if (read.has(canon)) {
      notes.push(`${asked ?? url} redirected to ${url}, already read.`);
      return;
    }
    if (pages.length >= maxPages) return;
    read.add(canon);
    queued.delete(canon);
    if (asked) queued.delete(canonicalizeUrl(asked));
    // Known by no page in: a sitemap entry, which the built-in walk seeds at 1.
    const known = [linkDepth.get(canon), asked ? linkDepth.get(canonicalizeUrl(asked)) : undefined].filter((d): d is number => d !== undefined);
    const depth = isSeed ? 0 : known.length ? Math.min(...known) : 1;
    const links = cleanLinks(doc.links);
    for (const link of links) {
      const c = canonicalizeUrl(link);
      if (depth + 1 < (linkDepth.get(c) ?? Number.POSITIVE_INFINITY)) linkDepth.set(c, depth + 1);
      if (depth < maxDepth && !read.has(c) && inScope(link)) queued.set(c, link);
    }
    const page: CrawledPage = {
      url,
      depth,
      ...(doc.page.title ? { title: doc.page.title } : {}),
      text: doc.page.markdown,
      extractor: "firecrawl-local",
      links,
    };
    pages.push(page);
    opts.onPage?.(page);
  };

  const settle = async (): Promise<void> => {
    settled = true;
    for (const doc of held.splice(0)) await take(doc, false);
  };

  const run = await runFirecrawlCrawl(h.base, body, {
    signal: opts.signal,
    // A minute and a half with nothing new is a job that is not coming back.
    stallMs: 90_000,
    timeoutMs: 60_000 + maxPages * 30_000,
    onDoc: async (doc) => {
      const isSeed = !settled && doc.asked !== undefined && canonicalizeUrl(doc.asked) === seedCanon;
      if (isSeed) {
        const landed = doc.page?.finalUrl;
        const moved = landed ? originOf(landed) : undefined;
        if (moved && moved !== origin) {
          origin = moved;
          notes.push(`the seed redirected to ${landed}, so the walk stays on ${moved}.`);
        }
        await take(doc, true);
        await settle();
        return;
      }
      if (!settled) held.push(doc);
      else await take(doc, false);
    },
  });
  if (!settled) await settle();

  if (!run.started) {
    // Status 0: nothing answered the POST, which is no instance at all.
    if (opts.signal?.aborted || !run.status) return {};
    return { fallback: `Firecrawl Local at ${h.base} refused the crawl (HTTP ${run.status}${run.why ? `: ${run.why}` : ""}) — walked the site without it.` };
  }

  const failures = run.errors.map((e) => (e.url ? `${e.url}: ${e.error}` : `Firecrawl Local: ${e.error}`));
  if (!pages.length && run.end !== "aborted") {
    const why = run.why ?? (failures.length ? failures.slice(0, 3).join("; ") : `the job ended ${run.end} with no page`);
    return { fallback: `Firecrawl Local at ${h.base} produced no page (${why}) — walked the site without it.` };
  }

  const lead = `walked by Firecrawl Local${h.version ? ` ${h.version}` : ""} at ${h.base}, ${crawlConcurrency()} requests in flight (no per-host delay).`;
  notes.unshift(lead);
  notes.push(...failures);

  // What the walk found and never read. When the job ran to its end under the
  // budget, an unread link our robots.txt refuses is one the walk was kept away
  // from (excludePaths), which is what `disallowed` reports; otherwise nothing
  // is judged that was never going to be fetched.
  const ranOut = pages.length >= maxPages || run.end !== "completed";
  const home = ignoreRobots ? undefined : await h.robotsFor(origin);
  const pending: string[] = [];
  for (const url of queued.values()) {
    if (!ranOut && home && !isAllowed(home, url)) disallow(url);
    else pending.push(url);
  }
  const left = pending.length ? ` with ${pending.length} URL(s) still queued` : "";
  if (run.end === "aborted") notes.push(`cancelled after ${pages.length} page(s) from Firecrawl Local.`);
  else if (run.end === "stalled") notes.push(`Firecrawl Local's crawl was cancelled: ${run.why ?? "it ran too long"}${left}.`);
  else if (run.end === "lost") notes.push(`Firecrawl Local stopped answering (${run.why ?? "no response"}) after ${pages.length} page(s)${left}.`);
  else if (run.end === "cancelled") notes.push(`Firecrawl Local's crawl was cancelled by someone else after ${pages.length} page(s)${left}.`);
  else if (pages.length >= maxPages && pending.length) notes.push(`stopped at the ${maxPages}-page budget${left}.`);
  return { pages, pending, disallowed, notes, origin };
}

/**
 * Walk a site from a seed, breadth-first.
 *
 * Bounded four independent ways — pages, requests, depth, and origin — because
 * any one of them alone leaves a hole: a depth limit still admits a
 * combinatorial frontier, a page limit alone will spend the whole budget on a
 * paginated archive and keeps asking while every answer fails, and none of
 * them stops a link out to an unrelated host.
 *
 * robots.txt is consulted at EVERY hop, not once for the seed, and per ORIGIN
 * when the walk crosses one. That is the difference between this and `fetch`,
 * and it is deliberate: `fetch` follows a URL the caller was handed, which is
 * not crawling; this enumerates, which is. A refused URL is reported in
 * `disallowed` rather than dropped, because a silent skip is indistinguishable
 * from a page that does not exist. A robots.txt that errors stops the walk
 * before it starts (RFC 9309 §2.3.1.4), and so does a Crawl-delay over
 * `maxCrawlDelayMs()`.
 *
 * Breadth-first, so a shallow budget returns the pages nearest the seed — the
 * ones a reader would have reached first — rather than one deep spur. Each
 * depth is fetched as one wave with `crawlConcurrency()` pages in flight, and
 * `pages` keeps frontier order regardless of which answer came back first.
 *
 * When the Firecrawl instance is Firecrawl Local (`firecrawlEngine`) AND the
 * per-host delay this walk would keep is 0 (`delayMs`, else the robots.txt
 * Crawl-delay, else `hostDelayMs()` — `<PREFIX>_POLITE_DELAY_MS=0` on a site
 * you own), the walk is handed to its `/v2/crawl` instead, with
 * the same bounds: our robots.txt is read first and decides the seed, and every
 * page it returns is judged again against it and the crawl's origin. Pages come
 * back as Local's main-content Markdown, with `extractor: "firecrawl-local"`.
 *
 * Only at zero delay, because only there is it faster. Given any `delay`, Local
 * fetches ONE page at a time and waits the page's latency plus the delay before
 * the next; this walk spaces DEPARTURES `delay` apart but keeps
 * `crawlConcurrency()` responses in flight. Measured on a real site (20 pages
 * of docs.python.org, 400 ms delay): 9.3 s handed to Local, 7.4 s walked here,
 * the same 18 URLs. At delay 0 Local runs `maxConcurrency` requests in parallel,
 * which is where its speed is. Local refuses private addresses (127.0.0.1, a
 * LAN host) by default; such a job falls back to this walk with Local's reason
 * as a note. On the default base an installed Firecrawl Local is started for
 * the hand-off (firecrawlReady). What differs, and is kept:
 *   - Local has no request ceiling: a failed page costs it nothing, so the
 *     3 × maxPages bound is not enforced (a finite `maxRequests` set by the
 *     caller keeps the walk built in);
 *   - `pages` and `onPage` follow the order pages finished, not frontier order,
 *     and `depth` is the shortest link path among the pages returned (1 for a
 *     page reached only from the sitemap);
 *   - Local skips PDFs and office documents, which the built-in walk reads;
 *   - a seed below the root with no `prefix` is walked without its sitemap,
 *     which Local cannot narrow to the seed's section.
 * It is not used with `crossOrigin` (Local reads robots.txt for the seed's
 * origin only) nor with `authorizeUrl` (Local follows links and redirects no
 * hook of ours reaches — the reason a guarded fetch never uses Firecrawl). A
 * job Local refuses, or that ends with no page, falls back to the built-in walk
 * with a note.
 */
export async function crawlSite(seed: string, opts: CrawlOptions = {}): Promise<CrawlResult> {
  const maxPages = whole(opts.maxPages, 20, 1);
  const maxDepth = whole(opts.maxDepth, 2, 0);
  const maxRequests = whole(opts.maxRequests, maxPages * 3, 1);
  const delayOverride = opts.delayMs !== undefined && Number.isFinite(opts.delayMs) ? Math.max(0, opts.delayMs) : undefined;
  const prefix = opts.prefix ? pathOf(`http://x${opts.prefix.startsWith("/") ? "" : "/"}${opts.prefix}`) || undefined : undefined;
  const width = crawlConcurrency();
  const notes: string[] = [];
  const disallowed: string[] = [];
  // Each refused URL once. A redirect destination is never `seen`, so a page
  // redirecting into a refused path and a later link to that path both got here.
  const refused = new Set<string>();
  const disallow = (url: string): void => {
    if (refused.has(url)) return;
    refused.add(url);
    disallowed.push(url);
  };
  const pages: CrawledPage[] = [];

  // The crawl's origin, and the part of it the seed names. The origin moves
  // once, when the seed answers from somewhere else: that is where the site
  // lives. A section follows the seed's redirect too (/docs → /docs/), but a
  // root seed stays the whole site wherever `/` sends it (/en/, /home).
  const seedOrigin = originOf(seed);
  if (!seedOrigin) return { pages, pending: [], disallowed, notes: [`${seed} is not a URL.`] };
  let origin = seedOrigin;
  let section = sectionOf(seed);
  const inScope = (url: string) => opts.crossOrigin === true || sameOrigin(url, origin);

  // robots.txt is read PER ORIGIN, memoised in fetchRobots: a cross-origin walk
  // used to apply the seed's file to every other host and never read theirs.
  // Its own redirects may stay within its site (http→https, apex↔www, which is
  // how most sites answer) but not leave it — and the authorizer never asks
  // robots.txt whether it may fetch itself. One per origin, so the memo, which
  // is kept per authorizer, is shared by every page of that origin.
  // The caller's own policy comes before the crawl's: a URL it refuses is not
  // asked for at all — robots.txt, sitemaps and redirect hops included.
  const permitted = async (url: string): Promise<boolean> => {
    if (!opts.authorizeUrl || (await opts.authorizeUrl(url))) return true;
    notes.push(`${url}: refused by the caller's policy.`);
    return false;
  };

  const NONE: Robots = { rules: [], sitemaps: [], absent: true };
  const robotsPolicy = new Map<string, (url: string) => Promise<boolean>>();
  const robotsFor = (url: string): Promise<Robots> => {
    if (opts.ignoreRobots) return Promise.resolve(NONE);
    const home = originOf(url) ?? "";
    let authorize = robotsPolicy.get(home);
    if (!authorize) {
      authorize = async (target: string) => {
        if (!(await permitted(target))) return false;
        if (sameSite(target, home) || inScope(target)) return true;
        notes.push(`${target}: destination is outside the crawl origin.`);
        return false;
      };
      robotsPolicy.set(home, authorize);
    }
    return fetchRobots(url, { authorizeUrl: authorize });
  };

  const ceiling = maxCrawlDelayMs();
  const tooSlow = new Set<string>();
  // A Crawl-delay past the ceiling is refused rather than slept through: an
  // hour between two requests is not a crawl, and quietly honouring less than
  // the site asked for is not polite.
  const refusesDelay = (url: string, r: Robots): boolean => {
    if (delayOverride !== undefined || r.crawlDelayMs === undefined || r.crawlDelayMs <= ceiling) return false;
    const home = originOf(url) ?? url;
    if (!tooSlow.has(home)) {
      tooSlow.add(home);
      notes.push(
        `${home} asks for a Crawl-delay of ${seconds(r.crawlDelayMs)} between requests — over the ${seconds(ceiling)} this crawl will wait ` +
          `(${envName("MAX_CRAWL_DELAY_MS")}), so none of its pages were fetched.`,
      );
    }
    return true;
  };
  const delayFor = (r: Robots) => delayOverride ?? r.crawlDelayMs ?? hostDelayMs();
  const unreachable = (home: string, r: Robots) =>
    `robots.txt at ${home} ${r.status ? `answered HTTP ${r.status}` : "did not answer"} — RFC 9309 says to assume nothing may be crawled, so nothing was.`;

  const robots = await robotsFor(seed);
  if (!opts.ignoreRobots && robots.unreachable) return { pages, pending: [seed], disallowed, notes: [...notes, unreachable(seedOrigin, robots)] };
  if (refusesDelay(seed, robots)) return { pages, pending: [seed], disallowed, notes };

  // What governed the walk goes first in the notes: it is read against
  // everything below it. Built once the walk is over, for whichever walked it.
  const policyNotes = async (): Promise<string[]> => {
    const policy: string[] = [];
    if (opts.ignoreRobots) policy.push("robots.txt was not consulted (ignoreRobots) — only correct on a site you own.");
    else if (envFlag("NO_ROBOTS")) policy.push(`robots.txt was not consulted (${envName("NO_ROBOTS")}) — only correct on a site you own.`);
    else {
      const home = await robotsFor(origin);
      if (home.unreachable) policy.push(unreachable(origin, home));
      else if (home.absent) policy.push(`no robots.txt${home.status ? ` (HTTP ${home.status})` : ""} — nothing was refused, but nothing was granted either.`);
      if (home.crawlDelayMs && delayOverride === undefined && home.crawlDelayMs <= ceiling)
        policy.push(`honouring the declared Crawl-delay of ${home.crawlDelayMs}ms.`);
    }
    return policy;
  };

  // Firecrawl Local walks the site instead when it can be held to the same
  // rules and there is no delay to keep — with one, it goes a page at a time
  // and is slower than this walk. The seed itself must be one our robots.txt
  // allows, or the built-in walk says so in its own words.
  const local = delayFor(robots) === 0 ? await localCrawlTarget(opts, maxPages) : undefined;
  if (local && (opts.ignoreRobots || isAllowed(robots, seed))) {
    const handed = await handOffToLocal(seed, {
      ...local,
      opts,
      maxPages,
      maxDepth,
      prefix,
      section,
      seedOrigin,
      robots,
      robotsFor,
    });
    if ("pages" in handed) {
      origin = handed.origin;
      for (const url of handed.disallowed) disallow(url);
      return { pages: handed.pages, pending: handed.pending, disallowed, notes: [...(await policyNotes()), ...notes, ...handed.notes] };
    }
    if (handed.fallback) notes.push(handed.fallback);
  }

  // This runs before the initial request and before each redirect, so a
  // permitted URL cannot redirect the crawler outside its origin or into a
  // robots-refused page. Delays apply to the destination host as well. The
  // seed's own redirects may leave the origin: they are what settles it.
  const authorizeHop = async (url: string, seedHop: boolean): Promise<boolean> => {
    // Cancelled: nothing more is sent, and nothing is judged — fetchOne reads
    // the refusal under an aborted signal as a page left pending.
    if (opts.signal?.aborted) return false;
    if (!(await permitted(url))) return false;
    if (!seedHop && !inScope(url)) {
      notes.push(`${url}: destination is outside the crawl origin.`);
      return false;
    }
    const r = await robotsFor(url);
    if (!opts.ignoreRobots && !isAllowed(r, url)) {
      disallow(url);
      return false;
    }
    if (refusesDelay(url, r)) return false;
    // The politeness wait is the long one — width × Crawl-delay — and a
    // worker that slept it out before noticing the cancel kept a cancelled
    // crawl pending for minutes.
    await awaitHostSlot(url, delayFor(r), Date.now(), opts.signal);
    return !opts.signal?.aborted;
  };
  const authorizeUrl = (url: string) => authorizeHop(url, false);
  const authorizeSeed = (url: string) => authorizeHop(url, true);

  // The sitemap is fetched while the seed is, so a redirect of its own that
  // leaves the seed's literal origin waits for the seed to settle the crawl's.
  let settleSeed!: () => void;
  const seedSettled = new Promise<void>((resolve) => {
    settleSeed = resolve;
  });
  const authorizeSitemap = async (url: string): Promise<boolean> => {
    if (!sameOrigin(url, seedOrigin)) await seedSettled;
    return authorizeUrl(url);
  };
  let rerooted = false;
  const settle = (got: ExtractResult): void => {
    // Status 0 is a refusal or no answer at all, which settles nothing.
    if (got.status > 0) {
      if (section !== "/") section = sectionOf(got.finalUrl);
      const moved = originOf(got.finalUrl);
      if (moved && moved !== origin) {
        origin = moved;
        rerooted = true;
        notes.push(`the seed redirected to ${got.finalUrl}${opts.crossOrigin ? "" : `, so the walk stays on ${moved}`}.`);
      }
    }
    settleSeed();
  };

  const seen = new Set<string>([canonicalizeUrl(seed)]);
  // Canonical URLs of the pages actually read, wherever they were asked for:
  // two links that redirect to one page, or a seed that redirects to a page
  // it links to, would otherwise list it twice.
  const read = new Set<string>();
  let skippedFiles = 0;
  const admit = (url: string, depth: number, into: Frontier[]): boolean => {
    const canon = canonicalizeUrl(url);
    if (seen.has(canon)) return false;
    if (!inScope(url)) return false;
    const path = pathOf(url);
    if (prefix && !path.startsWith(prefix)) return false;
    seen.add(canon);
    if (NOT_A_PAGE_RE.test(path)) {
      skippedFiles++;
      return false;
    }
    into.push({ url, depth });
    return true;
  };

  // The sitemap is the site's own statement of what it wants found, so it is a
  // better frontier than whatever the seed page happens to link to — and it
  // costs one request, which overlaps the seed fetch below. Seeded at depth 1
  // so `maxDepth: 0` still means "the seed page only", and, for a root seed,
  // ahead of the seed's own links so the site's order wins over the page's.
  // For a seed below the root the page's links go first, and only the
  // sitemap's entries in that section are taken: the whole site's list would
  // otherwise spend the budget the caller aimed at /docs/ on the shop. A
  // one-page budget has no room for anything it lists.
  const wantSitemap = opts.useSitemap !== false && maxDepth > 0 && maxPages > 1;
  let sitemap: Promise<Sitemap> | undefined = wantSitemap
    ? fetchSitemap(seed, { sitemaps: robots.sitemaps, authorizeUrl: authorizeSitemap, signal: opts.signal })
    : undefined;
  let sitemapAgain = false;
  let requests = 0;
  let failed = 0;

  const takeSitemap = async (into: Frontier[]): Promise<void> => {
    const sm = await sitemap!;
    sitemap = undefined;
    for (const n of sm.notes ?? []) notes.push(n);
    const scope = prefix ?? (section === "/" ? undefined : section);
    // Only as many entries as the request ceiling could still reach: a 50,000-
    // URL sitemap is not a frontier for a 10-page crawl.
    const room = maxRequests - requests;
    let added = 0;
    let outside = 0;
    let beyond = 0;
    for (const entry of sm.urls) {
      if (scope && !pathOf(entry.loc).startsWith(scope)) outside++;
      else if (added >= room) beyond++;
      else if (admit(entry.loc, 1, into)) added++;
    }
    if (added || outside || beyond) {
      notes.push(
        `seeded ${added} URL(s) from the sitemap` +
          (beyond ? `; ${beyond} more are past this crawl's request ceiling` : "") +
          (outside ? `; ${outside} outside ${scope} were left out` : "") +
          ".",
      );
    }
    // The seed moved to another origin, and the sitemap read for the old one
    // gave nothing there: read the new origin's own, once.
    if (!added && rerooted && !sitemapAgain) {
      sitemapAgain = true;
      const home = origin;
      sitemap = robotsFor(home).then((r) => fetchSitemap(home, { sitemaps: r.sitemaps, authorizeUrl, signal: opts.signal }));
    }
  };

  // `cancelled`: the caller's signal abandoned it, so it was never read — it is
  // pending, not failed.
  type Fetched = { page: CrawledPage } | { note: string; duplicate?: boolean } | { cancelled: true };
  const seedItem: Frontier = { url: seed, depth: 0 };
  const fetchOne = async (item: Frontier): Promise<Fetched> => {
    const isSeed = item === seedItem;
    const got = await fetchAndExtract(item.url, {
      keepHtml: item.depth < maxDepth,
      // A crawl enumerates pages. A video link is read as the page it is: the
      // transcript ladder (yt-dlp, then whisper) would run once per link, in
      // the walk's own worker slots.
      video: false,
      authorizeUrl: isSeed ? authorizeSeed : authorizeUrl,
      // A short Retry-After is waited out and retried inside httpGet; the rest
      // of this host's queue must wait with it, not go out meanwhile.
      onBackOff: (url, ms) => backOffHost(url, ms),
      signal: opts.signal,
    });
    // Capped at a minute: honoured literally, one "come back in an hour" would stall the walk silently for that hour.
    if (got.retryAfterMs) backOffHost(got.finalUrl, Math.min(got.retryAfterMs, 60_000));
    if (isSeed) settle(got);
    if (!got.text && opts.signal?.aborted) return { cancelled: true };
    if (!got.text) return { note: `${item.url}: ${got.note ?? "nothing readable"}` };
    return {
      page: {
        url: got.finalUrl,
        depth: item.depth,
        ...(got.title ? { title: got.title } : {}),
        text: got.text,
        extractor: got.extractor ?? "native",
        links: got.html ? linksFrom(got.html, got.finalUrl) : [],
        ...(got.hiddenDropped ? { hiddenDropped: got.hiddenDropped } : {}),
      },
    };
  };

  // Breadth-first in WAVES: one depth at a time, `width` pages of it in flight,
  // results kept in frontier order so two runs over one site list the same
  // pages in the same order whatever the network did.
  let wave: Frontier[] = [seedItem];
  for (;;) {
    // The frontier ran dry while a sitemap is still to come (the second read,
    // for a seed that moved): it is the only frontier left.
    if (!wave.length && sitemap) await takeSitemap(wave);
    if (!wave.length || pages.length >= maxPages || requests >= maxRequests) break;
    if (opts.signal?.aborted) {
      notes.push(`cancelled after ${requests} page request(s).`);
      break;
    }
    // Read only as far into the wave as the budget can reach. A URL the budget
    // will never get to must not cost its host a robots.txt request, and must
    // be reported as pending rather than judged — asking about a page we were
    // never going to fetch would both contact a host for nothing and turn
    // "we ran out of budget" into "you may not read this".
    //
    // Refused URLs do not spend a slot, so the cursor keeps advancing until the
    // batch is actually full: that is what the sequential loop did when it
    // checked robots at dequeue time. A failed fetch spends a request, and
    // requests are bounded too.
    const room = Math.min(maxPages - pages.length, maxRequests - requests);
    const batch: Frontier[] = [];
    let cursor = 0;
    while (cursor < wave.length && batch.length < room) {
      const slice = wave.slice(cursor, cursor + (room - batch.length));
      // A wave across hosts asks as many of them: no more at once than pages are.
      const files = await mapLimit(slice, width, async (it) => (opts.signal?.aborted ? NONE : robotsFor(it.url)));
      if (opts.signal?.aborted) break;
      slice.forEach((item, i) => {
        if (!opts.ignoreRobots && !isAllowed(files[i]!, item.url)) disallow(item.url);
        else batch.push(item);
      });
      cursor += slice.length;
    }
    if (opts.signal?.aborted) {
      wave = [...batch, ...wave.slice(cursor)];
      continue;
    }
    requests += batch.length;

    // What is left of the wave goes back to the front of the next one: it is
    // still nearer the seed than anything this batch finds, and it is what the
    // caller sees as pending if the budget ends here.
    const leftover = wave.slice(cursor);

    // `onPage` fires in FRONTIER order, not arrival order, even though the
    // fetches overlap: a caller that numbers what it streams must get the same
    // numbering on two runs over one site, and arrival order is whatever the
    // network did that morning. Each page is handed over as soon as everything
    // ahead of it has been, so this still streams rather than waiting for the
    // wave — it just refuses to reorder it. A page already read under another
    // URL is dropped here, in that same order, so which copy counts is stable.
    const settled = new Array<Fetched | undefined>(batch.length);
    let streamed = 0;
    const streamReady = (): void => {
      while (streamed < settled.length && settled[streamed] !== undefined) {
        const i = streamed++;
        const done = settled[i]!;
        if (!("page" in done)) continue;
        const canon = canonicalizeUrl(done.page.url);
        if (read.has(canon)) {
          settled[i] = { note: `${batch[i]!.url} redirected to ${done.page.url}, already read.`, duplicate: true };
          continue;
        }
        read.add(canon);
        seen.add(canon);
        opts.onPage?.(done.page);
      }
    };
    await mapLimit(batch, width, async (item, i) => {
      settled[i] = await fetchOne(item);
      streamReady();
    });
    // The seed was refused by robots, or never reached: nothing moved it.
    settleSeed();

    const parents: CrawledPage[] = [];
    const unread: Frontier[] = [];
    for (const [i, r] of (settled as Fetched[]).entries()) {
      if ("cancelled" in r) {
        unread.push(batch[i]!);
        requests--;
        continue;
      }
      if ("note" in r) {
        notes.push(r.note);
        if (!r.duplicate) failed++;
        continue;
      }
      pages.push(r.page);
      if (r.page.depth < maxDepth) parents.push(r.page);
    }
    const next: Frontier[] = [];
    const rootSeed = section === "/";
    if (sitemap && rootSeed) await takeSitemap(next);
    for (const page of parents) for (const link of page.links) admit(link, page.depth + 1, next);
    if (sitemap && !rootSeed) await takeSitemap(next);
    wave = [...unread, ...leftover, ...next];
  }

  // Say what was left rather than implying the site was exhausted. A budget
  // that ran out and a site that ended look identical from the outside.
  const pending = wave.map((q) => q.url);
  const queued = pending.length ? ` with ${pending.length} URL(s) still queued` : "";
  // A cancelled walk already said why it stopped; the budget did not stop it.
  const budgetStopped = !opts.signal?.aborted;
  if (budgetStopped && pages.length < maxPages && requests >= maxRequests)
    notes.push(`stopped after ${requests} page requests, ${failed} of them failed — the ceiling for a ${maxPages}-page budget${queued}.`);
  else if (budgetStopped && pending.length) notes.push(`stopped at the ${maxPages}-page budget${queued}.`);
  if (skippedFiles) notes.push(`skipped ${skippedFiles} link(s) to images, media, fonts or archives without fetching them.`);
  const hiding = pages.filter((p) => p.hiddenDropped);
  if (hiding.length)
    notes.push(
      `left hidden text that nothing was seen to open out of ${hiding.length} page(s) (${hiding.reduce((n, p) => n + p.hiddenDropped!.chars, 0)} characters; hiddenDropped on each).`,
    );

  return { pages, pending, disallowed, notes: [...(await policyNotes()), ...notes] };
}
