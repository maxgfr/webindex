import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { readRenderedPage } from "../src/browser/read.js";
import { cachedFetchAndExtract, cachePath, resetCacheMode, setCacheMode } from "../src/cache.js";
import { mcpPolicy, webindexAdapter } from "../src/cli.js";
import { type ExtractResult, fetchAndExtract } from "../src/fetch.js";
import { installFetchMock, routes } from "./fetchmock.js";

// The `browser` rung of fetchAndExtract, with the browser read stubbed: no Chrome here.
vi.mock("../src/browser/read.js", () => ({ readRenderedPage: vi.fn() }));
const read = vi.mocked(readRenderedPage);

const LONG = `<html><head><title>Good</title></head><body><article><h1>Good page</h1><p>${"A proper paragraph of real prose. ".repeat(12)}</p></article></body></html>`;
const SHORT = "<html><body><p>Loading…</p></body></html>";
const WALL = "<html><body><p>Please enable JavaScript to view this site.</p></body></html>";
const RENDERED = `Rendered text. ${"Hydrated by script. ".repeat(15)}`;

const rendered = (url: string, over: Partial<ExtractResult> = {}): ExtractResult => ({
  text: RENDERED,
  title: "Rendered",
  finalUrl: url,
  status: 200,
  extractor: "browser",
  ...over,
});

// tests/setup.ts resets every <PREFIX>_ variable after each case.
let dir: string;
beforeEach(() => {
  read.mockReset();
  read.mockImplementation(async (url) => rendered(url));
  dir = mkdtempSync(join(tmpdir(), "wi-fetch-browser-"));
  process.env[envName("CACHE_DIR")] = dir;
});
afterEach(() => {
  resetCacheMode();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("fetchAndExtract with browser: always", () => {
  it("reads the page in the browser, before Firecrawl and without fetching it", async () => {
    const spy = installFetchMock(routes([["x.test", { body: LONG }]]));
    const r = await fetchAndExtract("https://x.test/a", {
      browser: "always",
      firecrawl: "http://fc.test",
      format: "markdown",
      fullPage: true,
      keepHtml: true,
      timeoutMs: 5000,
    });
    expect(r).toMatchObject({ text: RENDERED, extractor: "browser" });
    expect(spy).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith("https://x.test/a", {
      format: "markdown",
      fullPage: true,
      stripConsent: undefined,
      keepHtml: true,
      signal: undefined,
      timeoutMs: 5000,
    });
  });

  it("falls through to the usual ladder with a note when the browser cannot be had", async () => {
    read.mockRejectedValue(new Error("no Chrome, Brave, Chromium or Edge found"));
    installFetchMock(routes([["x.test", { body: LONG }]]));
    const r = await fetchAndExtract("https://x.test/a", { browser: "always" });
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("Good page");
    expect(r.note).toBe("The browser could not read https://x.test/a (no Chrome, Brave, Chromium or Edge found); read without it.");
  });

  it("does not take an error page the browser rendered for the page", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    read.mockResolvedValue(rendered("https://x.test/a", { status: 404, text: `Page not found. ${"Try the search box. ".repeat(20)}` }));
    const r = await fetchAndExtract("https://x.test/a", { browser: "always" });
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("Good page");
    expect(r.note).toBe("The browser got HTTP 404 for https://x.test/a; read without it.");
  });

  it("leaves a revalidation (a conditional GET) to the fetch", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    await fetchAndExtract("https://x.test/a", { browser: "always", headers: { "if-none-match": '"v1"' } });
    expect(read).not.toHaveBeenCalled();
  });

  it("takes its mode from BROWSER_FETCH, which an explicit option overrides", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    process.env[envName("BROWSER_FETCH")] = "always";
    expect((await fetchAndExtract("https://x.test/a")).extractor).toBe("browser");
    expect((await fetchAndExtract("https://x.test/a", { browser: "off" })).extractor).toBeUndefined();
    process.env[envName("BROWSER_FETCH")] = "sometimes";
    expect((await fetchAndExtract("https://x.test/a")).extractor).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("never runs for a public-only caller, a PDF or an office document", async () => {
    installFetchMock(
      routes([
        ["paper.pdf", { body: "%PDF-1.4 not really", contentType: "application/pdf" }],
        ["sheet.xlsx", { body: "nope", contentType: "application/octet-stream" }],
        ["x.test", { body: LONG }],
      ]),
    );
    await fetchAndExtract("https://x.test/a", { browser: "always", authorizeUrl: async () => true });
    await fetchAndExtract("https://x.test/paper.pdf", { browser: "always" });
    await fetchAndExtract("https://x.test/sheet.xlsx", { browser: "always" });
    expect(read).not.toHaveBeenCalled();
  });

  it("hands a PDF served under a page-like URL back to the document ladder", async () => {
    // Only the response says it is a PDF: the browser read refuses it, and the fetch reads it as one.
    read.mockRejectedValue(new Error("https://x.test/report is not a web page but application/pdf"));
    installFetchMock(routes([["x.test/report", { body: "%PDF-1.4 tiny", contentType: "application/pdf" }]]));
    const r = await fetchAndExtract("https://x.test/report", { browser: "always" });
    expect(r.documentType).toBe("pdf");
    expect(r.note).toMatch(
      /^The browser could not read https:\/\/x\.test\/report \(https:\/\/x\.test\/report is not a web page but application\/pdf\); read without it\./,
    );
  });
});

describe("fetchAndExtract with browser: fallback", () => {
  it("leaves a good page to the built-in reader", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(r.extractor).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["a 403", { status: 403, body: "Forbidden" }, "got HTTP 403"],
    ["a JavaScript wall", { body: WALL }, "read a JavaScript-required shell"],
    ["almost no text", { body: SHORT }, "found almost no text"],
  ])("retries in the browser on %s and keeps its read", async (_what, res, why) => {
    installFetchMock(routes([["x.test", res]]));
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(r).toMatchObject({ text: RENDERED, extractor: "browser", status: 200 });
    expect(r.note).toBe(`Read https://x.test/a in the browser: the built-in fetch ${why}.`);
  });

  // A PDF or a video behind a URL that does not say so, declared over the cap,
  // is refused unread: a 200 with no text. That is not a thin page, and a
  // browser asked to "render" it downloads the file.
  it.each([
    ["a document", "application/pdf"],
    ["media", "video/mp4"],
  ])("does not render %s refused for its declared size", async (_what, contentType) => {
    installFetchMock(routes([["x.test", { bytes: Buffer.alloc(1024), contentType, headers: { "content-length": String(200 * 1024 * 1024) } }]]));
    const r = await fetchAndExtract("https://x.test/download?id=7", { browser: "fallback" });
    expect(read).not.toHaveBeenCalled();
    expect(r.text).toBe("");
    expect(r.note).toMatch(/too large/);
  });

  it("retries a fetch that got no answer at all", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(r).toMatchObject({ text: RENDERED, extractor: "browser" });
    expect(r.note).toBe("Read https://x.test/a in the browser: the built-in fetch got no answer.");
  });

  it("keeps a thin page as it is when the browser finds nothing either, adding no note", async () => {
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    read.mockResolvedValue(rendered("https://x.test/a", { text: "  " }));
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(r.text).toBe("Loading…");
    expect(r.note).toBeUndefined();
    read.mockRejectedValue("not an Error");
    expect((await fetchAndExtract("https://x.test/a", { browser: "fallback" })).note).toBe("The browser could not read https://x.test/a (not an Error).");
  });

  it("keeps the built-in refusal over an error page the browser rendered", async () => {
    installFetchMock(routes([["x.test", { status: 403, body: "Forbidden" }]]));
    read.mockResolvedValue(rendered("https://x.test/a", { status: 403, text: `Access denied. ${"You do not have permission. ".repeat(10)}` }));
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(r).toMatchObject({ text: "", status: 403 });
    expect(r.extractor).toBeUndefined();
    expect(r.note).toBe("Could not fetch https://x.test/a (status 403). The browser got HTTP 403 for https://x.test/a.");
  });

  it("keeps the built-in result, notes merged, when the browser does no better", async () => {
    installFetchMock(routes([["x.test", { status: 403, body: "Forbidden" }]]));
    read.mockResolvedValue(rendered("https://x.test/a", { text: "", status: 403, note: "cloudflare challenge — solve it" }));
    const blocked = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(blocked).toMatchObject({ text: "", status: 403 });
    expect(blocked.extractor).toBeUndefined();
    expect(blocked.note).toBe("Could not fetch https://x.test/a (status 403). The browser got HTTP 403 for https://x.test/a. cloudflare challenge — solve it");

    read.mockRejectedValue(new Error("launch failed"));
    const failed = await fetchAndExtract("https://x.test/a", { browser: "fallback" });
    expect(failed.note).toBe("Could not fetch https://x.test/a (status 403). The browser could not read https://x.test/a (launch failed).");
  });

  it("reports a check only the browser was shown, where the fetch got a bare refusal", async () => {
    const url = "https://x.test/a";
    const humanCheck = { by: "cloudflare", finalUrl: url, status: 403, signals: ["title"] } as const;
    read.mockResolvedValue(rendered(url, { text: "", status: 403, note: "cloudflare challenge — open it", humanCheck: { ...humanCheck, signals: ["title"] } }));
    installFetchMock(routes([["x.test", { status: 403, body: "Forbidden" }]]));
    for (const browser of ["fallback", "always"] as const) {
      const r = await fetchAndExtract(url, { browser });
      expect(r, browser).toMatchObject({ text: "", humanCheck, obstacle: { kind: "check", by: "cloudflare", status: 403 } });
    }
    // A text the fetch did read is the page: what the browser met takes nothing from it.
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    const thin = await fetchAndExtract(url, { browser: "fallback" });
    expect(thin.text).toBe("Loading…");
    expect(thin.humanCheck ?? thin.obstacle).toBeUndefined();
  });

  it("never retries a document, a non-text answer, a 304, a public-only caller or a cancelled fetch", async () => {
    installFetchMock(
      routes([
        ["blob", { body: "%PDF-1.4 tiny", contentType: "application/pdf" }],
        ["pic.png", { body: "png", contentType: "image/png" }],
        ["same", { status: 304, body: "" }],
        ["missing", { status: 404, body: "Not here" }],
        ["x.test", { status: 403, body: "Forbidden" }],
      ]),
    );
    await fetchAndExtract("https://x.test/blob", { browser: "fallback" });
    await fetchAndExtract("https://x.test/pic.png", { browser: "fallback" });
    await fetchAndExtract("https://x.test/same", { browser: "fallback", headers: { "if-none-match": '"v1"' } });
    await fetchAndExtract("https://x.test/missing", { browser: "fallback" });
    await fetchAndExtract("https://x.test/a", { browser: "fallback", authorizeUrl: async () => true });
    const ctl = new AbortController();
    ctl.abort();
    await fetchAndExtract("https://x.test/a", { browser: "fallback", signal: ctl.signal });
    expect(read).not.toHaveBeenCalled();
  });

  it("takes fallback from BROWSER_FETCH", async () => {
    process.env[envName("BROWSER_FETCH")] = "Fallback";
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    expect((await fetchAndExtract("https://x.test/a")).extractor).toBe("browser");
  });
});

describe("fetchAndExtract with human", () => {
  const SIGN_IN = `<html><body><main><h1>Members</h1><p>Sign in to continue reading. ${"Our newsletter, our offers and the rest of the site. ".repeat(4)}</p></main></body></html>`;

  it("turns the browser rung on in fallback, and hands it the human", async () => {
    installFetchMock(routes([["x.test", { status: 403, body: "denied" }]]));
    read.mockImplementation(async (url) => rendered(url, { handoff: "cleared", note: "Read after a human got past a cloudflare challenge." }));
    const human = { timeoutMs: 60_000 };
    const r = await fetchAndExtract("https://x.test/a", { human });
    expect(r).toMatchObject({ text: RENDERED, extractor: "browser", handoff: "cleared" });
    expect(read).toHaveBeenCalledWith("https://x.test/a", expect.objectContaining({ human }));
  });

  it("renders a page the built-in read found behind a sign-in wall, which it otherwise keeps", async () => {
    installFetchMock(routes([["x.test", { body: SIGN_IN }]]));
    expect((await fetchAndExtract("https://x.test/a", { browser: "fallback" })).text).toContain("Sign in to continue");
    expect(read).not.toHaveBeenCalled();
    const r = await fetchAndExtract("https://x.test/a", { browser: "fallback", human: true });
    expect(r.text).toBe(RENDERED);
    expect(r.note).toBe("Read https://x.test/a in the browser: the built-in fetch read a login wall.");
  });

  it("says how the handoff went when nobody got past the wall", async () => {
    installFetchMock(routes([["x.test", { status: 403, body: "denied" }]]));
    read.mockImplementation(async (url) =>
      rendered(url, { text: "", status: 403, handoff: "timeout", note: "cloudflare challenge — open it with … Nobody got past it within 300 s." }),
    );
    const r = await fetchAndExtract("https://x.test/a", { human: true });
    expect(r).toMatchObject({ text: "", status: 403, handoff: "timeout" });
    expect(r.note).toContain("Nobody got past it within 300 s.");
  });

  it("keeps the browser off when the caller turned it off", async () => {
    installFetchMock(routes([["x.test", { status: 403, body: "denied" }]]));
    const r = await fetchAndExtract("https://x.test/a", { browser: "off", human: true });
    expect(read).not.toHaveBeenCalled();
    expect(r).not.toHaveProperty("handoff");
  });
});

describe("cachedFetchAndExtract and the browser rung", () => {
  it("files an always-mode read under the browser namespace and serves it next time", async () => {
    const spy = installFetchMock(routes([["x.test", { body: LONG }]]));
    const first = await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 1000);
    expect(first.extractor).toBe("browser");
    const again = await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 2000);
    expect(again).toMatchObject({ text: RENDERED, extractor: "browser", cached: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
    // The built-in namespace was never written: a plain read fetches.
    const plain = await cachedFetchAndExtract("https://x.test/a", {}, true, 3000);
    expect(plain.cached).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps apart the pages one address draws by its fragment, and not the places in a page", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    read.mockImplementation(async (url: string) => rendered(url, { text: `The document of ${url}. ${RENDERED}` }));
    const at = async (url: string) => cachedFetchAndExtract(url, { browser: "always" }, true);
    for (const [one, two] of [
      ["#token=one", "#token=two"],
      ["#/orders", "#/orders/2"],
      ["#!about", "#!team"],
    ]) {
      expect((await at(`https://x.test/app${one}`)).text).toContain(`of https://x.test/app${one}.`);
      expect(await at(`https://x.test/app${two}`)).not.toHaveProperty("cached");
      expect(await at(`https://x.test/app${one}`)).toMatchObject({ cached: true, text: expect.stringContaining(`of https://x.test/app${one}.`) });
    }
    await at("https://x.test/a");
    expect(await at("https://x.test/a#section")).toMatchObject({ cached: true });
    expect(await at("https://x.test/a#:~:text=x=1")).toMatchObject({ cached: true });
    // Only a browser draws it: the site is sent the same request for each.
    expect(cachePath("https://x.test/app#/orders")).toBe(cachePath("https://x.test/app"));
  });

  it("predicts the browser from BROWSER_FETCH=always too", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    process.env[envName("BROWSER_FETCH")] = "always";
    await cachedFetchAndExtract("https://x.test/a", {}, true, 1000);
    expect((await cachedFetchAndExtract("https://x.test/a", {}, true, 2000)).cached).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("serves a page the fallback had to render from the browser namespace, without fetching it again", async () => {
    const spy = installFetchMock(routes([["x.test", { body: SHORT }]]));
    const first = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 1000);
    expect(first.extractor).toBe("browser");
    const again = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 2000);
    expect(again).toMatchObject({ text: RENDERED, cached: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    // Without the fallback, the browser's copy is not what was asked for.
    expect((await cachedFetchAndExtract("https://x.test/a", {}, true, 3000)).cached).toBeUndefined();
  });

  it("prefers a newer built-in copy to an older rendered one", async () => {
    let body = SHORT;
    installFetchMock((url) => (url.includes("x.test") ? { body } : undefined));
    await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 1000);
    body = LONG;
    await cachedFetchAndExtract("https://x.test/a", {}, true, 2000);
    const again = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 3000);
    expect(again).toMatchObject({ cached: true });
    expect(again.text).toContain("Good page");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("never serves a cached built-in read the fallback would have retried: it goes to the browser and keeps the better read", async () => {
    // Cached without the browser (the 166-byte "Login" page of quotes.toscrape.com/js/), then asked for with the fallback on.
    const spy = installFetchMock(routes([["x.test", { body: SHORT }]]));
    const plain = await cachedFetchAndExtract("https://x.test/a", {}, true, 1000);
    expect(plain).toMatchObject({ text: "Loading…" });
    expect(read).not.toHaveBeenCalled();
    const fallback = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 2000);
    expect(fallback).toMatchObject({ text: RENDERED, extractor: "browser" });
    expect(fallback.cached).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    // The better read is what the cache holds now: served without fetching or rendering again.
    const again = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 3000);
    expect(again).toMatchObject({ text: RENDERED, cached: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("never serves a cached read the browser could better when a human is asked for: it renders and hands it over", async () => {
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    await cachedFetchAndExtract("https://x.test/a", {}, true, 1000);
    const human = { timeoutMs: 1000 };
    const r = await cachedFetchAndExtract("https://x.test/a", { human }, true, 2000);
    expect(r).toMatchObject({ text: RENDERED, extractor: "browser" });
    expect(read).toHaveBeenCalledWith("https://x.test/a", expect.objectContaining({ human }));
  });

  it("takes the fallback from BROWSER_FETCH for a cached read too, and leaves a good one alone", async () => {
    installFetchMock(
      routes([
        ["x.test/wall", { body: WALL }],
        ["x.test/good", { body: LONG }],
      ]),
    );
    await cachedFetchAndExtract("https://x.test/wall", {}, true, 1000);
    await cachedFetchAndExtract("https://x.test/good", {}, true, 1000);
    process.env[envName("BROWSER_FETCH")] = "fallback";
    expect((await cachedFetchAndExtract("https://x.test/wall", {}, true, 2000)).extractor).toBe("browser");
    const good = await cachedFetchAndExtract("https://x.test/good", {}, true, 2000);
    expect(good).toMatchObject({ cached: true });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not render the same thin page again on every call: a read the browser could not better is served until its TTL", async () => {
    process.env[envName("CACHE_TTL_MS")] = "10000";
    const spy = installFetchMock(routes([["x.test", { body: SHORT }]]));
    read.mockResolvedValue(rendered("https://x.test/a", { text: "  " }));
    const first = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 1000);
    expect(first.text).toBe("Loading…");
    expect(read).toHaveBeenCalledTimes(1);
    const again = await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 2000);
    expect(again).toMatchObject({ text: "Loading…", cached: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1);
    // Once stale, the page is tried again, browser included.
    await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 20_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("still serves the thin cached read offline: no network, no browser", async () => {
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    await cachedFetchAndExtract("https://x.test/a", {}, true, 1000);
    setCacheMode({ offline: true });
    expect(await cachedFetchAndExtract("https://x.test/a", { browser: "fallback" }, true, 2000)).toMatchObject({ text: "Loading…", cached: true });
    expect(read).not.toHaveBeenCalled();
  });

  it("never lets an error page the browser rendered replace a good cached read", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    installFetchMock(routes([["x.test", { status: 503, body: "Down" }]]));
    await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 1000);
    read.mockResolvedValue(rendered("https://x.test/a", { status: 503, text: `Service unavailable. ${"Come back later. ".repeat(20)}` }));
    const stale = await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 5000);
    expect(stale).toMatchObject({ text: RENDERED, cached: true });
    expect(stale.note).toMatch(/served the cached copy/);
    read.mockImplementation(async (url) => rendered(url));
    const later = await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 5500);
    expect(later.text).toBe(RENDERED);
  });

  it("never lets the sign-in page a session ran out on replace the article, nor what the fetch had of it", async () => {
    process.env[envName("CACHE_TTL_MS")] = "1000";
    const url = "https://x.test/a";
    await cachedFetchAndExtract(url, { browser: "always" }, true, 1000);
    const finalUrl = "https://x.test/login";
    const obstacle = { kind: "sign-in" as const, status: 200, finalUrl, signals: ["sign-in address"] };
    read.mockResolvedValue(rendered(url, { finalUrl, obstacle, text: "Welcome back. Email. Password. Continue." }));
    const stale = await cachedFetchAndExtract(url, { browser: "always" }, true, 5000);
    expect(stale).toMatchObject({ text: RENDERED, cached: true });
    expect(stale.note).toContain("led to a sign-in page; served the cached copy");
    installFetchMock(routes([["x.test", { body: SHORT }]]));
    expect((await fetchAndExtract(url, { browser: "fallback" })).text).toBe("Loading…");
  });

  it("keeps a browser read per shape, like the built-in one", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    read.mockImplementation(async (url, o) => rendered(url, { text: o?.format === "markdown" ? `# Markdown ${RENDERED}` : RENDERED }));
    await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 1000);
    const md = await cachedFetchAndExtract("https://x.test/a", { browser: "always", format: "markdown" }, true, 2000);
    expect(md.cached).toBeUndefined();
    expect(md.text).toMatch(/^# Markdown/);
    expect((await cachedFetchAndExtract("https://x.test/a", { browser: "always", format: "markdown" }, true, 3000)).cached).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("serves browser entries offline", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    await cachedFetchAndExtract("https://x.test/a", { browser: "always" }, true, 1000);
    setCacheMode({ offline: true });
    expect(await cachedFetchAndExtract("https://x.test/a", {}, false, 2000)).toMatchObject({ text: RENDERED, cached: true });
  });
});

describe("the browser rung on an MCP server others can reach", () => {
  const bools = (...flags: string[]) => ({ command: "mcp", positional: [], values: {}, bools: new Set(flags) });

  it("is never taken by webindex_fetch, whatever BROWSER_FETCH says", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    process.env[envName("BROWSER_FETCH")] = "always";
    // --allow-remote --allow-private: no public-only wall, so nothing else turns the rung off.
    const policy = mcpPolicy(bools("allow-remote", "allow-private"), true);
    expect(policy.publicOnly).toBe(false);
    const out = await webindexAdapter(policy).callTool("webindex_fetch", { url: "https://x.test/a" });
    expect(out.text).toContain("Good page");
    expect(read).not.toHaveBeenCalled();
  });

  it("is still taken on this machine's own server", async () => {
    installFetchMock(routes([["x.test", { body: LONG }]]));
    process.env[envName("BROWSER_FETCH")] = "always";
    await webindexAdapter(mcpPolicy(bools(), false)).callTool("webindex_fetch", { url: "https://x.test/a" });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
