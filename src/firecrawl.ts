import { brand, env, envName } from "./brand.js";
import { cacheMode, offlineRefusal } from "./cache-mode.js";
import { cleanInline, httpJson, readCappedBytes, sleep } from "./fetch.js";
import { baseLang, resolveRegion } from "./locale.js";
import { type AutostartResult, autostartFirecrawlLocal, keepFirecrawlLocalCurrent, resetFirecrawlAutostart, type UpkeepResult } from "./stack.js";
import { trimTrailing } from "./trim.js";

// Self-hosted Firecrawl client — a content-CLEANING layer in front of the
// built-in regex extractor, plus the last rung of the search cascade.
//
// Firecrawl fetches a page with a real headless browser and returns
// main-content markdown. That beats `htmlToText(extractMainHtml(html))` on
// nav/cookie chrome, and it is the only way a JS-rendered page yields any text
// at all. Self-hosted Firecrawl is KEYLESS (`USE_DB_AUTHENTICATION=false`), so
// this stays inside the project's no-keys contract; `/search` is keyless too
// (it cascades Fire-Engine → SearXNG → DuckDuckGo internally).
//
// Bring the stack up with:
//   <cli> firecrawl up      (the engine ships the compose file; see stack.ts)
// or install Firecrawl Local (`cargo install firecrawl-local`) and do nothing
// more: the first page the built-in reader cannot read starts it (see
// firecrawlRole and firecrawlReady). A self-hosted Firecrawl reads every page
// first; Firecrawl Local only rescues the pages the built-in reader could not.
//
// Everything here degrades to a NOTE, never a throw: when Firecrawl is absent
// the caller keeps using the built-in extractor exactly as before.

// The docker-compose stack publishes the API on this port. Like SearXNG's
// localhost:8888, it is a default base rather than opt-in, because it is
// protected by the memoised 2s availability probe below: an absent instance
// costs one cheap connection-refused, then later calls short-circuit.
export const FIRECRAWL_DEFAULT_BASE = "http://localhost:3002";

// The probe's hard ceiling. Deliberately small: a dead localhost must cost
// milliseconds (connection refused), and a blackholed host at most this.
const PROBE_TIMEOUT_MS = 2000;
// How much of a probe's answer is read: more than it is ever judged on.
const PROBE_BODY_BYTES = 4096;
// A scrape drives a real browser, so it needs a far longer budget than a plain
// httpGet. Firecrawl is also told to give up (`timeout` in the request body) so
// it doesn't keep working on a page we stopped waiting for — and to give up
// FIRST, by SERVER_MARGIN_MS: at the same instant, the client aborted a few ms
// before the instance's own 408 for one slow page arrived, and a page that was
// merely slow read as the whole instance gone.
const SCRAPE_TIMEOUT_MS = 45_000;
const SEARCH_TIMEOUT_MS = 30_000;
const SERVER_MARGIN_MS = { scrape: 5_000, search: 2_000 };
// Firecrawl's own server-side page cache: `maxAge` lets it serve a page it
// already scraped within this window instead of re-driving the browser. Matches
// the on-disk fetch cache's 24h TTL (see src/cache.ts).
const SCRAPE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface FirecrawlOptions {
  /** `--firecrawl <url>`; "off" disables Firecrawl entirely. */
  firecrawl?: string;
}

/**
 * Resolve the configured Firecrawl base: an explicit `--firecrawl` wins, else
 * `<PREFIX>_FIRECRAWL`, else the localhost default. The literal value `off`
 * (either source) disables Firecrawl entirely and returns null.
 */
export function firecrawlBase(opts: FirecrawlOptions = {}): string | null {
  const raw = (opts.firecrawl ?? env("FIRECRAWL") ?? FIRECRAWL_DEFAULT_BASE).trim();
  if (!raw || raw.toLowerCase() === "off") return null;
  return trimTrailing(raw, "/");
}

/** True when the base came from the user (flag or env) rather than the default. */
export function firecrawlIsExplicit(opts: FirecrawlOptions = {}): boolean {
  return !!(opts.firecrawl ?? env("FIRECRAWL"));
}

// Optional bearer, so the same client can point at Firecrawl Cloud. Not needed
// for the self-hosted stack, which sends no Authorization header at all.
function authHeaders(): Record<string, string> | undefined {
  const key = env("FIRECRAWL_KEY");
  return key ? { authorization: `Bearer ${key}` } : undefined;
}

// How long a "down" verdict is trusted. Long enough that a burst of calls pays
// one refused connection between them; short enough that a long-lived MCP
// server notices the stack its own message told the user to start. A sticky
// "down" left `webindex mcp` reporting "not reachable" until it was restarted.
const PROBE_DOWN_TTL_MS = 30_000;

/**
 * Memoised probe verdicts, one per key: "up" is kept for the process, "down"
 * for PROBE_DOWN_TTL_MS. Shared by the SearXNG and Firecrawl probes; not part
 * of the public API.
 */
export class ProbeMemo {
  private readonly entries = new Map<string, { verdict: Promise<boolean>; downAt?: number }>();

  /** The verdict for `key`, probing when there is none or a "down" one expired. */
  get(key: string, probe: () => Promise<boolean>): Promise<boolean> {
    const hit = this.entries.get(key);
    if (hit && (hit.downAt === undefined || Date.now() - hit.downAt < PROBE_DOWN_TTL_MS)) return hit.verdict;
    const entry: { verdict: Promise<boolean>; downAt?: number } = { verdict: probe() };
    // Registered before any caller awaits the verdict, so it has run by the
    // time the first caller resumes.
    void entry.verdict.then((up) => {
      if (!up) entry.downAt = Date.now();
    });
    this.entries.set(key, entry);
    return entry.verdict;
  }

  /**
   * Drop `key`'s verdict if it is a settled "down", so the next `get` probes
   * again. An "up" one, or one still being probed, is kept: of many callers
   * that saw the same "down", the first to forget it starts the new probe and
   * the rest share it.
   */
  forgetDown(key: string): void {
    if (this.entries.get(key)?.downAt !== undefined) this.entries.delete(key);
  }

  markDown(key: string): void {
    this.entries.set(key, { verdict: Promise.resolve(false), downAt: Date.now() });
  }

  clear(): void {
    this.entries.clear();
  }
}

// Keyed by base (and probe mode) so a test, or a run pointed at two
// instances, is never served another base's verdict.
const probeCache = new ProbeMemo();

/**
 * Test seam: forget which bases were probed.
 *
 * An "up" verdict is sticky for the process and a "down" one lasts 30 s, so
 * the whole cost of an absent Firecrawl is one refused connection per burst of
 * calls. That is right in production and wrong across test cases, where one
 * case's verdict would silently decide the next case's behaviour. Mirrors
 * resetOcrBudget, resetPdfLadderCache and resetDocLadderCache.
 */
export function resetFirecrawlProbeCache(): void {
  probeCache.clear();
  engineCache.clear();
  refusedScrapeKeys.clear();
  resetFirecrawlAutostart();
}

/**
 * Record that `base` stopped answering, so the calls that follow skip it.
 *
 * An "up" verdict is trusted for the process — which is right for "it is
 * there" and wrong for "the container died at page 4 of 40". A caller that
 * sees a request fail with no status knows something the memoised verdict does
 * not, and without this every remaining page pays the timeout again. Like any
 * "down" verdict it expires, so an instance that comes back is found again.
 * Both probe modes are marked down: the instance is gone whether or not the user
 * named it.
 */
export function markFirecrawlDown(base: string): void {
  for (const explicit of [true, false]) probeCache.markDown(`${base}|${explicit}`);
  // What comes back on that port may be the other engine: `firecrawl down`
  // with one, `firecrawl up` with the other — or another version, which may
  // know the scrape keys this one refused.
  engineCache.delete(base);
  refusedScrapeKeys.delete(base);
}

// ── Which Firecrawl answers: self-hosted, or Firecrawl Local ────────────────

/**
 * Which server answers at a Firecrawl base.
 *
 * Firecrawl Local (`firecrawl-local serve`, one Rust binary) speaks the same v2
 * API as the self-hosted Docker stack for scrape, map and crawl, and differs
 * where it matters to us: every other `/v2/*` route — `/v2/search` first —
 * is passed on to Firecrawl Cloud unless it was started with
 * `FIRECRAWL_CLOUD=off`, and its crawl is fast enough to be worth handing a
 * whole site walk to.
 */
export type FirecrawlEngine = { kind: "firecrawl-local"; version?: string } | { kind: "self-hosted" };

/**
 * PURE: read a `GET /health` answer. Firecrawl Local says
 * `{"status":"ok","engine":"firecrawl-local","version":"0.1.1"}`; anything
 * else — the self-hosted stack's own answer, a 404, a proxy page — is not it.
 * Exported for unit tests and for the stack, which asks the same question of
 * whatever holds the port before starting a server on it.
 */
export function engineFromHealth(body: unknown): FirecrawlEngine {
  let json: unknown = body;
  if (typeof body === "string") {
    try {
      json = JSON.parse(body);
    } catch {
      return { kind: "self-hosted" };
    }
  }
  const o = json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  if (o.engine !== "firecrawl-local") return { kind: "self-hosted" };
  return { kind: "firecrawl-local", ...(typeof o.version === "string" && o.version ? { version: o.version } : {}) };
}

// One verdict per base. A real answer is kept for the process, like an "up"
// probe; a /health that did not answer at all is kept only as long as a
// "down" probe, so a Local started a moment later is recognised as itself.
const engineCache = new Map<string, { verdict: Promise<FirecrawlEngine>; failedAt?: number }>();

/**
 * Which Firecrawl answers at `base`: `GET {base}/health`, one attempt, the
 * probe's 2 s ceiling, memoised per base and forgotten by
 * `resetFirecrawlProbeCache` and `markFirecrawlDown`. Never throws.
 *
 * Asked only of a base the availability probe already found up, so "it did
 * not answer /health" reads as the self-hosted stack — the engine whose
 * behaviour is the default everywhere else.
 */
export function firecrawlEngine(base: string): Promise<FirecrawlEngine> {
  if (offlineRefusal(base)) return Promise.resolve({ kind: "self-hosted" });
  const hit = engineCache.get(base);
  if (hit && (hit.failedAt === undefined || Date.now() - hit.failedAt < PROBE_DOWN_TTL_MS)) return hit.verdict;
  const entry: { verdict?: Promise<FirecrawlEngine>; failedAt?: number } = {};
  // Registered before the request leaves, so a fetch that fails at once still
  // finds its own entry to mark.
  engineCache.set(base, entry as { verdict: Promise<FirecrawlEngine> });
  entry.verdict = (async (): Promise<FirecrawlEngine> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}/health`, { signal: ctrl.signal, headers: authHeaders() });
      const body = await readCappedBytes(res, PROBE_BODY_BYTES).then(
        (b) => b.toString("utf8"),
        () => "",
      );
      return engineFromHealth(body);
    } catch {
      entry.failedAt = Date.now();
      return { kind: "self-hosted" };
    } finally {
      clearTimeout(t);
    }
  })();
  return entry.verdict;
}

// ── Handing a crawl to Firecrawl Local ──────────────────────────────────────

/** One finished page of a Firecrawl Local crawl, as `runFirecrawlCrawl` hands it over. */
export interface FirecrawlCrawlDoc {
  /** The page, or null when Local returned no markdown for it. */
  page: FirecrawlScrape | null;
  /** The URL Local was asked for, whatever came back. */
  asked?: string;
  /** Absolute links Local found on the page (`formats: ["links"]`). */
  links: string[];
}

/** How a Firecrawl Local crawl job ended. */
export interface FirecrawlCrawlRun {
  /**
   * Whether a job was created. False: nothing was crawled — `status` is the
   * HTTP status of the refusal (0 when nothing answered) and `why` the reason.
   */
  started: boolean;
  /** HTTP status of the POST that was refused. Only when `started` is false. */
  status?: number;
  /**
   * The job's own end (`completed`, `failed`, `cancelled`), or ours: `aborted`
   * by the caller's signal, `stalled` past the time budget, `lost` when the
   * server stopped answering. The last three cancel the job before returning.
   */
  end?: "completed" | "failed" | "cancelled" | "aborted" | "stalled" | "lost";
  /** Pages handed to `onDoc`. */
  docs: number;
  /** The job's `errors`: one per page that failed, or the job's own failure. */
  errors: { url?: string; error: string }[];
  why?: string;
}

// The status of a running job is polled this often. Local finishes a 100-page
// localhost site in about half a second, so a slower beat would be most of the
// wait; a faster one buys nothing on a real site, where politeness sets the pace.
const CRAWL_POLL_MS = 250;
// A job's status carries every page it has produced so far, markdown included,
// on every poll. Far above httpJson's 4 MB default, which a few hundred pages
// would cross; below what a process should hold for one crawl.
const CRAWL_STATUS_MAX_BYTES = 256 * 1024 * 1024;
const CRAWL_START_TIMEOUT_MS = 15_000;
const CRAWL_CANCEL_TIMEOUT_MS = 5_000;

/**
 * Run one crawl job on Firecrawl Local: `POST {base}/v2/crawl` with `body`, then
 * `GET {base}/v2/crawl/{id}` every 250 ms, handing each new page to `onDoc` in
 * the order Local finished them. The job's `data` only grows, so a page is new
 * when its index is past the last one handed over.
 *
 * Bounded twice: `stallMs` without a new page, and `timeoutMs` in all. Either,
 * the caller's `signal`, or a server that stops answering cancels the job with
 * `DELETE {base}/v2/crawl/{id}` — Local keeps crawling a job nobody polls
 * until it ends, and a caller that gave up must not leave a site being walked
 * for it. Never throws.
 *
 * Talks to `/v2` only: Local has no `/v1`, and a crawl is never sent to a base
 * `firecrawlEngine` has not recognised as Local.
 */
export async function runFirecrawlCrawl(
  base: string,
  body: Record<string, unknown>,
  opts: { onDoc: (doc: FirecrawlCrawlDoc) => void | Promise<void>; signal?: AbortSignal; stallMs: number; timeoutMs: number; pollMs?: number },
): Promise<FirecrawlCrawlRun> {
  const headers = authHeaders();
  const errors: FirecrawlCrawlRun["errors"] = [];
  if (cacheMode().offline) return { started: false, status: 0, docs: 0, errors, why: "offline" };
  const started = await httpJson("POST", `${base}/v2/crawl`, body, { timeoutMs: CRAWL_START_TIMEOUT_MS, retries: 0, headers, signal: opts.signal });
  const id = typeof started.data?.id === "string" ? started.data.id : "";
  if (!started.ok || !id || started.data?.success === false) {
    if (!started.status && started.error !== "cancelled") markFirecrawlDown(base);
    const reason = serverReason(started.data) ?? started.error;
    return { started: false, status: started.status, docs: 0, errors, ...(reason ? { why: reason } : {}) };
  }

  const job = `${base}/v2/crawl/${encodeURIComponent(id)}`;
  const cancel = async (): Promise<void> => {
    // No signal: this is the one request that must go out after a cancel.
    await httpJson("DELETE", job, undefined, { timeoutMs: CRAWL_CANCEL_TIMEOUT_MS, retries: 0, headers });
  };
  const t0 = Date.now();
  let lastNew = t0;
  let handed = 0;
  const readErrors = (raw: unknown): void => {
    errors.length = 0;
    if (!Array.isArray(raw)) return;
    for (const e of raw) {
      if (!e || typeof e !== "object") continue;
      const msg = cleanInline(String((e as { error?: unknown }).error ?? (e as { code?: unknown }).code ?? "failed")).slice(0, 200);
      const url = (e as { url?: unknown }).url;
      errors.push({ ...(typeof url === "string" && url ? { url } : {}), error: msg });
    }
  };
  const done = (end: NonNullable<FirecrawlCrawlRun["end"]>, why?: string): FirecrawlCrawlRun => ({
    started: true,
    end,
    docs: handed,
    errors,
    ...(why ? { why } : {}),
  });

  for (;;) {
    if (opts.signal?.aborted) {
      await cancel();
      return done("aborted");
    }
    const r = await httpJson("GET", job, undefined, {
      timeoutMs: CRAWL_START_TIMEOUT_MS,
      retries: 1,
      headers,
      signal: opts.signal,
      maxBytes: CRAWL_STATUS_MAX_BYTES,
    });
    if (opts.signal?.aborted) {
      await cancel();
      return done("aborted");
    }
    if (!r.ok || !r.data || typeof r.data !== "object") {
      // Nothing answered: the server went away, and with it the job.
      if (!r.status) markFirecrawlDown(base);
      else await cancel();
      return done("lost", r.status ? `HTTP ${r.status}${serverReason(r.data) ? `: ${serverReason(r.data)}` : ""}` : (r.error ?? "no response"));
    }
    const data: unknown[] = Array.isArray(r.data.data) ? r.data.data : [];
    for (; handed < data.length; handed++) {
      const raw = data[handed] as any;
      const links = Array.isArray(raw?.links) ? raw.links.filter((l: unknown): l is string => typeof l === "string") : [];
      const asked = typeof raw?.metadata?.sourceURL === "string" ? raw.metadata.sourceURL : undefined;
      await opts.onDoc({ page: mapScrapeResponse({ success: true, data: raw }), ...(asked ? { asked } : {}), links });
      lastNew = Date.now();
    }
    readErrors(r.data.errors);
    const status = String(r.data.status ?? "");
    if (status === "completed" || status === "failed" || status === "cancelled") return done(status);
    const now = Date.now();
    if (now - lastNew > opts.stallMs || now - t0 > opts.timeoutMs) {
      await cancel();
      const stalled = now - lastNew > opts.stallMs;
      return done("stalled", stalled ? `no new page for ${Math.round(opts.stallMs / 1000)} s` : `still running after ${Math.round(opts.timeoutMs / 1000)} s`);
    }
    await sleep(opts.pollMs ?? CRAWL_POLL_MS, opts.signal);
  }
}

/**
 * Decide whether the thing that answered `GET {base}/` is actually Firecrawl.
 *
 * "Something is listening" is NOT the same question, and conflating them is a
 * real trap: 3002 is a common dev port, so a Next.js/Vite app squatting it
 * answers 200 and every page extraction then POSTs to an app that 404s — each
 * one paying a wasted round-trip before falling back, while `doctor` cheerfully
 * reports "firecrawl answering". A false positive here is worse than a false
 * negative, because it is invisible.
 *
 * The rule: an HTML page with no Firecrawl marker is somebody else's app.
 * Anything else (its JSON root, an empty body, a proxy's 404) is accepted, so
 * the reverse-proxy case the original probe protected still works. Exported for
 * unit tests — this is a decision, not a detail.
 */
export function looksLikeFirecrawl(contentType: string | null, body: string): boolean {
  if (/firecrawl/i.test(body.slice(0, 4096))) return true;
  return !/^\s*text\/html/i.test(contentType ?? "");
}

/**
 * Is a Firecrawl instance answering at `base`? `GET {base}/` with a hard 2s
 * ceiling. The response must also look like Firecrawl (see above) unless the
 * caller named the instance itself — pointing `--firecrawl` somewhere is a
 * statement about what lives there, and it may legitimately sit behind a proxy
 * that masks the root. Connection refused / timeout ⇒ down. Memoised — "up"
 * for the process, "down" for 30 s — so the whole cost of an absent Firecrawl is
 * one refused connection per burst of calls. Never throws.
 *
 * Deliberately bypasses `httpGet`: that layer retries once with a backoff,
 * which would turn a 2s ceiling into ~4.6s on a blackholed host. A probe wants
 * a single shot.
 */
export function probeFirecrawl(base: string, explicit = false): Promise<boolean> {
  // Not memoised: it says nothing about the server.
  if (offlineRefusal(base)) return Promise.resolve(false);
  return probeCache.get(`${base}|${explicit}`, async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}/`, { signal: ctrl.signal });
      // Only what looksLikeFirecrawl reads, then the transfer is cancelled (which
      // releases the socket): this goes to localhost:3002 by default, and
      // whatever listens there was read whole — as much as two seconds deliver.
      const body = await readCappedBytes(res, PROBE_BODY_BYTES).then(
        (b) => b.toString("utf8"),
        () => "",
      );
      return explicit || looksLikeFirecrawl(res.headers.get("content-type"), body);
    } catch {
      return false;
    } finally {
      clearTimeout(t);
    }
  });
}

/** What `firecrawlReady` may be told besides the base. */
export interface FirecrawlReadyOptions extends FirecrawlOptions {
  /** False: never start anything, only probe. For a read that will not use Firecrawl anyway (a guarded fetch). */
  autostart?: boolean;
}

/**
 * Is Firecrawl usable at `base` now? The availability probe, and — when it
 * finds nothing on the DEFAULT base (no `--firecrawl`, no `<PREFIX>_FIRECRAWL`)
 * and `firecrawl-local` is installed — Firecrawl Local started first, the way
 * `firecrawl up` starts it (cloud off, port 3002, the shared pid file), then
 * probed again. `<PREFIX>_FIRECRAWL_AUTOSTART=0` or
 * `<PREFIX>_FIRECRAWL_ENGINE=docker` turns the start off (see
 * autostartFirecrawlLocal in stack.ts, which also memoises the attempt: one
 * per 30 s, a failure included). When something already answers there, it
 * is kept current first (`upkeep`: keepFirecrawlLocalCurrent in stack.ts) —
 * an older binary updated in the background, a server this engine started
 * restarted when the installed binary is newer than what it answers.
 *
 * Asked by the places that are about to USE Firecrawl: a page scrape — which
 * for Firecrawl Local means a page the built-in reader could not read (see
 * firecrawlRole) — the PDF and office ladders' Firecrawl rung, and the crawl
 * hand-off. Not by the cache's guess at which extractor will answer, which
 * calls firecrawlRole and starts nothing; not by search (Local has no search)
 * nor by `doctor` (read-only): those call `probeFirecrawl`. Never throws,
 * never prints; a start that fails is the same as no Firecrawl.
 */
export async function firecrawlReady(
  base: string,
  opts: FirecrawlReadyOptions = {},
  start: () => Promise<AutostartResult> = () => autostartFirecrawlLocal(),
  upkeep: () => Promise<UpkeepResult> = () => keepFirecrawlLocalCurrent(),
): Promise<boolean> {
  // Even one on this machine reads from the web, and its upkeep downloads.
  if (cacheMode().offline) return false;
  const explicit = firecrawlIsExplicit(opts);
  const mayStart = !explicit && opts.autostart !== false && base === FIRECRAWL_DEFAULT_BASE;
  if (await probeFirecrawl(base, explicit)) {
    if (!mayStart) return true;
    // Something answers on the default base: the moment to keep Firecrawl
    // Local current (keepFirecrawlLocalCurrent in stack.ts — off with the
    // auto-start or <PREFIX>_FIRECRAWL_AUTOUPDATE=0, once per 30 s, and it only
    // ever restarts a server this engine started).
    const kept = await upkeep();
    if (kept.restarted) {
      // Another server, another version: /health is asked again.
      engineCache.delete(base);
      if (!kept.answered) {
        markFirecrawlDown(base);
        return false;
      }
    }
    return true;
  }
  if (!mayStart) return false;
  const started = await start();
  if (!started.answered) return false;
  // The 30 s "down" was about the world before the start.
  probeCache.forgetDown(`${base}|${explicit}`);
  if (engineCache.get(base)?.failedAt !== undefined) engineCache.delete(base);
  return probeFirecrawl(base, explicit);
}

/**
 * What Firecrawl is to a web page read now:
 *
 * - `first` — a self-hosted Firecrawl (the Docker stack, or any server that is
 *   not Firecrawl Local) answers: the user brought it up to read pages, so it
 *   reads every page first and the built-in reader is its fallback.
 * - `rescue` — Firecrawl Local answers, or nothing answers on the default base
 *   (where an installed Firecrawl Local may be started): the built-in reader
 *   reads the page first, and Firecrawl Local is asked only when that read fell
 *   short (readFellShort in junk.ts) — refused, a wall, a JavaScript shell,
 *   almost no text — and kept only when it read more. On a page the built-in
 *   reader reads, Local's Markdown was the same words in up to twice the
 *   characters, and slower.
 * - `unreachable` — a base the user named does not answer: nothing is started
 *   there, and the read says so (see scrapeViaFirecrawl).
 * - `off` — disabled (`--firecrawl off`, `<PREFIX>_FIRECRAWL=off`).
 *
 * The engine decides, not how the base was given: `--firecrawl` pointing at a
 * Firecrawl Local is `rescue` too. Starts nothing — the probe and the engine's
 * `/health` only, both memoised — so the cache can ask it before every lookup.
 */
export type FirecrawlRole = "off" | "first" | "rescue" | "unreachable";

export async function firecrawlRole(opts: FirecrawlOptions = {}): Promise<FirecrawlRole> {
  const base = firecrawlBase(opts);
  if (!base) return "off";
  const explicit = firecrawlIsExplicit(opts);
  if (await probeFirecrawl(base, explicit)) return (await firecrawlEngine(base)).kind === "firecrawl-local" ? "rescue" : "first";
  return explicit || base !== FIRECRAWL_DEFAULT_BASE ? "unreachable" : "rescue";
}

// Resolved API prefix per base. Current Firecrawl images (the pinned one in
// firecrawl-pins.ts included) and Firecrawl Local serve `/v2`; older images only
// `/v1`. Rather than spend a discovery round-trip we stay optimistic on `/v2`
// and remember the downgrade the first time a POST 404s (see postJson).
const prefixCache = new Map<string, string>();

/** The API prefix in use for `base`: `/v2` until a 404 proves it is `/v1`. */
export function apiPrefix(base: string): string {
  return prefixCache.get(base) ?? "/v2";
}

// POST a JSON body to `{base}{prefix}{path}`, transparently downgrading /v2 →
// /v1 (once, memoised per base) when the versioned route 404s. The body is
// built PER PREFIX: v1's schemas are strict objects, so a field only v2 knows
// (search's `sources`) turns the fallback into a 400.
async function postJson(
  base: string,
  path: string,
  body: (prefix: string) => unknown,
  opts: { timeoutMs: number; retries?: number },
): Promise<{ ok: boolean; status: number; data: any; error?: string; timedOut?: boolean }> {
  const req = { timeoutMs: opts.timeoutMs, retries: opts.retries, headers: authHeaders() };
  const prefix = apiPrefix(base);
  const first = await httpJson("POST", `${base}${prefix}${path}`, body(prefix), req);
  if (first.status !== 404 || prefix !== "/v2") return first;
  prefixCache.set(base, "/v1");
  return httpJson("POST", `${base}/v1${path}`, body("/v1"), req);
}

// The reason a Firecrawl response gives for itself — its `error` field, or a
// plain-text body — cut to one readable line. A request-validation 400 says
// only "Unrecognized key in body" in `error`; the keys it means are in
// `details`, and they are what tells a reader which field to drop.
function serverReason(data: unknown): string | undefined {
  const raw = typeof data === "string" ? data : typeof (data as { error?: unknown })?.error === "string" ? (data as { error: string }).error : "";
  const keys = unrecognizedKeys(data);
  const line = cleanInline(`${raw}${keys.length ? ` (${keys.join(", ")})` : ""}`).slice(0, 200);
  return line || undefined;
}

/**
 * PURE: the body keys a Firecrawl 400 names as unrecognized — the
 * `unrecognized_keys` issues of its `details` (Zod's issue list), top-level
 * ones only. Empty for anything else.
 */
export function unrecognizedKeys(data: unknown): string[] {
  const details = (data as { details?: unknown } | null | undefined)?.details;
  if (!Array.isArray(details)) return [];
  const out: string[] = [];
  for (const issue of details) {
    if (!issue || typeof issue !== "object" || (issue as { code?: unknown }).code !== "unrecognized_keys") continue;
    const path = (issue as { path?: unknown }).path;
    if (Array.isArray(path) && path.length > 0) continue;
    const keys = (issue as { keys?: unknown }).keys;
    if (Array.isArray(keys)) for (const k of keys) if (typeof k === "string" && !out.includes(k)) out.push(k);
  }
  return out;
}

// Scrape fields an instance may not know, and the request is the same page
// without. `maxAge` asks for Firecrawl's server-side page cache — a feature of
// the hosted service, which Firecrawl 2.11 took out of the open-source request
// schema. v2's schemas are strict, so a self-hosted 2.11 answered every scrape
// that carried it with a 400, and every page fell back to the built-in
// extractor. Such a key is dropped for that base once it is refused, and the
// scrape sent again without it — older images and Firecrawl Cloud keep it.
const OPTIONAL_SCRAPE_KEYS = new Set(["maxAge"]);
const refusedScrapeKeys = new Map<string, Set<string>>();

/** A page as Firecrawl returned it: main-content markdown plus provenance. */
export interface FirecrawlScrape {
  markdown: string;
  title?: string;
  /** The URL Firecrawl was asked for (`metadata.sourceURL`, else `metadata.url`). */
  sourceURL?: string;
  /** Where the page ended up after redirects (`metadata.url`, else `sourceURL`) — the address to cite. */
  finalUrl?: string;
  statusCode?: number;
}

/**
 * PURE mapper for a `/scrape` response body → the fields the extractor needs,
 * or null when there is nothing usable: `{success:false}`, a missing/non-object
 * `data`, or empty markdown. Exported so the response contract is unit-tested
 * against a fixture instead of the network.
 */
export function mapScrapeResponse(json: any): FirecrawlScrape | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  if (json.success === false) return null;
  const data = json.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const markdown = typeof data.markdown === "string" ? data.markdown.trim() : "";
  if (!markdown) return null;
  const meta = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
  const rawTitle = typeof meta.title === "string" ? cleanInline(meta.title) : "";
  // Firecrawl sets `sourceURL` to the URL it was GIVEN and `url` to the one the
  // browser ended on (scrapeURL/index.ts). Taking sourceURL for the final one
  // cited every redirected page at its old address.
  const asked = typeof meta.sourceURL === "string" && meta.sourceURL ? meta.sourceURL : undefined;
  const landed = typeof meta.url === "string" && meta.url ? meta.url : undefined;
  const src = asked ?? landed;
  const final = landed ?? asked;
  const status = typeof meta.statusCode === "number" ? meta.statusCode : undefined;
  return {
    markdown,
    ...(rawTitle ? { title: rawTitle } : {}),
    ...(src ? { sourceURL: src } : {}),
    ...(final ? { finalUrl: final } : {}),
    ...(status !== undefined ? { statusCode: status } : {}),
  };
}

/** One `web` hit from a `/search` response. */
export interface FirecrawlHit {
  url: string;
  title: string;
  description: string;
  markdown?: string;
}

/**
 * PURE mapper for a `/search` response body → the `web` hits. Tolerates the
 * shape drifting to a bare array or to `data.results`, and drops any entry
 * without a usable URL. Never throws.
 */
export function mapSearchResponse(json: any): FirecrawlHit[] {
  if (!json || typeof json !== "object") return [];
  if (json.success === false) return [];
  const data = json.data;
  const web: unknown = Array.isArray(data) ? data : Array.isArray(data?.web) ? data.web : Array.isArray(data?.results) ? data.results : [];
  const out: FirecrawlHit[] = [];
  for (const x of web as any[]) {
    if (!x || typeof x.url !== "string" || !x.url) continue;
    out.push({
      url: x.url,
      // `||` (not `??`): an empty title degrades to the URL, never blank.
      title: cleanInline(String(x.title || x.url)),
      description: cleanInline(String(x.description ?? x.snippet ?? "")).slice(0, 360),
      ...(typeof x.markdown === "string" && x.markdown.trim() ? { markdown: x.markdown } : {}),
    });
  }
  return out;
}

/** What a scrape attempt tells the caller: the page, or WHY it fell through. */
export interface ScrapeAttempt {
  data?: FirecrawlScrape;
  /**
   * A user-visible reason the caller should surface as a note. Only set when
   * Firecrawl was actually REACHED and still produced nothing — an unreachable
   * or disabled instance is silent (see the note-policy comment in fetch.ts).
   */
  why?: string;
  /** When the scrape request itself failed: its HTTP status, 0 when nothing answered. */
  status?: number;
}

/**
 * Scrape one URL through Firecrawl, returning the cleaned markdown or the
 * reason it could not. A single `/scrape` call — never `/batch/scrape`, which is
 * an async job + polling protocol not worth the complexity for one page.
 * Returns `{}` (silently) when Firecrawl is disabled or unreachable. On the
 * default base with `firecrawl-local` installed, starts it first (firecrawlReady)
 * — which is why fetchAndExtract calls this, for a Firecrawl Local, only once
 * the built-in reader's read fell short (see firecrawlRole).
 */
export async function scrapeViaFirecrawl(url: string, opts: FirecrawlOptions = {}): Promise<ScrapeAttempt> {
  const base = firecrawlBase(opts);
  if (!base) return {};
  // Local is this machine; the page it would open is not.
  if (cacheMode().offline) return { why: "Firecrawl was not asked: offline." };
  if (!(await firecrawlReady(base, opts))) {
    // Only worth a note when the user asked for a specific instance and did not
    // get it; the localhost default being absent is the normal case.
    return firecrawlIsExplicit(opts) ? { why: `Firecrawl not reachable at ${base} — used the built-in extractor.` } : {};
  }
  const send = () => {
    const refused = refusedScrapeKeys.get(base);
    const body: Record<string, unknown> = {
      url,
      formats: ["markdown"],
      onlyMainContent: true,
      blockAds: true,
      removeBase64Images: true,
      maxAge: SCRAPE_MAX_AGE_MS,
      timeout: SCRAPE_TIMEOUT_MS - SERVER_MARGIN_MS.scrape,
    };
    for (const k of refused ?? []) delete body[k];
    return postJson(
      base,
      "/scrape",
      () => body,
      // No retry: the built-in extractor is the fallback, and a second attempt
      // at a browser render that just failed doubles the wait for nothing.
      { timeoutMs: SCRAPE_TIMEOUT_MS, retries: 0 },
    );
  };
  let r = await send();
  if (r.status === 400) {
    // A request refused for a key it may do without is sent again once
    // without it (see OPTIONAL_SCRAPE_KEYS); a refusal naming any other key is
    // a real one, and reported.
    const keys = unrecognizedKeys(r.data);
    if (keys.length && keys.every((k) => OPTIONAL_SCRAPE_KEYS.has(k))) {
      const refused = refusedScrapeKeys.get(base) ?? new Set<string>();
      const fresh = keys.filter((k) => !refused.has(k));
      if (fresh.length) {
        for (const k of fresh) refused.add(k);
        refusedScrapeKeys.set(base, refused);
        r = await send();
      }
    }
  }
  if (!r.ok) {
    // No status at all is the instance going away (a dropped connection, or
    // no answer even past the deadline it was given), not this page failing:
    // without marking it, every remaining page of a crawl paid the full
    // timeout again.
    if (!r.status) markFirecrawlDown(base);
    // A refusal says why — a 400 names the field it rejected — and that is
    // the one thing a reader can act on, so it is kept.
    const reason = r.status ? serverReason(r.data) : undefined;
    const why = r.status ? `status ${r.status}${reason ? `: ${reason}` : ""}` : (r.error ?? "no response");
    return { why: `Firecrawl could not scrape ${url} (${why}) — fell back to the built-in extractor.`, status: r.status };
  }
  const data = mapScrapeResponse(r.data);
  if (!data) return { why: `Firecrawl returned no markdown for ${url} — fell back to the built-in extractor.` };
  return { data };
}

/** What `searchViaFirecrawl` may be told besides the base. */
export interface FirecrawlSearchOptions extends FirecrawlOptions {
  /** BCP-47 language tag. Sent as Firecrawl's `lang`, with the `country` it implies; without one Firecrawl answers in US English. */
  lang?: string;
  /** A country code overriding the one `lang` implies; "wt" names none. */
  region?: string;
  /** The most this call may take, in ms: its request's timeout is the smaller of this and 30 s. */
  budgetMs?: number;
}

/**
 * Query Firecrawl's keyless `/search` (Fire-Engine → SearXNG → DuckDuckGo
 * internally). Returns the `web` hits, or a reason.
 */
export async function searchViaFirecrawl(
  query: string,
  limit: number,
  opts: FirecrawlSearchOptions = {},
): Promise<{
  hits?: FirecrawlHit[];
  why?: string;
  /** When it produced no hit list: the HTTP status that ended it, 0 when nothing answered. Absent when disabled, and when the instance is Firecrawl Local (not asked: it has no local search). */
  status?: number;
}> {
  const base = firecrawlBase(opts);
  if (!base) return { why: `Firecrawl disabled (--firecrawl off / ${envName("FIRECRAWL")}=off). Skipping.` };
  if (cacheMode().offline) return { why: "Firecrawl was not asked: offline." };
  if (!(await probeFirecrawl(base, firecrawlIsExplicit(opts)))) {
    return { why: `Firecrawl not reachable at ${base} (bring it up with \`${brand().cli} firecrawl up\`). Skipping.`, status: 0 };
  }
  // Firecrawl Local has no search of its own: it passes /v2/search on to
  // Firecrawl Cloud, with an install id, unless it was started with the cloud
  // off — and then it answers 501. Either way nothing local is lost by not
  // asking, and the request is never sent. No status: the instance is fine, so
  // nothing may mark it down — it still scrapes and crawls.
  if ((await firecrawlEngine(base)).kind === "firecrawl-local") {
    return { why: `Firecrawl Local at ${base} has no local search (it would pass the query on to Firecrawl Cloud). Skipping.` };
  }
  // Firecrawl takes an integer 1–100 and answers anything else with a 400.
  const n = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 10;
  // Only a locale the caller asked for: Firecrawl's own default is en/us, and
  // inventing one here would be the same guess made twice. A region that is
  // not a two-letter country (`419`, `wt`) is left for Firecrawl to decide.
  const locale: Record<string, string> = {};
  if (opts.lang || opts.region) {
    if (opts.lang) locale.lang = baseLang(opts.lang);
    const country = resolveRegion(opts.lang, opts.region);
    if (/^[a-z]{2}$/.test(country) && country !== "wt") locale.country = country;
  }
  const timeoutMs = Math.max(1, Math.round(Math.min(SEARCH_TIMEOUT_MS, opts.budgetMs ?? SEARCH_TIMEOUT_MS)));
  const r = await postJson(
    base,
    "/search",
    // `sources` is v2's; v1's strict schema rejects any key it does not know.
    // `timeout` tells Firecrawl to stop just before we do: its own default is
    // 60 s, double the time this client waits.
    (prefix) => ({
      query,
      limit: n,
      ...locale,
      timeout: Math.max(1000, timeoutMs - SERVER_MARGIN_MS.search),
      ...(prefix === "/v2" ? { sources: ["web"] } : {}),
    }),
    // No retry: this is the cascade's last rung, and a second attempt at an
    // instance that just failed or throttled us doubles the wait for nothing.
    { timeoutMs, retries: 0 },
  );
  if (!r.ok) {
    // A timeout the caller's budget cut short is that budget running out, not
    // an outage — the reason a cancel is kept away from this rung. Marked down,
    // the instance was skipped by every search and every fetch in the process
    // for 30 s, and JS-rendered pages lost their text.
    const budgetRanOut = r.timedOut === true && timeoutMs < SEARCH_TIMEOUT_MS;
    if (!r.status && !budgetRanOut) markFirecrawlDown(base);
    const reason = serverReason(r.data);
    const why =
      r.status === 429 || r.status === 503
        ? `rate-limited (HTTP ${r.status})`
        : !r.status
          ? `unreachable (${r.error ?? "no response"})`
          : // It answered: a 4xx is this request refused (a bad field, a key a
            // Cloud base wants), which "unreachable" misreported as an outage.
            `${r.status < 500 ? "rejected the request" : "failed"} (HTTP ${r.status}${reason ? `: ${reason}` : ""})`;
    return { why: `Firecrawl search ${why} at ${base}.`, status: r.status };
  }
  // A 200 can still carry `success: false` — every upstream engine failing —
  // which is a failure to report, not an empty web.
  if (r.data?.success === false) {
    return { why: `Firecrawl search failed at ${base}${serverReason(r.data) ? `: ${serverReason(r.data)}` : ""}.`, status: r.status };
  }
  return { hits: mapSearchResponse(r.data) };
}
