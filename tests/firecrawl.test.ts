import { afterEach, describe, expect, it, vi } from "vitest";
// Env names resolve through the brand, exactly as the engine resolves them.
import { envName } from "../src/brand.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  engineFromHealth,
  firecrawlBase,
  firecrawlEngine,
  mapScrapeResponse,
  mapSearchResponse,
  markFirecrawlDown,
  probeFirecrawl,
  runFirecrawlCrawl,
  scrapeViaFirecrawl,
  searchViaFirecrawl,
  unrecognizedKeys,
} from "../src/firecrawl.js";
import { fetchAndExtract } from "../src/fetch.js";
import { installFetchMock, routes } from "./fetchmock.js";

const here = dirname(fileURLToPath(import.meta.url));
const SCRAPE_FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "pages", "firecrawl-scrape.json"), "utf8"));

// The availability probe and the /v2→/v1 prefix fallback are memoised PER BASE
// for the process, so every case that needs a different verdict uses its own
// base URL. (tests/setup.ts sets <PREFIX>_FIRECRAWL=off globally; passing an
// explicit base overrides it.)
let n = 0;
const nextBase = () => `http://fc${++n}.test`;

afterEach(() => vi.unstubAllGlobals());

describe("firecrawlBase", () => {
  it("prefers the flag, then the env var, then the localhost default", () => {
    expect(firecrawlBase({ firecrawl: "http://flag.test:3002/" })).toBe("http://flag.test:3002");
    process.env[envName("FIRECRAWL")] = "http://env.test:3002";
    expect(firecrawlBase()).toBe("http://env.test:3002");
    delete process.env[envName("FIRECRAWL")];
    expect(firecrawlBase()).toBe("http://localhost:3002");
    process.env[envName("FIRECRAWL")] = "off"; // restore the suite-wide default
  });

  it('treats the literal "off" as disabled, from either source', () => {
    expect(firecrawlBase({ firecrawl: "off" })).toBeNull();
    expect(firecrawlBase({ firecrawl: "OFF" })).toBeNull();
    expect(firecrawlBase()).toBeNull(); // <PREFIX>_FIRECRAWL=off from tests/setup.ts
  });
});

describe("mapScrapeResponse", () => {
  it("maps a real /scrape response to markdown + provenance", () => {
    const r = mapScrapeResponse(SCRAPE_FIXTURE);
    expect(r).not.toBeNull();
    expect(r!.markdown).toContain("# Upgrade to Express v5");
    expect(r!.title).toBe("Upgrade to Express v5");
    expect(r!.sourceURL).toBe("https://expressjs.com/en/guide/migrating-5.html");
    expect(r!.statusCode).toBe(200);
  });

  it("falls back to metadata.url when sourceURL is absent", () => {
    const r = mapScrapeResponse({ success: true, data: { markdown: "# x", metadata: { url: "https://u.test/p" } } });
    expect(r!.sourceURL).toBe("https://u.test/p");
    expect(r!.title).toBeUndefined();
    expect(r!.statusCode).toBeUndefined();
  });

  it("takes metadata.url as where the page ended up, and sourceURL as what was asked", () => {
    // Firecrawl sets `sourceURL` to the URL it was GIVEN and `url` to the one
    // the browser landed on (scrapeURL/index.ts). Read the other way round,
    // every page it followed a redirect for was cited at its old address.
    const r = mapScrapeResponse({ success: true, data: { markdown: "# x", metadata: { sourceURL: "http://old.test/a", url: "https://new.test/b" } } });
    expect(r!.finalUrl).toBe("https://new.test/b");
    expect(r!.sourceURL).toBe("http://old.test/a");
    expect(mapScrapeResponse({ success: true, data: { markdown: "# x", metadata: { sourceURL: "https://only.test/" } } })!.finalUrl).toBe("https://only.test/");
  });

  it("returns null on success:false, missing data, or empty markdown", () => {
    expect(mapScrapeResponse({ success: false, data: { markdown: "# x" } })).toBeNull();
    expect(mapScrapeResponse({ success: true })).toBeNull();
    expect(mapScrapeResponse({ success: true, data: { markdown: "   " } })).toBeNull();
    expect(mapScrapeResponse({ success: true, data: { markdown: 42 } })).toBeNull();
    expect(mapScrapeResponse(undefined)).toBeNull();
    expect(mapScrapeResponse("not json")).toBeNull();
  });
});

describe("mapSearchResponse", () => {
  const BODY = {
    success: true,
    data: {
      web: [
        { url: "https://a.test/1", title: "First", description: "first snippet" },
        { url: "https://b.test/2", title: "", description: "second", markdown: "# Second\n\nbody" },
        { title: "no url — dropped", description: "x" },
      ],
    },
  };

  it("maps the web hits, degrading an empty title to the URL", () => {
    const hits = mapSearchResponse(BODY);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ url: "https://a.test/1", title: "First", description: "first snippet" });
    expect(hits[1]!.title).toBe("https://b.test/2");
    expect(hits[1]!.markdown).toContain("# Second");
  });

  it("returns [] on success:false or an unusable body", () => {
    expect(mapSearchResponse({ success: false, data: { web: [{ url: "https://a.test" }] } })).toEqual([]);
    expect(mapSearchResponse({ success: true, data: {} })).toEqual([]);
    expect(mapSearchResponse(null)).toEqual([]);
  });
});

describe("probeFirecrawl", () => {
  it("counts any HTTP response as up, and memoises the verdict per base", async () => {
    const base = nextBase();
    const spy = installFetchMock(() => ({ status: 200, body: '{"message":"Firecrawl API"}', contentType: "application/json" }));
    expect(await probeFirecrawl(base)).toBe(true);
    expect(await probeFirecrawl(base)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1); // memoised: one probe per process
  });

  it("reads no more of the answer than it looks at", async () => {
    // The probe goes to localhost:3002 by default — whatever listens there.
    // The body was read whole (as much as two seconds deliver) to look at its
    // first 4096 characters.
    const base = nextBase();
    // A real Response over a counting stream: the suite's fetch mock answers
    // text() without pulling its stream, so it cannot show what was read.
    let produced = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= 8 * 1024 * 1024) return controller.close();
        produced += chunk.length;
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { headers: { "content-type": "text/html" } })),
    );
    expect(await probeFirecrawl(base)).toBe(false);
    expect(produced).toBeLessThan(1024 * 1024);
  });

  it("is down (never throws) when the connection is refused", async () => {
    const base = nextBase();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    expect(await probeFirecrawl(base)).toBe(false);
  });

  it("forgets a 'down' verdict after a short while, and so does markFirecrawlDown", async () => {
    // Sticky "down" is right for a one-shot CLI and wrong for a long-lived MCP
    // server: one call before `firecrawl up` left it unusable until restart.
    const base = nextBase();
    let running = false;
    const spy = vi.fn(async () => {
      if (!running) throw new Error("ECONNREFUSED");
      return new Response('{"message":"Firecrawl API"}', { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", spy);
    const clock = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
    try {
      expect(await probeFirecrawl(base)).toBe(false);
      running = true;
      expect(await probeFirecrawl(base)).toBe(false);
      clock.mockReturnValue(2_000_000 + 31_000);
      expect(await probeFirecrawl(base)).toBe(true);
      expect(await probeFirecrawl(base)).toBe(true); // up stays up
      expect(spy).toHaveBeenCalledTimes(2);

      // A container that dies mid-run is skipped for a while, then asked again.
      markFirecrawlDown(base);
      expect(await probeFirecrawl(base)).toBe(false);
      clock.mockReturnValue(2_000_000 + 62_000);
      expect(await probeFirecrawl(base)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("scrapeViaFirecrawl", () => {
  it("POSTs /v2/scrape with the markdown contract and returns the cleaned page", async () => {
    const base = nextBase();
    const spy = installFetchMock(
      routes([
        ["/scrape", { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" }],
        ["", { body: "ok" }], // the probe
      ]),
    );
    const r = await scrapeViaFirecrawl("https://expressjs.com/en/guide/migrating-5.html", { firecrawl: base });
    expect(r.data!.markdown).toContain("Express 5 removes");
    const call = spy.mock.calls.find((c) => String(c[0]).includes("/scrape"))!;
    expect(String(call[0])).toBe(`${base}/v2/scrape`);
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body).toMatchObject({ formats: ["markdown"], onlyMainContent: true, blockAds: true, removeBase64Images: true });
    expect(body.maxAge).toBeGreaterThan(0);
    // Firecrawl gives up on a slow page before this client stops waiting (45 s),
    // so the page's own 408 arrives first: a client-side timeout then means
    // the instance hung, which is what marks it down.
    expect(body.timeout).toBe(40_000);
    // never the async job API
    expect(spy.mock.calls.some((c) => String(c[0]).includes("/batch/"))).toBe(false);
  });

  it("falls back to /v1 when /v2 404s, and remembers it", async () => {
    const base = nextBase();
    const spy = installFetchMock((url) => {
      if (url.includes("/v2/scrape")) return { status: 404, body: "not found" };
      if (url.includes("/v1/scrape")) return { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
      return { body: "ok" };
    });
    expect((await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base })).data).toBeTruthy();
    const before = spy.mock.calls.length;
    expect((await scrapeViaFirecrawl("https://x.test/b", { firecrawl: base })).data).toBeTruthy();
    const after = spy.mock.calls.slice(before).map((c) => String(c[0]));
    expect(after).toEqual([`${base}/v1/scrape`]); // no second /v2 attempt
  });

  it("is silent when the DEFAULT base is unreachable, but notes an EXPLICIT one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const explicit = await scrapeViaFirecrawl("https://x.test/a", { firecrawl: nextBase() });
    expect(explicit.data).toBeUndefined();
    expect(explicit.why).toMatch(/not reachable/i);

    process.env[envName("FIRECRAWL")] = ""; // unset ⇒ the localhost default
    const dflt = await scrapeViaFirecrawl("https://x.test/a");
    process.env[envName("FIRECRAWL")] = "off";
    expect(dflt).toEqual({}); // no data AND no note — a missing default is normal
  });

  it("returns nothing (and never throws) when Firecrawl is disabled", async () => {
    const spy = installFetchMock(() => ({ body: "{}" }));
    expect(await scrapeViaFirecrawl("https://x.test/a", { firecrawl: "off" })).toEqual({});
    expect(spy).not.toHaveBeenCalled();
  });

  // Self-hosted Firecrawl 2.11 dropped `maxAge` from its open-source request
  // schema, and v2's schemas are strict: every scrape carrying it was a 400 and
  // fell back to the built-in extractor. The body below is the one it sends.
  const REFUSED_MAX_AGE = {
    success: false,
    code: "BAD_REQUEST",
    error: "Unrecognized key in body -- please review the v2 API documentation for request body changes",
    details: [{ code: "unrecognized_keys", keys: ["maxAge"], path: [], message: 'Unrecognized key: "maxAge"' }],
  };

  it("drops `maxAge` for an instance that refuses it, retries once, and remembers", async () => {
    const base = nextBase();
    const bodies: Record<string, unknown>[] = [];
    installFetchMock((url, init) => {
      if (!url.includes("/scrape")) return { body: "ok" };
      const body = JSON.parse(init!.body as string);
      bodies.push(body);
      return "maxAge" in body
        ? { status: 400, body: JSON.stringify(REFUSED_MAX_AGE), contentType: "application/json" }
        : { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
    });
    const first = await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base });
    expect(first.why).toBeUndefined();
    expect(first.data!.markdown).toContain("Express 5 removes");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ url: "https://x.test/a", formats: ["markdown"], onlyMainContent: true });
    expect(bodies[1]).not.toHaveProperty("maxAge");
    // The next page goes out without it at once: one request, not two.
    expect((await scrapeViaFirecrawl("https://x.test/b", { firecrawl: base })).data).toBeTruthy();
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).not.toHaveProperty("maxAge");
    // Another instance still gets it.
    const other = nextBase();
    installFetchMock((url, init) => {
      if (!url.includes("/scrape")) return { body: "ok" };
      bodies.push(JSON.parse(init!.body as string));
      return { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
    });
    await scrapeViaFirecrawl("https://x.test/c", { firecrawl: other });
    expect(bodies[3]).toHaveProperty("maxAge");
  });

  it("reports a refusal with the server's reason and the keys it names, and does not retry one it cannot do without", async () => {
    const base = nextBase();
    let posts = 0;
    installFetchMock((url) => {
      if (!url.includes("/scrape")) return { body: "ok" };
      posts++;
      return {
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ ...REFUSED_MAX_AGE, details: [{ code: "unrecognized_keys", keys: ["blockAds"], path: [], message: "x" }] }),
      };
    });
    const r = await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base });
    expect(posts).toBe(1);
    expect(r.status).toBe(400);
    expect(r.why).toContain("status 400: Unrecognized key in body");
    expect(r.why).toContain("(blockAds)");
    expect(r.why).toMatch(/fell back to the built-in extractor/);
  });

  it("reports a refusal that persists once the optional key is gone", async () => {
    const base = nextBase();
    let posts = 0;
    installFetchMock((url) => {
      if (!url.includes("/scrape")) return { body: "ok" };
      posts++;
      return { status: 400, body: JSON.stringify(REFUSED_MAX_AGE), contentType: "application/json" };
    });
    const r = await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base });
    expect(posts).toBe(2); // the original, then once without maxAge — never a loop
    expect(r.why).toContain("status 400: Unrecognized key in body");
  });

  it("reads the unrecognized keys a refusal names, and nothing else", () => {
    expect(unrecognizedKeys(REFUSED_MAX_AGE)).toEqual(["maxAge"]);
    // A nested key is not a body key this client could drop.
    expect(unrecognizedKeys({ details: [{ code: "unrecognized_keys", keys: ["x"], path: ["location"] }] })).toEqual([]);
    expect(unrecognizedKeys({ details: [{ code: "invalid_type", path: ["url"] }] })).toEqual([]);
    for (const junk of [undefined, null, "Bad Request", { details: "nope" }, { details: [null, 3] }]) expect(unrecognizedKeys(junk)).toEqual([]);
  });

  it("reports the reason when a reachable instance errors or returns no markdown", async () => {
    const bad = nextBase();
    installFetchMock((url) => (url.includes("/scrape") ? { status: 500, body: "boom" } : { body: "ok" }));
    expect((await scrapeViaFirecrawl("https://x.test/a", { firecrawl: bad })).why).toMatch(/status 500/);

    const empty = nextBase();
    installFetchMock((url) =>
      url.includes("/scrape") ? { body: JSON.stringify({ success: true, data: { markdown: "" } }), contentType: "application/json" } : { body: "ok" },
    );
    expect((await scrapeViaFirecrawl("https://x.test/a", { firecrawl: empty })).why).toMatch(/no markdown/i);
  });

  it("stops asking an instance that died mid-run, instead of paying its timeout on every page", async () => {
    const base = nextBase();
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        if (String(u).includes("/scrape")) {
          posts++;
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "socket hang up" } });
        }
        return new Response('{"message":"Firecrawl API"}', { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const first = await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base });
    expect(first.why).toMatch(/socket hang up/);
    expect(first.why).toMatch(/fell back to the built-in extractor/);
    expect(posts).toBe(1); // not retried: the built-in extractor is the retry
    const second = await scrapeViaFirecrawl("https://x.test/b", { firecrawl: base });
    expect(posts).toBe(1);
    expect(second.why).toMatch(/not reachable/i);
  });

  it("sends a bearer only when <PREFIX>_FIRECRAWL_KEY is set", async () => {
    const base = nextBase();
    const spy = installFetchMock((url) =>
      url.includes("/scrape") ? { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" } : { body: "ok" },
    );
    await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base });
    const noKey = spy.mock.calls.find((c) => String(c[0]).includes("/scrape"))!;
    expect((noKey[1] as RequestInit).headers).not.toHaveProperty("authorization");

    process.env[envName("FIRECRAWL_KEY")] = "sk-test";
    try {
      await scrapeViaFirecrawl("https://x.test/b", { firecrawl: base });
      const withKey = spy.mock.calls.filter((c) => String(c[0]).includes("/scrape")).pop()!;
      expect((withKey[1] as RequestInit).headers).toMatchObject({ authorization: "Bearer sk-test" });
    } finally {
      delete process.env[envName("FIRECRAWL_KEY")];
    }
  });
});

describe("fetchAndExtract — the extraction seam", () => {
  const PAGE = `<html><head><title>Native</title></head><body><article><p>${"Built-in reader prose about token buckets. ".repeat(6)}</p></article></body></html>`;

  it("gives the post-redirect URL as finalUrl", async () => {
    const base = nextBase();
    const scraped = {
      success: true,
      data: { markdown: "# Moved\n\nThe page after the redirect.", metadata: { sourceURL: "http://old.test/a", url: "https://new.test/b", statusCode: 200 } },
    };
    installFetchMock((url) => (url.includes("/scrape") ? { body: JSON.stringify(scraped), contentType: "application/json" } : { body: "ok" }));
    const r = await fetchAndExtract("http://old.test/a", { firecrawl: base });
    expect(r.extractor).toBe("firecrawl");
    expect(r.finalUrl).toBe("https://new.test/b");
  });

  it("prefers Firecrawl for HTML and marks the extractor", async () => {
    const base = nextBase();
    installFetchMock((url) => {
      if (url.includes("/scrape")) return { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
      if (url.includes("expressjs.com")) return { body: PAGE };
      return { body: "ok" };
    });
    const r = await fetchAndExtract("https://expressjs.com/en/guide/migrating-5.html", { firecrawl: base });
    expect(r.extractor).toBe("firecrawl");
    expect(r.text).toContain("Express 5 removes");
    expect(r.title).toBe("Upgrade to Express v5");
    expect(r.status).toBe(200);
  });

  it("keeps Firecrawl's Markdown in Markdown mode, and flattens it to the text shape in text mode", async () => {
    const base = nextBase();
    installFetchMock((url) => {
      if (url.includes("/scrape")) return { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
      return { body: PAGE };
    });
    const text = await fetchAndExtract("https://expressjs.com/en/guide/migrating-5.html", { firecrawl: base });
    const markdown = await fetchAndExtract("https://expressjs.com/en/guide/migrating-5.html", { firecrawl: base, format: "markdown" });
    expect(markdown.extractor).toBe("firecrawl");
    expect(text.extractor).toBe("firecrawl");
    expect(markdown.text).toBe(SCRAPE_FIXTURE.data.markdown.trim());
    // Code markers and blank lines go; the `#` headings stay, as htmlToText writes them.
    expect(text.text).toBe(
      "# Upgrade to Express v5\nExpress 5 removes a number of deprecated APIs and changes the default behaviour of several others. The most disruptive change is that path route matching no longer accepts bare * — use a named wildcard such as /*splat instead.\n## Changed defaults\nres.status() now rejects out-of-range codes, and rejected promises returned from a middleware are forwarded to the error handler automatically.",
    );
    expect({ ...markdown, text: "" }).toEqual({ ...text, text: "" });
  });

  it("falls back to the built-in Markdown when Firecrawl is down in Markdown mode", async () => {
    const base = nextBase();
    installFetchMock((url) => {
      if (url === `${base}/`) throw new Error("ECONNREFUSED");
      return { body: PAGE.replace("token buckets", "<em>token buckets</em>") };
    });
    const r = await fetchAndExtract("https://ex.test/page", { firecrawl: base, format: "markdown" });
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("*token buckets*");
  });

  it("falls back to the built-in reader when Firecrawl is down — same result as before", async () => {
    const base = nextBase();
    installFetchMock((url) => {
      if (url === `${base}/`) throw new Error("ECONNREFUSED");
      return { body: PAGE };
    });
    const r = await fetchAndExtract("https://ex.test/page", { firecrawl: base });
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("Built-in reader prose");
    expect(r.title).toBe("Native");
    expect(r.note).toMatch(/not reachable/i); // explicit base ⇒ one honest note
  });

  it("falls back to the built-in reader when a reachable Firecrawl fails the page", async () => {
    const base = nextBase();
    installFetchMock((url) => (url.includes("/scrape") ? { status: 502, body: "bad gateway" } : { body: PAGE }));
    const r = await fetchAndExtract("https://ex.test/page", { firecrawl: base });
    expect(r.extractor).toBeUndefined();
    expect(r.text).toContain("Built-in reader prose");
    expect(r.note).toMatch(/fell back to the built-in extractor/i);
  });

  it("refuses a Firecrawl 'success' that is really an error page, so the dead-link rescue still fires", async () => {
    const base = nextBase();
    const dead = JSON.stringify({ success: true, data: { markdown: "# 404 Not Found\n\nnothing here", metadata: { statusCode: 404 } } });
    installFetchMock((url) => {
      if (url.includes("/scrape")) return { body: dead, contentType: "application/json" };
      if (url === `${base}/`) return { status: 200, body: "{}" };
      return { status: 404, body: "gone" };
    });
    const r = await fetchAndExtract("https://ex.test/gone", { firecrawl: base });
    expect(r.extractor).toBeUndefined();
    expect(r.status).toBe(404); // the REAL status, so gather can try the Wayback Machine
    expect(r.text).toBe("");
  });

  // A PDF must not take the HTML path (browser-render the URL, then treat the
  // markdown as the page). It reaches Firecrawl only as a rung of the PDF
  // ladder, after the bytes have been fetched and a stronger extractor failed.
  it("never sends a PDF down the HTML Firecrawl path", async () => {
    const base = nextBase();
    const spy = installFetchMock(() => ({ body: "%PDF-1.4", contentType: "application/pdf" }));
    await fetchAndExtract("https://ex.test/paper.pdf", { firecrawl: base });
    expect(spy.mock.calls.some((c) => String(c[0]).includes("/scrape"))).toBe(false);
  });

  it("uses Firecrawl as a PDF ladder rung when it is the enabled extractor", async () => {
    const base = nextBase();
    vi.stubEnv(envName("PDF_ENGINE"), "firecrawl"); // tests/setup.ts pins it to "native"
    const markdown = "# Paper\n\nA clean paragraph of extracted prose from the PDF.";
    const spy = installFetchMock((url) =>
      url.includes("/scrape")
        ? {
            body: JSON.stringify({ success: true, data: { markdown, metadata: { statusCode: 200, sourceURL: "https://ex.test/paper.pdf" } } }),
            contentType: "application/json",
          }
        : { body: "%PDF-1.4 no text operators here", contentType: "application/pdf" },
    );
    const r = await fetchAndExtract("https://ex.test/paper.pdf", { firecrawl: base });
    expect(spy.mock.calls.some((c) => String(c[0]).includes("/scrape"))).toBe(true);
    expect(r.text).toContain("clean paragraph");
    expect(r.extractor).toBe("firecrawl");
  });
});

// searchViaFirecrawl was left uncovered by the port: upstream it is reached
// only through firecrawlBackend, which stays with the consumer until the
// discovery layer moves. The client half is engine code, so it is pinned here.
describe("searchViaFirecrawl", () => {
  it("POSTs /search for web hits and maps them", async () => {
    const base = nextBase();
    const spy = installFetchMock(
      routes([
        [
          "/search",
          {
            body: JSON.stringify({ success: true, data: { web: [{ url: "https://a.test/1", title: "First", description: "snippet" }] } }),
            contentType: "application/json",
          },
        ],
        ["", { body: "ok" }], // the probe
      ]),
    );
    const r = await searchViaFirecrawl("rate limiting", 5, { firecrawl: base });
    expect(r.hits).toHaveLength(1);
    expect(r.hits![0]!.url).toBe("https://a.test/1");
    const call = spy.mock.calls.find((c) => String(c[0]).includes("/search"))!;
    expect(JSON.parse((call[1] as RequestInit).body as string)).toMatchObject({ query: "rate limiting", limit: 5, sources: ["web"], timeout: 28_000 });
  });

  it("explains a disabled instance instead of returning hits", async () => {
    const r = await searchViaFirecrawl("x", 5, { firecrawl: "off" });
    expect(r.hits).toBeUndefined();
    expect(r.why).toMatch(/disabled/i);
  });

  it("names the base when the instance is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const base = nextBase();
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base });
    expect(r.why).toContain(base);
    expect(r.why).toMatch(/not reachable/i);
  });

  it("distinguishes throttling from an outage", async () => {
    const base = nextBase();
    installFetchMock(
      routes([
        ["/search", { status: 429, body: "slow down" }],
        ["", { body: "ok" }],
      ]),
    );
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base });
    expect(r.why).toMatch(/rate-limited \(HTTP 429\)/);
  });

  const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body), contentType: "application/json" });
  const bodyOf = (spy: ReturnType<typeof installFetchMock>, path: string) =>
    JSON.parse(String((spy.mock.calls.find((c) => String(c[0]).includes(path))![1] as RequestInit).body));

  it("drops `sources` on the /v1 fallback, whose strict schema rejects it", async () => {
    // v1's search schema is a strict object with no `sources` key: resending
    // the v2 body there made every v1-only instance answer 400.
    const base = nextBase();
    const spy = installFetchMock((url, init) => {
      if (url.includes("/v2/search")) return { status: 404, body: "Cannot POST /v2/search" };
      if (url.includes("/v1/search")) {
        return "sources" in JSON.parse(String(init?.body))
          ? json({ success: false, error: "Bad Request: Unrecognized key(s) in object: 'sources'" }, 400)
          : json({ success: true, data: [{ url: "https://a.test/1", title: "A", description: "d" }] });
      }
      return { body: "ok" };
    });
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base });
    expect(r.hits?.map((h) => h.url)).toEqual(["https://a.test/1"]);
    expect(bodyOf(spy, "/v2/search").sources).toEqual(["web"]);
  });

  it("says a reachable instance REJECTED the request, with its reason", async () => {
    const base = nextBase();
    installFetchMock((url) => (url.includes("/search") ? json({ success: false, error: "Unauthorized: Invalid token" }, 401) : { body: "ok" }));
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base });
    expect(r.why).toMatch(/rejected the request \(HTTP 401: Unauthorized: Invalid token\)/);
    expect(r.why).not.toMatch(/unreachable/);
    expect(r.status).toBe(401);
  });

  it("reports a 200 that says success:false instead of calling it an empty web", async () => {
    const base = nextBase();
    installFetchMock((url) => (url.includes("/search") ? json({ success: false, error: "All search engines failed" }) : { body: "ok" }));
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base });
    expect(r.hits).toBeUndefined();
    expect(r.why).toContain("All search engines failed");
  });

  it("keeps the limit inside Firecrawl's 1–100 and carries the locale", async () => {
    // Firecrawl requires an integer 1–100, so 0 or 150 turned the rung into a
    // 400; and with no `lang`/`country` it answers in US English.
    const base = nextBase();
    const spy = installFetchMock((url) => (url.includes("/search") ? json({ success: true, data: { web: [] } }) : { body: "ok" }));
    await searchViaFirecrawl("x", 0, { firecrawl: base, lang: "fr-FR" });
    expect(bodyOf(spy, "/search")).toMatchObject({ limit: 1, lang: "fr", country: "fr" });
    spy.mockClear();
    await searchViaFirecrawl("x", 150, { firecrawl: base });
    const plain = bodyOf(spy, "/search");
    expect(plain.limit).toBe(100);
    expect(plain).not.toHaveProperty("lang");
    expect(plain).not.toHaveProperty("country");
    spy.mockClear();
    await searchViaFirecrawl("x", 5, { firecrawl: base, lang: "es", region: "419" });
    expect(bodyOf(spy, "/search")).not.toHaveProperty("country"); // not a country code
  });

  it("does not mark an instance down because the caller's own budget ran out", async () => {
    // A budgeted search caps its request's timeout; that expiry is the budget
    // running out, not an outage. Marked down, the instance was skipped by
    // every search and every fetch in the process for 30 s, and fetches fell
    // back to the built-in extractor.
    const base = nextBase();
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((u: string, init?: RequestInit) => {
        const url = String(u);
        if (init?.method === "POST") posts.push(new URL(url).pathname);
        if (url.includes("/search"))
          return new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))),
          );
        const body = url.includes("/scrape") ? JSON.stringify(SCRAPE_FIXTURE) : '{"message":"Firecrawl API"}';
        return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
      }),
    );
    const r = await searchViaFirecrawl("x", 5, { firecrawl: base, budgetMs: 30 });
    expect(r.why).toMatch(/timed out after 30 ms/);
    expect((await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base })).data).toBeTruthy();
    expect(posts).toEqual(["/v2/search", "/v2/scrape"]);
  });

  it("marks an instance that stopped answering down", async () => {
    const base = nextBase();
    let searches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        if (String(u).includes("/search")) {
          searches++;
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "socket hang up" } });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    expect((await searchViaFirecrawl("x", 5, { firecrawl: base })).why).toMatch(/socket hang up/);
    expect((await searchViaFirecrawl("x", 5, { firecrawl: base })).why).toMatch(/not reachable/);
    expect(searches).toBe(1);
  });
});

// Firecrawl Local (`firecrawl-local serve`) answers the same v2 scrape and
// crawl routes as the self-hosted stack, and passes every other one — search
// first — on to Firecrawl Cloud. Told apart by its /health.
describe("firecrawlEngine", () => {
  const LOCAL_HEALTH = JSON.stringify({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });

  it("reads Firecrawl Local's /health, and anything else as the self-hosted stack", () => {
    expect(engineFromHealth(LOCAL_HEALTH)).toEqual({ kind: "firecrawl-local", version: "0.1.1" });
    expect(engineFromHealth({ engine: "firecrawl-local" })).toEqual({ kind: "firecrawl-local" });
    expect(engineFromHealth("Cannot GET /health")).toEqual({ kind: "self-hosted" });
    expect(engineFromHealth(JSON.stringify({ status: "ok" }))).toEqual({ kind: "self-hosted" });
    expect(engineFromHealth(JSON.stringify([1]))).toEqual({ kind: "self-hosted" });
    expect(engineFromHealth(undefined)).toEqual({ kind: "self-hosted" });
  });

  it("asks /health once per base, and keeps the answer", async () => {
    const local = nextBase();
    const hosted = nextBase();
    const spy = installFetchMock((url) =>
      url === `${local}/health` ? { body: LOCAL_HEALTH, contentType: "application/json" } : { status: 404, body: "Cannot GET", contentType: "text/html" },
    );
    expect(await firecrawlEngine(local)).toEqual({ kind: "firecrawl-local", version: "0.1.1" });
    expect(await firecrawlEngine(local)).toEqual({ kind: "firecrawl-local", version: "0.1.1" });
    expect(await firecrawlEngine(hosted)).toEqual({ kind: "self-hosted" });
    expect(spy.mock.calls.map((c) => String(c[0]))).toEqual([`${local}/health`, `${hosted}/health`]);
  });

  it("asks again after a /health that did not answer, and after the instance went down", async () => {
    const base = nextBase();
    let up = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!up) throw new Error("ECONNREFUSED");
        return new Response(LOCAL_HEALTH, { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await firecrawlEngine(base)).toEqual({ kind: "self-hosted" });
      up = true;
      expect(await firecrawlEngine(base)).toEqual({ kind: "self-hosted" }); // still remembered
      vi.setSystemTime(Date.now() + 31_000);
      expect((await firecrawlEngine(base)).kind).toBe("firecrawl-local");
    } finally {
      vi.useRealTimers();
    }
    // The other engine may be what comes back on the port.
    markFirecrawlDown(base);
    up = false;
    expect(await firecrawlEngine(base)).toEqual({ kind: "self-hosted" });
  });

  it("never sends Firecrawl Local a search, and leaves it up for scraping", async () => {
    const base = nextBase();
    const spy = installFetchMock((url) => {
      if (url.endsWith("/health")) return { body: LOCAL_HEALTH, contentType: "application/json" };
      if (url.includes("/scrape")) return { body: JSON.stringify(SCRAPE_FIXTURE), contentType: "application/json" };
      return { status: 404, body: '{"error":"Firecrawl Local serves the Firecrawl v2 API."}', contentType: "application/json" };
    });
    const r = await searchViaFirecrawl("rate limiting", 5, { firecrawl: base });
    expect(r.hits).toBeUndefined();
    expect(r.why).toMatch(/Firecrawl Local .* has no local search/);
    // No status: nothing failed, and the instance must not be marked down.
    expect(r.status).toBeUndefined();
    expect(spy.mock.calls.some((c) => String(c[0]).includes("/search"))).toBe(false);
    expect((await scrapeViaFirecrawl("https://x.test/a", { firecrawl: base })).data).toBeTruthy();
  });
});

describe("runFirecrawlCrawl", () => {
  const job = (base: string, answer: (method: string, path: string) => { status?: number; body: unknown } | undefined) => {
    const calls: string[] = [];
    installFetchMock((url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.slice(base.length);
      calls.push(`${method} ${path}`);
      const a = answer(method, path);
      return a ? { status: a.status ?? 200, body: JSON.stringify(a.body), contentType: "application/json" } : undefined;
    });
    return calls;
  };

  it("cancels a job that stops producing pages, and keeps what it had", async () => {
    const base = nextBase();
    const calls = job(base, (method, path) =>
      path === "/v2/crawl"
        ? { body: { success: true, id: "j1" } }
        : method === "DELETE"
          ? { body: { success: true } }
          : { body: { status: "scraping", data: [] } },
    );
    const r = await runFirecrawlCrawl(base, { url: "https://s.test/" }, { onDoc: () => {}, stallMs: 30, timeoutMs: 10_000, pollMs: 5 });
    expect(r).toMatchObject({ started: true, end: "stalled", docs: 0 });
    expect(r.why).toMatch(/no new page/);
    expect(calls.at(-1)).toBe("DELETE /v2/crawl/j1");
  });

  it("reports a refused job with its status and reason, and an absent instance as status 0", async () => {
    const base = nextBase();
    job(base, () => ({ status: 400, body: { success: false, error: "Invalid path pattern '['" } }));
    expect(await runFirecrawlCrawl(base, {}, { onDoc: () => {}, stallMs: 1000, timeoutMs: 1000 })).toMatchObject({
      started: false,
      status: 400,
      why: "Invalid path pattern '['",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    expect(await runFirecrawlCrawl(nextBase(), {}, { onDoc: () => {}, stallMs: 1000, timeoutMs: 1000 })).toMatchObject({ started: false, status: 0 });
  });

  it("says the job was lost when its status stops answering", async () => {
    const base = nextBase();
    const calls = job(base, (method, path) =>
      path === "/v2/crawl"
        ? { body: { success: true, id: "j2" } }
        : method === "DELETE"
          ? { body: {} }
          : { status: 404, body: { success: false, error: "Job not found." } },
    );
    const r = await runFirecrawlCrawl(base, {}, { onDoc: () => {}, stallMs: 1000, timeoutMs: 1000, pollMs: 5 });
    expect(r).toMatchObject({ started: true, end: "lost", why: "HTTP 404: Job not found." });
    expect(calls).toContain("DELETE /v2/crawl/j2");
  });
});
