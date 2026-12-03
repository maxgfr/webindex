import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { crawlSite, resetHostSchedule } from "../src/crawl.js";
import { resetFirecrawlProbeCache } from "../src/firecrawl.js";
import { resetRobotsCache } from "../src/robots.js";
import { installFetchMock, type MockResponse } from "./fetchmock.js";

// The hand-off of a site walk to Firecrawl Local's /v2/crawl. Every case runs
// against a fake Local (its root, /health and the crawl job routes) in front
// of a fake site, so what is asserted is what crawlSite SENDS Local, what it
// keeps of what Local returns, and when it walks the site itself instead.

beforeEach(() => {
  resetHostSchedule();
  resetRobotsCache();
  resetFirecrawlProbeCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetHostSchedule();
  resetRobotsCache();
  resetFirecrawlProbeCache();
});

let n = 0;
const nextBase = () => `http://fcl${++n}.test`;

const json = (body: unknown, status = 200): MockResponse => ({ status, body: JSON.stringify(body), contentType: "application/json" });
const html = (body: string): MockResponse => ({ status: 200, body: `<html><body>${body}</body></html>`, contentType: "text/html" });

/** One page of a crawl job, as Local's GET /v2/crawl/{id} lists it. */
const doc = (url: string, links: string[] = [], opts: { title?: string; finalUrl?: string; markdown?: string } = {}) => ({
  markdown: opts.markdown ?? `# ${opts.title ?? url}\n\ntext of ${url}`,
  links,
  metadata: { sourceURL: url, url: opts.finalUrl ?? url, statusCode: 200, ...(opts.title ? { title: opts.title } : {}) },
});

interface FakeLocal {
  base: string;
  /** Bodies POSTed to /v2/crawl. */
  posted: any[];
  /** Methods and URLs of every request to the instance's job routes. */
  jobCalls: string[];
  /** Every URL requested from the site itself (not robots.txt). */
  sitePages: string[];
}

/**
 * A Firecrawl Local and a site behind it. `polls` is the sequence of job
 * statuses GET answers with (the last one repeats); `engine` makes /health
 * answer as the self-hosted stack instead; `post` overrides the POST answer.
 */
function fakeLocal(over: {
  polls?: { status: string; data: unknown[]; errors?: unknown[] }[];
  engine?: "local" | "self-hosted";
  post?: MockResponse;
  robots?: string;
  site?: Record<string, string>;
}): FakeLocal {
  const base = nextBase();
  const posted: any[] = [];
  const jobCalls: string[] = [];
  const sitePages: string[] = [];
  const polls = over.polls ?? [{ status: "completed", data: [] }];
  let poll = 0;
  installFetchMock((url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith(base)) {
      const path = url.slice(base.length);
      if (path === "/") return json({ success: false, error: "Firecrawl Local serves the Firecrawl v2 API." }, 404);
      if (path === "/health")
        return over.engine === "self-hosted"
          ? { status: 404, body: "Cannot GET /health", contentType: "text/html" }
          : json({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });
      if (path === "/v2/crawl" && method === "POST") {
        posted.push(JSON.parse(String(init?.body)));
        return over.post ?? json({ success: true, id: "job1", url: `${base}/v2/crawl/job1` });
      }
      if (path === "/v2/crawl/job1") {
        jobCalls.push(method);
        if (method === "DELETE") return json({ success: true, status: "cancelled" });
        const p = polls[Math.min(poll++, polls.length - 1)]!;
        return json({ success: true, status: p.status, total: p.data.length, completed: p.data.length, creditsUsed: 0, errors: p.errors ?? [], data: p.data });
      }
      return json({ success: false, error: "not found" }, 404);
    }
    if (url.endsWith("/robots.txt"))
      return over.robots === undefined ? { status: 404, body: "", contentType: "text/plain" } : { status: 200, body: over.robots, contentType: "text/plain" };
    if (url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
    sitePages.push(url);
    const page = over.site?.[url];
    return page === undefined ? undefined : html(page);
  });
  return { base, posted, jobCalls, sitePages };
}

const SITE = {
  "https://site.test/": '<p>root page</p><a href="/a">a</a><a href="/b">b</a>',
  "https://site.test/a": "<p>page a</p>",
  "https://site.test/b": "<p>page b</p>",
};

describe("crawlSite on Firecrawl Local", () => {
  it("hands the walk over with this crawl's bounds and robots rules", async () => {
    const fc = fakeLocal({
      robots: "User-agent: *\nDisallow: /private\nDisallow: /tmp/*.bak$\n",
      polls: [{ status: "completed", data: [doc("https://site.test/docs/")] }],
    });
    await crawlSite("https://site.test/docs/", { firecrawl: fc.base, maxPages: 7, maxDepth: 3, prefix: "/docs/" });
    expect(fc.posted).toHaveLength(1);
    expect(fc.posted[0]).toEqual({
      url: "https://site.test/docs/",
      limit: 7,
      maxDiscoveryDepth: 3,
      includePaths: ["^/docs/"],
      // Our own robots.txt, read for our token: Local reads its own for its.
      excludePaths: ["^/tmp/.*\\.bak$", "^/private"],
      crawlEntireDomain: true,
      sitemap: "include",
      ignoreRobotsTxt: false,
      // No `delay`: there is none to keep, and any at all makes Local go one page at a time.
      maxConcurrency: 4,
      scrapeOptions: { formats: ["markdown", "links"], onlyMainContent: true },
    });
    // The walk was Local's: nothing was fetched from the site but robots.txt.
    expect(fc.sitePages).toEqual([]);
  });

  // Given a delay, Local fetches one page at a time and waits latency + delay
  // each; the built-in walk spaces departures and overlaps the responses. On a
  // real site (docs.python.org, 400 ms) that was 9.3 s against 7.4 s, so a walk
  // with any delay to keep stays built in.
  it("hands the walk over only when there is no per-host delay to keep", async () => {
    const handed = async (over: { polite?: string; robots?: string; delayMs?: number }): Promise<boolean> => {
      resetRobotsCache();
      resetHostSchedule();
      if (over.polite !== undefined) process.env[envName("POLITE_DELAY_MS")] = over.polite;
      const fc = fakeLocal({ site: SITE, robots: over.robots, polls: [{ status: "completed", data: [doc("https://site.test/")] }] });
      const r = await crawlSite("https://site.test/", {
        firecrawl: fc.base,
        maxPages: 3,
        useSitemap: false,
        ...(over.delayMs !== undefined ? { delayMs: over.delayMs } : {}),
      });
      if (!fc.posted.length) {
        // The built-in walk read the site itself, with no word of Local.
        expect(r.pages.map((p) => p.extractor)).not.toContain("firecrawl-local");
        expect(fc.sitePages).toContain("https://site.test/");
        return false;
      }
      expect(fc.posted[0]).not.toHaveProperty("delay");
      expect(r.notes.some((n) => /walked by Firecrawl Local .*4 requests in flight \(no per-host delay\)/.test(n))).toBe(true);
      return true;
    };
    // The default floor (400 ms), a robots.txt Crawl-delay, and a caller's own delay keep it built in.
    expect(await handed({ polite: "400" })).toBe(false);
    expect(await handed({ polite: "0", robots: "User-agent: *\nCrawl-delay: 0.1\n" })).toBe(false);
    expect(await handed({ polite: "0", delayMs: 50 })).toBe(false);
    // No delay at all — the floor set to 0, or the caller's 0 over a floor — hands it over.
    expect(await handed({ polite: "0" })).toBe(true);
    expect(await handed({ polite: "400", delayMs: 0 })).toBe(true);
    // A robots.txt that asks for no delay asks for none.
    expect(await handed({ polite: "400", robots: "User-agent: *\nCrawl-delay: 0\n" })).toBe(true);
  });

  it("never hands the walk over with --firecrawl off", async () => {
    const fc = fakeLocal({ site: SITE, polls: [{ status: "completed", data: [doc("https://site.test/")] }] });
    const r = await crawlSite("https://site.test/", { firecrawl: "off", maxPages: 3, useSitemap: false });
    expect(fc.posted).toEqual([]);
    expect(r.pages).toHaveLength(3);
  });

  it("goes without the sitemap where the built-in walk would narrow it, and passes ignoreRobots on", async () => {
    // A seed below the root with no prefix: Local cannot narrow the sitemap to
    // the section without narrowing the links too.
    const a = fakeLocal({ polls: [{ status: "completed", data: [doc("https://site.test/docs/")] }] });
    await crawlSite("https://site.test/docs/", { firecrawl: a.base, maxPages: 5 });
    expect(a.posted[0]).toMatchObject({ sitemap: "skip", crawlEntireDomain: true });
    expect(a.posted[0]).not.toHaveProperty("includePaths");
    // --no-sitemap, depth 0 and a one-page budget skip it too.
    for (const opts of [{ useSitemap: false }, { maxDepth: 0 }, { maxPages: 1 }]) {
      const f = fakeLocal({ polls: [{ status: "completed", data: [doc("https://site.test/")] }] });
      await crawlSite("https://site.test/", { firecrawl: f.base, maxPages: 5, ...opts });
      expect(f.posted[0].sitemap, JSON.stringify(opts)).toBe("skip");
    }
    const r = fakeLocal({ robots: "User-agent: *\nDisallow: /x\n", polls: [{ status: "completed", data: [doc("https://site.test/")] }] });
    await crawlSite("https://site.test/", { firecrawl: r.base, maxPages: 5, ignoreRobots: true });
    expect(r.posted[0]).toMatchObject({ ignoreRobotsTxt: true });
    expect(r.posted[0]).not.toHaveProperty("excludePaths");
  });

  it("does not turn robots rules with an Allow exception into exclusions", async () => {
    const fc = fakeLocal({
      robots: "User-agent: *\nDisallow: /private\nAllow: /private/ok\n",
      polls: [{ status: "completed", data: [doc("https://site.test/")] }],
    });
    await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 5 });
    expect(fc.posted[0]).not.toHaveProperty("excludePaths");
  });

  it("polls the job and streams each new page, with depth from the links between them", async () => {
    const root = doc("https://site.test/", ["https://site.test/a", "https://site.test/b#frag", "mailto:x@y.z", "https://site.test/a"], { title: "Root" });
    const a = doc("https://site.test/a", ["https://site.test/a/deep"]);
    const b = doc("https://site.test/b");
    const deep = doc("https://site.test/a/deep");
    const sitemapOnly = doc("https://site.test/orphan");
    const fc = fakeLocal({
      polls: [
        { status: "scraping", data: [] },
        { status: "scraping", data: [root] },
        { status: "scraping", data: [root, a, b] },
        { status: "completed", data: [root, a, b, deep, sitemapOnly] },
      ],
    });
    const streamed: string[] = [];
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10, onPage: (p) => streamed.push(p.url) });
    expect(streamed).toEqual(["https://site.test/", "https://site.test/a", "https://site.test/b", "https://site.test/a/deep", "https://site.test/orphan"]);
    expect(r.pages.map((p) => p.url)).toEqual(streamed);
    expect(r.pages.map((p) => p.depth)).toEqual([0, 1, 1, 2, 1]);
    expect(r.pages.every((p) => p.extractor === "firecrawl-local")).toBe(true);
    expect(r.pages[0]!.title).toBe("Root");
    expect(r.pages[0]!.text).toContain("text of https://site.test/");
    // Absolute, http(s) only, no fragment, each once — as linksFrom gives them.
    expect(r.pages[0]!.links).toEqual(["https://site.test/a", "https://site.test/b"]);
    expect(fc.jobCalls.filter((m) => m === "GET").length).toBe(4);
    expect(fc.jobCalls).not.toContain("DELETE");
    expect(r.notes.some((x) => /walked by Firecrawl Local 0\.1\.1/.test(x))).toBe(true);
    expect(r.pending).toEqual([]);
  });

  it("holds pages until the seed has settled the origin, and keeps the walk on it", async () => {
    // The seed redirects http → https; a page Local returns on the old origin,
    // and one off the site, are not the walk's.
    const fc = fakeLocal({
      polls: [
        {
          status: "completed",
          data: [
            doc("http://site.test/elsewhere"),
            doc("http://site.test/", ["https://site.test/a"], { finalUrl: "https://site.test/" }),
            doc("https://site.test/a"),
            doc("https://www.site.test/c"),
          ],
        },
      ],
    });
    const r = await crawlSite("http://site.test/", { firecrawl: fc.base, maxPages: 10 });
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/a"]);
    expect(r.notes).toContain("the seed redirected to https://site.test/, so the walk stays on https://site.test.");
    expect(r.notes).toContain("http://site.test/elsewhere: destination is outside the crawl origin.");
    expect(r.notes).toContain("https://www.site.test/c: destination is outside the crawl origin.");
  });

  it("judges every page Local returns against our robots.txt, and reports what it refuses", async () => {
    const fc = fakeLocal({
      robots: "User-agent: *\nDisallow: /private\n",
      polls: [
        {
          status: "completed",
          data: [
            doc("https://site.test/", ["https://site.test/private/x", "https://site.test/ok", "https://site.test/never"]),
            doc("https://site.test/private/y"),
            doc("https://site.test/ok"),
          ],
        },
      ],
    });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10 });
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/ok"]);
    // The page Local fetched anyway, and the link it was kept away from.
    expect(r.disallowed).toEqual(["https://site.test/private/y", "https://site.test/private/x"]);
    // A link in scope Local did not read (its own robots, a failure): pending.
    expect(r.pending).toEqual(["https://site.test/never"]);
  });

  it("drops a page it already read under another URL, and turns the job's errors into notes", async () => {
    const fc = fakeLocal({
      polls: [
        {
          status: "completed",
          data: [
            doc("https://site.test/", ["https://site.test/a", "https://site.test/old"]),
            doc("https://site.test/a"),
            doc("https://site.test/old", [], { finalUrl: "https://site.test/a" }),
            { metadata: { sourceURL: "https://site.test/empty" } },
          ],
          errors: [{ url: "https://site.test/b", error: "HTTP 500", code: "SCRAPE_FAILED" }],
        },
      ],
    });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10 });
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/a"]);
    expect(r.notes).toContain("https://site.test/old redirected to https://site.test/a, already read.");
    expect(r.notes).toContain("https://site.test/empty: Firecrawl Local returned no readable text.");
    expect(r.notes).toContain("https://site.test/b: HTTP 500");
  });

  it("says what was left when the budget ran out", async () => {
    const fc = fakeLocal({
      polls: [
        {
          status: "completed",
          data: [doc("https://site.test/", ["https://site.test/a", "https://site.test/b", "https://site.test/c"]), doc("https://site.test/a")],
        },
      ],
    });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 2 });
    expect(r.pages).toHaveLength(2);
    expect(r.pending).toEqual(["https://site.test/b", "https://site.test/c"]);
    expect(r.notes).toContain("stopped at the 2-page budget with 2 URL(s) still queued.");
  });

  it("cancels the job when the caller gives up, and walks nothing itself", async () => {
    const ctrl = new AbortController();
    const fc = fakeLocal({
      site: SITE,
      polls: [{ status: "scraping", data: [doc("https://site.test/", ["https://site.test/a"])] }],
    });
    const r = await crawlSite("https://site.test/", {
      firecrawl: fc.base,
      maxPages: 10,
      signal: ctrl.signal,
      onPage: () => ctrl.abort(),
    });
    expect(fc.jobCalls).toContain("DELETE");
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/"]);
    expect(r.pending).toEqual(["https://site.test/a"]);
    expect(r.notes).toContain("cancelled after 1 page(s) from Firecrawl Local.");
    expect(fc.sitePages).toEqual([]);
  });

  it("falls back to the built-in walk, with a note, when Local refuses the job", async () => {
    const fc = fakeLocal({ site: SITE, post: json({ success: false, error: "Invalid options: bad" }, 400) });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10, useSitemap: false });
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/a", "https://site.test/b"]);
    expect(r.pages.every((p) => p.extractor !== "firecrawl-local")).toBe(true);
    expect(r.notes.some((x) => /refused the crawl \(HTTP 400: Invalid options: bad\) — walked the site without it/.test(x))).toBe(true);
  });

  it("falls back to the built-in walk when the job fails with no page", async () => {
    const fc = fakeLocal({ site: SITE, polls: [{ status: "failed", data: [], errors: [{ error: "Invalid URL", code: "BAD_REQUEST" }] }] });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10, useSitemap: false });
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/a", "https://site.test/b"]);
    expect(r.notes.some((x) => /produced no page \(Firecrawl Local: Invalid URL\)/.test(x))).toBe(true);
  });

  it("keeps the pages of a job that failed partway", async () => {
    const fc = fakeLocal({ site: SITE, polls: [{ status: "failed", data: [doc("https://site.test/")], errors: [{ error: "worker died" }] }] });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10 });
    expect(r.pages.map((p) => p.extractor)).toEqual(["firecrawl-local"]);
    expect(r.notes).toContain("Firecrawl Local: worker died");
    expect(fc.sitePages).toEqual([]);
  });

  it.each([
    ["a cross-origin walk", { crossOrigin: true }],
    ["a caller's URL policy", { authorizeUrl: async () => true }],
    ["a request ceiling of the caller's own", { maxRequests: 5 }],
  ])("keeps the built-in walk for %s", async (_label, opts) => {
    const fc = fakeLocal({ site: SITE, polls: [{ status: "completed", data: [doc("https://site.test/")] }] });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10, useSitemap: false, ...opts });
    expect(fc.posted).toEqual([]);
    expect(r.pages.map((p) => p.url)).toEqual(["https://site.test/", "https://site.test/a", "https://site.test/b"]);
  });

  it("keeps the built-in walk for the self-hosted stack", async () => {
    const fc = fakeLocal({ engine: "self-hosted", site: SITE });
    const r = await crawlSite("https://site.test/", { firecrawl: fc.base, maxPages: 10, useSitemap: false });
    expect(fc.posted).toEqual([]);
    expect(r.pages).toHaveLength(3);
  });

  it("leaves a seed our robots.txt refuses, or a Crawl-delay over the ceiling, to the built-in walk's own words", async () => {
    const refused = fakeLocal({ site: SITE, robots: "User-agent: *\nDisallow: /\n" });
    const r = await crawlSite("https://site.test/", { firecrawl: refused.base, maxPages: 10 });
    expect(refused.posted).toEqual([]);
    expect(r.disallowed).toContain("https://site.test/");
    resetRobotsCache();
    const slow = fakeLocal({ site: SITE, robots: "User-agent: *\nCrawl-delay: 3600\n" });
    const s = await crawlSite("https://site.test/", { firecrawl: slow.base, maxPages: 10 });
    expect(slow.posted).toEqual([]);
    expect(s.notes.some((x) => /Crawl-delay of 3600 s/.test(x))).toBe(true);
  });

  it("is silent when Firecrawl is off or not there", async () => {
    installFetchMock((url) => {
      if (url.endsWith("/robots.txt")) return { status: 404, body: "", contentType: "text/plain" };
      if (url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
      const page = (SITE as Record<string, string>)[url];
      return page === undefined ? undefined : html(page);
    });
    const r = await crawlSite("https://site.test/", { maxPages: 10, useSitemap: false });
    expect(r.pages).toHaveLength(3);
    expect(r.notes.join(" ")).not.toMatch(/Firecrawl/);
  });
});
