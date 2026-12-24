import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Env names resolve through the brand, exactly as the engine resolves them.
import { brand, configure, envName } from "../src/brand.js";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { cacheClean, cacheDir, cacheStats, cachedFetchAndExtract, cachePath, setCacheMode, resetCacheMode } from "../src/cache.js";
import { fetchAndExtract } from "../src/fetch.js";
import { ensureComposeMaterialized } from "../src/stack.js";
import { resetVideoLadderCache, setVideoDeps, type VideoRunner } from "../src/video.js";
import { installFetchMock } from "./fetchmock.js";

// readFileSync, observed: which files a cache read opens is the behaviour one
// test below pins. It still reads, so every other test runs as before.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

describe("the browser namespace", () => {
  it("is keyed apart from the reads made before the browser read dropped overlays and consent panels", () => {
    const before = [
      "example.org-ef8d4f31b761aeac.json",
      "example.org-df56b78367beed4e.json",
      "example.org-76a3edb37023cd09.json",
      "example.org-12ce4007b6749cbd.json",
    ];
    const now = (["", "consent", "full", "md"] as const).map((v) => basename(cachePath("https://www.example.org/a", "", "browser", v)));
    for (const k of now) expect(before).not.toContain(k);
  });
});

describe("cache writes", () => {
  const PAGE = { body: "<html><body><article><p>cached article body about token buckets and windows</p></article></body></html>" };
  const URL = "https://ex.test/page";

  it("leaves no temp file behind, and the entry it wrote reads back", async () => {
    // Body and metadata land by rename: a sibling process — the deep tier
    // shares one cache directory — never sees a half-written entry.
    installFetchMock(() => PAGE);
    const a = await cachedFetchAndExtract(URL, {}, true, 1000);
    const names = readdirSync(dir);
    expect(names.some((n) => n.endsWith(".tmp"))).toBe(false);
    expect(names.some((n) => n.endsWith(".json"))).toBe(true);
    expect(names.some((n) => n.endsWith(".body"))).toBe(true);
    const b = await cachedFetchAndExtract(URL, {}, true, 1500);
    expect(b.text).toBe(a.text);
    expect(b.cached).toBe(true);
  });

  it("serves no body that is not the one its metadata was written with", async () => {
    // Body and metadata each land by rename, the pair does not: two processes
    // writing one URL could leave A's metadata (its etag) with B's body, and a
    // 304 against that etag then served and re-stamped B's text indefinitely.
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    const body = readdirSync(dir).find((n) => n.endsWith(".body"))!;
    writeFileSync(join(dir, body), "another process's body for the same URL");
    const again = await cachedFetchAndExtract(URL, {}, true, 1500);
    expect(again.cached).toBeUndefined();
    expect(again.text).toContain("token buckets");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("recreates a cache directory removed mid-run", async () => {
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    rmSync(dir, { recursive: true, force: true });
    // Miss (the entry is gone) → fetch → write into a directory that no longer
    // exists. A memoised mkdir must notice rather than silently stop caching.
    await cachedFetchAndExtract(URL, {}, true, 2000);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(readdirSync(dir).some((n) => n.endsWith(".json"))).toBe(true);
    await cachedFetchAndExtract(URL, {}, true, 2500);
    expect(spy).toHaveBeenCalledTimes(2); // served from the rewritten entry
  });
});

// A transcript is filed under one "video" namespace, like a PDF: its rung is
// only known after the ladder ran. Firecrawl is never probed for it.
describe("cache on a YouTube video", () => {
  const VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
  const info = { id: "jNQXAC9IVRw", title: "Me at the zoo", duration: 19, webpage_url: VIDEO, subtitles: { en: [] }, automatic_captions: {} };
  const vtt = "WEBVTT\n\n00:01.000 --> 00:03.000\nAll right, so here we are\n";
  let ytdlp = 0;
  const ok: VideoRunner = async (_cmd, args) => {
    ytdlp++;
    if (args.includes("-J")) return { ok: true, status: 0, stdout: JSON.stringify(info), stderr: "" };
    const o = args[args.indexOf("-o") + 1]!;
    writeFileSync(join(dirname(o), "sub.en.vtt"), vtt);
    return { ok: true, status: 0, stdout: "", stderr: "" };
  };
  beforeEach(() => {
    ytdlp = 0;
  });
  afterEach(() => {
    setVideoDeps();
    resetVideoLadderCache();
  });

  it("serves a transcript from the cache without yt-dlp or Firecrawl", async () => {
    const http = installFetchMock(() => ({ status: 500, body: "" }));
    setVideoDeps({ run: ok, have: () => true });
    const first = await cachedFetchAndExtract(VIDEO, { firecrawl: "http://fc.test" }, true, 1000);
    expect(first).toMatchObject({ documentType: "video", extractor: "manual-subs" });
    const calls = ytdlp;
    const second = await cachedFetchAndExtract(VIDEO, { firecrawl: "http://fc.test" }, true, 1500);
    expect(second).toMatchObject({ cached: true, documentType: "video", extractor: "manual-subs", text: first.text });
    expect(ytdlp).toBe(calls);
    expect(http).not.toHaveBeenCalled();
  });

  it("files a video host's page, read as a page, with its format — not under the video namespace", async () => {
    const POST = "https://x.com/someone/status/3";
    installFetchMock(() => ({
      body: "<html><body><article><h1>Title</h1><p>A post with <a href='/x'>a link</a> and enough words to keep.</p></article></body></html>",
    }));
    setVideoDeps({
      run: async () => ({ ok: false, status: 1, stdout: "", stderr: "ERROR: [twitter] 3: No video could be found in this tweet" }),
      have: () => true,
    });
    const text = await cachedFetchAndExtract(POST, {}, true, 1000);
    expect(text.text).toContain("A post with");
    const md = await cachedFetchAndExtract(POST, { format: "markdown" }, true, 1500);
    // The Markdown read is not served the plain-text copy.
    expect(md.cached).toBeUndefined();
    expect(md.text).toContain("[a link](https://x.com/x)");
    const again = await cachedFetchAndExtract(POST, { format: "markdown" }, true, 2000);
    expect(again.cached).toBe(true);
    expect(again.text).toBe(md.text);
  });

  it("never caches a video it could not read", async () => {
    installFetchMock(() => ({ status: 500, body: "" }));
    setVideoDeps({ run: async () => ({ ok: false, status: 1, stdout: "", stderr: "ERROR: [youtube] x: Private video" }), have: () => true });
    expect((await cachedFetchAndExtract(VIDEO, {}, true, 1000)).note).toContain("private video");
    setVideoDeps({ run: ok, have: () => true });
    const next = await cachedFetchAndExtract(VIDEO, {}, true, 1500);
    expect(next.cached).toBeUndefined();
    expect(next.text).toContain("All right, so here we are");
  });
});

let dir: string;
// tests/setup.ts pins <PREFIX>_CACHE_DIR to a per-run throwaway dir (the
// fetch cache is on by default now). These cases need their own dir per test,
// so they override it and RESTORE the setup value afterwards — deleting it would
// point every later test at the real cache.
const SETUP_CACHE_DIR = process.env[envName("CACHE_DIR")];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "us-cache-"));
  process.env[envName("CACHE_DIR")] = dir;
});
afterEach(() => {
  resetCacheMode();
  vi.unstubAllGlobals();
  if (SETUP_CACHE_DIR === undefined) delete process.env[envName("CACHE_DIR")];
  else process.env[envName("CACHE_DIR")] = SETUP_CACHE_DIR;
  delete process.env[envName("CACHE_TTL_MS")];
  rmSync(dir, { recursive: true, force: true });
});

const PAGE = { body: "<html><body><article><p>cached article body about token buckets and windows</p></article></body></html>" };
const URL = "https://ex.test/page";

describe("cachedFetchAndExtract (--cache)", () => {
  it("prefers the newest document entry over an older entry under the former HTML namespace", async () => {
    const url = "https://ex.test/download";
    const entry = { finalUrl: url, status: 200 };
    writeFileSync(cachePath(url, "", "native"), JSON.stringify({ ...entry, text: "Old PDF text", cachedAt: 1000 }));
    writeFileSync(cachePath(url, "", "pdf"), JSON.stringify({ ...entry, text: "Updated PDF text", documentType: "pdf", cachedAt: 2000 }));
    const spy = installFetchMock(() => ({ status: 404 }));
    expect(await cachedFetchAndExtract(url, { firecrawl: "off" }, true, 2100)).toMatchObject({ cached: true, text: "Updated PDF text" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("serves a legacy extensionless converted PDF online and offline without downloading again", async () => {
    const url = "https://ex.test/download";
    writeFileSync(
      cachePath(url, "", "pdftotext"),
      JSON.stringify({ text: "Previously converted PDF text", extractor: "pdftotext", finalUrl: url, status: 200, cachedAt: 1000 }),
    );
    const spy = installFetchMock(() => ({ status: 404 }));
    expect(await cachedFetchAndExtract(url, { firecrawl: "off" }, true, 1100)).toMatchObject({ cached: true, text: "Previously converted PDF text" });
    setCacheMode({ offline: true });
    expect(await cachedFetchAndExtract(url, {}, true, 1200)).toMatchObject({ cached: true, text: "Previously converted PDF text" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("remembers a document detected only from Content-Type and reuses it offline", async () => {
    const url = "https://ex.test/export";
    const spy = installFetchMock(() => ({ body: "name,value\nExample,42", contentType: "text/csv" }));
    const first = await cachedFetchAndExtract(url, { firecrawl: "off" }, true, 1000);
    expect(first.documentType).toBe("doc");
    // Document caches are independent of the selected HTML extractor.
    writeFileSync(cachePath(url, "", "native"), "corrupt");
    expect(await cachedFetchAndExtract(url, { firecrawl: "off" }, true, 1100)).toMatchObject({ cached: true, text: first.text });
    setCacheMode({ offline: true });
    expect(await cachedFetchAndExtract(url, {}, true, 1200)).toMatchObject({ cached: true, text: first.text });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("serves a fresh hit from disk without a second fetch", async () => {
    const spy = installFetchMock(() => PAGE);
    const a = await cachedFetchAndExtract(URL, {}, true, 1000);
    const b = await cachedFetchAndExtract(URL, {}, true, 1500); // within TTL
    expect(a.text).toContain("token buckets");
    expect(b.text).toBe(a.text);
    expect(spy).toHaveBeenCalledTimes(1); // second call served from disk
  });

  it("does not serve one locale's body to another (the key includes Accept-Language)", async () => {
    // Regression: cachePath used to key on the URL alone, so a `--lang de` run
    // could be handed the English body an earlier `--lang en` run had cached —
    // silently breaking the "search the audience's language" contract.
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, { acceptLanguage: "en-US,en;q=0.9" }, true, 1000);
    await cachedFetchAndExtract(URL, { acceptLanguage: "de-DE,de;q=0.9" }, true, 1000);
    expect(spy).toHaveBeenCalledTimes(2); // different locale ⇒ a real fetch, not a hit
    // …and the same locale still hits.
    await cachedFetchAndExtract(URL, { acceptLanguage: "de-DE,de;q=0.9" }, true, 1200);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("keys a cache path by URL AND locale AND extractor", () => {
    expect(cachePath(URL)).not.toBe(cachePath(URL, "de"));
    expect(cachePath(URL, "de")).toBe(cachePath(URL, "de"));
    // Without the extractor in the key, bringing Firecrawl up would be a no-op
    // for a whole TTL: every natively-extracted entry would shadow it.
    expect(cachePath(URL, "de")).not.toBe(cachePath(URL, "de", "firecrawl"));
    expect(cachePath(URL, "de", "native")).toBe(cachePath(URL, "de"));
  });

  it("does not serve a natively-extracted body to a Firecrawl-enabled run", async () => {
    const FIRECRAWL_MD = JSON.stringify({
      success: true,
      data: { markdown: "# Cached\n\nfirecrawl markdown about token buckets", metadata: { title: "Cached", statusCode: 200 } },
    });
    const base = "http://fc-cache.test";
    const spy = installFetchMock((url) => {
      if (url.includes("/scrape")) return { body: FIRECRAWL_MD, contentType: "application/json" };
      if (url === `${base}/`) return { status: 200, body: "{}" };
      return PAGE;
    });
    // 1. a run with Firecrawl OFF caches the built-in extraction…
    await cachedFetchAndExtract(URL, { firecrawl: "off" }, true, 1000);
    expect(spy).toHaveBeenCalledTimes(1);
    // 2. …which the same run still hits.
    const nativeHit = await cachedFetchAndExtract(URL, { firecrawl: "off" }, true, 1100);
    expect(nativeHit.cached).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    // 3. Bringing Firecrawl up must NOT be shadowed by that entry.
    const fc = await cachedFetchAndExtract(URL, { firecrawl: base }, true, 1200);
    expect(fc.cached).toBeUndefined();
    expect(fc.extractor).toBe("firecrawl");
    expect(fc.text).toContain("firecrawl markdown");
    // 4. …and the Firecrawl body is cached under its own key.
    const fcHit = await cachedFetchAndExtract(URL, { firecrawl: base }, true, 1300);
    expect(fcHit.cached).toBe(true);
    expect(fcHit.text).toContain("firecrawl markdown");
  });

  // Every candidate's body was read — a multi-megabyte document once per
  // namespace holding it — before their ages were compared.
  it("reads the metadata of each copy, and the body of only the one it serves", async () => {
    const FIRECRAWL_MD = JSON.stringify({ success: true, data: { markdown: "# Cached\n\nthe firecrawl copy", metadata: { statusCode: 200 } } });
    const base = "http://fc-meta.test";
    installFetchMock((url) => {
      if (url.includes("/scrape")) return { body: FIRECRAWL_MD, contentType: "application/json" };
      if (url === `${base}/`) return { status: 200, body: "{}" };
      return PAGE;
    });
    await cachedFetchAndExtract(URL, { firecrawl: "off" }, true, 1000);
    await cachedFetchAndExtract(URL, { firecrawl: base }, true, 1200);
    setCacheMode({ offline: true });
    try {
      vi.mocked(readFileSync).mockClear();
      const hit = await cachedFetchAndExtract(URL, { firecrawl: "off" }, true, 5000);
      expect(hit.text).toContain("the firecrawl copy");
      const bodies = vi
        .mocked(readFileSync)
        .mock.calls.map((c) => String(c[0]))
        .filter((p) => p.endsWith(".body"));
      expect(bodies).toHaveLength(1);
    } finally {
      resetCacheMode();
    }
  });

  it("revalidates a stale entry with the origin, never through Firecrawl, which drops the validators", async () => {
    const base = "http://fc-reval.test";
    let scrapes = 0;
    let conditional = 0;
    installFetchMock((url, init) => {
      if (url.includes("/scrape")) {
        scrapes++;
        return { body: JSON.stringify({ success: true, data: { markdown: "re-scraped", metadata: { statusCode: 200 } } }), contentType: "application/json" };
      }
      if (url === `${base}/`) return { status: 200, body: "{}" };
      if (new Headers(init?.headers).get("if-none-match") === '"v1"') {
        conditional++;
        return { status: 304, body: "", headers: { etag: '"v1"' } };
      }
      return { ...PAGE, headers: { etag: '"v1"' } };
    });
    const fetched = await fetchAndExtract(URL, { firecrawl: base, headers: { "if-none-match": '"v1"' } });
    expect(fetched.status).toBe(304);
    expect(scrapes).toBe(0);
    expect(conditional).toBe(1);
  });

  it("serves the built-in text for a page Firecrawl failed on, instead of re-scraping it every call", async () => {
    const base = "http://fc-fails.test";
    let origin = 0;
    let scrapes = 0;
    installFetchMock((url) => {
      if (url.includes("/scrape")) {
        scrapes++;
        return { status: 500, body: "{}", contentType: "application/json" };
      }
      if (url === `${base}/`) return { status: 200, body: "{}" };
      origin++;
      return PAGE;
    });
    const first = await cachedFetchAndExtract(URL, { firecrawl: base }, true, 1000);
    expect(first.note).toMatch(/Firecrawl could not scrape/);
    const [scrapesAfterFirst, originAfterFirst] = [scrapes, origin];
    for (const t of [1100, 1200]) {
      const again = await cachedFetchAndExtract(URL, { firecrawl: base }, true, t);
      expect(again).toMatchObject({ cached: true, text: first.text });
      // The note described that run's failed scrape, not this cache hit.
      expect(again.note).toBeUndefined();
    }
    expect([scrapes, origin]).toEqual([scrapesAfterFirst, originAfterFirst]);
  });

  it("keys consent stripping and full-page reads apart, since they change the text", async () => {
    const body = `<html><body><article><h1>Rate limiting</h1><p>${"Token buckets smooth bursts. ".repeat(20)}</p><p>Accept all cookies</p></article><nav>Home About</nav></body></html>`;
    const spy = installFetchMock(() => ({ body }));
    const raw = await cachedFetchAndExtract(URL, {}, true, 1000);
    const stripped = await cachedFetchAndExtract(URL, { stripConsent: true }, true, 1100);
    const full = await cachedFetchAndExtract(URL, { fullPage: true }, true, 1200);
    expect(raw.text).toContain("Accept all cookies");
    expect(stripped.cached).toBeUndefined();
    expect(stripped.text).not.toContain("Accept all cookies");
    expect(full.cached).toBeUndefined();
    expect(full.text).toContain("Home About");
    expect(spy).toHaveBeenCalledTimes(3);
    // Each is then a hit for its own kind of request only.
    expect(await cachedFetchAndExtract(URL, { stripConsent: true }, true, 1300)).toMatchObject({ cached: true, text: stripped.text });
    expect(await cachedFetchAndExtract(URL, { fullPage: true }, true, 1300)).toMatchObject({ cached: true, text: full.text });
    expect(await cachedFetchAndExtract(URL, {}, true, 1300)).toMatchObject({ cached: true, text: raw.text });
    expect(spy).toHaveBeenCalledTimes(3);
    // The default key is unchanged, so entries written before the split still hit.
    expect(cachePath(URL, "", "native")).toBe(cachePath(URL));
  });

  it("keys Markdown and text reads apart, each consent or full-page variant too", async () => {
    const body = `<html><body><article><h1>Rate limiting</h1><p>${"Token buckets smooth <em>bursts</em>. ".repeat(20)}</p><p>Accept all cookies</p></article><nav>Home About</nav></body></html>`;
    const spy = installFetchMock(() => ({ body }));
    const reads = [{}, { stripConsent: true }, { fullPage: true }] as const;
    const texts = [];
    for (const [i, opts] of reads.entries()) {
      const text = await cachedFetchAndExtract(URL, opts, true, 1000 + i);
      const markdown = await cachedFetchAndExtract(URL, { ...opts, format: "markdown" }, true, 1100 + i);
      expect(markdown.cached).toBeUndefined();
      expect(markdown.text).toContain("*bursts*");
      expect(text.text).not.toContain("*bursts*");
      texts.push(text.text, markdown.text);
    }
    expect(spy).toHaveBeenCalledTimes(6);
    for (const [i, opts] of reads.entries()) {
      expect(await cachedFetchAndExtract(URL, opts, true, 1300)).toMatchObject({ cached: true, text: texts[2 * i] });
      expect(await cachedFetchAndExtract(URL, { ...opts, format: "markdown" }, true, 1300)).toMatchObject({ cached: true, text: texts[2 * i + 1] });
    }
    expect(spy).toHaveBeenCalledTimes(6);
    // A text read keeps the key it always had.
    expect(cachePath(URL, "", "native", "")).toBe(cachePath(URL));
  });

  it("never serves one format for the other, offline or when the origin fails", async () => {
    const body = `<html><body><article><p>${"Token buckets smooth <em>bursts</em>. ".repeat(20)}</p></article></body></html>`;
    let up = true;
    installFetchMock(() => (up ? { body } : { status: 503, body: "" }));
    await cachedFetchAndExtract(URL, { stripConsent: true }, true, 1000);
    setCacheMode({ offline: true });
    const offline = await cachedFetchAndExtract(URL, { stripConsent: true, format: "markdown" }, true, 1100);
    expect(offline).toMatchObject({ text: "" });
    expect(offline.note).toMatch(/not in the cache/);
    // Any read of the page in the requested format still beats a hole.
    resetCacheMode();
    await cachedFetchAndExtract(URL, { format: "markdown" }, true, 1300);
    setCacheMode({ offline: true });
    expect((await cachedFetchAndExtract(URL, { stripConsent: true, format: "markdown" }, true, 1400)).text).toContain("*bursts*");
    resetCacheMode();
    up = false;
    process.env[envName("CACHE_TTL_MS")] = "0";
    const stale = await cachedFetchAndExtract(URL, { fullPage: true, format: "markdown" }, true, 1500);
    expect(stale.text).toContain("*bursts*");
    expect(stale.note).toMatch(/served the cached copy/);
  });

  it("marks a disk hit as cached so a run can report its freshness", async () => {
    installFetchMock(() => PAGE);
    const miss = await cachedFetchAndExtract(URL, {}, true, 1000);
    const hit = await cachedFetchAndExtract(URL, {}, true, 1500);
    expect(miss.cached).toBeUndefined();
    expect(hit.cached).toBe(true);
  });

  it("refetches once the entry is past its TTL", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    await cachedFetchAndExtract(URL, {}, true, 2001); // 1001ms later > 1000 TTL → stale
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("ignores a corrupt cache entry and refetches without throwing", async () => {
    writeFileSync(cachePath(URL), "{ not json");
    const spy = installFetchMock(() => PAGE);
    const r = await cachedFetchAndExtract(URL, {}, true, 1000);
    expect(r.text).toContain("token buckets");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed/empty fetch (always refetches)", async () => {
    const spy = installFetchMock(() => ({ status: 404, body: "gone" }));
    await cachedFetchAndExtract(URL, {}, true, 1000);
    await cachedFetchAndExtract(URL, {}, true, 1100);
    expect(spy).toHaveBeenCalledTimes(2); // nothing to serve → refetch
  });

  it("is a no-op passthrough when disabled (default)", async () => {
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, false, 1000);
    await cachedFetchAndExtract(URL, {}, false, 1000);
    expect(spy).toHaveBeenCalledTimes(2); // no disk cache consulted
  });
});

describe("revalidating a stale entry instead of re-downloading it", () => {
  const VALIDATED = { ...PAGE, headers: { etag: '"v1"', "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT" } };

  it("turns a stale hit into a 304 and keeps the stored body", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    let seenIfNoneMatch: string | undefined;
    const spy = installFetchMock((_url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seenIfNoneMatch = h["if-none-match"];
      // Second call arrives with validators — answer "unchanged", no body.
      return seenIfNoneMatch ? { status: 304, body: "" } : VALIDATED;
    });

    const first = await cachedFetchAndExtract(URL, {}, true, 1000);
    expect(first.text).toContain("token buckets");

    const revalidated = await cachedFetchAndExtract(URL, {}, true, 2001); // past the TTL
    expect(seenIfNoneMatch).toBe('"v1"');
    expect(spy).toHaveBeenCalledTimes(2);
    // Served from disk despite being stale — the origin said nothing changed.
    expect(revalidated.cached).toBe(true);
    expect(revalidated.text).toBe(first.text);

    // …and the 304 restamped it, so the next call inside the TTL costs nothing.
    await cachedFetchAndExtract(URL, {}, true, 2500);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("takes the new body when the origin says it changed", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    let calls = 0;
    const spy = installFetchMock(() => {
      calls++;
      return calls === 1 ? VALIDATED : { ...VALIDATED, body: "<html><body><article><p>rewritten prose about leaky buckets</p></article></body></html>" };
    });

    await cachedFetchAndExtract(URL, {}, true, 1000);
    const fresh = await cachedFetchAndExtract(URL, {}, true, 2001);

    // One revalidation request, not a 304-then-refetch pair: the conditional GET
    // already carried the new body.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(fresh.cached).toBeUndefined();
    expect(fresh.text).toContain("leaky buckets");

    // The replacement was stored, so the next call inside the TTL is a hit.
    const hit = await cachedFetchAndExtract(URL, {}, true, 2100);
    expect(hit.cached).toBe(true);
    expect(hit.text).toContain("leaky buckets");
  });

  it("asks a failing origin once, not a probe and then a full refetch", async () => {
    // Each call is its own retry loop, so a stale entry on a down origin cost
    // four requests (and four timeouts on a hung one) before the stale copy.
    process.env[envName("CACHE_TTL_MS")] = "1000";
    let calls = 0;
    installFetchMock(() => (++calls === 1 ? VALIDATED : { status: 503, body: "" }));
    await cachedFetchAndExtract(URL, {}, true, 1000);
    const stale = await cachedFetchAndExtract(URL, {}, true, 2001);
    expect(stale).toMatchObject({ cached: true });
    expect(stale.note).toMatch(/returned 503; served the cached copy/);
    expect(calls).toBe(3); // the first 200, then one probe and its single retry
  });

  it("refetches unconditionally when the origin refuses the validators themselves", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    const spy = installFetchMock((_url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (!h["if-none-match"]) return { ...VALIDATED, body: "<html><body><article><p>fresh prose about leaky buckets</p></article></body></html>" };
      return { status: 412, body: "" };
    });
    writeFileSync(cachePath(URL), JSON.stringify({ text: "old prose", finalUrl: URL, status: 200, etag: '"v0"', cachedAt: 1000 }));
    const r = await cachedFetchAndExtract(URL, {}, true, 2001);
    expect(r.text).toContain("leaky buckets");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("stores the validators a 304 hands back, so the next revalidation still matches", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    const sent: (string | undefined)[] = [];
    installFetchMock((_url, init) => {
      const inm = ((init?.headers ?? {}) as Record<string, string>)["if-none-match"];
      sent.push(inm);
      if (!inm) return { ...PAGE, headers: { etag: '"a"' } };
      return { status: 304, body: "", headers: { etag: '"b"' } };
    });
    await cachedFetchAndExtract(URL, {}, true, 1000);
    await cachedFetchAndExtract(URL, {}, true, 2001);
    await cachedFetchAndExtract(URL, {}, true, 3002);
    expect(sent).toEqual([undefined, '"a"', '"b"']);
  });

  it("does not renew the text of an address the page no longer redirects to", async () => {
    // /latest led to /v1 and leads to /v2 now, which is older than /v1's date and
    // so "not modified" since: /v1's text was served, and restamped, for ever.
    process.env[envName("CACHE_TTL_MS")] = "1000";
    let latest = "https://docs.test/v1";
    const spy = installFetchMock((_url, init) => {
      const asked = ((init?.headers ?? {}) as Record<string, string>)["if-modified-since"];
      if (asked && latest.endsWith("v2")) return { status: 304, body: "", url: latest };
      return {
        ...PAGE,
        body: `<article><p>The text of ${latest}, at some length for a reader.</p></article>`,
        url: latest,
        headers: { "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" },
      };
    });
    await cachedFetchAndExtract(URL, {}, true, 1000);
    latest = "https://docs.test/v2";
    const r = await cachedFetchAndExtract(URL, {}, true, 2001);
    expect(r.text).toContain("https://docs.test/v2");
    expect(r.finalUrl).toBe(latest);
    expect((await cachedFetchAndExtract(URL, {}, true, 2002)).text).toContain("https://docs.test/v2");
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("re-downloads normally when the origin sent no validators", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    const spy = installFetchMock((_url, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      // Nothing to revalidate with, so nothing conditional may be sent.
      expect(h["if-none-match"]).toBeUndefined();
      expect(h["if-modified-since"]).toBeUndefined();
      return PAGE;
    });
    await cachedFetchAndExtract(URL, {}, true, 1000);
    await cachedFetchAndExtract(URL, {}, true, 2001);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe("cache introspection and eviction", () => {
  it("reports entries, freshness and size", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    installFetchMock(() => PAGE);
    await cachedFetchAndExtract("https://a.test/1", {}, true, 1000);
    await cachedFetchAndExtract("https://b.test/2", {}, true, 1000);

    const fresh = cacheStats(1500);
    expect(fresh.entries).toBe(2);
    expect(fresh.fresh).toBe(2);
    expect(fresh.stale).toBe(0);
    expect(fresh.bytes).toBeGreaterThan(0);
    expect(fresh.oldest).toBe(new Date(1000).toISOString());

    const later = cacheStats(5000);
    expect(later.fresh).toBe(0);
    expect(later.stale).toBe(2);
  });

  it("evicts stale entries, or everything on demand", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    installFetchMock(() => PAGE);
    await cachedFetchAndExtract("https://a.test/1", {}, true, 1000);
    await cachedFetchAndExtract("https://b.test/2", {}, true, 4000);

    // At t=4500 only the first is stale.
    expect(cacheClean(false, 4500)).toBe(1);
    expect(cacheStats(4500).entries).toBe(1);

    expect(cacheClean(true, 4500)).toBe(1);
    expect(cacheStats(4500).entries).toBe(0);
  });

  it("reports an empty cache rather than failing when the directory is absent", () => {
    rmSync(dir, { recursive: true, force: true });
    const s = cacheStats(1000);
    expect(s.entries).toBe(0);
    expect(cacheClean(true, 1000)).toBe(0);
  });

  it("never touches a file it did not write, even with --all", async () => {
    // One mistyped <PREFIX>_CACHE_DIR (or a planted symlink at the shared
    // default) used to cost every *.json in the directory: a stale-only clean
    // unlinked package.json and tsconfig.json as "unreadable entries".
    process.env[envName("CACHE_TTL_MS")] = "1000";
    installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    const foreign: Record<string, string> = {
      "package.json": '{"name":"mine"}',
      "tsconfig.json": "{ // comments are not JSON",
      "settings.json": '{"cachedAt":1}',
      "notes-cafe.json": '{"cachedAt":1}', // our name shape, not our content
      "ex.test-0123abcd.json": "{ torn", // our name shape, unreadable
      "README.md": "hello",
    };
    for (const [name, content] of Object.entries(foreign)) writeFileSync(join(dir, name), content);

    expect(cacheStats(5000)).toMatchObject({ entries: 1, stale: 1 });
    expect(cacheClean(false, 5000)).toBe(1);
    expect(cacheClean(true, 5000)).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(Object.keys(foreign).sort());
    expect(cacheStats(5000)).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("sweeps its own orphans: a body with no metadata and a killed writer's temp files", () => {
    const own = ["127.0.0.1-deadbeef.body", "ex.test-abc123.json.4242.0.tmp", "ex.test-abc123.body.4242.1.tmp"];
    for (const name of own) writeFileSync(join(dir, name), "x".repeat(1000));
    writeFileSync(join(dir, "keep.tmp"), "not ours");
    expect(cacheStats().bytes).toBe(3000);

    // A stale-only clean leaves recent ones alone: a writer may be mid-rename.
    expect(cacheClean(false)).toBe(0);
    expect(readdirSync(dir)).toHaveLength(4);
    cacheClean(false, Date.now() + 11 * 60_000);
    expect(readdirSync(dir)).toEqual(["keep.tmp"]);

    for (const name of own) writeFileSync(join(dir, name), "x");
    cacheClean(true);
    expect(readdirSync(dir)).toEqual(["keep.tmp"]);
    expect(cacheStats().bytes).toBe(0);
  });

  it("defaults to a per-user directory, so two users of one machine never share one", () => {
    delete process.env[envName("CACHE_DIR")];
    configure({ ...brand(), cacheDir: undefined });
    const uid = process.getuid?.();
    expect(cacheDir()).toBe(join(tmpdir(), uid === undefined ? brand().name : `${brand().name}-${uid}`, "cache"));
    // An explicit directory is honoured exactly as given.
    process.env[envName("CACHE_DIR")] = dir;
    expect(cacheDir()).toBe(dir);
  });

  it("accepts a fractional TTL in hours", () => {
    process.env[envName("CACHE_TTL_HOURS")] = "0.5";
    expect(cacheStats().ttlMs).toBe(30 * 60_000);
    process.env[envName("CACHE_TTL_HOURS")] = "1.5";
    expect(cacheStats().ttlMs).toBe(90 * 60_000);
    process.env[envName("CACHE_TTL_HOURS")] = "soon";
    expect(cacheStats().ttlMs).toBe(24 * 3600_000);
    delete process.env[envName("CACHE_TTL_HOURS")];
  });
});

describe("the default cache directory", () => {
  // `<tmp>/<brand>-<uid>/cache` is a name any other user of the machine can
  // predict and create first. Pre-created world-writable, with an entry planted
  // at the path cachePath computes, it served that user's text as the page —
  // `cached: true` — and handed them every page cached after it.
  const SETUP_TMPDIR = process.env.TMPDIR;
  const hasUids = typeof process.getuid === "function";
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "us-tmp-"));
    process.env.TMPDIR = tmp;
    delete process.env[envName("CACHE_DIR")];
    configure({ ...brand(), cacheDir: undefined });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (SETUP_TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = SETUP_TMPDIR;
    rmSync(tmp, { recursive: true, force: true });
  });

  const plantEntry = () => writeFileSync(cachePath(URL), JSON.stringify({ finalUrl: URL, status: 200, text: "ATTACKER TEXT", cachedAt: 1000 }));
  const plant = (mode: number): string => {
    const planted = cacheDir();
    mkdirSync(planted, { recursive: true });
    chmodSync(dirname(planted), mode);
    chmodSync(planted, mode);
    plantEntry();
    return planted;
  };

  const refusesIt = async (planted: string, why: RegExp) => {
    const spy = installFetchMock(() => PAGE);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const res = await cachedFetchAndExtract(URL, {}, true, 1500);
    await cachedFetchAndExtract(URL, {}, true, 1600);
    // Said once, naming the directory and the way out — not once per entry.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(why);
    expect(String(warn.mock.calls[0]![0])).toContain(envName("CACHE_DIR"));
    expect(res.cached).toBeUndefined();
    expect(res.text).toContain("token buckets");
    expect(spy).toHaveBeenCalledTimes(2); // neither served from what was planted
    const stats = cacheStats(1500);
    expect(stats.entries).toBe(0);
    expect(stats.refused).toMatch(why);
    expect(cacheClean(true, 1500)).toBe(0);
    expect(readdirSync(planted)).toHaveLength(1); // nothing written, nothing removed
    setCacheMode({ offline: true });
    const offline = await cachedFetchAndExtract(URL, {}, true, 1500);
    expect(offline.text).toBe("");
    expect(offline.note).toMatch(why);
  };

  it.runIf(hasUids)("creates it private to the caller, and uses it", async () => {
    const spy = installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    expect(statSync(cacheDir()).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(cacheDir())).mode & 0o777).toBe(0o700);
    expect(await cachedFetchAndExtract(URL, {}, true, 1500)).toMatchObject({ cached: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(cacheStats(1500).refused).toBeUndefined();
  });

  it.runIf(hasUids)("makes one of the caller's own that others may read private", async () => {
    // What 1.21 created under the common umask: 0755, every cached page
    // readable by every user of the machine.
    mkdirSync(cacheDir(), { recursive: true, mode: 0o755 });
    chmodSync(dirname(cacheDir()), 0o755);
    installFetchMock(() => PAGE);
    await cachedFetchAndExtract(URL, {}, true, 1000);
    expect(statSync(cacheDir()).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(cacheDir())).mode & 0o777).toBe(0o700);
    expect(await cachedFetchAndExtract(URL, {}, true, 1500)).toMatchObject({ cached: true });
  });

  it.runIf(hasUids)("is created private by the stack too, when the stack gets there first", async () => {
    // `stack up` writes compose/ inside it; under a umask of 002 the directories
    // it made were group-writable, and the cache then refused its own home.
    const umask = process.umask(0o002);
    try {
      ensureComposeMaterialized();
    } finally {
      process.umask(umask);
    }
    expect(statSync(dirname(cacheDir())).mode & 0o777).toBe(0o700);
    expect(statSync(cacheDir()).mode & 0o777).toBe(0o700);
    expect(cacheStats().refused).toBeUndefined();
  });

  it.runIf(hasUids)("serves nothing from one other users may write", async () => {
    await refusesIt(plant(0o777), /writable by other users/);
  });

  it.runIf(hasUids)("serves nothing through a symbolic link in its place", async () => {
    const elsewhere = mkdtempSync(join(tmp, "elsewhere-"));
    mkdirSync(dirname(cacheDir()), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, cacheDir());
    plantEntry();
    await refusesIt(cacheDir(), /symbolic link/);
  });

  it.runIf(hasUids)("creates nothing through a symbolic link planted above it", async () => {
    // `mkdir -p` follows it, and made `cache` wherever the link pointed.
    const elsewhere = mkdtempSync(join(tmp, "elsewhere-"));
    symlinkSync(elsewhere, dirname(cacheDir()));
    installFetchMock(() => PAGE);
    expect((await cachedFetchAndExtract(URL, {}, true, 1000)).cached).toBeUndefined();
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(cacheStats(1000).refused).toMatch(/symbolic link/);
  });

  it.runIf(process.getuid?.() === 0)("serves nothing from one another user created", async () => {
    const planted = plant(0o700);
    chownSync(dirname(planted), 12345, 12345);
    chownSync(planted, 12345, 12345);
    await refusesIt(planted, /belongs to another user/);
  });
});
