import { markdownToText } from "../src/markdown-text.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import {
  browserUa,
  contactUa,
  htmlToText,
  decodeEntities,
  htmlTitle,
  bestExcerpt,
  capExtract,
  fetchAndExtract,
  httpGet,
  httpJson,
  extractMainHtml,
  looksLikeJunkExtraction,
  rescueViaWayback,
  detectRateLimited,
  parseRetryAfter,
  stripConsentBoilerplate,
  metaDescriptionOf,
  htmlCanonicalUrl,
  cleanInline,
  extractFromHtml,
} from "../src/fetch.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetVideoLadderCache, setVideoDeps, type VideoRunner } from "../src/video.js";
import { installFetchMock, routes } from "./fetchmock.js";

afterEach(() => vi.unstubAllGlobals());

describe("Accept-Language header", () => {
  it("httpGet sends accept-language only when opts.acceptLanguage is given", async () => {
    const spy = installFetchMock(() => ({ body: "ok" }));
    await httpGet("https://x.test/a", { acceptLanguage: "de-DE,de;q=0.9,en;q=0.5" });
    await httpGet("https://x.test/b");
    expect((spy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ "accept-language": "de-DE,de;q=0.9,en;q=0.5" });
    expect((spy.mock.calls[1]![1] as RequestInit).headers).not.toHaveProperty("accept-language");
  });

  it("httpJson sends accept-language when given", async () => {
    const spy = installFetchMock(() => ({ body: "{}", contentType: "application/json" }));
    await httpJson("GET", "https://x.test/j", undefined, { acceptLanguage: "fr-FR,fr;q=0.9,en;q=0.5" });
    expect((spy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ "accept-language": "fr-FR,fr;q=0.9,en;q=0.5" });
  });
});

describe("the User-Agent Wikimedia's sites are asked with", () => {
  const sent = (spy: ReturnType<typeof installFetchMock>) => spy.mock.calls.map((c) => ((c[1] as RequestInit).headers as Record<string, string>)["user-agent"]);

  it("is the tool's own name, as their policy asks, and a browser's everywhere else", async () => {
    // Under a browser's name a run reading several articles was throttled (429).
    const spy = installFetchMock(() => ({ body: "{}", contentType: "application/json" }));
    await httpGet("https://ja.wikipedia.org/wiki/A");
    await httpJson("GET", "https://www.wikidata.org/w/api.php");
    await httpGet("https://wikipedia.org.evil.test/wiki/A");
    await httpGet("https://ja.wikipedia.org/wiki/A", { userAgent: "mine" });
    expect(sent(spy)).toEqual([contactUa(), contactUa(), browserUa(), "mine"]);
  });

  it("is the one the user set, when they set one", async () => {
    vi.stubEnv(envName("UA"), "custom/1");
    const spy = installFetchMock(() => ({ body: "ok" }));
    await httpGet("https://en.wikipedia.org/wiki/A");
    vi.unstubAllEnvs();
    expect(sent(spy)).toEqual(["custom/1"]);
  });
});

describe("a request that carries a credential, across a redirect", () => {
  // Left to fetch, the redirect is followed by the runtime, and what it does
  // with Authorization on another origin has changed between releases of it
  // (the forge client walks its own for that reason). A Firecrawl key or a
  // caller's bearer token goes to the origin it was meant for, and no further.
  const headersOf = (call: unknown[]) => ((call[1] as RequestInit).headers ?? {}) as Record<string, string>;
  const hop = (location: string, status = 307) => ({ status, body: "", headers: { location } });

  it("httpJson follows it by hand and drops the credential when the origin changes", async () => {
    const spy = installFetchMock((url) =>
      url.startsWith("https://api.fc.test/") ? hop("https://elsewhere.test/v2/search") : { body: '{"ok":true}', contentType: "application/json" },
    );
    const r = await httpJson("POST", "https://api.fc.test/v2/search", { query: "q" }, { headers: { authorization: "Bearer fc-KEY" } });
    expect(r).toMatchObject({ ok: true, data: { ok: true } });
    expect(spy.mock.calls.map((c) => String(c[0]))).toEqual(["https://api.fc.test/v2/search", "https://elsewhere.test/v2/search"]);
    expect(headersOf(spy.mock.calls[0]!).authorization).toBe("Bearer fc-KEY");
    expect(headersOf(spy.mock.calls[1]!).authorization).toBeUndefined();
    expect((spy.mock.calls[1]![1] as RequestInit).method).toBe("POST"); // a 307 keeps the method and the body
  });

  it("keeps the credential on a redirect within the same origin, and turns a 303 into a GET", async () => {
    const spy = installFetchMock((url) => (url.endsWith("/old") ? hop("/new", 303) : { body: "{}", contentType: "application/json" }));
    await httpJson("POST", "https://api.fc.test/old", { query: "q" }, { headers: { authorization: "Bearer fc-KEY" } });
    const second = spy.mock.calls[1]![1] as RequestInit;
    expect(String(spy.mock.calls[1]![0])).toBe("https://api.fc.test/new");
    expect(headersOf(spy.mock.calls[1]!).authorization).toBe("Bearer fc-KEY");
    expect(second.method).toBe("GET");
    expect(second.body).toBeUndefined();
  });

  it("httpGet does the same for a header its caller passed", async () => {
    const spy = installFetchMock((url) => (url.startsWith("https://a.test/") ? hop("https://b.test/page", 302) : { body: "<p>moved</p>" }));
    const r = await httpGet("https://a.test/page", { headers: { Authorization: "Bearer T", Cookie: "s=1" } });
    expect(r).toMatchObject({ ok: true, url: "https://b.test/page" });
    const sent = Object.fromEntries(Object.entries(headersOf(spy.mock.calls[1]!)).map(([k, v]) => [k.toLowerCase(), v]));
    expect(sent.authorization).toBeUndefined();
    expect(sent.cookie).toBeUndefined();
  });

  it("treats the usual API-key headers as credentials too", async () => {
    for (const header of ["x-api-key", "api-key", "private-token", "x-auth-token"]) {
      const spy = installFetchMock((url) =>
        url.startsWith("https://a.test/") ? hop("https://b.test/x", 302) : { body: "{}", contentType: "application/json" },
      );
      await httpJson("GET", "https://a.test/x", undefined, { headers: { [header]: "K" } });
      expect(headersOf(spy.mock.calls[0]!)[header], header).toBe("K");
      expect(headersOf(spy.mock.calls[1]!)[header], header).toBeUndefined();
    }
  });

  it("leaves a request with no credential to fetch, as before", async () => {
    const spy = installFetchMock(() => ({ body: "{}", contentType: "application/json" }));
    await httpJson("GET", "https://x.test/j");
    expect((spy.mock.calls[0]![1] as RequestInit).redirect).toBeUndefined();
  });
});

describe("a transient answer that will be retried", () => {
  // A 503's error page, read in full (up to the 16 MB document cap) during
  // the back-off and then dropped: nobody reads the body of a retried answer.
  const flaky = (pulled: { bytes: number }) => {
    let calls = 0;
    return installFetchMock(() =>
      calls++ === 0
        ? {
            status: 503,
            body: "x".repeat(200_000),
            chunkSize: 1024,
            headers: { "retry-after": "0" },
            onPull: (n) => (pulled.bytes += n),
            contentType: "text/html",
          }
        : { body: '{"ok":true}', contentType: "application/json" },
    );
  };

  it("is cancelled unread by httpGet, which retries", async () => {
    const pulled = { bytes: 0 };
    flaky(pulled);
    const res = await httpGet("https://flaky.test/page");
    expect(res.status).toBe(200);
    expect(pulled.bytes).toBe(0);
  });

  it("is cancelled unread by httpJson, which retries", async () => {
    const pulled = { bytes: 0 };
    flaky(pulled);
    const res = await httpJson("GET", "https://flaky.test/api");
    expect(res).toMatchObject({ ok: true, data: { ok: true } });
    expect(pulled.bytes).toBe(0);
  });

  it("still reads the last attempt's body, which is the answer", async () => {
    installFetchMock(() => ({ status: 503, body: "down for maintenance", headers: { "retry-after": "0" } }));
    expect((await httpGet("https://down.test/")).body).toBe("down for maintenance");
  });
});

describe("httpJson cancellation", () => {
  // Ollama, Qdrant and the Wayback API come through httpJson; an MCP cancel
  // stopped the tool but not the request it was waiting on.
  it("aborts the request when the caller's signal does", async () => {
    let seen: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: unknown, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        );
      }),
    );
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
    const started = performance.now();
    const res = await httpJson("POST", "https://ollama.test/api/embed", { input: ["x"] }, { signal: ctrl.signal, timeoutMs: 10_000 });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(seen?.aborted).toBe(true);
    expect(res).toMatchObject({ ok: false, status: 0 });
    expect(res.error).toMatch(/cancelled/);
  });

  it("does not start when the signal has already aborted", async () => {
    const spy = installFetchMock(() => ({ body: "{}", contentType: "application/json" }));
    const res = await httpJson("GET", "https://x.test/", undefined, { signal: AbortSignal.abort() });
    expect(res.error).toMatch(/cancelled/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("httpJson response cap", () => {
  it("cancels a JSON body over the cap instead of buffering it whole, and reports it", async () => {
    // httpGet streams under a cap; httpJson used res.text(), which buffers
    // whatever the endpoint sends. Firecrawl, Qdrant, Ollama and the Wayback
    // API all come through here.
    const big = JSON.stringify({ data: "x".repeat(200_000) });
    let pulled = 0;
    installFetchMock(() => ({ body: big, contentType: "application/json", chunkSize: 8_192, onPull: (n) => void (pulled += n) }));
    const r = await httpJson("GET", "https://x.test/huge", undefined, { maxBytes: 32_768, retries: 0 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too large/);
    expect(r.data).toBeUndefined();
    expect(pulled).toBeLessThan(big.length / 2); // the transfer stopped near the cap
  });

  it("still parses a body under the cap", async () => {
    installFetchMock(() => ({ body: JSON.stringify({ ok: 1 }), contentType: "application/json" }));
    const r = await httpJson("GET", "https://x.test/small", undefined, { maxBytes: 32_768 });
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ ok: 1 });
  });

  it("answers a body of exactly the cap, and refuses one byte more", async () => {
    // A cap that rejects its own limit is a cap of max-1. Reading only `max`
    // bytes cannot tell "exactly the cap" from "cut off at the cap", so the
    // reader takes one byte more and the check compares against that.
    const exact = JSON.stringify({ ok: 1 });
    installFetchMock(() => ({ body: exact, contentType: "application/json" }));
    const at = await httpJson("GET", "https://x.test/exact", undefined, { maxBytes: exact.length, retries: 0 });
    expect(at.ok).toBe(true);
    expect(at.data).toEqual({ ok: 1 });
    const over = await httpJson("GET", "https://x.test/exact", undefined, { maxBytes: exact.length - 1, retries: 0 });
    expect(over.ok).toBe(false);
    expect(over.error).toMatch(/too large/);
  });
});

describe("htmlToText", () => {
  it("keeps quoted greater-than signs in attributes out of the text", () => {
    expect(htmlToText(`<div data-mw='{"a > b"}' class="meta"><p>Visible</p></div>`)).toBe("Visible");
  });

  it("preserves headings and links with both attribute quote styles", () => {
    const text = htmlToText(`<h1 class="x" title='a > b'>Title</h1><a href='/p?q=">"'>link</a><p>body</p>`);
    expect(text).toContain("# Title");
    expect(text).toContain("link");
    expect(text).toContain("body");
    expect(text).not.toContain(">");
    expect(text).not.toContain("class=");
  });

  it("keeps prose between a commented-out script opener and a real script", () => {
    // The mirror image of the case below: a comment that quotes "<script>"
    // must not pair with the real </script> further down.
    const text = htmlToText("<!-- <script> --> <p>Important text</p><script>analytics()</script><p>After</p>");
    expect(text).toBe("Important text\nAfter");
  });

  it("does not treat <header> as <head>", () => {
    expect(htmlToText("<header><p>Site</p></header><p>Body</p>")).toBe("Site\nBody");
  });

  it.each(["script", "style"])("keeps prose after a comment opener inside %s", (tag) => {
    const text = htmlToText(`<${tag}>s="<!--";</${tag}><p>Price</p><!-- x -->`);
    expect(text).toContain("Price");
    expect(text).not.toContain("s=");
    expect(text).not.toContain("x");
  });

  it("removes tags even when an attribute quote is unbalanced", () => {
    expect(htmlToText('<p title="oops>Text</p>')).not.toContain("<");
  });

  it("separates unclosed list items and table cells into lines", () => {
    expect(htmlToText("<ul><li>a<li>b</ul>")).toBe("a\nb");
    expect(htmlToText("<td>x<td>y")).toBe("x\ny");
  });

  it("strips script/style/nav and keeps heading + prose", () => {
    const html = `<html><head><title>T</title></head><body>
      <nav>menu junk</nav>
      <script>var x = 1;</script>
      <h2>Configuration</h2>
      <p>The timeout option controls retries.</p>
      <footer>copyright</footer></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain("## Configuration");
    expect(text).toContain("The timeout option controls retries.");
    expect(text).not.toContain("menu junk");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("copyright");
  });

  it("keeps a pretty-printed heading's text on its marker line", () => {
    // Templated HTML puts the text on its own line inside <hN>. The marker used
    // to land alone ("##"), and nearestHeading — which needs "## text" — lost
    // the section title for every excerpt under it.
    expect(htmlToText("<h2>\n      What happens next\n  </h2><p>May.</p>")).toBe("## What happens next\nMay.");
    expect(htmlToText("<h2>\n  Multi\n  line\n</h2>")).toBe("## Multi line");
    expect(htmlToText('<h1><span class="mw-page-title-main">Water</span></h1>')).toBe("# Water");
    expect(htmlToText("<h3>Setup <div>guide</div></h3>")).toBe("### Setup guide");
  });

  it("drops a permalink glyph from a heading, but not a heading's own '#'", () => {
    expect(htmlToText('<h2>Options<a class="headerlink" href="#options" title="Permalink">¶</a></h2>')).toBe("## Options");
    expect(htmlToText('<h2>Options<a class="headerlink" href="#options">#</a></h2>')).toBe("## Options");
    expect(htmlToText("<h2>Learn C#</h2>")).toBe("## Learn C#");
  });

  it("ends a heading at the next heading tag, as a browser does", () => {
    // A mismatched close must not pull the article into the heading line.
    expect(htmlToText("<h2>Title</h3><p>Body text.</p><h2>Next</h2>")).toBe("## Title\nBody text.\n## Next");
    expect(htmlToText("<h2>Unclosed<p>Body text.</p>")).toBe("## Unclosed\nBody text.");
  });

  it("adds no whitespace around inline elements", () => {
    expect(htmlToText("<p>un<em>believ</em>able</p>")).toBe("unbelievable");
    expect(htmlToText("<p>H<sub>2</sub>O and g/cm<sup>3</sup></p>")).toBe("H2O and g/cm3");
    expect(htmlToText('<p>By <a href="/lois">Lois Lane</a>, <time>March 4</time>.</p>')).toBe("By Lois Lane, March 4.");
    expect(htmlToText("<p><a href='/e'>Earth</a>'s hydrosphere</p>")).toBe("Earth's hydrosphere");
  });

  it("adds no whitespace between inline elements set back to back: per-letter spans read as words", () => {
    // A cross-fade animation that wraps every letter in a <span> (example.org's
    // /s.js since 2026) read "T h i s d o m a i n".
    expect(htmlToText("<p><span>T</span><span>h</span><span>i</span><span>s</span><span> </span><span>d</span><span>o</span></p>")).toBe("This do");
    expect(htmlToText("<p><span>Hello</span> <span>world</span><span>!</span></p>")).toBe("Hello world!");
    expect(htmlToText("<p><span>Hello </span><span>world</span> <span>again</span></p>")).toBe("Hello world again");
    expect(htmlToText('<p>un<b>believ</b>able, un<a href="/x">believ</a>able, <b>bold</b><i>italic</i></p>')).toBe("unbelievable, unbelievable, bolditalic");
    expect(htmlToText("<p><a>widgets</a><a>ui</a> <a>web</a></p>")).toBe("widgets ui web");
    expect(htmlToText('<a class="topic-tag">widgets</a><a class="topic-tag">ui</a>')).toBe("widgets ui");
    expect(htmlToText("<span>Home</span><span>About</span><a>x</a><span>y</span>")).toBe("HomeAboutxy");
  });

  it("still separates blocks, line breaks, list items, table cells and non-inline tags", () => {
    expect(htmlToText("<p><span>One</span></p><p><span>Two</span></p>")).toBe("One\nTwo");
    expect(htmlToText("<div><span>a</span></div><div><span>b</span></div>")).toBe("a\nb");
    expect(htmlToText("<ul><li><span>a</span></li><li><span>b</span></li></ul>")).toBe("a\nb");
    expect(htmlToText("<table><tr><td><span>a</span></td><td><span>b</span></td></tr></table>")).toBe("a\nb");
    expect(htmlToText("<p><span>a</span><br><span>b</span></p>")).toBe("a\nb");
    expect(htmlToText('left<img src="x.png">right')).toBe("left right");
  });

  it("keeps <pre> blocks verbatim: indentation, blank lines, highlighted tokens", () => {
    expect(htmlToText("<pre><code>def f():\n    return 1\n\n\n\nx = 2</code></pre>")).toBe("def f():\n    return 1\n\n\n\nx = 2");
    const toml =
      '<p>Example:</p><pre><span class="k">[widget]</span>\n<span class="n">timeout</span> = 60\n\n<span class="k">[widget.proxy]</span>\n<span class="w">    </span><span class="n">url</span> = <span class="s">&quot;http://proxy:3128&quot;</span>\n</pre><p>After.</p>';
    expect(htmlToText(toml)).toBe('Example:\n[widget]\ntimeout = 60\n\n[widget.proxy]\n    url = "http://proxy:3128"\nAfter.');
    expect(htmlToText("<pre>\nfirst line<br>second &lt;b&gt;</pre>")).toBe("first line\nsecond <b>");
    // The page's own NULs cannot pose as the placeholder a <pre> block rides in.
    expect(htmlToText("<pre>code</pre><p>\u00000\u0000</p>")).toBe("code\n�0�");
  });

  it("keeps a <pre> set inside a heading on the heading's line", () => {
    // Its placeholder was pulled onto the heading line, where nothing restored
    // it: raw NULs in the text, and the code gone.
    expect(htmlToText("<h2>Install<pre>npm i webindex</pre></h2><p>Then run it.</p>")).toBe("## Install npm i webindex\nThen run it.");
    expect(htmlToText("<h2>Heading with <pre>inline pre</pre> text</h2>")).toBe("## Heading with inline pre text");
    expect(htmlToText("<h2>Two<pre>a\n  b</pre></h2>")).toBe("## Two a b");
    // Decoded once, as the block always is: its text is not markup a second time.
    expect(htmlToText("<h2>Escaping<pre>&amp;lt;b&amp;gt; &lt;i&gt;</pre></h2>")).toBe("## Escaping &lt;b&gt; <i>");
  });

  it("drops an unclosed script or style to the end of the page, as a browser does", () => {
    // A page cut by the response cap inside a __NEXT_DATA__ blob used to hand
    // back megabytes of raw JSON as prose.
    expect(htmlToText("<p>before</p><script>var x = '<p>not</p>';")).toBe("before");
    expect(htmlToText("<p>before</p><style>.a{content:'<p>not</p>'}")).toBe("before");
  });

  it("takes no <script> or <style> quoted in an attribute for an element", () => {
    // A main region holds no real </script> — extraction took the scripts out —
    // so the quoted opener ran to the end of the page and left the half-eaten
    // <img> behind as prose.
    const page =
      '<main><h1>The script element</h1><p>This tutorial explains how scripts load.</p><figure><img src="/diagram.png" alt="Diagram: how a <script> tag blocks parsing"><figcaption>Parsing timeline</figcaption></figure><h2>Async and defer</h2><p>Both download in parallel.</p><h2>Modules</h2><p>Deferred by default.</p></main>';
    const text = htmlToText(extractMainHtml(page));
    expect(text).toContain("Parsing timeline\n## Async and defer");
    expect(text).toContain("## Modules\nDeferred by default.");
    expect(text).not.toContain("<img");
    const styled = htmlToText('<p>Before.</p><img alt="a <style> block"><p>After.</p><!-- x -->', { fullPage: true });
    expect(styled).toBe("Before.\nAfter.");
    // Nor a comment opener: an attribute's "<!--" hid the prose up to the next "-->".
    expect(htmlToText('<p title="<!-- note">Kept.</p><!-- real -->')).toBe("Kept.");
  });

  it("puts definition-list terms and descriptions on their own lines", () => {
    expect(htmlToText("<dl><dt>Term</dt><dd>Definition</dd><dt>T2</dt><dd>D2</dd></dl>")).toBe("Term\nDefinition\nT2\nD2");
    expect(htmlToText("<figure><img src=x><figcaption>A cyclist</figcaption></figure>Photo: J. Olsen")).toBe("A cyclist\nPhoto: J. Olsen");
  });

  it("drops <select> option lists, which are form widgets rather than prose", () => {
    const html = "<label>Ship to</label><select><option>Afghanistan</option><option>Albania</option></select><p>Free returns.</p>";
    expect(htmlToText(html)).toBe("Ship to\nFree returns.");
    expect(htmlToText(html, { fullPage: true })).toBe("Ship to\nFree returns.");
  });

  it("drops navigation, banner and contentinfo landmarks as it drops <nav> and <footer>", () => {
    // A breadcrumb, a wiki's table of contents, a docs theme's prev/next bar:
    // marked up as ARIA landmarks rather than <nav>, and read as prose.
    const html =
      '<div role="banner"><a>Site</a></div><div class="crumbs" role="navigation"><ul><li><a>Docs</a> »</li><li><div>Configuration</div></li></ul></div><p>Body text.</p><div role="contentinfo">© Site</div>';
    expect(htmlToText(html)).toBe("Body text.");
    expect(htmlToText(html, { fullPage: true })).toContain("Configuration");
    // An article's own <header> and a role on something else stay.
    expect(htmlToText('<article><header><h1>Title</h1></header><p role="note">Kept.</p></article>')).toBe("# Title\nKept.");
  });
});

describe("decodeEntities", () => {
  it("decodes named, decimal and hex references", () => {
    expect(decodeEntities("a &amp; b &#39;x&#39; &#x27;y&#x27;")).toBe("a & b 'x' 'y'");
  });

  it("reads numeric references 128–159 as Windows-1252, as the HTML spec does", () => {
    // Word exports and legacy CMSes write their curly quotes and dashes this way;
    // taken literally they are invisible C1 controls and the punctuation vanishes.
    expect(decodeEntities("don&#146;t")).toBe("don’t");
    expect(decodeEntities("&#147;quoted&#148; 1&#150;2 &#128;5 &#x85;")).toBe("“quoted” 1–2 €5 …");
    // The five cp1252 leaves undefined stay what they are.
    expect(decodeEntities("&#129;")).toBe("\u0081");
  });

  it("turns NUL, surrogates and out-of-range references into U+FFFD", () => {
    expect(decodeEntities("a&#0;b")).toBe("a�b");
    expect(decodeEntities("&#xD800;&#xDFFF;")).toBe("��");
    expect(decodeEntities("&#99999999;&#x110000;&#99999999999999999999999;")).toBe("���");
  });

  it("knows HTML's named references beyond the common ones", () => {
    expect(decodeEntities("Le c&oelig;ur, &OElig;uvre, na&iuml;f")).toBe("Le cœur, Œuvre, naïf");
    expect(decodeEntities("&alpha; &beta; &Omega; &epsilon;")).toBe("α β Ω ε");
    expect(decodeEntities("x &le; y &ge; z &ne; &minus;1 &infin; &sum; &radic;")).toBe("x ≤ y ≥ z ≠ −1 ∞ ∑ √");
    expect(decodeEntities("&larr; &rarr; &rArr; &harr;")).toBe("← → ⇒ ↔");
    expect(decodeEntities("a&ensp;b&emsp;c&thinsp;d")).toBe("a b c d");
    expect(decodeEntities("&AMP; &LT; &GT; &QUOT; &COPY; &REG;")).toBe('& < > " © ®');
  });

  it("drops soft hyphens and invisible joiners, which split words for anything searching the text", () => {
    expect(decodeEntities("Einwilligungs&shy;banner Daten&#173;schutz&#xAD;konferenz")).toBe("Einwilligungsbanner Datenschutzkonferenz");
    expect(decodeEntities("a&zwnj;b&zwj;c&lrm;d&rlm;e")).toBe("abcde");
  });

  it("reads the references a browser reads without their semicolon", () => {
    expect(decodeEntities("sendmail 2&gt&1, version &lt 2.10, AT&amp T, &copy 2020, 10&nbsp.")).toBe("sendmail 2>&1, version < 2.10, AT& T, © 2020, 10 .");
    expect(decodeEntities("don&#39t &#8212 &#x2014 &#x2014;")).toBe("don't — — —");
    // Never inside a query string, nor for a name HTML never allowed that way.
    expect(decodeEntities("/s?a=1&copy=2&lt=3&region=4&notes=5 &hellip a&alpha b &apos")).toBe("/s?a=1&copy=2&lt=3&region=4&notes=5 &hellip a&alpha b &apos");
    expect(decodeEntities("&amp;lt 5 &amplt;")).toBe("&lt 5 &amplt;");
  });

  it("leaves them as text in Markdown, where the semicolon is not optional", () => {
    expect(markdownToText("a &lt b &lt; c &#39d")).toBe("a &lt b < c &#39d");
  });

  it("is still single-pass and still case-sensitive", () => {
    expect(decodeEntities("&amp;shy; &#38;oelig; &Dagger; &dagger; &Amp; &unknown;")).toBe("&shy; &oelig; ‡ † &Amp; &unknown;");
  });

  it("drops an invisible character written as itself too, but not a word break of Thai or Khmer", () => {
    expect(decodeEntities("ARRAY_\u200bMAX_\u200bCARDINALITY Daten\u00adschutz a\u2060b \ufeffc")).toBe("ARRAY_MAX_CARDINALITY Datenschutz ab c");
    expect(decodeEntities("ภาษา\u200bไทย ភាសា\u200bខ្មែរ")).toBe("ภาษา\u200bไทย ភាសា\u200bខ្មែរ");
    // The joiners spell words in Persian and Hindi, and build emoji.
    expect(decodeEntities("می\u200cخواهم 👩\u200d💻")).toBe("می\u200cخواهم 👩\u200d💻");
  });
});

describe("cleanInline", () => {
  it("strips the formatting markup scholarly titles carry, escaped or literal", () => {
    expect(cleanInline("R&amp;D in &lt;i&gt;P53&lt;/i&gt; mutants")).toBe("R&D in P53 mutants");
    expect(cleanInline("CO<sub>2</sub> uptake in <i>E. coli</i>")).toBe("CO2 uptake in E. coli");
    expect(cleanInline("<jats:title>A <jats:italic>novel</jats:italic> <mml:math><mml:mi>β</mml:mi></mml:math> site</jats:title>")).toBe("A novel β site");
    expect(cleanInline('see <a href="/x">the <span class="hl">docs</span></a><br/>now')).toBe("see the docs now");
  });

  it("leaves angle-bracket text that is not markup: generics and element names", () => {
    expect(cleanInline("Vec<u8> to String - Rust")).toBe("Vec<u8> to String - Rust");
    expect(cleanInline("How to return Promise&lt;void&gt; in TypeScript")).toBe("How to return Promise<void> in TypeScript");
    expect(cleanInline("The <dialog> element")).toBe("The <dialog> element");
    expect(cleanInline("<a>: The Anchor element - HTML | MDN")).toBe("<a>: The Anchor element - HTML | MDN");
    expect(cleanInline("Map<String, List<Integer>> in Java")).toBe("Map<String, List<Integer>> in Java");
  });
});

describe("htmlTitle", () => {
  it("extracts and decodes the title", () => {
    expect(htmlTitle("<title>Foo &amp; Bar</title>")).toBe("Foo & Bar");
    expect(htmlTitle("<body>no title</body>")).toBeUndefined();
  });

  it("never takes an icon's <svg><title> for the page's", () => {
    expect(htmlTitle("<svg><title>icon</title></svg><title>Real</title>")).toBe("Real");
    expect(htmlTitle('<body><svg viewBox="0 0 1 1"><title>Search icon</title></svg><main>x</main></body>')).toBeUndefined();
    expect(htmlTitle("<title>A&nbsp;\n  B</title>")).toBe("A B");
  });

  it("reads past a <script> written as text in <head>, as a browser does", () => {
    // Quoted in an attribute or written in the <title>, the opener is text. It
    // used to pair with the head's real </script> and delete the title and the
    // canonical in between.
    const quoted =
      '<head><meta name="description" content="How the <script> element works"><title>The script element</title><link rel="canonical" href="https://example.com/script"><script src="/app.js"></script></head>';
    expect(htmlTitle(quoted)).toBe("The script element");
    expect(htmlCanonicalUrl(quoted)).toBe("https://example.com/script");
    const titled =
      '<head><title>How the <script> tag works</title><link rel="canonical" href="https://example.com/script"><script src="/app.js"></script></head>';
    expect(htmlTitle(titled)).toMatch(/^How the .*tag works$/);
    expect(htmlCanonicalUrl(titled)).toBe("https://example.com/script");
  });

  it("stays linear on a page of unclosed <title> openers", () => {
    const started = performance.now();
    expect(htmlTitle("<title>x ".repeat(100_000))).toBeUndefined();
    expect(htmlCanonicalUrl("<link rel=canonical ".repeat(100_000))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("htmlCanonicalUrl", () => {
  it("finds the canonical past a large inlined stylesheet", () => {
    // Next/Gatsby inline their critical CSS in <head>; a fixed 60 KB window
    // stopped before the <link> that followed it.
    const css = `.a{color:red}`.repeat(6_000);
    expect(htmlCanonicalUrl(`<head><style>${css}</style><link rel="canonical" href="https://x.test/real"></head>`)).toBe("https://x.test/real");
  });

  it("reads rel as a token list and ignores a commented-out canonical", () => {
    expect(htmlCanonicalUrl('<!-- <link rel="canonical" href="https://x.test/old"> --><link href="https://x.test/new" rel="alternate canonical">')).toBe(
      "https://x.test/new",
    );
    expect(htmlCanonicalUrl('<meta content="https://x.test/og" property="og:url">')).toBe("https://x.test/og");
  });
});

describe("bestExcerpt", () => {
  it("returns the window most relevant to the question", () => {
    const text = ["Intro line about nothing.", "## Token bucket", "A token bucket refills tokens at a steady rate.", "Unrelated trailing line."].join("\n");
    const ex = bestExcerpt(text, "how does a token bucket refill");
    expect(ex.toLowerCase()).toContain("token bucket");
  });
});

describe("capExtract", () => {
  it("keeps everything on deep, truncates on standard", () => {
    const long = "x\n".repeat(10000);
    expect(capExtract(long, "deep")).toBe(long);
    expect(capExtract(long, "standard").length).toBeLessThan(long.length);
    expect(capExtract(long, "standard")).toContain("… [truncated]");
  });
});

describe("extractFromHtml", () => {
  const page =
    '<html><head><title>Guide</title><link rel="canonical" href="/canon"><meta name="description" content="A summary."></head>' +
    `<body><nav>Home About</nav><article><h1>Limits</h1><p>${"Token buckets smooth bursts. ".repeat(12)} <a href="ref">ref</a></p>` +
    "<p>Accept all cookies</p></article></body></html>";

  it("is the HTML tail of fetchAndExtract, for every shape option", async () => {
    installFetchMock(() => ({ body: page, contentType: "text/html", url: "https://d.test/a/guide" }));
    const shapes = [{}, { format: "markdown" as const }, { fullPage: true }, { stripConsent: true }, { keepHtml: true }];
    for (const o of shapes) {
      const fetched = await fetchAndExtract("https://d.test/a/guide", o);
      const own = extractFromHtml(page, "https://d.test/a/guide", o);
      const { text, consentDropped, title, canonical, metaDescription, html } = fetched;
      expect(own).toEqual({ text, consentDropped, title, canonical, metaDescription, ...(html !== undefined ? { html } : {}) });
    }
  });

  it("returns the page's title, canonical and description, and the html only on request", () => {
    const r = extractFromHtml(page, "https://d.test/a/guide", { stripConsent: true });
    expect(r).toMatchObject({ title: "Guide", canonical: "https://d.test/canon", metaDescription: "A summary.", consentDropped: 1 });
    expect(r.text).toContain("# Limits");
    expect(r.text).not.toContain("Accept all cookies");
    expect(r).not.toHaveProperty("html");
    expect(extractFromHtml(page, "https://d.test/a/guide", { keepHtml: true }).html).toBe(page);
    expect(extractFromHtml(page, "https://d.test/a/guide", { format: "markdown" }).text).toContain("[ref](https://d.test/a/ref)");
  });
});

describe("fetchAndExtract on a GitHub blob page", () => {
  // The page wraps the file in GitHub's own interface: "Copy path", "Blame",
  // "More file actions", the line count — all of it read before the file.
  const blobPage =
    "<main><h2>Repository navigation</h2><button>Copy path</button><button>Blame</button><span>More file actions</span><div>556 lines</div><article># webindex</article></main>";

  it("reads the file itself from raw.githubusercontent.com, and cites the blob URL", async () => {
    const spy = installFetchMock(
      routes([
        [
          "raw.githubusercontent.com/maxgfr/webindex/main/docs/guide.md",
          { body: "# Guide\n\nThe file, as written.\n", contentType: "text/plain; charset=utf-8" },
        ],
        ["github.com/maxgfr/webindex/blob/", { body: blobPage, contentType: "text/html" }],
      ]),
    );
    const url = "https://github.com/maxgfr/webindex/blob/main/docs/guide.md";
    const res = await fetchAndExtract(url, { firecrawl: "off" });
    expect(res.text).toBe("# Guide\n\nThe file, as written.\n");
    expect(res.text).not.toMatch(/Copy path|Blame|More file actions/);
    expect(res.finalUrl).toBe(url);
    expect(spy.mock.calls.map((c) => String(c[0]))).not.toContain(url);
  });

  it("keeps a ref with a slash and drops the line anchor", async () => {
    const spy = installFetchMock(routes([["raw.githubusercontent.com/", { body: "export const x = 1;\n", contentType: "text/plain" }]]));
    const res = await fetchAndExtract("https://github.com/o/r/blob/release/v2/src/a.ts#L10-L20", { firecrawl: "off" });
    expect(res.text).toBe("export const x = 1;\n");
    expect(String(spy.mock.calls[0]![0])).toBe("https://raw.githubusercontent.com/o/r/release/v2/src/a.ts");
  });

  it("falls back to the page when there is no raw file (a private repository)", async () => {
    installFetchMock(routes([["github.com/o/private/blob/", { body: "<main><p>Sign in to see this file.</p></main>", contentType: "text/html" }]]));
    const res = await fetchAndExtract("https://github.com/o/private/blob/main/x.md", { firecrawl: "off" });
    expect(res.text).toContain("Sign in to see this file.");
  });

  it("leaves the whole page to fullPage, and other GitHub pages alone", async () => {
    const spy = installFetchMock(routes([["github.com/", { body: blobPage, contentType: "text/html" }]]));
    await fetchAndExtract("https://github.com/o/r/blob/main/x.md", { firecrawl: "off", fullPage: true });
    await fetchAndExtract("https://github.com/o/r/tree/main/docs", { firecrawl: "off" });
    expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("raw.githubusercontent"))).toEqual([]);
  });
});

describe("fetchAndExtract", () => {
  it("uses the whole source page with fullPage even when Firecrawl offers cleaned markdown", async () => {
    const body = "<nav>Home About</nav><article><p>Source article text</p><p>Accept all cookies</p></article>";
    installFetchMock(
      routes([
        ["/scrape", { body: JSON.stringify({ success: true, data: { markdown: "Source article text" } }), contentType: "application/json" }],
        ["fc-full.test", { body: "ok" }],
        ["x.test/source", { body, contentType: "text/html" }],
      ]),
    );
    const normal = await fetchAndExtract("https://x.test/source", { firecrawl: "http://fc-full.test" });
    expect(normal).toMatchObject({ text: "Source article text", extractor: "firecrawl" });
    const full = await fetchAndExtract("https://x.test/source", { firecrawl: "http://fc-full.test", fullPage: true });
    expect(full.text).toContain("Home About");
    expect(full.text).toContain("Accept all cookies");
    expect(full.consentDropped).toBe(0);
  });

  it("keeps navigation with fullPage while preserving opt-in library consent filtering", async () => {
    const body = `<nav>Home About</nav><article><h1>Rate limiting</h1><p>${"Token buckets smooth bursts. ".repeat(20)}</p><p>Accept all cookies</p></article><aside>Related reading</aside>`;
    installFetchMock(routes([["x.test/full-page", { body, contentType: "text/html" }]]));
    const normal = await fetchAndExtract("https://x.test/full-page");
    expect(normal.text).not.toMatch(/Home|About|Related reading/);
    expect(normal.text).toContain("Accept all cookies");
    const full = await fetchAndExtract("https://x.test/full-page", { fullPage: true });
    expect(full.text).toContain("Home About");
    expect(full.text).toContain("Related reading");
    expect(full.text).toContain("Accept all cookies");
    expect(full.consentDropped).toBe(0);
    const clean = await fetchAndExtract("https://x.test/full-page", { stripConsent: true });
    expect(clean.text).not.toContain("Accept all cookies");
    expect(clean.consentDropped).toBe(1);
    const fullDespiteConsent = await fetchAndExtract("https://x.test/full-page", { fullPage: true, stripConsent: true });
    expect(fullDespiteConsent.text).toBe(full.text);
    expect(fullDespiteConsent.consentDropped).toBe(0);
  });

  describe("format: markdown", () => {
    const page = (article: string, head = "") =>
      `<html><head><title>Guide</title>${head}</head><body><nav><a href="/">Home</a> <a href="/about">About</a></nav>` +
      `<article>${article}</article><footer>Legal</footer></body></html>`;
    const ARTICLE =
      `<h1>Rate limiting</h1><p>${"Token buckets smooth bursts. ".repeat(12)}See <a href="../ref/limits">the limits</a>.</p>` +
      '<ul><li>One</li><li>Two</li></ul><pre><code class="language-sh">curl -i https://api.test/</code></pre>';

    it("reads the main content as Markdown, links absolute against the URL the page came from", async () => {
      installFetchMock(() => ({ body: page(ARTICLE), contentType: "text/html", url: "https://docs.test/v2/guide/limits" }));
      const r = await fetchAndExtract("https://docs.test/old", { format: "markdown" });
      expect(r.text).toContain("# Rate limiting");
      expect(r.text).toContain("[the limits](https://docs.test/v2/ref/limits)");
      expect(r.text).toContain("- One\n- Two");
      expect(r.text).toContain("```sh\ncurl -i https://api.test/\n```");
      expect(r.text).not.toMatch(/Home|About|Legal/);
      expect(r).toMatchObject({ title: "Guide", finalUrl: "https://docs.test/v2/guide/limits" });
    });

    it("resolves against the <base href> the head declares, though isolation cuts the head away", async () => {
      installFetchMock(() => ({ body: page(ARTICLE, '<base href="https://cdn.test/docs/">'), contentType: "text/html" }));
      const r = await fetchAndExtract("https://docs.test/guide", { format: "markdown" });
      expect(r.text).toContain("[the limits](https://cdn.test/ref/limits)");
    });

    it("applies a path-relative <base href> once, whether or not the head survives into the Markdown", async () => {
      // `docs/` resolved twice is /site/docs/docs/: the head reaches the
      // writer with fullPage, and when isolation keeps the whole document.
      const small = '<html><head><base href="docs/"></head><body><p>See <a href="guide.html">the guide</a> <img src="pic.png" alt="pic"></p></body></html>';
      installFetchMock(() => ({ body: small, contentType: "text/html", url: "https://d.test/site/index.html" }));
      for (const fullPage of [false, true]) {
        const r = await fetchAndExtract("https://d.test/site/index.html", { format: "markdown", fullPage });
        expect(r.text).toBe("See [the guide](https://d.test/site/docs/guide.html) ![pic](https://d.test/site/docs/pic.png)");
      }
      installFetchMock(() => ({ body: page(ARTICLE, '<base href="docs/">'), contentType: "text/html", url: "https://d.test/site/index.html" }));
      for (const fullPage of [false, true]) {
        const r = await fetchAndExtract("https://d.test/site/index.html", { format: "markdown", fullPage });
        expect(r.text).toContain("[the limits](https://d.test/site/ref/limits)");
      }
    });

    it("leaves the default text output exactly as it was", async () => {
      installFetchMock(() => ({ body: page(ARTICLE), contentType: "text/html" }));
      const plain = await fetchAndExtract("https://docs.test/guide");
      const text = await fetchAndExtract("https://docs.test/guide", { format: "text" });
      expect(text).toEqual(plain);
      expect(plain.text).not.toContain("](");
      expect(plain.text).toContain("See the limits.");
    });

    it("keeps everything with fullPage, as text does", async () => {
      installFetchMock(() => ({ body: page(ARTICLE), contentType: "text/html" }));
      const r = await fetchAndExtract("https://docs.test/guide", { format: "markdown", fullPage: true });
      expect(r.text).toContain("[Home](https://docs.test/)");
      expect(r.text).toContain("Legal");
    });

    it("drops consent-banner lines through their Markdown, never a code block's", async () => {
      const banner =
        '<div class="cc"><p>We use cookies to improve your experience.</p><ul><li><a href="#accept">Accept all cookies</a></li><li><a href="/prefs">Manage preferences</a></li></ul></div>';
      const code = "<pre>// Accept all cookies\nconsent.acceptAll()</pre>";
      installFetchMock(() => ({ body: page(ARTICLE + banner + code), contentType: "text/html" }));
      const r = await fetchAndExtract("https://docs.test/guide", { format: "markdown", stripConsent: true });
      expect(r.text).not.toMatch(/We use cookies|\[Accept all cookies\]|\[Manage preferences\]/);
      expect(r.consentDropped).toBe(3);
      expect(r.text).toContain("```\n// Accept all cookies\nconsent.acceptAll()\n```");
      expect(r.text).toContain("[the limits]");
    });

    it("keeps a document's text: the format is about HTML", async () => {
      installFetchMock(() => ({ body: "plain *notes* here", contentType: "text/plain" }));
      expect((await fetchAndExtract("https://docs.test/notes.txt", { format: "markdown" })).text).toBe("plain *notes* here");
    });
  });

  it("returns cleaned text + title for an html page", async () => {
    installFetchMock(routes([["example.com", { body: "<title>Doc</title><h1>Hi</h1><p>body text</p>" }]]));
    const r = await fetchAndExtract("https://example.com/x");
    expect(r.title).toBe("Doc");
    expect(r.text).toContain("body text");
  });
  it("returns a note (not a throw) on a failed fetch", async () => {
    installFetchMock(() => ({ status: 500, body: "" }));
    const r = await fetchAndExtract("https://example.com/x");
    expect(r.text).toBe("");
    expect(r.note).toMatch(/Could not fetch/);
  });

  it("says so when an HTML page was cut at the size cap, and keeps the cut script out of the text", async () => {
    // A Next.js page whose __NEXT_DATA__ runs past the 4 MB cap: the script
    // never closes, and its JSON used to come back as megabytes of "prose"
    // with nothing saying the page was incomplete.
    const article = `<div class="wrap"><h1>Launch notes</h1><p>${"The release ships a new scheduler. ".repeat(30)}</p></div>`;
    const body = `<html><body>${article}<script id="__NEXT_DATA__" type="application/json">{"payload":"${"PAYLOADTOKEN ".repeat(420_000)}"}</script></body></html>`;
    installFetchMock(routes([["x.test/huge", { body, contentType: "text/html" }]]));
    const r = await fetchAndExtract("https://x.test/huge");
    expect(r.text).toContain("The release ships a new scheduler.");
    expect(r.text).not.toContain("PAYLOADTOKEN");
    expect(r.note).toMatch(/Read only the first \d+ bytes of https:\/\/x\.test\/huge \(the response size cap\), so this text is a prefix/);
  });

  it("resolves a relative canonical against the final URL, so it can be cited", async () => {
    installFetchMock(routes([["x.test/blog/post", { body: '<link rel="canonical" href="/blog/post-slug"><p>Body</p>', contentType: "text/html" }]]));
    expect((await fetchAndExtract("https://x.test/blog/post?utm_source=a")).canonical).toBe("https://x.test/blog/post-slug");
  });

  it("drops a canonical that resolves to no http(s) URL", async () => {
    installFetchMock(routes([["x.test/p", { body: '<link rel="canonical" href="javascript:void(0)"><p>Body</p>', contentType: "text/html" }]]));
    expect((await fetchAndExtract("https://x.test/p")).canonical).toBeUndefined();
  });

  it("titles a page without <title> from og:title, then its first <h1>, never from an icon", async () => {
    installFetchMock(
      routes([
        [
          "x.test/og",
          { body: '<meta property="og:title" content="From OG"><svg><title>Search icon</title></svg><main><h1>Heading</h1></main>', contentType: "text/html" },
        ],
        [
          "x.test/h1",
          { body: '<svg><title>Search icon</title></svg><main><h1 class="t">\n  The <em>real</em> heading\n</h1><p>x</p></main>', contentType: "text/html" },
        ],
      ]),
    );
    expect((await fetchAndExtract("https://x.test/og")).title).toBe("From OG");
    expect((await fetchAndExtract("https://x.test/h1")).title).toBe("The real heading");
  });

  it("adds no truncation note to a page that arrived whole", async () => {
    installFetchMock(routes([["x.test/small", { body: "<p>whole</p>", contentType: "text/html" }]]));
    expect((await fetchAndExtract("https://x.test/small")).note).toBeUndefined();
  });

  it("extracts a content-type-only PDF (no .pdf in the URL) from the bytes it already has — one download, not two", async () => {
    const pdf = "%PDF-1.4\nstream\nBT (PdfBodyText) Tj ET\nendstream\n"; // all-ASCII → latin1==utf8
    const spy = installFetchMock(routes([["x.test/paper", { body: pdf, contentType: "application/pdf" }]]));
    const r = await fetchAndExtract("https://x.test/paper");
    expect(r.text).toContain("PdfBodyText");
    // The URL said nothing, so the first request went out as a text fetch; the
    // response's content-type said PDF, and the bytes were kept rather than
    // pulled again. A 16 MB paper used to cost two transfers here.
    expect(spy.mock.calls.filter((c) => String(c[0]) === "https://x.test/paper")).toHaveLength(1);
  });

  it("keeps the raw bytes of a content-type-only office document as well", async () => {
    const spy = installFetchMock(
      routes([
        [
          "x.test/deck",
          { bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]), contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
        ],
      ]),
    );
    const r = await httpGet("https://x.test/deck");
    expect(r.bytes?.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not carry bytes for an ordinary page — the decoded body is the payload", async () => {
    installFetchMock(routes([["x.test/page", { body: "<p>hi</p>", contentType: "text/html" }]]));
    expect((await httpGet("https://x.test/page")).bytes).toBeUndefined();
  });

  it("refetches a content-type-only PDF that overran the text cap, rather than extracting a truncated one", async () => {
    // Found by diffing against the pre-refactor bundle. A text fetch caps at
    // 4 MB and a PDF fetch at 16, so a 5 MB PDF nobody announced arrives here
    // cut in half. Keeping those bytes replaced the refetch that gets the whole
    // file with an extraction that cannot succeed — the document simply stopped
    // being readable. Under the cap, one download is still enough.
    const big = Buffer.concat([Buffer.from(`%PDF-1.4\n${"% padding\n".repeat(60)}`), Buffer.from("\nstream\nBT (TailMarker) Tj ET\nendstream\n")]);
    let calls = 0;
    installFetchMock((url) => {
      if (!url.includes("x.test/big")) return undefined;
      calls++;
      // The second request comes from the PDF path, whose cap is larger: serve
      // the whole file then, and a body the text cap must cut on the first.
      return { bytes: big, contentType: "application/pdf" };
    });
    // A tiny cap stands in for the real 4 MB one, so the fixture stays small.
    const capped = await httpGet("https://x.test/big", { maxBytes: 64 });
    expect(capped.bytes).toBeUndefined(); // truncated ⇒ not handed on
    calls = 0;
    const whole = await httpGet("https://x.test/big", { maxBytes: 1_000_000 });
    expect(whole.bytes?.length).toBe(big.length); // complete ⇒ handed on
    expect(calls).toBe(1);
  });

  it("says when a page's text was cut at the response cap", async () => {
    const page = Buffer.from(`<html><body><article><p>${"Token buckets refill at a steady rate. ".repeat(140_000)}</p></article></body></html>`);
    for (const headers of [{ "content-length": String(page.length) }, undefined]) {
      installFetchMock(() => ({ bytes: page, contentType: "text/html", headers, chunkSize: 256 * 1024 }));
      const r = await fetchAndExtract("https://x.test/long-read");
      expect(r.text).toContain("Token buckets refill");
      expect(r.truncated).toBe(true);
      expect(r.note).toMatch(/prefix/);
    }
    installFetchMock(() => ({ body: "<p>short</p>", contentType: "text/html" }));
    const whole = await fetchAndExtract("https://x.test/short");
    expect(whole.truncated).toBeUndefined();
    expect(whole.note).toBeUndefined();
  });

  it("returns a note when a PDF yields no extractable text", async () => {
    installFetchMock(routes([["x.test/scan.pdf", { body: "%PDF-1.4 no text operators here", contentType: "application/pdf" }]]));
    const r = await fetchAndExtract("https://x.test/scan.pdf");
    expect(r.text).toBe("");
    expect(r.note).toMatch(/could not extract text/i);
  });
});

// Routing used to look only at the URL and an exact content-type. A download
// route answering `application/octet-stream` (or no type at all) fell through
// to the text branch, and the PDF's source or a ZIP's bytes came back as
// "readable text" with exit 0 — cited, and cached for the TTL.
describe("fetchAndExtract says what a 200 did not give", () => {
  const read = async (body: string) => {
    installFetchMock(() => ({ body }));
    return fetchAndExtract("https://ex.test/a");
  };

  it("says why a page that answered has no text", async () => {
    // It came back as an empty string with no word of explanation: a page that
    // only a browser draws read as a page with nothing on it.
    const shell = await read('<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>');
    expect(shell).toMatchObject({ text: "", title: "App", status: 200 });
    expect(shell.note).toBe("Read https://ex.test/a but its HTML holds no text: its scripts draw the page, and only a browser runs them.");
    expect((await read("<!doctype html><html><body><div></div></body></html>")).note).toBe("Read https://ex.test/a but its HTML holds no text.");
  });

  const article = (ld: unknown) =>
    `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><p>The first two paragraphs.</p></body></html>`;

  it.each([
    ["false", { "@type": "NewsArticle", isAccessibleForFree: false }],
    ["the word", { "@graph": [{ "@type": "WebSite" }, { "@type": ["Article", "ScholarlyArticle"], isAccessibleForFree: "False" }] }],
    ["the schema.org address", { "@type": "WebPage", isAccessibleForFree: "http://schema.org/False" }],
  ])("says a page declares itself paid content: %s", async (_, ld) => {
    // A teaser passed for the whole article.
    const r = await read(article(ld));
    expect(r).toMatchObject({ text: "The first two paragraphs.", paywalled: true });
    expect(r.note).toContain("may be only the part shown before its paywall");
  });

  it.each([
    ["a free one", { "@type": "NewsArticle", isAccessibleForFree: true }],
    ["one that does not say", { "@type": "NewsArticle", headline: "isAccessibleForFree" }],
    ["a page that lists paid ones", { "@type": "ItemList", itemListElement: [{ "@type": "NewsArticle", isAccessibleForFree: false }] }],
    ["a place that charges for entry", { "@type": "Museum", isAccessibleForFree: false }],
    ["a broken block", [null, 3, "x"]],
  ])("says nothing of %s", async (_, ld) => {
    const r = await read(article(ld));
    expect(r).not.toHaveProperty("paywalled");
    expect(r.note).toBeUndefined();
  });
});

describe("fetchAndExtract routes on what the bytes are", () => {
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT (Octet stream PDF body text) Tj ET\nendstream\nendobj\n%%EOF\n", "latin1");

  it.each([
    [
      "application/octet-stream with a filename",
      { contentType: "application/octet-stream", headers: { "content-disposition": 'attachment; filename="report.pdf"' } },
    ],
    ["application/octet-stream alone", { contentType: "application/octet-stream" }],
    ["no content-type at all", { contentType: "" }],
    ["application/x-download", { contentType: "application/x-download" }],
  ])("reads a PDF served as %s through the PDF ladder, from one download", async (_label, response) => {
    const spy = installFetchMock(() => ({ bytes: PDF, ...response }));
    const r = await fetchAndExtract("https://x.test/download?id=7");
    expect(r).toMatchObject({ text: "Octet stream PDF body text", documentType: "pdf" });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("gives an ambiguous download the document byte cap, not the 4 MB text cap", async () => {
    const big = Buffer.concat([Buffer.from(`%PDF-1.4\n${"% padding\n".repeat(600_000)}`, "latin1"), PDF.subarray(9)]);
    installFetchMock(() => ({ bytes: big, contentType: "application/octet-stream", chunkSize: 256 * 1024 }));
    expect(await fetchAndExtract("https://x.test/download")).toMatchObject({ text: "Octet stream PDF body text", documentType: "pdf" });
  });

  it("still reads a text file a server labelled application/octet-stream", async () => {
    installFetchMock(() => ({ body: "Plain notes served without a type.\n", contentType: "application/octet-stream" }));
    const r = await fetchAndExtract("https://x.test/notes");
    expect(r.text).toBe("Plain notes served without a type.\n");
    expect(r.note).toBeUndefined();
  });

  it("keeps the 4 MB text cap for an ambiguous body that turns out not to be a document", async () => {
    const text = Buffer.alloc(5 * 1024 * 1024, 0x61);
    installFetchMock(() => ({ bytes: text, contentType: "application/octet-stream", chunkSize: 256 * 1024 }));
    const r = await fetchAndExtract("https://x.test/log");
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBe(4 * 1024 * 1024);
  });

  it("downloads no more of a body declared too large than it could ever use", async () => {
    // Media declared over the cap is thrown away whatever arrives, and an
    // ambiguous body declared over the document cap can only be read as text:
    // they were read to the 4 MB and the 16 MB cap before being discarded.
    const declared = { "content-length": String(200 * 1024 * 1024) };
    const CHUNK = 256 * 1024;
    let produced = 0;
    const count = (n: number) => void (produced += n);
    installFetchMock(() => ({ bytes: Buffer.alloc(6 * 1024 * 1024), contentType: "video/mp4", headers: declared, chunkSize: CHUNK, onPull: count }));
    const video = await fetchAndExtract("https://x.test/clip");
    expect(video.text).toBe("");
    expect(video.note).toMatch(/too large/);
    expect(produced).toBe(0);

    produced = 0;
    installFetchMock(() => ({
      bytes: Buffer.alloc(20 * 1024 * 1024),
      contentType: "application/octet-stream",
      headers: declared,
      chunkSize: CHUNK,
      onPull: count,
    }));
    const blob = await fetchAndExtract("https://x.test/blob");
    expect(blob.text).toBe("");
    expect(blob.note).toMatch(/binary data/);
    expect(produced).toBeLessThanOrEqual(4 * 1024 * 1024 + CHUNK);

    // Still read as text, to the text cap, when that is what it is.
    produced = 0;
    installFetchMock(() => ({
      bytes: Buffer.alloc(20 * 1024 * 1024, 0x61),
      contentType: "application/octet-stream",
      headers: declared,
      chunkSize: CHUNK,
      onPull: count,
    }));
    const log = await fetchAndExtract("https://x.test/log");
    expect(log).toMatchObject({ truncated: true });
    expect(log.text.length).toBe(4 * 1024 * 1024);
    expect(produced).toBeLessThanOrEqual(4 * 1024 * 1024 + CHUNK);
  });

  it.each([
    ["image/png", Buffer.from("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x10", "latin1")],
    ["video/mp4", Buffer.from("\x00\x00\x00\x18ftypmp42", "latin1")],
    ["font/woff2", Buffer.from("wOF2\x00\x01\x00\x00", "latin1")],
    ["application/gzip", Buffer.from("\x1f\x8b\x08\x00\x00\x00\x00\x00", "latin1")],
  ])("returns no text and a note for %s, never its bytes", async (contentType, bytes) => {
    installFetchMock(() => ({ bytes, contentType }));
    const r = await fetchAndExtract("https://x.test/asset");
    expect(r.text).toBe("");
    expect(r.note).toContain(`https://x.test/asset`);
    expect(r.note).toContain(contentType);
  });

  it("returns no text and a note for binary data behind an ambiguous type", async () => {
    installFetchMock(() => ({ bytes: Buffer.from("PK\x03\x04\x14\x00\x00\x00\x08\x00src/index.ts\x00\x00", "latin1"), contentType: "application/zip" }));
    const r = await fetchAndExtract("https://x.test/files/source");
    expect(r.text).toBe("");
    expect(r.note).toMatch(/not a text document/);
  });

  // The reverse: a URL that looks like a PDF but answers with a login wall or
  // a landing page. It used to be forced through the PDF ladder, which blamed
  // a scanned PDF and threw away the page — often an abstract worth having.
  it("reads a .pdf URL that answered HTML as the web page it is, and says so", async () => {
    const page = `<html><head><title>Sign in</title></head><body><main><h1>Abstract</h1><p>${"We study attention in sequence models. ".repeat(20)}</p></main></body></html>`;
    installFetchMock(() => ({ body: page, contentType: "text/html; charset=utf-8" }));
    const r = await fetchAndExtract("https://x.test/paper.pdf");
    expect(r.text).toContain("We study attention in sequence models.");
    expect(r.title).toBe("Sign in");
    expect(r.documentType).toBeUndefined();
    expect(r.note).toMatch(/looked like a PDF but the server returned HTML/);
  });

  it("does not decode a PDF or office body into a string nobody reads", async () => {
    installFetchMock(() => ({ bytes: PDF, contentType: "application/pdf" }));
    const r = await httpGet("https://x.test/paper");
    expect(r.body).toBe("");
    expect(r.bytes?.length).toBe(PDF.length);
    installFetchMock(() => ({ body: "a,b\n1,2\n", contentType: "text/csv" }));
    expect((await httpGet("https://x.test/data")).body).toBe("a,b\n1,2\n"); // CSV is text
  });

  it("reports the Content-Disposition filename", async () => {
    installFetchMock(() => ({ body: "x", headers: { "content-disposition": "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf; filename=\"resume.pdf\"" } }));
    expect((await httpGet("https://x.test/dl")).filename).toBe("résumé.pdf");
    installFetchMock(() => ({ body: "x", headers: { "content-disposition": "attachment; filename=export.csv" } }));
    expect((await httpGet("https://x.test/dl")).filename).toBe("export.csv");
  });
});

describe("extractMainHtml", () => {
  it("isolates the <main> region and drops the surrounding chrome", () => {
    const main = `<p>${"real article prose about rate limiting and token buckets. ".repeat(20)}</p>`;
    const html = `<body><nav>menu</nav><main>${main}</main><footer>copyright junk</footer></body>`;
    const out = extractMainHtml(html);
    expect(out).toContain("token buckets");
    expect(out).not.toContain("copyright junk");
  });

  it("falls back to the whole document when the matched region is too small", () => {
    const big = "filler ".repeat(400); // makes the page large so a tiny main is <30%
    const html = `<body><p>${big}</p><main>tiny</main></body>`;
    expect(extractMainHtml(html)).toBe(html); // size gate → unchanged
  });
});

describe("HTML scans stay linear on hostile markup", () => {
  // Every shape below used to cost O(n²): a scan that, from each opener, read
  // to the end of the input looking for a terminator that never came. About
  // 1 MB of any of them froze the process — CLI and MCP server alike — for
  // over a minute. The bounds sit far above the linear cost (≤ ~200 ms here)
  // and well below the quadratic one: a shared CI runner has measured an order
  // of magnitude slower than a laptop, and a guard must not flake on that.
  const within = (ms: number, fn: () => unknown) => {
    const started = performance.now();
    fn();
    expect(performance.now() - started).toBeLessThan(ms);
  };

  it.each([
    ["a '<' in prose with no '>' after it", "<p>" + "if a<b then ".repeat(80_000)],
    ["unclosed <nav> openers", "<nav>x ".repeat(150_000)],
    ["unclosed comment openers", "<!-- x ".repeat(150_000)],
    ["unclosed <svg> openers", "<svg>x ".repeat(150_000)],
    ["an unterminated attribute quote per tag", '<a title="x '.repeat(80_000)],
    ["unclosed <h2> openers", "<h2>x ".repeat(150_000)],
    ["headings closed only at the very end", `${"<h2>x ".repeat(150_000)}</h2>`],
    ["unclosed <pre> openers", "<pre>x ".repeat(150_000)],
    ["a heading holding thousands of <pre> blocks", `<h2>${"<pre>x</pre>".repeat(50_000)}</h2>`],
    ["unclosed <script> openers", "<p>a</p><script>x ".repeat(100_000)],
    ["script openers quoted in attributes", '<img alt="<script>">'.repeat(100_000)],
    ["unclosed <title> openers", "<title>x ".repeat(150_000)],
    ["adjacent inline elements", "<a>x</a>".repeat(150_000)],
    ["unclosed navigation landmarks", '<div role="navigation"><p>x</p>'.repeat(50_000)],
    ["nested navigation landmarks", `${'<div role="navigation"><div>x'.repeat(20_000)}${"</div>".repeat(40_000)}`],
    ["a heading anchor holding a long run of whitespace", `<h2><a href="#x">${" ".repeat(300_000)}x</a></h2>`],
  ])("htmlToText: %s", (_label, html) => {
    within(10_000, () => htmlToText(html));
  });

  it("extractMainHtml: thousands of unclosed content containers", () => {
    within(10_000, () => extractMainHtml(`<div class="comment-content"><p>${"word ".repeat(40)}</p>`.repeat(20_000)));
  });

  it("extractMainHtml: deeply nested content containers", () => {
    const n = 20_000;
    within(10_000, () => extractMainHtml(`${'<div class="post"><p>word word</p>'.repeat(n)}${"</div>".repeat(n)}`));
  });

  it("extractMainHtml: one opening tag holding a long unbroken attribute run", () => {
    within(10_000, () => extractMainHtml(`<div ${"a".repeat(300_000)}><p>text</p></div>`));
  });

  it("extractMainHtml: a headline under thousands of wrappers, beside thousands of link cards", () => {
    const n = 20_000;
    const cards = '<article><a href="/x">card</a></article>'.repeat(n);
    within(10_000, () => extractMainHtml(`${"<div>".repeat(n)}<h1>t</h1><p>${"word ".repeat(40)}</p>${"</div>".repeat(n)}${cards}`));
  });

  it("extractMainHtml: many unclosed <main>/<article> openers", () => {
    within(10_000, () => extractMainHtml(`<main><article><p>${"word ".repeat(20)}</p>`.repeat(20_000)));
  });
});

describe("looksLikeJunkExtraction", () => {
  it("flags a short consent/JS/anti-bot wall in EN, FR and DE", () => {
    expect(looksLikeJunkExtraction("We use cookies to improve your experience. Accept all cookies")).toMatch(/cookie/i);
    expect(looksLikeJunkExtraction("Please enable JavaScript to continue")).toMatch(/javascript/i);
    expect(looksLikeJunkExtraction("Nous utilisons des cookies pour améliorer.")).toMatch(/fr/);
    expect(looksLikeJunkExtraction("Wir verwenden Cookies auf dieser Seite.")).toMatch(/de/);
  });

  it("never flags a long genuine article, even one that mentions cookies", () => {
    const article = "This article explains HTTP cookies in depth. We use cookies as an example. " + "x ".repeat(1200);
    expect(looksLikeJunkExtraction(article)).toBeUndefined();
  });

  it("does not take a short page that merely uses a wall's words for a wall", () => {
    // Each was flagged on one bare phrase, and rescueViaWayback then threw the
    // good archived page away.
    const mysql =
      "# Fix ERROR 1045 (28000): Access denied for user root@localhost\nThis error means the server rejected the credentials the client sent.\nCheck the user's host part with SELECT user, host FROM mysql.user.\nThen reset the password with ALTER USER and flush the privileges again.";
    expect(looksLikeJunkExtraction(mysql)).toBeUndefined();
    expect(looksLikeJunkExtraction("# widget\nInstall with npm install widget. To verify you are on Node 18 or later, run node -v.")).toBeUndefined();
    expect(looksLikeJunkExtraction("## Cookie policy\nThis library parses the Set-Cookie header into a jar you can query.")).toBeUndefined();
    expect(looksLikeJunkExtraction("## Handling unusual traffic\nAutoscaling absorbs a spike before the queue backs up.")).toBeUndefined();
  });

  it("still flags the interstitials those phrases come from", () => {
    expect(
      looksLikeJunkExtraction("Access Denied\nYou don't have permission to access this resource on this server.\nReference #18.4d2f3b17.1726000000.1a2b3c"),
    ).toMatch(/anti-bot/);
    expect(looksLikeJunkExtraction("Verifying you are human. This may take a few seconds.")).toMatch(/anti-bot/);
    expect(looksLikeJunkExtraction("Our systems have detected unusual traffic from your computer network.")).toMatch(/anti-bot/);
    expect(looksLikeJunkExtraction("Cookie settings\nWe use cookies to personalise content.\nAccept all\nReject all")).toMatch(/cookie/);
  });
});

describe("rescueViaWayback", () => {
  it("returns undefined when the availability API reports no snapshot", async () => {
    installFetchMock(routes([["archive.org/wayback/available", { body: JSON.stringify({ archived_snapshots: {} }), contentType: "application/json" }]]));
    expect(await rescueViaWayback("https://gone.test/x")).toBeUndefined();
  });

  it("returns undefined when the snapshot page is itself a junk/consent wall", async () => {
    installFetchMock((url) => {
      if (url.includes("archive.org/wayback/available"))
        return {
          body: JSON.stringify({ archived_snapshots: { closest: { available: true, url: "https://web.archive.org/snap", timestamp: "2020" } } }),
          contentType: "application/json",
        };
      if (url.includes("web.archive.org/snap")) return { body: "<body>We use cookies. Accept all cookies to continue.</body>" };
      return undefined;
    });
    expect(await rescueViaWayback("https://gone.test/x")).toBeUndefined();
  });

  it("recovers text + snapshot metadata from a usable Wayback snapshot", async () => {
    const body = `<body><article><p>${"recovered archival prose about rate limiting. ".repeat(30)}</p></article></body>`;
    installFetchMock((url) => {
      if (url.includes("archive.org/wayback/available"))
        return {
          body: JSON.stringify({ archived_snapshots: { closest: { available: true, url: "https://web.archive.org/snap", timestamp: "20200102" } } }),
          contentType: "application/json",
        };
      if (url.includes("web.archive.org/snap")) return { body };
      return undefined;
    });
    const r = await rescueViaWayback("https://gone.test/x");
    expect(r?.text).toContain("recovered archival prose");
    expect(r?.snapshotUrl).toBe("https://web.archive.org/snap");
    expect(r?.timestamp).toBe("20200102");
  });
});

describe("the byte cap is a cap on the download, not on the value", () => {
  // The regression this guards: httpGet used to do `await res.arrayBuffer()` and
  // then `.subarray(0, max)`. Every byte the server sent was allocated first and
  // trimmed afterwards, so `maxBytes` bounded the returned string while the
  // process still paid for the whole response. On a hostile or merely large URL
  // that is the difference between 4 MB and however much the origin feels like
  // sending.
  it("cancels the transfer once the cap is reached", async () => {
    let produced = 0;
    const CAP = 1024;
    installFetchMock(() => ({
      body: "x".repeat(512 * 1024),
      chunkSize: 256,
      onPull: (n) => {
        produced += n;
      },
    }));

    const r = await httpGet("https://big.test/page", { maxBytes: CAP });

    expect(r.body.length).toBe(CAP);
    // The producer must stop right after the cap — one chunk of slack, not 512×.
    expect(produced).toBeLessThanOrEqual(CAP + 256);
    expect(produced).toBeLessThan(512 * 1024);
  });

  it("refuses a document the server already declared over the cap, without reading it", async () => {
    // A prefix of a PDF is useless, so there is nothing worth downloading.
    let produced = 0;
    installFetchMock(() => ({
      body: "y".repeat(8192),
      contentType: "application/pdf",
      chunkSize: 256,
      headers: { "content-length": "8192" },
      onPull: (n) => {
        produced += n;
      },
    }));

    const r = await httpGet("https://huge.test/paper", { maxBytes: 1024 });

    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/response too large: 8192 bytes > 1024 cap/);
    expect(produced).toBe(0); // not a single byte of body was pulled
  });

  it("refuses an over-long answer to a Range request unread, since the range was ignored", async () => {
    let produced = 0;
    installFetchMock(() => ({ body: "z".repeat(8192), headers: { "content-length": "8192" }, onPull: (n) => void (produced += n) }));
    const r = await httpGet("https://huge.test/tail", { maxBytes: 1024, headers: { Range: "bytes=-1024" } });
    expect(r).toMatchObject({ ok: false, truncated: true });
    expect(produced).toBe(0);
  });

  it("reads the capped prefix of a text body whatever its Content-Length says", async () => {
    // The same page used to fail outright with a Content-Length and come back
    // as a prefix when chunked — readable or not on an irrelevant header.
    for (const headers of [{ "content-length": "8192" }, undefined]) {
      let produced = 0;
      installFetchMock(() => ({ body: "y".repeat(8192), chunkSize: 256, headers, onPull: (n) => void (produced += n) }));
      const r = await httpGet("https://huge.test/page", { maxBytes: 1024 });
      expect(r).toMatchObject({ ok: true, truncated: true, bytesRead: 1024 });
      expect(r.body).toBe("y".repeat(1024));
      expect(produced).toBeLessThanOrEqual(1024 + 256); // still cancelled at the cap
    }
  });

  it("caps binary bodies the same way", async () => {
    const r = await (async () => {
      installFetchMock(() => ({ bytes: Buffer.alloc(64 * 1024, 7), chunkSize: 512 }));
      return httpGet("https://big.test/doc.bin", { maxBytes: 2048, binary: true });
    })();
    expect(r.bytes?.length).toBe(2048);
  });
});

describe("cache validators and throttling signals", () => {
  it("surfaces ETag and Last-Modified so a stale entry can be revalidated", async () => {
    installFetchMock(() => ({
      body: "hello",
      headers: { etag: '"abc123"', "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT" },
    }));
    const r = await httpGet("https://x.test/a");
    expect(r.etag).toBe('"abc123"');
    expect(r.lastModified).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
  });

  it("passes caller headers through, which is what conditional GET rides on", async () => {
    const spy = installFetchMock(() => ({ status: 304, body: "" }));
    const r = await httpGet("https://x.test/a", { headers: { "If-None-Match": '"abc123"' } });
    expect((spy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ "if-none-match": '"abc123"' });
    // 304 has no body by definition — that is a valid answer, not a short read.
    expect(r.status).toBe(304);
    expect(r.body).toBe("");
  });

  it("reads a 403 with an exhausted quota as rate limiting, and a plain 403 as not", async () => {
    installFetchMock(() => ({ status: 403, body: "", headers: { "x-ratelimit-remaining": "0" } }));
    expect((await httpGet("https://api.test/a")).rateLimited).toBe(true);

    installFetchMock(() => ({ status: 403, body: "" }));
    expect((await httpGet("https://api.test/b")).rateLimited).toBe(false);
  });

  // Driven directly rather than through httpGet: the retry loop sleeps for the
  // delay it just parsed and then parses the SAME header again, by which time an
  // HTTP-date has passed and correctly reads as 0. That is right for the loop and
  // useless for pinning the parser.
  it("parses Retry-After as delta-seconds or as an HTTP-date", () => {
    const h = (v: string) => new Headers({ "retry-after": v });
    expect(parseRetryAfter(h("2"))).toBe(2000);
    expect(parseRetryAfter(h("0"))).toBe(0);
    expect(parseRetryAfter(h("-5"))).toBe(0); // never negative
    expect(parseRetryAfter(h("900"), 5000)).toBe(5000); // clamped
    expect(parseRetryAfter(new Headers())).toBeUndefined(); // absent ≠ zero
    expect(parseRetryAfter(h("not-a-date"))).toBeUndefined();

    const ms = parseRetryAfter(h(new Date(Date.now() + 3000).toUTCString()));
    expect(ms).toBeGreaterThan(1000);
    expect(ms).toBeLessThanOrEqual(5000);
  });

  it("does not retry through a Retry-After longer than it is willing to wait, and reports the real value", async () => {
    // Retrying after 5 s knowingly sent a request the server had said not to
    // send for an hour, and the clamped 5000 hid the hour from every caller.
    const spy = installFetchMock(() => ({ status: 429, body: "", headers: { "retry-after": "3600" } }));
    const r = await httpGet("https://api.test/limited", { retries: 2 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, status: 429, rateLimited: true, retryAfterMs: 3_600_000 });
  });

  it("still waits out a short Retry-After and tries again", async () => {
    let calls = 0;
    installFetchMock(() => (++calls === 1 ? { status: 503, body: "", headers: { "retry-after": "0" } } : { body: "back" }));
    expect(await httpGet("https://api.test/busy", { retries: 1 })).toMatchObject({ ok: true, body: "back" });
    expect(calls).toBe(2);
  });

  it("carries the throttle up through fetchAndExtract so a caller can back off", async () => {
    installFetchMock(() => ({ status: 429, body: "", headers: { "retry-after": "3600" } }));
    const r = await fetchAndExtract("https://api.test/limited");
    expect(r).toMatchObject({ text: "", status: 429, rateLimited: true, retryAfterMs: 3_600_000 });
    expect(r.note).toMatch(/rate-limited \(HTTP 429, retry after 3600 s\)/);
  });

  it("detectRateLimited separates an exhausted quota from a plain refusal", () => {
    expect(detectRateLimited(429, new Headers())).toBe(true);
    expect(detectRateLimited(403, new Headers({ "x-ratelimit-remaining": "0" }))).toBe(true);
    expect(detectRateLimited(403, new Headers({ "x-ratelimit-remaining": "57" }))).toBe(false);
    expect(detectRateLimited(403, new Headers())).toBe(false);
    expect(detectRateLimited(200, new Headers())).toBe(false);
  });
});

describe("stripConsentBoilerplate", () => {
  it("keeps short prose, headings and fragments that merely mention cookies byte-identical", () => {
    const text = "HTTP cookies persist between requests.\n# Cookies\nSession cookie";
    expect(stripConsentBoilerplate(text)).toEqual({ text, dropped: 0 });
  });

  it("keeps a short line that names a regulation without asking for anything", () => {
    // Seen on MDN's cookies guide: a list item naming the GDPR is content, not
    // a banner. A topic word is the hit; it must not also count as the action.
    const text = "The General Data Privacy Regulation (GDPR) in the European Union\nCCPA compliance";
    expect(stripConsentBoilerplate(text)).toEqual({ text, dropped: 0 });
  });

  it("drops short consent actions and notices among real prose and counts them", () => {
    const text = [
      "A token bucket refills at a fixed rate.",
      "Accept all cookies",
      "We use cookies to improve your experience",
      "Reject all",
      "Manage preferences",
      "Cookie settings",
      "This website uses cookies",
      "Requests consume tokens from the bucket.",
    ].join("\n");
    expect(stripConsentBoilerplate(text)).toEqual({
      text: "A token bucket refills at a fixed rate.\nRequests consume tokens from the bucket.",
      dropped: 6,
    });
  });

  it("drops banner lines and counts them, keeping the article", () => {
    const text = [
      "# Rate limiting",
      "We use cookies and similar tracking technologies to personalise ads.",
      "Accept all",
      "Reject all",
      "A token bucket refills at a fixed rate and caps at its burst size.",
      "Manage preferences",
    ].join("\n");
    const r = stripConsentBoilerplate(text);
    expect(r.dropped).toBe(4);
    expect(r.text).toContain("token bucket refills");
    expect(r.text).toContain("# Rate limiting");
    expect(r.text).not.toMatch(/Accept all|Reject all|tracking technolog|Manage preferences/);
  });

  it("keeps real prose that merely mentions cookies once", () => {
    // The failure mode worth guarding: an article ABOUT cookies losing the
    // sentence someone wanted to cite. One hit on a long line is not a banner.
    const line =
      "The session cookie is signed with the server key, which is why rotating that key logs everybody out at once and why you should stage the rotation.";
    const r = stripConsentBoilerplate(line);
    expect(r.dropped).toBe(0);
    expect(r.text).toBe(line);
  });

  it("leaves text with no banners byte-identical", () => {
    const text = "# Title\n\nordinary prose\nmore prose";
    expect(stripConsentBoilerplate(text)).toEqual({ text, dropped: 0 });
  });

  it.each([
    // An article ABOUT cookie law names two topics per sentence. Two hits used
    // to be enough on any line, so these were exactly the paragraphs removed.
    "Under the GDPR, a site must obtain informed consent before it sets any cookie that is not strictly necessary, and it must let users withdraw that consent as easily as they gave it.",
    "Legislation or regulations that cover the use of cookies include the General Data Privacy Regulation (GDPR) in the European Union and the California Consumer Privacy Act (CCPA).",
    'That is why so many sites show a cookie banner with an "Accept all" and a "Reject all" button: the banner is the site\'s mechanism for recording consent.',
    "Advertising partners frequently rely on third-party cookies and other tracking technologies to follow users across sites.",
    // One topic word plus a generic verb, on a line far longer than a button.
    "Allow the cookies to cool on the tray for 5 minutes.",
    "Store cookies in an airtight tin; accept that they soften after a day.",
    "Accept all incoming connections on port 443 and reject all others.",
    "Informed consent: participants may opt out at any time.",
  ])("keeps prose that merely talks about consent: %s", (line) => {
    expect(stripConsentBoilerplate(line)).toEqual({ text: line, dropped: 0 });
  });

  it("still drops a long notice written in the banner's own voice", () => {
    const text = [
      'We use cookies and similar technologies to improve your experience and for advertising. By clicking "Accept all", you consent to our use of cookies.',
      "We and our partners store and/or access information on a device, such as cookies, and process personal data.",
      "By continuing to browse this site, you agree to the use of cookies.",
      "Article prose.",
    ].join("\n");
    expect(stripConsentBoilerplate(text)).toEqual({ text: "Article prose.", dropped: 3 });
  });

  it("drops FR and DE banner notices and buttons, but not bare words", () => {
    const banner = [
      "Nous utilisons des cookies et des technologies similaires pour mesurer l'audience, personnaliser les contenus et la publicité. Vous pouvez accepter ou refuser ces cookies.",
      "Accepter et fermer",
      "Continuer sans accepter",
      "Paramétrer les cookies",
      "Tout accepter",
      "Tout refuser",
      "Wir verwenden Cookies und ähnliche Technologien, um Inhalte zu personalisieren und Werbung anzuzeigen. Mit „Alle akzeptieren“ stimmen Sie der Verarbeitung zu.",
      "Alle akzeptieren",
      "Alle ablehnen",
      "Nur notwendige Cookies",
      "Cookie-Einstellungen",
    ];
    const prose = [
      "# Einstellungen",
      "Die Datenschutzkonferenz hat neue Leitlinien für Cookie-Banner veröffentlicht.",
      "Le cœur de la réforme reste la durée de cotisation.",
    ];
    const r = stripConsentBoilerplate([...banner, ...prose].join("\n"));
    expect(r).toEqual({ text: prose.join("\n"), dropped: banner.length });
  });

  it("runs in linear time on a long line full of first-person words", () => {
    const line = "we ".repeat(300_000) + "cookies";
    const started = performance.now();
    stripConsentBoilerplate(`${line}\n${"our us ".repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("metaDescriptionOf", () => {
  it("reads name=description in either attribute order, then og:description", () => {
    expect(metaDescriptionOf('<meta name="description" content="A token bucket primer">')).toBe("A token bucket primer");
    expect(metaDescriptionOf('<meta content="Reversed attrs" name="description">')).toBe("Reversed attrs");
    expect(metaDescriptionOf('<meta property="og:description" content="OG fallback">')).toBe("OG fallback");
  });

  it("prefers name=description over og:description", () => {
    const html = '<meta property="og:description" content="og"><meta name="description" content="primary">';
    expect(metaDescriptionOf(html)).toBe("primary");
  });

  it("collapses whitespace and decodes entities", () => {
    expect(metaDescriptionOf('<meta name="description" content="a &amp; b\n   c">')).toBe("a & b c");
  });

  it("returns undefined when there is none, or it is empty", () => {
    expect(metaDescriptionOf("<html><body>no head</body></html>")).toBeUndefined();
    expect(metaDescriptionOf('<meta name="description" content="   ">')).toBeUndefined();
  });
});

// A YouTube video goes to the transcript ladder, never to Firecrawl or the HTTP
// GET: its watch page holds no transcript. yt-dlp is replaced by a runner.
describe("fetchAndExtract on a YouTube video", () => {
  const info = {
    id: "jNQXAC9IVRw",
    title: "Me at the zoo",
    channel: "jawed",
    upload_date: "20050424",
    duration: 19,
    webpage_url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    subtitles: { en: [] },
    automatic_captions: {},
  };
  const vtt = readFileSync(join(import.meta.dirname, "fixtures", "video", "zoo-manual.en.vtt"), "utf8");
  const run: VideoRunner = async (_cmd, args) => {
    if (args.includes("-J")) return { ok: true, status: 0, stdout: JSON.stringify(info), stderr: "" };
    const o = args[args.indexOf("-o") + 1]!;
    writeFileSync(join(o.slice(0, o.lastIndexOf("/")), "sub.en.vtt"), vtt);
    return { ok: true, status: 0, stdout: "", stderr: "" };
  };

  afterEach(() => {
    setVideoDeps();
    resetVideoLadderCache();
  });

  it("returns the timestamped transcript as a video document", async () => {
    setVideoDeps({ run, have: () => true });
    const httpFetch = vi.fn();
    vi.stubGlobal("fetch", httpFetch);
    const r = await fetchAndExtract("https://youtu.be/jNQXAC9IVRw", { firecrawl: "http://fc.test" });
    expect(httpFetch).not.toHaveBeenCalled();
    expect(r).toMatchObject({ documentType: "video", extractor: "manual-subs", title: "Me at the zoo", status: 200, finalUrl: info.webpage_url });
    expect(r.text).toContain("[00:01] All right, so here we are, in front of the elephants");
    expect(r.note).toBeUndefined();
  });

  it("names the reason when there is no transcript", async () => {
    setVideoDeps({ run: async () => ({ ok: false, status: 1, stdout: "", stderr: "ERROR: [youtube] x: Private video" }), have: () => true });
    const r = await fetchAndExtract("https://www.youtube.com/watch?v=jNQXAC9IVRw");
    expect(r).toMatchObject({ text: "", documentType: "video", status: 0 });
    expect(r.note).toBe("No transcript for https://www.youtube.com/watch?v=jNQXAC9IVRw: private video.");
  });

  it("reads a Vimeo link as a video, through its player", async () => {
    const calls: string[][] = [];
    setVideoDeps({
      run: async (_cmd, args) => {
        calls.push(args);
        if (args.includes("-J"))
          return {
            ok: true,
            status: 0,
            stdout: JSON.stringify({ ...info, id: "76979871", extractor_key: "Vimeo", webpage_url: "https://player.vimeo.com/video/76979871" }),
            stderr: "",
          };
        return run(_cmd, args);
      },
      have: () => true,
    });
    const r = await fetchAndExtract("https://vimeo.com/76979871");
    expect(r).toMatchObject({ documentType: "video", extractor: "manual-subs", finalUrl: "https://player.vimeo.com/video/76979871" });
    expect(calls[0]!.at(-1)).toBe("https://player.vimeo.com/video/76979871");
  });

  it("reads a post on a video host as a page when it holds no video", async () => {
    setVideoDeps({
      run: async () => ({ ok: false, status: 1, stdout: "", stderr: "ERROR: [twitter] 1: No video could be found in this tweet" }),
      have: () => true,
    });
    installFetchMock(
      routes([
        ["x.com/someone/status/1", { body: "<html><body><article><p>Just words in this post, a long enough sentence to keep.</p></article></body></html>" }],
      ]),
    );
    const r = await fetchAndExtract("https://x.com/someone/status/1");
    expect(r.documentType).toBeUndefined();
    expect(r.text).toContain("Just words in this post");
    expect(r.note).toContain("(no video at this URL (yt-dlp found none)); read as a page.");
  });

  it("reads a post as a page when yt-dlp is missing or wants a login, but keeps a pure video host's reason", async () => {
    installFetchMock(
      routes([["x.com/someone/status/2", { body: "<html><body><article><p>Another post with enough words to be kept as text.</p></article></body></html>" }]]),
    );
    setVideoDeps({ run: async () => ({ ok: false, status: 127, stdout: "", stderr: "", missing: true }), have: () => true });
    const r = await fetchAndExtract("https://x.com/someone/status/2");
    expect(r.text).toContain("Another post");
    expect(r.note).toContain("install yt-dlp");
    setVideoDeps({
      run: async () => ({ ok: false, status: 1, stdout: "", stderr: "ERROR: [vimeo] 1: The web client only works when logged-in." }),
      have: () => true,
    });
    const vimeo = await fetchAndExtract("https://vimeo.com/76979871");
    expect(vimeo).toMatchObject({ text: "", documentType: "video" });
    expect(vimeo.note).toContain("log in");
  });

  it("asks authorizeUrl before yt-dlp runs", async () => {
    const calls: string[] = [];
    setVideoDeps({
      run: async (cmd) => {
        calls.push(cmd);
        return { ok: true, status: 0, stdout: "{}", stderr: "" };
      },
      have: () => true,
    });
    const r = await fetchAndExtract("https://www.youtube.com/watch?v=jNQXAC9IVRw", { authorizeUrl: async () => false });
    expect(calls).toEqual([]);
    expect(r.note).toMatch(/^Refused/);
    // The check is the caller's — robots.txt, an origin rule, an address
    // policy — so the note does not claim to know which one said no.
    expect(r.note).not.toMatch(/public address/);
  });

  it("reports an authorizeUrl that throws on a video URL, as it does on a page", async () => {
    // Uncaught, it rejected fetchAndExtract — and with it a whole crawl, whose
    // pool stops at the first rejection.
    const calls: string[] = [];
    setVideoDeps({
      run: async (cmd) => {
        calls.push(cmd);
        return { ok: true, status: 0, stdout: "{}", stderr: "" };
      },
      have: () => true,
    });
    const r = await fetchAndExtract("https://www.youtube.com/watch?v=jNQXAC9IVRw", {
      authorizeUrl: async () => {
        throw new Error("resolver down");
      },
    });
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ text: "", status: 0 });
    expect(r.note).toMatch(/^Refused .*resolver down/);
  });
});
