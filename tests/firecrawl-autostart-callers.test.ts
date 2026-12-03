import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { cachedFetchAndExtract } from "../src/cache.js";
import { crawlSite, resetHostSchedule } from "../src/crawl.js";
import { FIRECRAWL_DEFAULT_BASE, firecrawlReady, resetFirecrawlProbeCache, scrapeViaFirecrawl, searchViaFirecrawl } from "../src/firecrawl.js";
import { resetRobotsCache } from "../src/robots.js";
import type { AutostartResult } from "../src/stack.js";
import { installFetchMock, type MockResponse } from "./fetchmock.js";

// WHO asks for Firecrawl Local to be started on first use: the places about to
// use Firecrawl (a scrape — for a page, only the rescue of a read the built-in
// reader could not make — and the crawl hand-off), only on the default base,
// and never search nor the cache's namespace guess. The start itself is faked here —
// tests/firecrawl-autostart.test.ts covers what it does — and "the server" is a
// fetch mock on the default base that refuses connections until it is started.

const start = vi.hoisted(() => ({ fn: vi.fn<() => Promise<AutostartResult>>() }));
vi.mock("../src/stack.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stack.js")>()),
  autostartFirecrawlLocal: () => start.fn(),
}));

const BASE = FIRECRAWL_DEFAULT_BASE;
const json = (body: unknown, status = 200): MockResponse => ({ status, body: JSON.stringify(body), contentType: "application/json" });

let up = false;
const requests: string[] = [];

/** The default base refuses until started; then it is Firecrawl Local. A site sits beside it. */
function server(site: Record<string, string> = {}, job: unknown[] = []): void {
  installFetchMock((url, init) => {
    requests.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
    if (url.startsWith("http://elsewhere.test")) throw new TypeError("fetch failed: getaddrinfo ENOTFOUND elsewhere.test");
    if (url.startsWith(BASE)) {
      if (!up) throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:3002");
      const path = url.slice(BASE.length);
      if (path === "/") return json({ success: false, error: "Firecrawl Local serves the Firecrawl v2 API." }, 404);
      if (path === "/health") return json({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });
      if (path === "/v2/scrape")
        return json({
          success: true,
          data: {
            markdown: "# Cleaned\n\nby Local, with the whole article the built-in reader missed.",
            metadata: { sourceURL: "https://site.test/", url: "https://site.test/", statusCode: 200 },
          },
        });
      if (path === "/v2/crawl") return json({ success: true, id: "job1" });
      if (path === "/v2/crawl/job1") return json({ success: true, status: "completed", data: job, errors: [] });
      return json({ success: false }, 404);
    }
    if (url.endsWith("/robots.txt") || url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
    const page = site[url];
    return page === undefined ? undefined : { status: 200, body: `<html><body>${page}</body></html>`, contentType: "text/html" };
  });
}

beforeEach(() => {
  up = false;
  requests.length = 0;
  resetFirecrawlProbeCache();
  resetRobotsCache();
  resetHostSchedule();
  start.fn.mockReset();
  start.fn.mockImplementation(async () => {
    up = true;
    return { answered: true, pid: 4242 };
  });
  // The default base: no `--firecrawl`, no <PREFIX>_FIRECRAWL (tests/setup.ts sets it off).
  delete process.env[envName("FIRECRAWL")];
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetFirecrawlProbeCache();
});

describe("firecrawlReady", () => {
  it("starts Firecrawl Local when nothing answers on the default base, then forgets the stale 'down'", async () => {
    server();
    expect(await firecrawlReady(BASE)).toBe(true);
    expect(start.fn).toHaveBeenCalledTimes(1);
    // Up now, and remembered as up: no second start, no second probe.
    expect(await firecrawlReady(BASE)).toBe(true);
    expect(start.fn).toHaveBeenCalledTimes(1);
    expect(requests.filter((r) => r === `GET ${BASE}/`)).toHaveLength(2);
  });

  it("starts nothing when Firecrawl already answers", async () => {
    up = true;
    server();
    expect(await firecrawlReady(BASE)).toBe(true);
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("starts nothing for a base the user named, or when told not to", async () => {
    server();
    expect(await firecrawlReady(BASE, { firecrawl: BASE })).toBe(false);
    process.env[envName("FIRECRAWL")] = BASE;
    expect(await firecrawlReady(BASE)).toBe(false);
    delete process.env[envName("FIRECRAWL")];
    expect(await firecrawlReady(BASE, { autostart: false })).toBe(false);
    expect(await firecrawlReady("http://elsewhere.test:3002")).toBe(false);
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("stays down, without a second probe, when the start did not get anything answering", async () => {
    server();
    start.fn.mockImplementation(async () => ({ answered: false, why: "firecrawl-local is not on PATH" }));
    expect(await firecrawlReady(BASE)).toBe(false);
    expect(requests.filter((r) => r === `GET ${BASE}/`)).toHaveLength(1);
  });
});

describe("the callers that start it", () => {
  it("a scrape on the default base starts it and is cleaned by it, silently", async () => {
    server();
    const r = await scrapeViaFirecrawl("https://site.test/");
    expect(start.fn).toHaveBeenCalledTimes(1);
    expect(r.data?.markdown).toContain("by Local");
    expect(r.why).toBeUndefined();
  });

  it("a scrape with Firecrawl off starts nothing", async () => {
    server();
    process.env[envName("FIRECRAWL")] = "off";
    expect(await scrapeViaFirecrawl("https://site.test/")).toEqual({});
    expect(await scrapeViaFirecrawl("https://site.test/", { firecrawl: "off" })).toEqual({});
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("search never starts it: Firecrawl Local has no search", async () => {
    server();
    const r = await searchViaFirecrawl("anything", 5);
    expect(start.fn).not.toHaveBeenCalled();
    expect(r.status).toBe(0);
  });

  it("the cache's namespace guess starts nothing: a page the built-in reader reads is read by it", async () => {
    const prose = "<p>" + "The built-in reader reads this page in full, every sentence of it. ".repeat(8) + "</p>";
    server({ "https://site.test/full": prose });
    const r = await cachedFetchAndExtract("https://site.test/full", {}, true, 1000);
    expect(start.fn).not.toHaveBeenCalled();
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("every sentence of it");
    expect(requests.some((q) => q.includes("/v2/scrape"))).toBe(false);
  });

  it("a page the built-in reader could not read starts it, and is rescued by it", async () => {
    server({ "https://site.test/thin": "<p>raw page</p>" });
    const r = await cachedFetchAndExtract("https://site.test/thin", {}, true, 1000);
    expect(start.fn).toHaveBeenCalledTimes(1);
    expect(r.extractor).toBe("firecrawl");
    expect(r.text).toBe("# Cleaned\nby Local, with the whole article the built-in reader missed.");
    expect(r.note).toMatch(/through Firecrawl Local: the built-in fetch found almost no text/);
  });

  it("a crawl with no delay to keep starts it and hands it the walk", async () => {
    process.env[envName("POLITE_DELAY_MS")] = "0";
    server({}, [
      { markdown: "# Root\n\nroot", links: [], metadata: { sourceURL: "https://site.test/", url: "https://site.test/", statusCode: 200, title: "Root" } },
    ]);
    const r = await crawlSite("https://site.test/", { maxPages: 3, useSitemap: false });
    expect(start.fn).toHaveBeenCalledTimes(1);
    expect(r.pages.map((p) => p.extractor)).toEqual(["firecrawl-local"]);
  });

  it("a crawl with a delay to keep, or --firecrawl off, starts nothing and walks the site itself", async () => {
    process.env[envName("POLITE_DELAY_MS")] = "20";
    const site = { "https://site.test/": '<p>root</p><a href="/a">a</a>', "https://site.test/a": "<p>a</p>" };
    server(site);
    const r = await crawlSite("https://site.test/", { maxPages: 3, useSitemap: false });
    expect(r.pages.map((p) => p.extractor)).toEqual(["native", "native"]);
    process.env[envName("POLITE_DELAY_MS")] = "0";
    resetRobotsCache();
    resetHostSchedule();
    const off = await crawlSite("https://site.test/", { maxPages: 3, useSitemap: false, firecrawl: "off" });
    expect(off.pages.map((p) => p.extractor)).toEqual(["native", "native"]);
    expect(start.fn).not.toHaveBeenCalled();
  });
});
