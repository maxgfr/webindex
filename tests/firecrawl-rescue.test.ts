import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { readRenderedPage } from "../src/browser/read.js";
import { cachedFetchAndExtract, cachePath } from "../src/cache.js";
import { fetchAndExtract } from "../src/fetch.js";
import { FIRECRAWL_DEFAULT_BASE, firecrawlRole, resetFirecrawlProbeCache } from "../src/firecrawl.js";
import type { AutostartResult } from "../src/stack.js";
import { installFetchMock, type MockResponse } from "./fetchmock.js";

// Firecrawl Local is a RESCUE rung: the built-in reader reads a page first, and
// Local is asked — and started, on the default base — only when that read fell
// short (refused, a wall, a JavaScript shell, almost no text), its read kept
// only when it is better. A self-hosted Firecrawl still reads every page first.
// The start is faked (tests/firecrawl-autostart.test.ts covers it); the server
// is a fetch mock that refuses connections until it is started.

const start = vi.hoisted(() => ({ fn: vi.fn<() => Promise<AutostartResult>>() }));
vi.mock("../src/stack.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/stack.js")>()),
  autostartFirecrawlLocal: () => start.fn(),
}));

// The browser fallback's read, stubbed: no Chrome here.
vi.mock("../src/browser/read.js", () => ({ readRenderedPage: vi.fn() }));
const render = vi.mocked(readRenderedPage);

const BASE = FIRECRAWL_DEFAULT_BASE;
const SELF_HOSTED = "http://fc-docker.test";
const NAMED_LOCAL = "http://fc-local.test";
const json = (body: unknown, status = 200): MockResponse => ({ status, body: JSON.stringify(body), contentType: "application/json" });

const PROSE = "The built-in reader reads this page in full, every sentence of it, with nothing to rescue. ".repeat(6);
const LOCAL_MD =
  "[Skip to content](#main)\n\n# Rescued\n\nThe article, read by [Firecrawl Local](https://x.test/local) after the built-in reader fell short. ".repeat(1);

let up = false;
let scrape: { markdown: string; statusCode?: number } = { markdown: LOCAL_MD };
let page: MockResponse = { body: `<html><body><article><p>${PROSE}</p></article></body></html>` };
const requests: string[] = [];
const scrapes = () => requests.filter((r) => r.includes("/scrape")).length;

function server(): void {
  installFetchMock((url, init) => {
    requests.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
    if (url.startsWith("http://nowhere.test")) throw new TypeError("fetch failed: getaddrinfo ENOTFOUND nowhere.test");
    const local = url.startsWith(BASE) ? BASE : url.startsWith(NAMED_LOCAL) ? NAMED_LOCAL : url.startsWith(SELF_HOSTED) ? SELF_HOSTED : undefined;
    if (local) {
      if (local === BASE && !up) throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:3002");
      const path = url.slice(local.length);
      if (path === "/") return local === SELF_HOSTED ? json({ message: "Firecrawl API" }) : json({ success: false }, 404);
      if (path === "/health")
        return local === SELF_HOSTED ? { status: 404, body: "Cannot GET /health" } : json({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });
      if (path.endsWith("/scrape"))
        return json({ success: true, data: { markdown: scrape.markdown, metadata: { title: "Rescued", statusCode: scrape.statusCode ?? 200 } } });
      return json({ success: false }, 404);
    }
    if (url.startsWith("https://site.test/")) return page;
    return undefined;
  });
}

let n = 0;
/** A URL no other case has cached. */
const fresh = () => `https://site.test/p${++n}`;

beforeEach(() => {
  up = false;
  scrape = { markdown: LOCAL_MD };
  page = { body: `<html><body><article><p>${PROSE}</p></article></body></html>` };
  requests.length = 0;
  resetFirecrawlProbeCache();
  render.mockReset();
  render.mockImplementation(async (url) => ({ text: `Rendered. ${"Hydrated by script. ".repeat(15)}`, finalUrl: url, status: 200, extractor: "browser" }));
  start.fn.mockReset();
  start.fn.mockImplementation(async () => {
    up = true;
    return { answered: true, pid: 4242 };
  });
  // The default base: no `--firecrawl`, no <PREFIX>_FIRECRAWL (tests/setup.ts sets it off).
  delete process.env[envName("FIRECRAWL")];
  server();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetFirecrawlProbeCache();
});

describe("firecrawlRole", () => {
  it("is rescue for Firecrawl Local, running or startable on the default base, and first for a self-hosted one", async () => {
    expect(await firecrawlRole()).toBe("rescue");
    up = true;
    resetFirecrawlProbeCache();
    expect(await firecrawlRole()).toBe("rescue");
    expect(await firecrawlRole({ firecrawl: NAMED_LOCAL })).toBe("rescue");
    expect(await firecrawlRole({ firecrawl: SELF_HOSTED })).toBe("first");
    expect(await firecrawlRole({ firecrawl: "http://nowhere.test" })).toBe("unreachable");
    expect(await firecrawlRole({ firecrawl: "off" })).toBe("off");
    // Asking starts nothing.
    expect(start.fn).not.toHaveBeenCalled();
  });
});

describe("a page the built-in reader reads", () => {
  it("never reaches Firecrawl Local, never starts it, and is cached under the built-in reader", async () => {
    const url = fresh();
    const r = await cachedFetchAndExtract(url, {}, true, 1000);
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("every sentence of it");
    expect(r.note).toBeUndefined();
    expect(start.fn).not.toHaveBeenCalled();
    expect(scrapes()).toBe(0);
    const again = await cachedFetchAndExtract(url, {}, true, 1100);
    expect(again).toMatchObject({ cached: true, text: r.text });
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("is read the same way with Local already running", async () => {
    up = true;
    const r = await fetchAndExtract(fresh());
    expect(r.extractor).toBeUndefined();
    expect(scrapes()).toBe(0);
  });

  it("is read the same way with --firecrawl naming a Firecrawl Local: the engine decides, not the flag", async () => {
    const r = await fetchAndExtract(fresh(), { firecrawl: NAMED_LOCAL });
    expect(r.extractor).toBeUndefined();
    expect(scrapes()).toBe(0);
  });
});

describe("a page the built-in reader could not read", () => {
  it.each([
    ["refused (402)", { status: 402, body: "Payment required" }, "got HTTP 402"],
    ["refused (403)", { status: 403, body: "Forbidden" }, "got HTTP 403"],
    [
      "a JavaScript shell",
      { body: '<html><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript></body></html>' },
      "found almost no text",
    ],
    ["a cookie wall", { body: "<html><body><p>We use cookies. Accept all cookies or manage cookie settings.</p></body></html>" }, "read a cookie/consent wall"],
    ["almost no text", { body: "<html><body><p>Loading…</p></body></html>" }, "found almost no text"],
  ] as [string, MockResponse, string][])("%s: starts Local and keeps its better read", async (_, res, why) => {
    page = res;
    const url = fresh();
    const r = await fetchAndExtract(url);
    expect(start.fn).toHaveBeenCalledTimes(1);
    expect(r.extractor).toBe("firecrawl");
    expect(r.status).toBe(200);
    expect(r.text).toBe("# Rescued\nThe article, read by Firecrawl Local after the built-in reader fell short.");
    expect(r.note).toBe(`Read ${url} through Firecrawl Local: the built-in fetch ${why}.`);
  });

  it("keeps the links in Markdown, the skip link dropped", async () => {
    page = { status: 403, body: "Forbidden" };
    const r = await fetchAndExtract(fresh(), { format: "markdown" });
    expect(r.text).toBe("# Rescued\n\nThe article, read by [Firecrawl Local](https://x.test/local) after the built-in reader fell short.");
  });

  it("asks a Local the user named, without starting anything", async () => {
    page = { status: 403, body: "Forbidden" };
    const r = await fetchAndExtract(fresh(), { firecrawl: NAMED_LOCAL });
    expect(r.extractor).toBe("firecrawl");
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("keeps the built-in read when Local's is no better: a wall, an error page, or less text", async () => {
    page = { status: 402, body: "Payment required" };
    scrape = { markdown: "A required part of this site couldn’t load.\n\nEntrez les caractères affichés dans l'image ci-dessous :" };
    const walled = await fetchAndExtract(fresh());
    expect(walled).toMatchObject({ status: 402, text: "" });
    expect(walled.extractor).toBeUndefined();
    expect(walled.note).toMatch(/Could not fetch .* \(status 402\)/);

    scrape = { markdown: "# Not found", statusCode: 404 };
    expect((await fetchAndExtract(fresh())).status).toBe(402);

    page = { body: "<html><body><p>A short page, but every word of it is the page.</p></body></html>" };
    scrape = { markdown: "Short." };
    const thin = await fetchAndExtract(fresh());
    expect(thin.extractor).toBeUndefined();
    expect(thin.text).toBe("A short page, but every word of it is the page.");
  });

  it("is read natively, unrescued, when Firecrawl is off or the start fails", async () => {
    page = { status: 403, body: "Forbidden" };
    expect((await fetchAndExtract(fresh(), { firecrawl: "off" })).status).toBe(403);
    start.fn.mockImplementation(async () => ({ answered: false, why: "firecrawl-local is not on PATH" }));
    const r = await fetchAndExtract(fresh());
    expect(r.status).toBe(403);
    expect(r.note).toMatch(/Could not fetch/);
    expect(scrapes()).toBe(0);
  });

  it("is never rescued on a full-page read or a revalidation", async () => {
    page = { body: "<html><body><p>Loading…</p></body></html>" };
    await fetchAndExtract(fresh(), { fullPage: true });
    await fetchAndExtract(fresh(), { headers: { "if-none-match": '"v1"' } });
    expect(start.fn).not.toHaveBeenCalled();
    expect(scrapes()).toBe(0);
  });
});

describe("the cache with the rescue available", () => {
  it("files a rescued read apart and serves it again without a second scrape", async () => {
    page = { status: 403, body: "Forbidden" };
    const url = fresh();
    const first = await cachedFetchAndExtract(url, {}, true, 1000);
    expect(first.extractor).toBe("firecrawl");
    expect(scrapes()).toBe(1);
    const again = await cachedFetchAndExtract(url, {}, true, 1100);
    expect(again).toMatchObject({ cached: true, extractor: "firecrawl", text: first.text });
    expect(scrapes()).toBe(1);
    // Under Firecrawl's namespace, never the built-in reader's.
    expect(cachePath(url, "", "firecrawl")).not.toBe(cachePath(url, "", "native"));
  });

  it("serves a thin read Local could not improve until its TTL, instead of asking Local on every call", async () => {
    page = { body: "<html><body><p>A short page, but every word of it is the page.</p></body></html>" };
    scrape = { markdown: "Short." };
    const url = fresh();
    await cachedFetchAndExtract(url, {}, true, 1000);
    expect(scrapes()).toBe(1);
    const again = await cachedFetchAndExtract(url, {}, true, 1100);
    expect(again).toMatchObject({ cached: true, text: "A short page, but every word of it is the page." });
    expect(scrapes()).toBe(1);
  });

  it("does not serve a thin read cached without the rescue once the rescue is there: it reads again, and is rescued", async () => {
    page = { body: "<html><body><p>Loading…</p></body></html>" };
    const url = fresh();
    const off = await cachedFetchAndExtract(url, { firecrawl: "off" }, true, 1000);
    expect(off.text).toBe("Loading…");
    const now = await cachedFetchAndExtract(url, {}, true, 1100);
    expect(now.cached).toBeUndefined();
    expect(now.extractor).toBe("firecrawl");
    expect(start.fn).toHaveBeenCalledTimes(1);
  });

  it("caches a rescued read per format", async () => {
    page = { status: 403, body: "Forbidden" };
    const url = fresh();
    const text = await cachedFetchAndExtract(url, {}, true, 1000);
    const md = await cachedFetchAndExtract(url, { format: "markdown" }, true, 1100);
    expect(md.text).toContain("](https://x.test/local)");
    expect(text.text).not.toContain("](");
    expect((await cachedFetchAndExtract(url, {}, true, 1200)).text).toBe(text.text);
    expect((await cachedFetchAndExtract(url, { format: "markdown" }, true, 1300)).text).toBe(md.text);
  });
});

describe("a self-hosted Firecrawl the user brought up", () => {
  it("still reads every page first, a page the built-in reader reads included", async () => {
    const r = await fetchAndExtract(fresh(), { firecrawl: SELF_HOSTED });
    expect(r.extractor).toBe("firecrawl");
    expect(scrapes()).toBe(1);
    expect(start.fn).not.toHaveBeenCalled();
  });

  it("is cached under Firecrawl's namespace, as before", async () => {
    const url = fresh();
    await cachedFetchAndExtract(url, { firecrawl: SELF_HOSTED }, true, 1000);
    const again = await cachedFetchAndExtract(url, { firecrawl: SELF_HOSTED }, true, 1100);
    expect(again).toMatchObject({ cached: true, extractor: "firecrawl" });
    expect(scrapes()).toBe(1);
  });
});

describe("Firecrawl Local and the browser fallback", () => {
  it("asks Local first — headless, sandboxed, cloud off — and leaves the user's browser alone when Local read the page", async () => {
    page = { status: 403, body: "Forbidden" };
    scrape = { markdown: `# Rescued\n\n${PROSE}` };
    const r = await fetchAndExtract(fresh(), { browser: "fallback" });
    expect(r.extractor).toBe("firecrawl");
    expect(render).not.toHaveBeenCalled();
  });

  it("still renders a page Local read but found almost nothing on, and keeps the better read", async () => {
    page = { status: 403, body: "Forbidden" };
    const r = await fetchAndExtract(fresh(), { browser: "fallback" });
    expect(scrapes()).toBe(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(r.extractor).toBe("browser");
  });

  it("renders in the browser when Local could not do better either", async () => {
    page = { status: 403, body: "Forbidden" };
    scrape = { markdown: "# Forbidden", statusCode: 403 };
    const r = await fetchAndExtract(fresh(), { browser: "fallback" });
    expect(scrapes()).toBe(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(r.extractor).toBe("browser");
  });

  it("asks neither for a page the built-in reader reads", async () => {
    const r = await fetchAndExtract(fresh(), { browser: "fallback" });
    expect(r.extractor).toBeUndefined();
    expect(scrapes()).toBe(0);
    expect(render).not.toHaveBeenCalled();
  });
});
