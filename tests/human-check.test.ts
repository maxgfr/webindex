// A page that answers with a human check: told apart from a page whatever its
// status, never its text, never cached; and the text a host brings instead.
// Fixtures: real answers (SSRN, leboncoin.fr, wiki.openfoodfacts.org) recorded
// 2026-12-22, their tokens and styles removed.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyChallenge } from "../src/browser/challenge.js";
import { brand, configure, envName } from "../src/brand.js";
import {
  cachedFetchAndExtract,
  challengeUrl,
  type HumanCheckInput,
  detectHumanCheck,
  fetchAndExtract,
  httpGet,
  readHostPage,
  resetCacheMode,
  setCacheMode,
  storeHostPage,
} from "../src/index.js";
import { CPU_BUDGET_MS } from "./budget.js";
import { installFetchMock, type MockResponse } from "./fetchmock.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "human-check", `${name}.html`), "utf8");
const URL_ = "https://journal.test/paper";
const off = { firecrawl: "off" };
const html = (body: string, over: Partial<HumanCheckInput> = {}): HumanCheckInput => ({ url: URL_, status: 200, contentType: "text/html", body, ...over });
const prose = "The committee published its findings on the management of coastal fisheries, which cover three decades of landings. ".repeat(20);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("detectHumanCheck", () => {
  it("recognises each vendor whatever the status code", () => {
    for (const status of [200, 403, 429, 503]) {
      expect(detectHumanCheck(html(fixture("cloudflare-managed"), { status })), `cloudflare ${status}`).toMatchObject({
        by: "cloudflare",
        status,
        finalUrl: URL_,
      });
      expect(detectHumanCheck(html(fixture("datadome"), { status })), `datadome ${status}`).toMatchObject({ by: "datadome", status });
      expect(detectHumanCheck(html(fixture("anubis"), { status })), `anubis ${status}`).toMatchObject({ by: "anubis", status });
    }
  });

  it("does not depend on the language of the page: the title is not needed", () => {
    const localized = fixture("cloudflare-managed").replace("Just a moment...", "Обычный заголовок");
    expect(detectHumanCheck(html(localized))).toMatchObject({ by: "cloudflare" });
  });

  it("recognises a Turnstile gate, and not a form that embeds one", () => {
    const widget = '<div class="cf-turnstile" data-sitekey="x"></div><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>';
    for (const ask of ["Verify you are human to continue", "Vérifiez que vous êtes humain", "人間であることを確認します", "请确认您是真人"]) {
      expect(detectHumanCheck(html(`<title>shop.test</title><body><h1>${ask}</h1>${widget}</body>`)), ask).toMatchObject({ by: "cloudflare" });
    }
    const form = `<title>Contact us</title><body><h1>Contact us</h1><form><input name="email" type="email"><textarea></textarea>${widget}<p>Please verify you are human</p></form></body>`;
    expect(detectHumanCheck(html(form))).toBeUndefined();
    expect(detectHumanCheck(html(`<title>News</title><body><article>${prose}</article>${widget}</body>`))).toBeUndefined();
  });

  it("stays silent on an article about Cloudflare, even one that quotes the challenge", () => {
    const about = `<title>Just a moment with Cloudflare's CAPTCHA team</title><body><article><h1>How "Verify you are human" works</h1><p>${prose}</p>
      <pre><code>window._cf_chl_opt = {cType: 'managed'}; /cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1</code></pre></article>
      <script>self.__next_f.push([1,"window._cf_chl_opt = {} captcha-delivery.com"])</script></body>`;
    expect(detectHumanCheck(html(about))).toBeUndefined();
    const short = "<title>CAPTCHA</title><body><p>A CAPTCHA is a test. Cloudflare Turnstile is one.</p></body>";
    expect(detectHumanCheck(html(short))).toBeUndefined();
    // Bot management loads this script on every page of a protected site, its own 403 included.
    const jsd = '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>';
    expect(detectHumanCheck(html(`<title>Forbidden</title><body><h1>403</h1><p>Members only area.</p>${jsd}</body>`, { status: 403 }))).toBeUndefined();
  });

  it("leaves a plain refusal a refusal: nobody is asked anything", () => {
    expect(detectHumanCheck(html("<title>403 Forbidden</title><h1>403 Forbidden</h1><hr>nginx", { status: 403 }))).toBeUndefined();
    const blocked =
      "<title>Attention Required! | Cloudflare</title><body><h1>Sorry, you have been blocked</h1><p>You are unable to access journal.test</p></body>";
    expect(detectHumanCheck(html(blocked, { status: 403 }))).toBeUndefined();
    expect(
      detectHumanCheck(html("<title>Access Denied</title><h1>Access Denied</h1>You don't have permission. Reference #18.x", { status: 403 })),
    ).toBeUndefined();
    expect(detectHumanCheck({ url: URL_, status: 200, body: '{"title":"captcha"}', contentType: "application/json" })).toBeUndefined();
  });

  it("recognises the address a check is parked at, Skyscanner's and Google's included", () => {
    for (const [url, by] of [
      ["https://www.skyscanner.fr/sttc/px/captcha-v2/index.html?url=x", "perimeterx"],
      ["https://www.google.com/sgsync?x=1", "google"],
      ["https://www.google.co.uk/sorry/index?continue=x", "google"],
      ["https://x.test/cdn-cgi/challenge-platform/h/b/a", "cloudflare"],
    ] as const) {
      expect(challengeUrl(url), url).toBe("anti-bot challenge page");
      expect(detectHumanCheck({ url, status: 200 }), url).toMatchObject({ by });
    }
    for (const url of [
      "https://blog.test/sorry/",
      "https://notgoogle.com/sorry/index",
      "https://x.test/px/captcha.png",
      "https://en.wikipedia.org/wiki/CAPTCHA",
    ]) {
      expect(challengeUrl(url), url).toBeUndefined();
    }
  });

  it("stays linear on hostile markup", () => {
    const started = performance.now();
    for (const s of ["<script>", "<script", '<div class="', "<title", "<", "<iframe src='", "<!--"]) detectHumanCheck(html(s.repeat(60_000)));
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });

  it("reads each script once, whether it closes or not", () => {
    const cost = (s: string) => {
      const from = process.cpuUsage().user;
      for (let i = 0; i < 5; i++) detectHumanCheck(html(s));
      return process.cpuUsage().user - from;
    };
    // Every opener used to read the rest of the page again: 32,000 of them took a hundred times a plain page of that size.
    const plain = cost("<strong>".repeat(32_000));
    for (const s of ["<script>".repeat(32_000), `${"<script>".repeat(31_000)}</script>`, `${"<!--<script>".repeat(20_000)}-->`]) {
      expect(cost(s), s.slice(-20)).toBeLessThan(plain * 12 + 50_000);
    }
  });

  it("takes for elements only what a browser does: not a comment's, nor a script's", () => {
    const widget = '<h1>Verify you are human</h1><div class="cf-turnstile"></div>';
    expect(detectHumanCheck(html(`<title>x</title><body>${widget}<script>var t = "<input name=q>";</SCRIPT></body>`))).toMatchObject({ by: "cloudflare" });
    expect(detectHumanCheck(html(`<title>x</title><body><!-- <input name=q> <script> -->${widget}</body>`))).toMatchObject({ by: "cloudflare" });
    expect(detectHumanCheck(html("<title>x</title><body><!-- <script>window._cf_chl_opt = {}</script> --><p>Opening hours</p></body>"))).toBeUndefined();
    // Cut off by the size cap in the middle of the check's own script: still that check.
    expect(detectHumanCheck(html("<title>x</title><body><script>window._cf_chl_opt = {"))).toMatchObject({ by: "cloudflare" });
  });
});

describe("the rendered page's classifier", () => {
  it("knows Cloudflare's title in the languages its script writes it in, and only as a whole title", () => {
    for (const title of [
      "Just a moment...",
      "Un instant…",
      "Nur einen Moment…",
      "しばらくお待ちください...",
      "잠시만 기다리십시오…",
      "请稍候…",
      "Один момент…",
    ]) {
      expect(classifyChallenge({ url: URL_, title, text: "journal.test" }), title).toMatchObject({ kind: "cloudflare", blocking: true });
    }
    for (const title of ["Just a moment with the author", "Un instant de poésie", "Just a moment"]) {
      expect(classifyChallenge({ url: URL_, title, text: prose })?.blocking ?? false, title).toBe(false);
    }
  });
});

describe("a read stopped by a human check", () => {
  const serve = (r: MockResponse) => installFetchMock(() => r);

  it("comes back as a check, with no text, whatever the status", async () => {
    for (const status of [200, 403, 429, 503]) {
      serve({ status, body: fixture("cloudflare-managed"), headers: { "cf-mitigated": "challenge" } });
      const r = await fetchAndExtract(URL_, off);
      expect(r, String(status)).toMatchObject({
        text: "",
        status,
        humanCheck: { by: "cloudflare", status, finalUrl: URL_, signals: ["cf-mitigated: challenge"] },
      });
      expect(r.note).toMatch(/cloudflare challenge stands in front of the page/);
    }
  });

  it("does not read AWS WAF's empty 202 as an empty page", async () => {
    serve({ status: 202, body: "", headers: { "x-amzn-waf-action": "challenge" } });
    expect(await fetchAndExtract(URL_, off)).toMatchObject({ text: "", status: 202, humanCheck: { by: "aws-waf" } });
  });

  it("asks once: no retry, and no other User-Agent to get past it", async () => {
    const before = brand();
    configure({ ...before, defaultUa: "contact" });
    try {
      for (const status of [403, 429, 503]) {
        const spy = serve({ status, body: fixture("cloudflare-managed"), headers: { "cf-mitigated": "challenge" } });
        await fetchAndExtract(URL_, off);
        expect(spy, String(status)).toHaveBeenCalledTimes(1);
      }
    } finally {
      configure(before);
    }
  });

  it("asks Google no more often than before once it is sent to its gate", async () => {
    // The gate counts requests: another User-Agent there was two more, each retried.
    const spy = installFetchMock(() => ({
      status: 429,
      body: "<p>Our systems have detected unusual traffic</p>",
      url: "https://www.google.com/sorry/index?continue=x",
    }));
    expect(await fetchAndExtract("https://www.google.com/search?q=x", off)).toMatchObject({ humanCheck: { by: "google" } });
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("says so on a bare httpGet too", async () => {
    serve({ status: 403, body: "", headers: { "cf-mitigated": "challenge" } });
    const r = await httpGet(URL_);
    expect(r.challengedBy).toEqual({ by: "cloudflare", signal: "cf-mitigated: challenge" });
    expect(detectHumanCheck(r)).toMatchObject({ by: "cloudflare" });
    serve({ status: 200, body: "<p>page</p>" });
    expect("challengedBy" in (await httpGet(URL_))).toBe(false);
  });
});

describe("the text a host brings", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wi-host-"));
    process.env[envName("CACHE_DIR")] = dir;
  });
  afterEach(() => {
    delete process.env[envName("CACHE_DIR")];
    resetCacheMode();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = `<html><head><title>Paper</title></head><body><nav>Home</nav><main><h1>Paper</h1><p>${prose}</p></main></body></html>`;

  it("is cleaned like a fetched page, and says who brought it", async () => {
    installFetchMock(() => ({ body: page }));
    const fetched = await fetchAndExtract(URL_, off);
    const r = readHostPage({ url: URL_, text: page, by: "WebFetch\n# heading" });
    expect(r.text).toBe(fetched.text);
    expect(r).toMatchObject({ title: "Paper", status: 200, finalUrl: URL_, provided: { by: "WebFetch # heading" } });
    expect(r.note).toMatch(/supplied by WebFetch # heading, not fetched by this engine/);
    expect(readHostPage({ url: URL_, text: "a summary", by: "an agent", relayed: true })).toMatchObject({
      text: "a summary",
      provided: { by: "an agent", relayed: true },
      note: expect.stringMatching(/confirm what you cite/),
    });
    expect(readHostPage({ url: URL_, text: "# T\n\nsee [doc](https://x.test)", contentType: "text/markdown", by: "x" }).text).toBe("# T\nsee doc");
  });

  it("keeps the size cap, and never cuts a character in two", () => {
    const r = readHostPage({ url: URL_, text: "é".repeat(100), by: "x" }, { maxBytes: 101 });
    expect(r.text).toBe("é".repeat(50));
    expect(r).toMatchObject({ truncated: true });
    expect(r.note).toMatch(/first 101 bytes/);
  });

  it("refuses a check, no text, and a URL that is not a page's", () => {
    expect(readHostPage({ url: URL_, text: fixture("cloudflare-managed"), by: "WebFetch" })).toMatchObject({ text: "", humanCheck: { by: "cloudflare" } });
    expect(readHostPage({ url: URL_, text: "Verify you are human by completing the action below.", by: "x" })).toMatchObject({
      text: "",
      humanCheck: { by: "generic" },
    });
    expect(readHostPage({ url: URL_, text: "  \n", by: "x" })).toMatchObject({ text: "", status: 0 });
    expect(readHostPage({ url: "file:///etc/passwd", text: "x", by: "x" })).toMatchObject({ text: "", status: 0 });
  });

  it("is no page when its markup holds nothing to read", () => {
    const shell = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const r = readHostPage({ url: URL_, text: shell, by: "WebFetch" });
    expect(r).toMatchObject({ text: "", status: 0, note: `What WebFetch supplied for ${URL_} holds no text.` });
    expect(r.provided).toBeUndefined();
  });

  it("says when it came from another site, read from the cache too", () => {
    const r = readHostPage({ url: URL_, text: "Welcome", by: "WebFetch", finalUrl: "https://portal.test/home" });
    expect(r.note).toContain("It came from another site, https://portal.test/home: check that it is the page asked for.");
    expect(readHostPage({ url: URL_, text: "Welcome", by: "WebFetch", finalUrl: "https://www.journal.test/paper/" }).note).not.toContain("another site");
  });

  it("is filed under the address it was brought for, and no other", async () => {
    const read = readHostPage({ url: URL_, text: page, by: "WebFetch", finalUrl: "https://journal.test/paper/full" });
    expect(storeHostPage("https://journal.test/another-paper", read)).toBe(false);
    expect(storeHostPage("https://journal.test/another-paper", { ...read, provided: { by: "WebFetch" } })).toBe(false);
    for (const url of [URL_, "http://www.journal.test/paper/?utm_source=x", "https://journal.test/paper/full"])
      expect(storeHostPage(url, read), url).toBe(true);
    const elsewhere = readHostPage({ url: URL_, text: page, by: "WebFetch", finalUrl: "https://portal.test/home" });
    expect(storeHostPage(URL_, elsewhere)).toBe(true);
    setCacheMode({ offline: true });
    expect((await cachedFetchAndExtract(URL_, off)).note).toContain("It came from another site, https://portal.test/home");
    expect((await cachedFetchAndExtract("https://journal.test/another-paper", off)).text).toBe("");
  });

  it("is not the text of another page an application draws at the same address", async () => {
    const orders = "https://app.test/#/orders";
    expect(storeHostPage(orders, readHostPage({ url: orders, text: page, by: "WebFetch" }))).toBe(true);
    setCacheMode({ offline: true });
    expect((await cachedFetchAndExtract(orders, off)).provided).toMatchObject({ by: "WebFetch" });
    expect((await cachedFetchAndExtract("https://app.test/#/returns", off)).text).toBe("");
    // A place in a page is the same page.
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: page, by: "WebFetch" }))).toBe(true);
    expect((await cachedFetchAndExtract(`${URL_}#methods`, off)).provided).toMatchObject({ by: "WebFetch" });
  });

  it("is served from the cache in place of the check, marked, and gives way to a real read", async () => {
    const spy = installFetchMock(() => ({ status: 403, body: fixture("cloudflare-managed"), headers: { "cf-mitigated": "challenge" } }));
    expect((await cachedFetchAndExtract(URL_, off, true, 1000)).humanCheck).toBeDefined();
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: page, by: "WebFetch" }), { now: 2000 })).toBe(true);
    const again = await cachedFetchAndExtract(URL_, off, true, 3000);
    expect(again).toMatchObject({ cached: true, provided: { by: "WebFetch" } });
    expect(again.note).toMatch(/supplied by WebFetch/);
    expect(spy).toHaveBeenCalledTimes(1);
    setCacheMode({ offline: true });
    expect(await cachedFetchAndExtract(URL_, off, true, 3000)).toMatchObject({ provided: { by: "WebFetch" } });
    resetCacheMode();
    // The page lets this engine in again: its own read is the one kept.
    installFetchMock(() => ({ body: page.replace("Paper</h1>", "Paper, revised</h1>") }));
    setCacheMode({ refresh: true });
    await cachedFetchAndExtract(URL_, off, true, 4000);
    resetCacheMode();
    const own = await cachedFetchAndExtract(URL_, off, true, 5000);
    expect(own.provided).toBeUndefined();
    expect(own.text).toMatch(/revised/);
  });

  it("does not pass its article off as the whole page, nor the other way round", async () => {
    const full = { ...off, fullPage: true };
    const asked = async (opts: object) => (await cachedFetchAndExtract(URL_, opts, true, 2000)).text;
    const spy = installFetchMock(() => ({ status: 403, body: "" }));
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: page, by: "WebFetch" }), { now: 1000 })).toBe(true);
    // With the consent banner out or not, it is the article.
    for (const opts of [off, { ...off, stripConsent: true }]) expect(await asked(opts)).toMatch(/coastal fisheries/);
    expect(spy).not.toHaveBeenCalled();
    // The whole page was not brought: it is asked of the site before the article makes do.
    expect((await cachedFetchAndExtract(URL_, full, true, 2000)).note).toMatch(/returned 403; served the cached copy.*It is the article alone/);
    expect(spy).toHaveBeenCalled();
    spy.mockClear();
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: page, by: "WebFetch" }, { fullPage: true }), { now: 1500 })).toBe(true);
    expect(await asked(full)).toMatch(/^Home\n/);
    expect(await asked(off)).not.toMatch(/^Home/);
    // A text that came as text does not say how much of the page it is: the whole one stays.
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: "All that the tool returned.", by: "WebFetch" }), { now: 1700 })).toBe(true);
    expect(await asked(off)).toBe("All that the tool returned.");
    expect(await asked(full)).toMatch(/^Home\n/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("serves a text that came as text for either request, when there is nothing better", async () => {
    const spy = installFetchMock(() => ({ status: 403, body: "" }));
    for (const [text, now] of [
      ["All that the tool returned.", 1000],
      ["All that it returned later.", 1500],
    ] as const) {
      expect(storeHostPage(URL_, readHostPage({ url: URL_, text, by: "WebFetch" }), { now })).toBe(true);
      for (const opts of [off, { ...off, fullPage: true }]) expect((await cachedFetchAndExtract(URL_, opts, true, 2000)).text).toBe(text);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("is not stored when it is not a host's text", () => {
    expect(storeHostPage(URL_, { text: "x", finalUrl: URL_, status: 200 })).toBe(false);
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: "", by: "x" }))).toBe(false);
  });

  it("never lets a check replace the page in the cache, a 200 at revalidation included", async () => {
    installFetchMock(() => ({ body: page, headers: { etag: '"v1"' } }));
    await cachedFetchAndExtract(URL_, off, true, 1000);
    const spy = installFetchMock(() => ({ status: 200, body: fixture("anubis"), headers: { etag: '"check"' } }));
    const later = 1000 + 48 * 3600_000;
    const r = await cachedFetchAndExtract(URL_, off, true, later);
    expect(r.text).toMatch(/coastal fisheries/);
    expect(r.cached).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
