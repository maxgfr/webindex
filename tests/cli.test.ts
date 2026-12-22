import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOL_FLAGS, COMMANDS, HELP, main, VALUE_FLAGS, webindexAdapter } from "../src/cli.js";
import { documentedFlags, EXIT_HUMAN, missingFromHelp } from "../src/cli-kit.js";
import { browserToolDecls } from "../src/browser/mcp.js";
import { createServer, ToolError } from "../src/mcp/server.js";
import { LATEST_PROTOCOL } from "../src/mcp/protocol.js";
import { STACK_SERVICES } from "../src/stack.js";
import { installFetchMock, routes } from "./fetchmock.js";
import { configure, envName } from "../src/brand.js";
import { resetOllamaProbe } from "../src/embed.js";
import { resetCacheMode } from "../src/cache.js";
import { resetHaveCache } from "../src/exec.js";
import { resetSearxngProbeCache } from "../src/search.js";
import { resetFirecrawlProbeCache } from "../src/firecrawl.js";
import { FIRECRAWL_LOCAL_VERSION } from "../src/firecrawl-pins.js";
import { resetVideoLadderCache, setVideoDeps } from "../src/video.js";

// Every stack service the engine knows, except `all` — the CLI spells that one
// `stack`. Derived rather than typed out, because a hand-written list is exactly
// how `semantic` stayed in STACK_SERVICES, in stackControl and in the README for
// four releases while the CLI had no route for it and no test noticed.
const SERVICE_ROUTES = STACK_SERVICES.filter((s) => s !== "all");

// The CLI is a program, so these drive main() directly and capture what it
// writes. The built binary is exercised separately by consumer-smoke; this suite
// is about argument handling and the shape of the output.
//
// Note main() is imported, which runs cli.ts's module-scope configure() once.
// tests/setup.ts reconfigures to the throwaway test brand in beforeEach, which
// runs after imports — so the test brand wins and nothing leaks between cases.

let out: string[];
let err: string[];
let dir: string;

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(process.stdout, "write").mockImplementation((c: any) => {
    out.push(String(c));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((c: any) => {
    err.push(String(c));
    return true;
  });
  dir = mkdtempSync(join(tmpdir(), "webindex-cli-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  // `fetch --refresh/--offline` set process-wide cache switches.
  resetCacheMode();
  // A "no embedding server" verdict stands for 30 s; a case that met one must
  // not hand it to the next.
  resetOllamaProbe();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => vi.restoreAllMocks());

const stdout = () => out.join("");
const stderr = () => err.join("");

/**
 * main() calls process.exit on a failure it prints itself, and sets
 * process.exitCode after printing a result (so a pipe gets all of it): catch
 * the one, read the other, and leave neither behind.
 */
async function run(argv: string[]): Promise<number> {
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`__exit__${code ?? 0}`);
  }) as never);
  process.exitCode = undefined;
  try {
    await main(argv);
    return Number(process.exitCode ?? 0);
  } catch (e) {
    const m = /^__exit__(\d+)$/.exec((e as Error).message);
    if (m) return Number(m[1]);
    throw e;
  } finally {
    exit.mockRestore();
    process.exitCode = undefined;
  }
}

/** A fetch that never answers, and rejects only once the caller's signal fires. */
function hangingFetch() {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
      }),
  );
}

// The article exceeds 30% of the visible page, so main-content isolation wins.
const articlePage = (consent = "") =>
  `<nav><a href="/">Home</a> <a href="/about">About</a></nav><article><h1>Rate limiting</h1><p>Token buckets smooth bursts. This sentence pads the article so the region is not tiny.</p>${consent}<p>Second paragraph with more words to pass the size gate of extractMainHtml.</p></article><footer>© Example</footer>`;

describe("help and version", () => {
  it("prints help with no arguments, and does not fail", async () => {
    expect(await run([])).toBe(0);
    expect(stdout()).toContain("webindex v");
    expect(stdout()).toContain("USAGE");
  });

  it("answers --help, -h and help identically", async () => {
    const shapes = [];
    for (const a of [["--help"], ["-h"], ["help"]]) {
      out = [];
      await run(a);
      shapes.push(stdout());
    }
    expect(new Set(shapes).size).toBe(1);
  });

  it("answers `<command> --help` with that command's usage and description", async () => {
    expect(await run(["fetch", "--help"])).toBe(0);
    const help = stdout();
    expect(help).toMatch(/^\s+webindex fetch <url>/m);
    expect(help).toMatch(/Fetch a URL and print the extracted text/);
    // Not every other command's, and not the environment table.
    expect(help).not.toMatch(/webindex search </);
    expect(help).not.toMatch(/ENVIRONMENT/);
    expect(help).toMatch(/webindex --help/);
  });

  it.each([
    ["fetch", ["--full-page", "--format markdown"]],
    ["extract", ["--full-page", "--format markdown"]],
  ])("explains in `%s --help` what its own flags do, not only in another command's paragraph", async (cmd, flags) => {
    // --full-page was explained only under extract ("For both, …"), so
    // `fetch --help` listed it in the usage line and never said what it did.
    expect(await run([cmd, "--help"])).toBe(0);
    const described = stdout().split("\n\n")[2] ?? "";
    for (const flag of flags) expect(described, flag).toContain(flag);
  });

  it("gives every command a help of its own", async () => {
    for (const cmd of [...SERVICE_ROUTES, "search", "prs", "stack", "skill", "doctor", "hybrid", "browser"]) {
      out = [];
      expect(await run([cmd, "--help"]), cmd).toBe(0);
      expect(stdout(), cmd).toMatch(new RegExp(`^\\s+webindex ${cmd}\\b`, "m"));
      expect(stdout().split("\n").length, cmd).toBeLessThan(40);
    }
  });

  it("names every browser tool in `mcp --help`, and where their arguments are", async () => {
    expect(await run(["mcp", "--help"])).toBe(0);
    const help = stdout();
    for (const t of browserToolDecls()) expect(help, t.name).toMatch(new RegExp(`\\b${t.name}\\b`));
    expect(help).toContain("references/browser.md");
    expect(help.split("\n").length).toBeLessThan(40);
  });

  it("documents exit 3 (a human is needed) and browser text in `browser --help`", async () => {
    expect(EXIT_HUMAN).toBe(3);
    expect(await run(["browser", "--help"])).toBe(0);
    const help = stdout();
    expect(help).toMatch(/^\s+webindex browser\s+text \[<ref> \| --selector <css>\] \[--markdown\] \[--max-chars <n>\]/m);
    expect(help).toMatch(/Exit 3/);
  });

  it("prints a bare semver for version", async () => {
    await run(["version"]);
    expect(stdout().trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("documents every command it actually dispatches", async () => {
    // This started life as the opposite assertion — `search` was advertised
    // nowhere because the engine could not do it. Now it can, so the gate
    // flips: help and dispatch must not drift apart in either direction.
    await run(["--help"]);
    const help = stdout();
    for (const cmd of [
      "search",
      "fetch",
      "extract",
      "rank",
      "repo",
      "issues",
      "prs",
      "releases",
      "tags",
      "package",
      "meta",
      "robots",
      "sitemap",
      "feed",
      "mcp",
      ...SERVICE_ROUTES,
      "stack",
      "cache",
      "doctor",
      "version",
    ]) {
      expect(help, cmd).toMatch(new RegExp(`^\\s+webindex ${cmd}\\b`, "m"));
    }
  });

  it("exits 2 on a malformed browser command, naming the action's usage", async () => {
    expect(await run(["browser", "click"])).toBe(2);
    expect(stderr()).toMatch(/usage: \S+ browser click <ref>/);
    err = [];
    expect(await run(["browser", "wait", "--text", "a", "--gone", "b"])).toBe(2);
    expect(await run(["browser"])).toBe(2);
  });

  it("routes every service the engine declares, not a hand-written subset", async () => {
    // The inverse of the assertion above, and the one that was missing: HELP
    // could stay honest while the dispatch quietly knew fewer commands. Both
    // branches exit 2 now, so the `usage:` line is what tells them apart: an
    // unrouted name falls through to unknown-command, which does not print it.
    for (const cmd of SERVICE_ROUTES) {
      out = [];
      err = [];
      expect(await run([cmd, "restart"]), cmd).toBe(2);
      expect(stderr(), cmd).toMatch(/usage: webindex/);
    }
  });
});

describe("search", () => {
  const up = (body: unknown) => {
    const spy = vi.fn(async (input: any) => {
      const url = String(input);
      const payload = url.includes("/search") ? JSON.stringify(body) : "ok";
      return new Response(payload, { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", spy);
    return spy;
  };

  it("prints one hit per block, and keeps the notes off stdout", async () => {
    // `webindex search q | head` has to be a usable URL list, so the reason a
    // result set is short goes to stderr rather than into the middle of it.
    up({ results: [{ url: "https://a.test/1", title: "First", content: "About one" }], unresponsive_engines: [["google", "429"]] });
    expect(await run(["search", "rate", "limiting", "--searxng", "http://sxcli.test"])).toBe(0);
    expect(stdout()).toContain("First\n  https://a.test/1");
    expect(stdout()).not.toContain("throttled");
    expect(stderr()).toContain("throttled");
  });

  it("treats the words before a flag as one query, not several", async () => {
    const spy = up({ results: [] });
    await run(["search", "rate", "limiting", "--limit", "3", "--searxng", "http://sxcli2.test"]);
    const asked = spy.mock.calls.map((c) => String(c[0])).find((u) => u.includes("q="))!;
    expect(asked).toContain("q=rate%20limiting");
    expect(asked).not.toContain("q=rate%20limiting%203");
  });

  it("emits machine-readable hits with --json", async () => {
    up({ results: [{ url: "https://a.test/1", title: "First", content: "c" }] });
    await run(["search", "q", "--json", "--searxng", "http://sxcli3.test"]);
    const parsed = JSON.parse(stdout());
    expect(parsed.hits[0]).toMatchObject({ url: "https://a.test/1", via: "searxng" });
    // What each rung did, for a script that must tell "blocked" from "empty".
    expect(parsed.searched).toBe(true);
    expect(parsed.rungs[0]).toEqual({ rung: "searxng", outcome: "hits", hits: 1 });
  });

  it("exits non-zero when it found nothing, so a script can tell", async () => {
    up({ results: [] });
    expect(await run(["search", "q", "--searxng", "http://sxcli4.test"])).toBe(1);
    expect(stderr()).toContain("stack up");
  });

  it("takes --region, and hands SearXNG the language-region pair", async () => {
    // locale.ts documents `--region wt` as the opt-out, and the CLI rejected
    // --region as an unknown flag.
    const spy = up({ results: [] });
    expect(await run(["search", "q", "--lang", "fr", "--region", "ca", "--searxng", "http://sxcli5.test"])).toBe(1);
    const asked = spy.mock.calls.map((c) => String(c[0])).find((u) => u.includes("/search?"))!;
    expect(new URL(asked).searchParams.get("language")).toBe("fr-CA");
  });

  it("holds the whole search to --timeout", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const t0 = performance.now();
    try {
      expect(await run(["search", "q", "--engine", "ddg", "--timeout", "150"])).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(performance.now() - t0).toBeLessThan(3000); // not DuckDuckGo's 12 s
    expect(stderr()).toMatch(/DuckDuckGo unreachable \(timed out after \d+ ms\)/);
    expect(await run(["search", "q", "--timeout", "0"])).toBe(2);
  });

  it("asks for a query rather than searching for nothing", async () => {
    expect(await run(["search"])).toBe(2);
    expect(stderr()).toContain("usage: webindex search");
  });
});

describe("extract", () => {
  it("keeps short cookie prose while dropping consent actions by default", async () => {
    const f = join(dir, "cookie-article.html");
    writeFileSync(f, articlePage("<p>HTTP cookies persist between requests.</p><p>Accept all cookies</p>"));
    expect(await run(["extract", f, "--json"])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.text).toContain("HTTP cookies persist between requests.");
    expect(result.text).not.toContain("Accept all cookies");
    expect(result.consentDropped).toBe(1);
  });

  it.each([false, true])("keeps the whole HTML page only when fullPage is %s", async (fullPage) => {
    const f = join(dir, "page.html");
    writeFileSync(f, articlePage() + "<aside>Related reading</aside>");
    expect(await run(["extract", f, "--json", ...(fullPage ? ["--full-page"] : [])])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.text).toContain("# Rate limiting");
    for (const chrome of ["Home", "About", "© Example", "Related reading"]) {
      expect(result.text.includes(chrome)).toBe(fullPage);
    }
    expect(result).toMatchObject({ fullPage, consentDropped: 0 });
  });

  it.each([false, true])("drops and counts consent lines unless fullPage is %s", async (fullPage) => {
    const f = join(dir, "consent.html");
    writeFileSync(f, articlePage("<p>Accept all cookies</p><p>Manage preferences</p>"));
    expect(await run(["extract", f, "--json", ...(fullPage ? ["--full-page"] : [])])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.text).toContain("Token buckets");
    expect(result.text).toContain("Second paragraph");
    expect(result.text.includes("Accept all cookies")).toBe(fullPage);
    expect(result.text.includes("Manage preferences")).toBe(fullPage);
    expect(result).toMatchObject({ fullPage, consentDropped: fullPage ? 0 : 2 });
  });

  it("counts the hidden text it leaves out, and says so", async () => {
    const f = join(dir, "hidden.html");
    writeFileSync(f, articlePage("<p hidden>Not shown.</p>"));
    expect(await run(["extract", f, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ hiddenDropped: { parts: 1, chars: 9 }, note: expect.stringContaining("Left out 1 hidden part") });
    expect(await run(["extract", f])).toBe(0);
    expect(stderr()).toContain("Left out 1 hidden part of the page (9 characters)");
  });

  it("writes Markdown with --format markdown, isolated and consent-filtered like text", async () => {
    const f = join(dir, "page.html");
    const extra = '<p>See <a href="https://x.test/ref">the reference</a> and run <code>npm i</code>.</p><p>Accept all cookies</p>';
    writeFileSync(f, `<html><head><base href="https://docs.test/v1/"></head><body>${articlePage(extra)}<p><a href="guide">Guide</a></p></body></html>`);
    expect(await run(["extract", f, "--format", "markdown", "--json"])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.text).toContain("# Rate limiting");
    expect(result.text).toContain("See [the reference](https://x.test/ref) and run `npm i`.");
    expect(result.text).not.toMatch(/Home|About|Accept all cookies/);
    expect(result.consentDropped).toBe(1);
    out = [];
    // A saved page's own <base href> is the one address it can resolve against.
    expect(await run(["extract", f, "--format", "markdown", "--full-page"])).toBe(0);
    expect(stdout()).toContain("[Home](https://docs.test/)");
    expect(stdout()).toContain("[Guide](https://docs.test/v1/guide)");
  });

  it("keeps plain text and documents as they are under --format markdown", async () => {
    const f = join(dir, "notes.txt");
    writeFileSync(f, "a *literal* note");
    expect(await run(["extract", f, "--format", "markdown"])).toBe(0);
    expect(stdout()).toBe("a *literal* note\n");
  });

  it("refuses a --format it does not know", async () => {
    const f = join(dir, "page.html");
    writeFileSync(f, articlePage());
    expect(await run(["extract", f, "--format", "html"])).toBe(2);
    expect(stderr()).toMatch(/--format expects text or markdown, got "html"/);
  });

  it("isolates main HTML content and reports extraction options in JSON", async () => {
    const f = join(dir, "page.html");
    writeFileSync(f, articlePage());
    expect(await run(["extract", f, "--json"])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.text).toContain("# Rate limiting");
    expect(result.text).toContain("Token buckets");
    expect(result.text).not.toMatch(/About|Home|© Example/);
    expect(result).toMatchObject({ fullPage: false, consentDropped: 0 });
  });

  const latin1Html = (charset: string) =>
    Buffer.concat([
      Buffer.from(`<html><head><meta charset="${charset}"></head><body><p>Une réponse déjà validée `, "latin1"),
      Buffer.from([0x97]), // The em dash is Windows-1252, outside Node's latin1 encoding.
      Buffer.from(" coûts</p></body></html>", "latin1"),
    ]);

  it.each([
    ["latin1-meta.html", "iso-8859-1"],
    ["latin1-stale-utf8-meta.html", "utf-8"],
  ])("decodes %s before extracting HTML", async (name, charset) => {
    const f = join(dir, name);
    writeFileSync(f, latin1Html(charset));
    expect(await run(["extract", f, "--json"])).toBe(0);
    expect(JSON.parse(stdout()).text).toBe("Une réponse déjà validée — coûts");
  });

  it("decodes UTF-16LE HTML with a BOM", async () => {
    const f = join(dir, "utf16.html");
    writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<p>Bonjour à tous</p>", "utf16le")]));
    expect(await run(["extract", f, "--json"])).toBe(0);
    expect(JSON.parse(stdout()).text).toBe("Bonjour à tous");
  });

  it("decodes Latin-1 HTML through the MCP extract tool too", async () => {
    const f = join(dir, "latin1-meta.html");
    writeFileSync(f, latin1Html("iso-8859-1"));
    const r = await webindexAdapter().callTool("webindex_extract", { path: f });
    expect(r.text).toBe("Une réponse déjà validée — coûts\n\n---\nextractor: native");
  });

  it("reads an HTML file as clean text", async () => {
    const f = join(dir, "page.html");
    writeFileSync(f, "<html><body><article><h1>Rate limiting</h1><p>Token buckets smooth bursts.</p></article></body></html>");
    expect(await run(["extract", f])).toBe(0);
    expect(stdout()).toContain("Rate limiting");
    expect(stdout()).toContain("Token buckets");
    expect(stdout()).not.toContain("<article>");
  });

  it("passes plain text through untouched", async () => {
    const f = join(dir, "notes.txt");
    writeFileSync(f, "just some notes");
    await run(["extract", f]);
    expect(stdout().trim()).toBe("just some notes");
  });

  it("reports which rung produced the text under --json", async () => {
    const f = join(dir, "page.html");
    writeFileSync(f, "<html><body><p>hello</p></body></html>");
    await run(["extract", f, "--json"]);
    const j = JSON.parse(stdout());
    expect(j).toMatchObject({ file: "page.html", extractor: "native" });
    expect(j.chars).toBeGreaterThan(0);
  });

  it("fails with a readable message on a missing file", async () => {
    expect(await run(["extract", join(dir, "nope.html")])).toBe(1);
    expect(stderr()).toMatch(/cannot read/);
  });

  it("needs a path", async () => {
    expect(await run(["extract"])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex extract/);
  });
});

describe("fetch argument handling", () => {
  it.each([false, true])("fetches main content with consent counts unless fullPage is %s", async (fullPage) => {
    installFetchMock(routes([["x.test/page", { body: articlePage("<p>Accept all cookies</p>"), contentType: "text/html" }]]));
    try {
      expect(await run(["fetch", "https://x.test/page", "--json", ...(fullPage ? ["--full-page"] : [])])).toBe(0);
      const result = JSON.parse(stdout());
      expect(result.text).toContain("# Rate limiting");
      expect(result.text).toContain("Token buckets");
      expect(result.text.includes("About")).toBe(fullPage);
      expect(result.text.includes("Accept all cookies")).toBe(fullPage);
      expect(result).toMatchObject({ fullPage, consentDropped: fullPage ? 0 : 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["fetch", "extract"])("reports zero consent drops for non-HTML through %s", async (command) => {
    const text = "Accept all cookies\nManage preferences";
    const f = join(dir, "notes.txt");
    writeFileSync(f, text);
    installFetchMock(routes([["x.test/notes.txt", { body: text, contentType: "text/plain" }]]));
    try {
      expect(await run([command, command === "fetch" ? "https://x.test/notes.txt" : f, "--json"])).toBe(0);
      expect(JSON.parse(stdout())).toMatchObject({ text, fullPage: false, consentDropped: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says on stderr what it had to say about the text it printed", async () => {
    // The note reached --json and the MCP trailer, and was dropped here: a PDF
    // link that served a login page printed that page's text as the document.
    installFetchMock(routes([["x.test/paper.pdf", { body: articlePage(), contentType: "text/html" }]]));
    try {
      expect(await run(["fetch", "https://x.test/paper.pdf"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stdout()).toContain("Token buckets");
    expect(stdout()).not.toMatch(/looked like a PDF/);
    expect(stderr()).toMatch(/looked like a PDF but the server returned HTML/);
  });

  it("gives up on a silent host after --timeout, and says so", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    try {
      expect(await run(["fetch", "https://blackhole.test/page", "--timeout", "5"])).toBe(1);
      expect(stderr()).toMatch(/timed out after 5 ms/);
      err = [];
      expect(await run(["changed", "https://blackhole.test/page", "--etag", '"a"', "--timeout", "5"])).toBe(1);
      expect(stderr()).toMatch(/timed out after 5 ms/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reuses a cached page only when asked to with --cache", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "cache");
    const spy = installFetchMock(routes([["x.test/page", { body: articlePage(), contentType: "text/html" }]]));
    try {
      expect(await run(["fetch", "https://x.test/page"])).toBe(0);
      expect(await run(["fetch", "https://x.test/page"])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(2); // opt-in: no flag, no cache
      expect(await run(["fetch", "https://x.test/page", "--cache"])).toBe(0);
      out = [];
      expect(await run(["fetch", "https://x.test/page", "--cache", "--json"])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(JSON.parse(stdout())).toMatchObject({ cached: true });
      out = [];
      expect(await run(["fetch", "https://x.test/page", "--refresh", "--json"])).toBe(0);
      expect(spy).toHaveBeenCalledTimes(4);
      expect(JSON.parse(stdout())).toMatchObject({ cached: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serves only what the cache holds with --offline", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "cache");
    const spy = installFetchMock(routes([["x.test/page", { body: articlePage(), contentType: "text/html" }]]));
    try {
      expect(await run(["fetch", "https://x.test/other", "--offline"])).toBe(1);
      expect(stderr()).toMatch(/not in the cache/);
      expect(spy).not.toHaveBeenCalled();
      expect(await run(["fetch", "https://x.test/page", "--cache"])).toBe(0);
      out = [];
      expect(await run(["fetch", "https://x.test/page", "--offline"])).toBe(0);
      expect(stdout()).toContain("Token buckets");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await run(["fetch", "https://x.test/page", "--offline", "--refresh"])).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("takes --human, and --human-timeout only with it", async () => {
    // Long enough to be a page: a thin one would turn the browser on (--human implies the fallback) and launch a real one.
    const long = articlePage(`<p>${"Token buckets refill at a fixed rate and spend one token per request. ".repeat(8)}</p>`);
    installFetchMock(routes([["x.test/page", { body: long, contentType: "text/html" }]]));
    try {
      // A page with no wall in front of it never needs the browser, let alone a human.
      expect(await run(["fetch", "https://x.test/page", "--human", "--human-timeout", "30"])).toBe(0);
      expect(stdout()).toContain("Token buckets");
      expect(await run(["fetch", "https://x.test/page", "--human-timeout", "30"])).toBe(2);
      expect(stderr()).toMatch(/--human-timeout goes with --human/);
      expect(await run(["fetch", "https://x.test/page", "--human", "--human-timeout", "0"])).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says where the text came from after redirects, and what the page calls itself", async () => {
    const body = `<html><head><link rel="canonical" href="https://x.test/canonical"></head><body>${articlePage()}</body></html>`;
    installFetchMock(() => ({ body, contentType: "text/html", url: "https://x.test/final" }));
    try {
      expect(await run(["fetch", "https://x.test/start", "--json"])).toBe(0);
      expect(JSON.parse(stdout())).toMatchObject({ url: "https://x.test/start", finalUrl: "https://x.test/final", canonical: "https://x.test/canonical" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prints Markdown with --format markdown, links absolute against the page's address", async () => {
    const body = articlePage('<p>Read <a href="/docs/limits">the limits</a>.</p>');
    installFetchMock(() => ({ body, contentType: "text/html", url: "https://x.test/blog/post" }));
    try {
      expect(await run(["fetch", "https://x.test/start", "--format", "markdown"])).toBe(0);
      expect(stdout()).toContain("# Rate limiting");
      expect(stdout()).toContain("Read [the limits](https://x.test/docs/limits).");
      out = [];
      expect(await run(["fetch", "https://x.test/start", "--format", "text"])).toBe(0);
      expect(stdout()).toContain("Read the limits.");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(await run(["fetch", "https://x.test/start", "--format", "md"])).toBe(2);
    expect(stderr()).toMatch(/--format expects text or markdown, got "md"/);
  });

  it("caches a Markdown read apart from a text one", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "cache");
    const spy = installFetchMock(routes([["x.test/page", { body: articlePage("<p>A <em>point</em>.</p>"), contentType: "text/html" }]]));
    try {
      expect(await run(["fetch", "https://x.test/page", "--cache"])).toBe(0);
      out = [];
      expect(await run(["fetch", "https://x.test/page", "--cache", "--format", "markdown", "--json"])).toBe(0);
      expect(JSON.parse(stdout())).toMatchObject({ cached: false });
      expect(JSON.parse(stdout()).text).toContain("A *point*.");
      out = [];
      expect(await run(["fetch", "https://x.test/page", "--offline", "--format", "markdown"])).toBe(0);
      expect(stdout()).toContain("A *point*.");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a --timeout that is not a positive whole number", async () => {
    expect(await run(["fetch", "https://x.test/page", "--timeout", "0"])).toBe(2);
    expect(await run(["fetch", "https://x.test/page", "--timeout", "soon"])).toBe(2);
  });

  it("refuses a non-http argument rather than guessing", async () => {
    expect(await run(["fetch", "example.com"])).toBe(2);
    expect(stderr()).toMatch(/http\(s\) URL/);
  });

  it("points a file on disk at extract", async () => {
    const path = join(dir, "page.html");
    writeFileSync(path, "<p>hi</p>");
    expect(await run(["fetch", path])).toBe(2);
    expect(stderr()).toMatch(/`webindex extract/);
  });

  it("needs a url", async () => {
    expect(await run(["fetch"])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex fetch/);
  });

  it("does not mistake a flag for the url", async () => {
    expect(await run(["fetch", "--json"])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex fetch/);
  });
});

describe("fetch with several URLs", () => {
  const page = (marker: string) => articlePage(`<p>Marker ${marker}.</p>`);
  const letter = (url: string) => url.slice(-1);
  /** A fetch that answers after `delay(url)` ms, counting how many are in flight at once. */
  const timedFetch = (delay: (url: string) => number, status: (url: string) => number = () => 200) => {
    const seen = { inFlight: 0, peak: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        seen.peak = Math.max(seen.peak, ++seen.inFlight);
        await new Promise((r) => setTimeout(r, delay(url)));
        seen.inFlight--;
        const code = status(url);
        return new Response(code === 200 ? page(letter(url)) : "gone", { status: code, headers: { "content-type": "text/html" } });
      }),
    );
    return seen;
  };

  it("prints each page under its own header, in the order given however they finish", async () => {
    timedFetch((url) => (url.endsWith("/a") ? 40 : 0));
    try {
      expect(await run(["fetch", "https://x.test/a", "https://x.test/b", "https://x.test/c"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    const o = stdout();
    expect(o.startsWith("==> https://x.test/a <==\n")).toBe(true);
    const at = (s: string) => o.indexOf(s);
    expect(at("Marker a")).toBeLessThan(at("\n\n==> https://x.test/b <==\n"));
    expect(at("Marker b")).toBeLessThan(at("\n\n==> https://x.test/c <==\n"));
    expect(o).toContain("Marker c");
    expect(o.match(/^==> /gm)).toHaveLength(3);
  });

  it("answers --json with an array, one entry per URL in order, the failures included", async () => {
    timedFetch(
      () => 0,
      (url) => (url.endsWith("/b") ? 404 : 200),
    );
    try {
      expect(await run(["fetch", "https://x.test/a", "https://x.test/b", "--json", "--format", "markdown"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    const results = JSON.parse(stdout());
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ url: "https://x.test/a", status: 200, fullPage: false });
    expect(results[0].text).toContain("Marker a");
    expect(results[1]).toMatchObject({ url: "https://x.test/b", status: 404, text: "", chars: 0 });
    expect(results[1].note).toMatch(/Could not fetch/);
  });

  it("names each failure on stderr, and succeeds when any page was read", async () => {
    timedFetch(
      () => 0,
      (url) => (url.endsWith("/b") ? 404 : 200),
    );
    try {
      expect(await run(["fetch", "https://x.test/a", "https://x.test/b"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stdout()).toContain("Marker a");
    expect(stdout()).not.toContain("https://x.test/b");
    expect(stderr()).toMatch(/nothing readable at https:\/\/x\.test\/b — Could not fetch/);
  });

  it("fails when every URL failed, naming each", async () => {
    timedFetch(
      () => 0,
      () => 404,
    );
    try {
      expect(await run(["fetch", "https://x.test/a", "https://x.test/b"])).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stdout()).toBe("");
    expect(stderr()).toMatch(/nothing readable at https:\/\/x\.test\/a/);
    expect(stderr()).toMatch(/nothing readable at https:\/\/x\.test\/b/);
    expect(stderr()).toMatch(/none of the 2 URLs/);
  });

  it.each([
    [undefined, 4],
    ["2", 2],
  ])("keeps at most %s (default 4) in flight", async (width, peak) => {
    if (width) process.env[envName("FETCH_CONCURRENCY")] = width;
    const seen = timedFetch(() => 15);
    try {
      expect(await run(["fetch", ...["a", "b", "c", "d", "e", "f"].map((l) => `https://x.test/${l}`), "--json"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(seen.peak).toBe(peak);
    expect(JSON.parse(stdout()).map((r: { url: string }) => r.url)).toEqual(["a", "b", "c", "d", "e", "f"].map((l) => `https://x.test/${l}`));
  });

  it("refuses the whole list, before fetching anything, when one is not an http(s) URL", async () => {
    const seen = timedFetch(() => 0);
    try {
      // A wrong invocation, not a failed read: exit 2, as the taxonomy says.
      expect(await run(["fetch", "https://x.test/a", "example.com"])).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stderr()).toMatch(/fetch needs an http\(s\) URL, got "example\.com"/);
    expect(seen.peak).toBe(0);
  });

  it("prints a single page exactly as it always did: no header, an object for --json", async () => {
    timedFetch(() => 0);
    try {
      expect(await run(["fetch", "https://x.test/a"])).toBe(0);
      expect(stdout()).not.toContain("==>");
      expect(stdout().startsWith("# Rate limiting\n")).toBe(true);
      out = [];
      expect(await run(["fetch", "https://x.test/a", "--json"])).toBe(0);
      expect(Array.isArray(JSON.parse(stdout()))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("doctor", () => {
  it("reports every optional helper without needing any of them", async () => {
    process.env.WEBINDEX_TEST_FIRECRAWL = "off";
    expect(await run(["doctor"])).toBe(0);
    const s = stdout();
    expect(s).toMatch(/firecrawl/);
    expect(s).toMatch(/pdf rungs/);
    expect(s).toMatch(/doc rungs/);
    expect(s).toMatch(/ocr/);
  });

  // It printed the enabled list as "available": pdftotext when it was not
  // installed, firecrawl when it was unreachable, and nothing about the npx
  // rungs downloading on first use or failing offline.
  it("says what each rung will actually do on this machine", async () => {
    process.env[envName("FIRECRAWL")] = "off";
    delete process.env[envName("PDF_ENGINE")];
    delete process.env[envName("DOC_ENGINE")];
    vi.stubEnv("PATH", join(dir, "no-tools-here"));
    resetHaveCache();
    try {
      expect(await run(["doctor"])).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      resetHaveCache();
    }
    const s = stdout();
    expect(s).toMatch(/pdf rungs {3}pdf-inspector {2}npx not found\n/);
    expect(s).toMatch(/^ {14}firecrawl {6}disabled$/m);
    expect(s).toMatch(/^ {14}pdftotext {6}not installed$/m);
    expect(s).toMatch(/^ {14}native {9}built-in$/m);
    expect(s).toContain(`ocr            off (${envName("OCR_MAX")}=0)`);
    expect(s).toMatch(/doc rungs {3}anydoc {9}npx not found\n/);
    expect(s).toMatch(/^ {14}builtin {8}built-in \(OOXML and OpenDocument\)$/m);
  });

  it("does not report a notebook server on SearXNG's default port as SearXNG", async () => {
    // 8888 is Jupyter's default port too. SearXNG's /healthz answers "OK".
    process.env[envName("FIRECRAWL")] = "off";
    delete process.env[envName("SEARXNG")];
    installFetchMock(() => ({ status: 200, body: "<html><title>Jupyter Server</title></html>", contentType: "text/html" }));
    try {
      expect(await run(["doctor"])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      resetSearxngProbeCache();
    }
    expect(stdout()).toMatch(/searxng {5}not reachable at http:\/\/localhost:8888/);
  });

  it("answers as JSON on demand: each service and each rung, as data", async () => {
    // --json was accepted and ignored; a script asking what this machine can
    // do had to parse the aligned text.
    process.env[envName("FIRECRAWL")] = "off";
    process.env[envName("OLLAMA")] = "off";
    process.env[envName("QDRANT")] = "off";
    expect(await run(["doctor", "--json"])).toBe(0);
    const j = JSON.parse(stdout());
    expect(j.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(j.services.searxng).toEqual({ state: "disabled" });
    expect(j.services.firecrawl).toEqual({ state: "disabled" });
    expect(j.services.ollama).toEqual({ state: "disabled" });
    expect(j.rungs.pdf).toContainEqual({ id: "native", enabled: true, state: "built-in" });
    expect(j.rungs.pdf).toContainEqual({ id: "pdf-inspector", enabled: false, state: `off (${envName("PDF_ENGINE")}=native)` });
    expect(j.rungs.doc.map((r: { id: string }) => r.id)).toEqual(["anydoc", "firecrawl", "builtin"]);
  });

  it("says whether Firecrawl Local would start on first use, and starts nothing itself", async () => {
    delete process.env[envName("FIRECRAWL")];
    process.env[envName("SEARXNG")] = "off";
    process.env[envName("OLLAMA")] = "off";
    process.env[envName("QDRANT")] = "off";
    const spy = installFetchMock((url) => {
      if (url.startsWith("http://localhost:3002")) throw new TypeError("fetch failed: connect ECONNREFUSED");
      return undefined;
    });
    vi.stubEnv("PATH", join(dir, "no-tools-here"));
    try {
      // tests/setup.ts turns it off.
      expect(await run(["doctor"])).toBe(0);
      expect(stdout()).toMatch(new RegExp(`^ {14}auto-start off — ${envName("FIRECRAWL_AUTOSTART")}=0$`, "m"));
      delete process.env[envName("FIRECRAWL_AUTOSTART")];
      process.env[envName("FIRECRAWL_ENGINE")] = "auto";
      resetFirecrawlProbeCache();
      out = [];
      expect(await run(["doctor"])).toBe(0);
      expect(stdout()).toMatch(/^ {14}auto-start on, but firecrawl-local is not on PATH/m);
      resetFirecrawlProbeCache();
      out = [];
      expect(await run(["doctor", "--json"])).toBe(0);
      expect(JSON.parse(stdout()).services.firecrawl).toEqual({
        state: "unreachable",
        base: "http://localhost:3002",
        autostart: { enabled: true, binary: false },
      });
      // Read-only: it asked the port, and never its /health nor anything else.
      expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("http://localhost:3002"))).toEqual(
        expect.arrayContaining(["http://localhost:3002/"]),
      );
      expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("/health"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      resetFirecrawlProbeCache();
    }
  });

  it.skipIf(process.platform === "win32")("says which firecrawl-local runs, which is installed, and which this release was validated with", async () => {
    delete process.env[envName("FIRECRAWL")];
    process.env[envName("SEARXNG")] = "off";
    process.env[envName("OLLAMA")] = "off";
    process.env[envName("QDRANT")] = "off";
    installFetchMock((url) => {
      if (url.startsWith("http://localhost:3002")) throw new TypeError("fetch failed: connect ECONNREFUSED");
      return undefined;
    });
    // A stand-in binary on PATH, older than any pin, that a package manager
    // (not cargo) put there. tests/setup.ts turns the auto-update off.
    const bin = join(dir, "fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "firecrawl-local"), '#!/bin/sh\necho "firecrawl-local 0.0.0"\n');
    chmodSync(join(bin, "firecrawl-local"), 0o755);
    vi.stubEnv("PATH", bin);
    try {
      expect(await run(["doctor"])).toBe(0);
      expect(stdout()).toMatch(
        new RegExp(
          `^ {14}versions firecrawl-local not running, 0\\.0\\.0 installed, ${FIRECRAWL_LOCAL_VERSION.replaceAll(".", "\\.")} validated — update: cargo install firecrawl-local --version ${FIRECRAWL_LOCAL_VERSION.replaceAll(".", "\\.")} --locked \\(auto-update off: ${envName("FIRECRAWL_AUTOUPDATE")}=0\\)$`,
          "m",
        ),
      );
      resetFirecrawlProbeCache();
      out = [];
      expect(await run(["doctor", "--json"])).toBe(0);
      expect(JSON.parse(stdout()).services.firecrawl.local).toMatchObject({
        installed: "0.0.0",
        validated: FIRECRAWL_LOCAL_VERSION,
        state: "update-available",
        restartPending: false,
        autoUpdate: { enabled: false, why: `${envName("FIRECRAWL_AUTOUPDATE")}=0` },
        command: `cargo install firecrawl-local --version ${FIRECRAWL_LOCAL_VERSION} --locked`,
      });
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      resetFirecrawlProbeCache();
    }
  });

  it("reports the browser layer without creating the browser home", async () => {
    const home = join(mkdtempSync(join(tmpdir(), "wi-doc-browser-")), "home");
    process.env[envName("BROWSER_DIR")] = home;
    try {
      expect(await run(["doctor", "--json"])).toBe(0);
      const j = JSON.parse(stdout());
      expect(j.browser.home).toBe(home);
      expect(j.browser.session).toEqual({ state: "none" });
      expect(j.browser.fetch.concurrency).toBeGreaterThanOrEqual(1);
      expect(existsSync(home)).toBe(false);
      expect(await run(["doctor"])).toBe(0);
      expect(stdout()).toMatch(/browser {5}/);
      expect(existsSync(home)).toBe(false);
    } finally {
      delete process.env[envName("BROWSER_DIR")];
    }
  });

  describe("video rungs", () => {
    const ytdlp = (version: string | undefined) =>
      setVideoDeps({
        run: async () =>
          version ? { ok: true, status: 0, stdout: `${version}\n`, stderr: "" } : { ok: false, status: 127, stdout: "", stderr: "", missing: true },
        have: (cmd) => cmd === "ffmpeg",
      });
    afterEach(() => setVideoDeps());

    it("shows yt-dlp's age, flags an old release, and what whisper lacks", async () => {
      process.env[envName("FIRECRAWL")] = "off";
      ytdlp("2020.01.01");
      expect(await run(["doctor"])).toBe(0);
      const s = stdout();
      expect(s).toMatch(/video rungs {1}manual-subs {4}yt-dlp 2020\.01\.01 \(\d+ days old — update it: `yt-dlp -U`/);
      expect(s).toMatch(/^ {14}whisper {8}unavailable \(uvx: no, ffmpeg: yes\)$/m);
    });

    it("answers as JSON under rungs.video, and names what switched a rung off", async () => {
      process.env[envName("FIRECRAWL")] = "off";
      process.env[envName("VIDEO_ENGINES")] = "auto-subs";
      ytdlp(undefined);
      try {
        expect(await run(["doctor", "--json"])).toBe(0);
      } finally {
        delete process.env[envName("VIDEO_ENGINES")];
      }
      const j = JSON.parse(stdout());
      expect(j.rungs.video).toEqual([
        { id: "auto-subs", enabled: true, state: "yt-dlp not installed" },
        { id: "manual-subs", enabled: false, state: `off (${envName("VIDEO_ENGINES")}=auto-subs)` },
        { id: "whisper", enabled: false, state: `off (${envName("VIDEO_ENGINES")}=auto-subs)` },
      ]);
      expect(j.ytdlp).toEqual({ state: "not installed" });
    });
  });

  it("lists a rung the environment switched off, and which variable did it", async () => {
    process.env[envName("FIRECRAWL")] = "off";
    process.env[envName("NO_NPX")] = "1";
    delete process.env[envName("PDF_ENGINE")];
    expect(await run(["doctor"])).toBe(0);
    const s = stdout();
    expect(s).toContain(`pdf-inspector  off (${envName("NO_NPX")})`);
    expect(s).toContain(`anydoc         off (${envName("DOC_ENGINE")}=none)`);
    expect(s).toMatch(/pdf rungs {3}firecrawl/);
  });

  it("does not blame an engine list the ladder ignored", async () => {
    // A list naming no known rung is warned about and ignored — the full
    // ladder runs, minus what NO_NPX removed — so NO_NPX is what switched the
    // npx rungs off, not the list.
    process.env[envName("FIRECRAWL")] = "off";
    process.env[envName("NO_NPX")] = "1";
    process.env[envName("PDF_ENGINE")] = "bogus";
    process.env[envName("DOC_ENGINE")] = " , ";
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(await run(["doctor"])).toBe(0);
      const [pdfRows, docRows] = stdout().split("doc rungs");
      expect(pdfRows).toContain(`pdf-inspector  off (${envName("NO_NPX")})`);
      expect(pdfRows).toContain(`anydoc         off (${envName("NO_NPX")})`);
      expect(docRows).toContain(`anydoc         off (${envName("NO_NPX")})`);
      expect(stdout()).not.toMatch(/_(?:PDF|DOC)_ENGINE=/);
      out.length = 0;
      expect(await run(["doctor", "--json"])).toBe(0);
      const j = JSON.parse(stdout());
      expect(j.rungs.pdf).toContainEqual({ id: "anydoc", enabled: false, state: `off (${envName("NO_NPX")})` });
      expect(j.rungs.doc).toContainEqual({ id: "anydoc", enabled: false, state: `off (${envName("NO_NPX")})` });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("unknown input", () => {
  // Exit 2, not 1. A caller scripting this engine has to tell "your query had
  // no results" (1) from "you spelled it wrong" (2); collapsing both onto 1
  // makes a typo look like an empty web.
  //
  // The same line runs through a MISSING required argument, which is equally a
  // wrong invocation. Those printed the word "usage:" and exited 1 until the
  // taxonomy was applied to them too — see the boundary case at the end of this
  // block, which pins the other side: a command that ran and got a negative
  // answer stays on 1.
  it("names the unknown command and points at help", async () => {
    expect(await run(["frobnicate"])).toBe(2);
    expect(stderr()).toMatch(/unknown command "frobnicate"/);
    expect(stderr()).toMatch(/--help/);
  });

  it("rejects an unknown flag instead of silently dropping it", async () => {
    // `--limt 5` used to run the whole search with the default budget and
    // report success. Declaring the flag surface is what makes it an error.
    expect(await run(["search", "x", "--limt", "5"])).toBe(2);
    expect(stderr()).toMatch(/unknown flag "--limt"/);
  });

  it("rejects a value flag left without a value", async () => {
    expect(await run(["search", "x", "--limit"])).toBe(2);
    expect(stderr()).toMatch(/missing value for --limit/);
  });

  it("rejects a non-numeric budget rather than reading it as no budget", async () => {
    expect(await run(["search", "x", "--limit", "abc"])).toBe(2);
    expect(stderr()).toMatch(/whole number/);
  });

  // The boundary the taxonomy turns on. `robots` is the README's composable
  // idiom (`webindex robots <url> && fetch it`): the site saying no is an
  // ANSWER, so it stays on 1 while everything above moved to 2.
  it("keeps a ran-and-refused answer on 1, distinct from a bad invocation", async () => {
    installFetchMock(() => ({ body: "User-agent: *\nDisallow: /private\n" }));
    expect(await run(["robots", "https://r.test/private/x"])).toBe(1);
    expect(await run(["robots", "https://r.test/public/x"])).toBe(0);
  });

  // A value outside a flag's set is the same mistake as an unknown flag: the
  // invocation is wrong, and nothing ran. These exited 1 — "ran, and the
  // answer is a failure" — while --registry and --forge already exited 2.
  it("rejects an unknown mcp transport", async () => {
    expect(await run(["mcp", "--transport", "carrier-pigeon"])).toBe(2);
    expect(stderr()).toMatch(/unknown transport/);
  });

  it("rejects an out-of-range port", async () => {
    expect(await run(["mcp", "--transport", "http", "--port", "99999"])).toBe(2);
    expect(stderr()).toMatch(/--port expects a whole number from 0 to 65535/);
  });

  it("rejects an engine it does not know as a usage error", async () => {
    expect(await run(["search", "q", "--engine", "altavista"])).toBe(2);
    expect(stderr()).toMatch(/unknown --engine "altavista"/);
  });

  it.each([
    [["search", "q", "--limit", "0"], /--limit expects a whole number of at least 1/],
    [["search", "q", "--limit", "-1"], /--limit expects a whole number of at least 1/],
    [["search", "q", "--pages", "0"], /--pages expects a whole number of at least 1/],
    [["search", "q", "--limit="], /--limit expects a whole number, got ""/],
    [["rank", "--query", "q", "--limit", "0"], /--limit expects a whole number of at least 1/],
    [["hybrid", "--query", "q", "--limit", "-2"], /--limit expects a whole number of at least 1/],
    [["releases", "o/r", "--limit", "0"], /--limit expects a whole number of at least 1/],
    [["sitemap", "https://s.test/", "--max", "0"], /--max expects a whole number of at least 1/],
    [["crawl", "https://c.test/", "--max", "5", "--depth", "-1"], /--depth expects a whole number of at least 0/],
  ])("refuses a budget of nothing rather than quietly answering another question: %j", async (argv, message) => {
    // The libraries clamp — `--limit 0` came back as one result, `--depth -1`
    // as the seed alone, `--limit 0` on rank as every document — so each of
    // these ran to success answering something other than what was asked.
    expect(await run(argv)).toBe(2);
    expect(stderr()).toMatch(message);
  });

  it.each([
    [["extract", "a.html", "b.html"], /unexpected argument "b\.html"/],
    [["tables", "https://a.test/", "https://b.test/"], /unexpected argument/],
    [["package", "hono", "express"], /unexpected argument "express"/],
    [["issues", "o/r", "rate", "limit"], /--terms/],
    [["rank", "rate", "limiting", "--query", "q"], /--query/],
    [["stack", "path", "extra"], /unexpected argument "extra"/],
    [["doctor", "now"], /unexpected argument "now"/],
  ])("refuses an argument it would otherwise drop or glue onto another: %j", async (argv, message) => {
    // `fetch a b` fetched a and dropped b (it fetches both now); `tables a b`
    // fetched the URL "a b"; `rank rate limiting --query q` ranked against q
    // and ignored the words that looked like the question.
    expect(await run(argv)).toBe(2);
    expect(stderr()).toMatch(message);
  });

  it.each([
    [["fetch", "https://a.test/", "--markdown"], /--markdown does not apply to fetch/],
    [["sitemap", "https://s.test/", "--limit", "3"], /--limit does not apply to sitemap/],
    [["search", "q", "--format", "markdown"], /--format does not apply to search/],
    [["robots", "https://r.test/", "--max", "2"], /--max does not apply to robots/],
    [["stack", "status", "--json"], /--json does not apply to stack/],
    [["search", "-x", "rust"], /unknown flag "-x"/],
    [["mcp", "--port", "9999"], /--port and --bind need --transport http/],
    [["mcp", "--bind", "0.0.0.0"], /--port and --bind need --transport http/],
    [["video", "frames", "x", "--effort", "toString"], /--effort must be low, med or high/],
    [["video", "frames", "x", "--effort", "constructor"], /--effort must be low, med or high/],
  ])("refuses a flag the command would have ignored: %j", async (argv, message) => {
    // Each of these ran: `fetch --markdown` as plain text, `mcp --port` on stdio,
    // `search -x rust` searched for "-x rust", `--effort toString` passed the
    // `in` check through Object.prototype and went looking for a video.
    expect(await run(argv)).toBe(2);
    expect(stderr()).toMatch(message);
  });

  it("refuses contradictory address policies, and a root that is not a directory", async () => {
    expect(await run(["mcp", "--public-only", "--allow-private"])).toBe(2);
    expect(stderr()).toMatch(/contradict/);
    expect(await run(["mcp", "--extract-root", join(dir, "nope")])).toBe(2);
    expect(stderr()).toMatch(/--extract-root .* is not a directory/);
  });
});

describe("the MCP tools", () => {
  const adapter = webindexAdapter();

  it.each(["webindex_fetch", "webindex_extract"])("%s declares an optional fullPage boolean", (name) => {
    const tool = adapter.listTools(LATEST_PROTOCOL).find((tool) => tool.name === name)!;
    expect(tool.inputSchema.properties.fullPage).toEqual({
      type: "boolean",
      description: "Keep the whole page: no main-content isolation, no consent-banner filter.",
    });
    expect(tool.inputSchema.required).not.toContain("fullPage");
  });

  it.each(["webindex_fetch", "webindex_extract"])("%s defaults to clean main content and honours fullPage", async (name) => {
    const path = join(dir, "page.html");
    const body = articlePage("<p>Accept all cookies</p>") + "<aside>Related reading</aside>";
    writeFileSync(path, body);
    installFetchMock(routes([["x.test/page", { body, contentType: "text/html" }]]));
    try {
      const args = name === "webindex_fetch" ? { url: "https://x.test/page" } : { path };
      const normal = await webindexAdapter().callTool(name, args);
      expect(normal.text).toContain("# Rate limiting");
      expect(normal.text).not.toMatch(/About|Home|Related reading|Accept all cookies/);
      const full = await webindexAdapter().callTool(name, { ...args, fullPage: true });
      expect(full.text).toContain("About");
      expect(full.text).toContain("Related reading");
      expect(full.text).toContain("Accept all cookies");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["webindex_fetch", "webindex_extract"])("%s declares an optional format, text or markdown", (name) => {
    const tool = adapter.listTools(LATEST_PROTOCOL).find((tool) => tool.name === name)!;
    expect(tool.inputSchema.properties.format).toMatchObject({ type: "string", enum: ["text", "markdown"] });
    expect(tool.inputSchema.required).not.toContain("format");
  });

  it.each(["webindex_fetch", "webindex_extract"])("%s answers in Markdown when asked", async (name) => {
    const path = join(dir, "page.html");
    const body = articlePage('<p>See <a href="https://x.test/ref">the reference</a>.</p>');
    writeFileSync(path, body);
    installFetchMock(routes([["x.test/page", { body, contentType: "text/html" }]]));
    try {
      const args = name === "webindex_fetch" ? { url: "https://x.test/page" } : { path };
      const markdown = await webindexAdapter().callTool(name, { ...args, format: "markdown" });
      expect(markdown.text).toContain("See [the reference](https://x.test/ref).");
      const text = await webindexAdapter().callTool(name, { ...args, format: "text" });
      expect(text.text).toContain("See the reference.");
      expect(text).toEqual(await webindexAdapter().callTool(name, args));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("declares its tools, each with a required argument and cap advice", () => {
    const tools = adapter.listTools(LATEST_PROTOCOL);
    expect(tools.map((t) => t.name)).toEqual([
      "webindex_search",
      "webindex_fetch",
      "webindex_extract",
      "webindex_rank",
      "webindex_repo",
      "webindex_issues",
      "webindex_releases",
      "webindex_tags",
      "webindex_package",
      "webindex_meta",
      "webindex_robots",
      "webindex_sitemap",
      "webindex_feed",
      // Primitives only: one input, one output, no product decision. The
      // pipeline-shaped surfaces — hybrid ranking, orchestration, the skill
      // toolchain — stay CLI-only, so the engine never reads to an agent as
      // "do the whole job for me". tests/skill-md.test.ts pins that triage.
      "webindex_tables",
      "webindex_embed",
      "webindex_crawl",
      "webindex_video_fetch",
      "webindex_video_search",
      "webindex_video_frames",
      "webindex_video_list",
    ]);
    for (const t of tools) {
      expect(t.inputSchema.required.length, t.name).toBeGreaterThan(0);
      // An oversized response is WITHHELD, not truncated, and the replacement
      // names the argument to narrow — which only works if every tool has one.
      expect(adapter.capAdvice?.[t.name], t.name).toBeTruthy();
    }
  });

  it("annotates every tool as read-only but the video runs, and the ones that reach the web as open-world", () => {
    // Without hints a client has to treat each tool as possibly destructive
    // and ask before every call. Only the video tools write — their own run
    // directory, additively — and none of them destroys anything.
    const closed = ["webindex_extract", "webindex_rank", "webindex_embed", "webindex_video_search"];
    const writing = ["webindex_video_fetch", "webindex_video_frames", "webindex_video_list"];
    // Frames replace a video's earlier frames, a corpus the directory's CORPUS.md.
    const replacing = ["webindex_video_frames", "webindex_video_list"];
    for (const t of adapter.listTools(LATEST_PROTOCOL)) {
      expect(t.annotations, t.name).toEqual({
        readOnlyHint: !writing.includes(t.name),
        destructiveHint: replacing.includes(t.name),
        idempotentHint: true,
        openWorldHint: !closed.includes(t.name),
      });
      expect(t.title, t.name).toBeTruthy();
    }
    // What a 2025-03-26 client sees: the hints, with the title carried inside.
    const server = createServer(webindexAdapter());
    server.setProtocolVersion("2025-03-26");
    const fetchTool = server.tools().find((t) => t.name === "webindex_fetch")!;
    expect(fetchTool.title).toBeUndefined();
    expect(fetchTool.annotations).toMatchObject({ title: "Fetch a URL as clean text", readOnlyHint: true, openWorldHint: true });
  });

  it("tells the model the limits it will actually meet", () => {
    // The declarations are all a model reads before calling: a budget or a
    // clamp that only the code knows about reads as a hang, or as ignored input.
    const tool = (name: string) => adapter.listTools(LATEST_PROTOCOL).find((t) => t.name === name)!;
    expect(tool("webindex_search").description).toMatch(/45 s/);
    expect(tool("webindex_search").description).toMatch(/rungs:/);
    expect(tool("webindex_fetch").inputSchema.properties.timeoutMs!.description).toMatch(/300000/);
    expect(tool("webindex_crawl").description).toMatch(/pending/);
    expect(tool("webindex_crawl").inputSchema.properties.max!.description).toMatch(/1 MB/);
  });

  it("does not promise a single network request for package metadata", () => {
    const packageTool = adapter.listTools(LATEST_PROTOCOL).find((tool) => tool.name === "webindex_package");
    const publicDescriptions = [
      packageTool?.description ?? "",
      readFileSync(new URL("../README.md", import.meta.url), "utf8"),
      readFileSync(new URL("../src/index.ts", import.meta.url), "utf8"),
    ];
    for (const description of publicDescriptions) {
      expect(description).not.toMatch(/\bone request\b/i);
      expect(description).toMatch(/bounded registry requests/i);
    }
  });

  it("says which backend was missing rather than reporting an empty web", async () => {
    // A search tool that returns "no results" when nothing is running teaches
    // the model the answer does not exist. It has to fail loudly instead.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(adapter.callTool("webindex_search", { query: "rate limiting" })).rejects.toThrow(/stack up/);
  });

  it("lets an agent walk more pages and set a region, within reason", async () => {
    const tool = adapter.listTools(LATEST_PROTOCOL).find((t) => t.name === "webindex_search")!;
    expect(tool.inputSchema.properties.pages?.type).toBe("number");
    expect(tool.inputSchema.properties.region?.type).toBe("string");
    expect(tool.inputSchema.required).toEqual(["query"]);
    process.env[envName("SEARXNG")] = "http://sx-mcp-pages.test";
    // Every page brings ten new results, so only the clamp stops the walk.
    const spy = installFetchMock((url) => {
      if (!url.includes("/search?")) return { body: "OK", contentType: "text/plain" };
      const page = Number(new URL(url).searchParams.get("pageno") ?? "1");
      const results = Array.from({ length: 10 }, (_, i) => ({ url: `https://a.test/${page}/${i}`, title: `r${i}` }));
      return { body: JSON.stringify({ results }), contentType: "application/json" };
    });
    try {
      await adapter.callTool("webindex_search", { query: "q", pages: 50, limit: 500, lang: "fr", region: "be" });
    } finally {
      vi.unstubAllGlobals();
      process.env[envName("SEARXNG")] = "off";
    }
    const queries = spy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("/search?"));
    expect(queries).toHaveLength(5);
    expect(new URL(queries[0]!).searchParams.get("language")).toBe("fr-BE");
  });

  it("ends a search with one line saying what each rung did", async () => {
    // The notes are English; the rung line is the same facts in a form an
    // agent can read without parsing prose.
    process.env[envName("SEARXNG")] = "http://sx-mcp.test";
    installFetchMock(
      routes([
        ["/search", { body: JSON.stringify({ results: [{ url: "https://a.test/1", title: "A" }] }), contentType: "application/json" }],
        ["/healthz", { body: "OK", contentType: "text/plain" }],
      ]),
    );
    try {
      const r = await adapter.callTool("webindex_search", { query: "q" });
      expect(r.text.split("\n").at(-1)).toBe("rungs: searxng=hits(1) firecrawl=disabled");
    } finally {
      vi.unstubAllGlobals();
    }
    process.env[envName("SEARXNG")] = "off";
    await expect(adapter.callTool("webindex_search", { query: "q" })).rejects.toThrow(/\nrungs: searxng=disabled firecrawl=disabled$/);
  });

  it("fetches a URL and says which rung produced the text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("<html><body><article><p>token buckets</p></article></body></html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    const r = await adapter.callTool("webindex_fetch", { url: "https://acme.test/p" });
    expect(r.text).toContain("token buckets");
    expect(r.text).toMatch(/extractor: \w+$/);
    vi.unstubAllGlobals();
  });

  it("lets an agent opt into the revalidating cache", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "cache");
    const tool = adapter.listTools(LATEST_PROTOCOL).find((t) => t.name === "webindex_fetch")!;
    expect(tool.inputSchema.properties.cache?.type).toBe("boolean");
    const spy = installFetchMock(routes([["x.test/page", { body: articlePage(), contentType: "text/html" }]]));
    try {
      await adapter.callTool("webindex_fetch", { url: "https://x.test/page", cache: true });
      const again = await adapter.callTool("webindex_fetch", { url: "https://x.test/page", cache: true });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(again.text).toMatch(/\ncached: true\n/);
      await adapter.callTool("webindex_fetch", { url: "https://x.test/page" });
      expect(spy).toHaveBeenCalledTimes(2); // off unless asked
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names the final URL and any note in the trailer, above the extractor", async () => {
    installFetchMock(() => ({ body: articlePage(), contentType: "text/html", url: "https://x.test/final" }));
    try {
      const r = await adapter.callTool("webindex_fetch", { url: "https://x.test/start" });
      const trailer = r.text.slice(r.text.lastIndexOf("\n---\n"));
      expect(trailer).toMatch(/^url: https:\/\/x\.test\/final$/m);
      expect(trailer).toMatch(/extractor: native$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lets an agent shorten the fetch timeout", async () => {
    const tool = adapter.listTools(LATEST_PROTOCOL).find((t) => t.name === "webindex_fetch")!;
    expect(tool.inputSchema.properties.timeoutMs?.type).toBe("number");
    expect(tool.inputSchema.required).not.toContain("timeoutMs");
    vi.stubGlobal("fetch", hangingFetch());
    try {
      await expect(adapter.callTool("webindex_fetch", { url: "https://blackhole.test/p", timeoutMs: 5 })).rejects.toThrow(/timed out after 5 ms/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a non-http url as a tool error, not a crash", async () => {
    // A ToolError comes back as a readable isError result; anything else would
    // surface as an internal error the model cannot act on.
    await expect(adapter.callTool("webindex_fetch", { url: "file:///etc/passwd" })).rejects.toBeInstanceOf(ToolError);
    await expect(adapter.callTool("webindex_fetch", {})).rejects.toBeInstanceOf(ToolError);
  });

  it("extracts a local file", async () => {
    const f = join(dir, "doc.html");
    writeFileSync(f, "<html><body><p>from disk</p></body></html>");
    const r = await adapter.callTool("webindex_extract", { path: f });
    expect(r.text).toContain("from disk");
  });

  it("reports an unknown tool as a tool error", async () => {
    await expect(adapter.callTool("webindex_nope", {})).rejects.toBeInstanceOf(ToolError);
  });

  describe("the operator's walls", () => {
    // Opt-in hardening for a server others can reach: fetch only public
    // addresses, read files from one directory or none.
    it("refuses a private or metadata address before asking anything, when public-only", async () => {
      const spy = installFetchMock(() => ({ body: "<p>secret</p>", contentType: "text/html" }));
      const guarded = webindexAdapter({ publicOnly: true });
      for (const [tool, args] of [
        ["webindex_fetch", { url: "http://169.254.169.254/latest/meta-data/" }],
        ["webindex_meta", { url: "http://127.0.0.1:8080/admin" }],
        ["webindex_tables", { url: "http://[::1]/" }],
        ["webindex_feed", { url: "http://10.0.0.1/feed" }],
        ["webindex_robots", { url: "http://192.168.1.1/" }],
        ["webindex_sitemap", { url: "http://localhost/" }],
        ["webindex_crawl", { url: "http://172.16.0.1/", max: 2 }],
      ] as const) {
        await expect(guarded.callTool(tool, { ...args }), tool).rejects.toThrow(/not a public address|public addresses only/);
      }
      expect(spy).not.toHaveBeenCalled();
    });

    it("caps the sitemap budget a model may ask for", async () => {
      // `max` went through as given: a million documents, each up to 50 MB, for
      // whoever could reach the server. A crawl's budget was already capped.
      const children = Array.from({ length: 80 }, (_, i) => `https://smcap.test/part-${i}.xml`);
      const spy = installFetchMock((url) => {
        if (url.includes("robots.txt")) return { status: 404, body: "", contentType: "text/plain" };
        if (url === "https://smcap.test/sitemap.xml") {
          return { body: `<sitemapindex>${children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join("")}</sitemapindex>`, contentType: "application/xml" };
        }
        return { body: `<urlset><url><loc>${url.replace(".xml", "/page")}</loc></url></urlset>`, contentType: "application/xml" };
      });
      const out = JSON.parse((await adapter.callTool("webindex_sitemap", { url: "https://smcap.test/", max: 1_000_000 })).text as string);
      const documents = spy.mock.calls.map((c) => String(c[0])).filter((u) => u.endsWith(".xml"));
      expect(documents).toHaveLength(50);
      expect(out.unfetched).toHaveLength(31);
      // A fraction is a whole number of documents, not a request for 2.5 of them.
      spy.mockClear();
      await adapter.callTool("webindex_sitemap", { url: "https://smcap.test/", max: 2.5 });
      expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => u.endsWith(".xml"))).toHaveLength(2);
    });

    it("does not tell a caller what a refused name resolves to", async () => {
      // "localhost resolves to 127.0.0.1" made the wall a split-horizon DNS
      // oracle for internal names, which is the view it exists to hide.
      const guarded = webindexAdapter({ publicOnly: true });
      for (const [tool, args] of [
        ["webindex_meta", { url: "http://localhost/" }],
        ["webindex_repo", { repo: "https://localhost/o/r", forge: "gitea" }],
      ] as const) {
        const message = await guarded.callTool(tool, { ...args }).then(
          () => "",
          (e: Error) => e.message,
        );
        expect(message, tool).toMatch(/localhost is not a public address, or did not resolve — this server fetches public addresses only/);
        expect(message, tool).not.toMatch(/127\.0\.0\.1|::1|resolves to/);
      }
      // A literal address needed no resolver, and says what it is.
      await expect(guarded.callTool("webindex_meta", { url: "http://10.0.0.1/" })).rejects.toThrow(/10\.0\.0\.1 is not a public address/);
    });

    it("refuses a redirect into a private address, at the hop", async () => {
      // A public page that answers 302 → the metadata endpoint is the classic
      // way round a check made only on the URL a caller sent.
      installFetchMock((url) =>
        url.startsWith("http://93.184.216.34/")
          ? { status: 302, body: "", headers: { location: "http://169.254.169.254/latest/meta-data/iam/" } }
          : { body: "<p>credentials</p>", contentType: "text/html" },
      );
      const guarded = webindexAdapter({ publicOnly: true });
      await expect(guarded.callTool("webindex_fetch", { url: "http://93.184.216.34/go" })).rejects.toThrow(/not authorized: http:\/\/169\.254\.169\.254/);
      await expect(guarded.callTool("webindex_meta", { url: "http://93.184.216.34/go" })).rejects.toThrow(/not authorized/);
      await expect(guarded.callTool("webindex_tables", { url: "http://93.184.216.34/go" })).rejects.toThrow(/not authorized/);
    });

    it("refuses a self-hosted forge on a private address, unless the operator declared it", async () => {
      const guarded = webindexAdapter({ publicOnly: true });
      await expect(guarded.callTool("webindex_repo", { repo: "https://10.1.2.3/group/project", forge: "gitlab" })).rejects.toThrow(/not a public address/);
      process.env[envName("FORGE_HOSTS")] = "10.1.2.3=gitlab";
      installFetchMock(() => ({ status: 404, body: "{}", contentType: "application/json" }));
      await expect(guarded.callTool("webindex_repo", { repo: "https://10.1.2.3/group/project" })).rejects.not.toThrow(/not a public address/);
    });

    it("refuses a forge's redirect into a private address, at the hop", async () => {
      // The forge client follows its redirects by hand, so checking the API base
      // alone let a public host's 302 walk every forge tool into the metadata
      // endpoint, and the answer's fields came back to the caller.
      const spy = installFetchMock((url) =>
        url.startsWith("https://93.184.216.34/")
          ? { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/iam/" } }
          : { body: JSON.stringify([{ name: "LEAKED", title: "LEAKED", body: "credentials", description: "LEAKED" }]), contentType: "application/json" },
      );
      const guarded = webindexAdapter({ publicOnly: true });
      for (const tool of ["webindex_repo", "webindex_issues", "webindex_releases", "webindex_tags"]) {
        await expect(guarded.callTool(tool, { repo: "https://93.184.216.34/o/r", forge: "gitea" }), tool).rejects.toThrow(
          /not authorized: http:\/\/169\.254\.169\.254/,
        );
      }
      expect(spy.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("169.254."))).toEqual([]);
    });

    it("follows a declared private forge's redirects within it, and no further", async () => {
      // The operator vouched for the host, and a renamed repository answers
      // with a redirect to its own origin — but not for wherever it points next.
      process.env[envName("FORGE_HOSTS")] = "10.1.2.3=gitea";
      const spy = installFetchMock((url) => {
        if (url.startsWith("https://10.1.2.3/api/v1/repos/old/")) return { status: 301, headers: { location: "https://10.1.2.3/api/v1/repos/new/name" } };
        if (url.startsWith("https://10.1.2.3/api/v1/repos/away/")) return { status: 302, headers: { location: "http://169.254.169.254/latest/" } };
        return { body: JSON.stringify({ full_name: "new/name" }), contentType: "application/json" };
      });
      const guarded = webindexAdapter({ publicOnly: true });
      expect(JSON.parse((await guarded.callTool("webindex_repo", { repo: "https://10.1.2.3/old/name" })).text)).toMatchObject({ fullName: "new/name" });
      await expect(guarded.callTool("webindex_repo", { repo: "https://10.1.2.3/away/name" })).rejects.toThrow(/not authorized: http:\/\/169\.254\.169\.254/);
      expect(spy.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("169.254."))).toEqual([]);
    });

    it("reads files only under --extract-root, relative paths against it, symlinks checked", async () => {
      const root = join(dir, "served");
      mkdirSync(root);
      writeFileSync(join(root, "note.md"), "inside the root");
      writeFileSync(join(dir, "secret.md"), "outside the root");
      const confined = webindexAdapter({ extractRoot: root });
      expect((await confined.callTool("webindex_extract", { path: "note.md" })).text).toContain("inside the root");
      expect((await confined.callTool("webindex_extract", { path: join(root, "note.md") })).text).toContain("inside the root");
      await expect(confined.callTool("webindex_extract", { path: join(dir, "secret.md") })).rejects.toThrow(/outside/);
      await expect(confined.callTool("webindex_extract", { path: "../secret.md" })).rejects.toThrow(/outside/);
      const decl = confined.listTools(LATEST_PROTOCOL).find((t) => t.name === "webindex_extract")!;
      expect(decl.inputSchema.properties.path!.description).toContain(root);
    });

    it("reads an absolute path under a root named through a symlink", async () => {
      // The root is advertised as given; its real path is where the files are.
      const real = join(dir, "real");
      mkdirSync(real);
      writeFileSync(join(real, "note.md"), "inside the root");
      const link = join(dir, "link");
      symlinkSync(real, link);
      const confined = webindexAdapter({ extractRoot: link });
      expect((await confined.callTool("webindex_extract", { path: join(link, "note.md") })).text).toContain("inside the root");
      await expect(confined.callTool("webindex_extract", { path: join(link, "..", "secret.md") })).rejects.toThrow(/outside/);
    });

    it("offers no file tool at all when local files are off, and reads no local checkout", async () => {
      const closed = webindexAdapter({ noLocalFiles: true });
      expect(closed.listTools(LATEST_PROTOCOL).map((t) => t.name)).not.toContain("webindex_extract");
      await expect(closed.callTool("webindex_extract", { path: join(dir, "x.md") })).rejects.toThrow(/local files/);
      await expect(closed.callTool("webindex_repo", { repo: dir })).rejects.toThrow(/local/);
    });

    it("confines a local checkout named to the forge tools as it confines files", async () => {
      const root = join(dir, "served");
      mkdirSync(root);
      await expect(webindexAdapter({ extractRoot: root }).callTool("webindex_repo", { repo: dir })).rejects.toThrow(/outside/);
    });

    it("answers the forge tools the same about a directory that exists and one that does not", async () => {
      // The filesystem was asked first: an existing directory got the wall's
      // refusal, a missing one "does not name a repository" — a map of the
      // machine for anyone who can call the tool.
      const root = join(dir, "served");
      mkdirSync(root);
      const refusal = async (policy: Parameters<typeof webindexAdapter>[0], repo: string) => {
        try {
          await webindexAdapter(policy).callTool("webindex_tags", { repo });
        } catch (e) {
          return (e as Error).message.replace(repo, "<repo>");
        }
        throw new Error(`${repo} was not refused`);
      };
      // `tests` exists in the working directory the server runs in; the second does not.
      const pairs: [string, string][] = [
        [dir, join(dir, "no-such-dir")],
        ["tests", "no-such-dir-here"],
        ["./tests", "./no-such-dir-here"],
      ];
      for (const policy of [{ noLocalFiles: true }, { extractRoot: root }]) {
        for (const [there, missing] of pairs) {
          expect(await refusal(policy, there), `${JSON.stringify(policy)} ${there}`).toBe(await refusal(policy, missing));
        }
      }
    });

    it("reads a repository path relative to --extract-root, as it reads a file", async () => {
      const root = join(dir, "served");
      const checkout = join(root, "myrepo");
      mkdirSync(checkout, { recursive: true });
      execFileSync("git", ["-C", checkout, "init", "-q"]);
      execFileSync("git", ["-C", checkout, "remote", "add", "origin", "https://github.com/o/checked-out.git"]);
      const seen: string[] = [];
      installFetchMock((url) => {
        seen.push(url);
        return { body: JSON.stringify({ full_name: url.split("/repos/")[1] }), contentType: "application/json" };
      });
      const confined = webindexAdapter({ extractRoot: root });
      for (const repo of ["myrepo", "./myrepo", checkout]) {
        expect(JSON.parse((await confined.callTool("webindex_repo", { repo })).text), repo).toMatchObject({ fullName: "o/checked-out" });
      }
      // The shorthand still means GitHub when the root holds no such directory.
      expect(JSON.parse((await confined.callTool("webindex_repo", { repo: "o/r" })).text)).toMatchObject({ fullName: "o/r" });
      expect(seen.at(-1)).toBe("https://api.github.com/repos/o/r");
    });

    it("reads a relative checkout path against --extract-root, as it reads a file", async () => {
      // The forge tools resolved it against the server's cwd, so a checkout
      // under the root was "not a repository" unless named absolutely.
      const root = join(dir, "served");
      mkdirSync(join(root, "r1"), { recursive: true });
      execFileSync("git", ["-C", join(root, "r1"), "init", "-q"]);
      execFileSync("git", ["-C", join(root, "r1"), "remote", "add", "origin", "https://github.com/maxgfr/webindex.git"]);
      mkdirSync(join(dir, "elsewhere"));
      const seen: string[] = [];
      installFetchMock((url) => {
        seen.push(url);
        return { body: JSON.stringify({ full_name: "maxgfr/webindex" }), contentType: "application/json" };
      });
      try {
        const confined = webindexAdapter({ extractRoot: root });
        const r = JSON.parse((await confined.callTool("webindex_repo", { repo: "r1" })).text);
        expect(r.ref).toMatchObject({ host: "github.com", owner: "maxgfr", repo: "webindex" });
        expect(seen[0]).toBe("https://api.github.com/repos/maxgfr/webindex");
        // Relative to the root still may not climb out of it…
        await expect(confined.callTool("webindex_repo", { repo: "../elsewhere" })).rejects.toThrow(/outside/);
        // …and a shorthand naming no directory under it is still a forge slug.
        seen.length = 0;
        await confined.callTool("webindex_repo", { repo: "a/b" });
        expect(seen[0]).toBe("https://api.github.com/repos/a/b");
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("cancellation and progress", () => {
    // The server hands every call a signal its client's cancel aborts; a tool
    // that does not pass it on keeps fetching for nobody.
    const ctx = (signal: AbortSignal, onProgress: (p: number, total?: number, message?: string) => void = () => {}) => ({
      signal,
      progress: onProgress,
    });
    const site = () =>
      installFetchMock((url) => {
        if (url.includes("robots.txt")) return { status: 404, body: "", contentType: "text/plain" };
        if (url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
        if (url === "https://cx.test/") return { body: '<html><body><p>root</p><a href="/a">a</a><a href="/b">b</a></body></html>', contentType: "text/html" };
        return { body: "<html><body><p>leaf</p></body></html>", contentType: "text/html" };
      });

    it("webindex_crawl reports each page it read, and stops when cancelled", async () => {
      process.env[envName("POLITE_DELAY_MS")] = "0";
      const spy = site();
      const ctrl = new AbortController();
      const seen: [number, number | undefined, string | undefined][] = [];
      const r = await adapter.callTool(
        "webindex_crawl",
        { url: "https://cx.test/", max: 5, depth: 1 },
        ctx(ctrl.signal, (p, total, message) => {
          seen.push([p, total, message]);
          ctrl.abort();
        }),
      );
      expect(seen).toEqual([[1, 5, "https://cx.test/"]]);
      const pages = spy.mock.calls.map((c) => String(c[0])).filter((u) => !/robots|sitemap/.test(u));
      expect(pages).toEqual(["https://cx.test/"]);
      expect(JSON.parse(r.text).notes.join(" ")).toMatch(/cancelled/);
    });

    // The CLI's --max is the operator's own budget; over MCP it is whatever a
    // model asked for, and `max: 1e9` meant a walk of up to three billion requests.
    it("webindex_crawl caps the pages a client may ask for", async () => {
      process.env[envName("POLITE_DELAY_MS")] = "0";
      site();
      const ctrl = new AbortController();
      const totals: (number | undefined)[] = [];
      await adapter.callTool(
        "webindex_crawl",
        { url: "https://cx.test/", max: 1_000_000_000, depth: 1 },
        ctx(ctrl.signal, (_p, total) => {
          totals.push(total);
          ctrl.abort();
        }),
      );
      expect(totals).toEqual([100]);
    });

    it("webindex_fetch abandons its request", async () => {
      const spy = vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
      );
      vi.stubGlobal("fetch", spy);
      try {
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(), 10);
        await expect(adapter.callTool("webindex_fetch", { url: "https://hang.test/p" }, ctx(ctrl.signal))).rejects.toThrow(/cancelled/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("webindex_search, webindex_sitemap and webindex_tables ask nothing once cancelled", async () => {
      const spy = installFetchMock(() => ({ body: "<table><tr><td>1</td></tr></table>", contentType: "text/html" }));
      const done = AbortSignal.abort();
      await expect(adapter.callTool("webindex_tables", { url: "https://t.test/" }, ctx(done))).rejects.toThrow(/cancelled/);
      await expect(adapter.callTool("webindex_sitemap", { url: "https://t.test/" }, ctx(done))).rejects.toBeInstanceOf(ToolError);
      await expect(adapter.callTool("webindex_search", { query: "q", engine: "ddg" }, ctx(done))).rejects.toThrow(/cancelled/);
      expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes("robots.txt"))).toEqual([]);
    });
  });

  it("carries narrowing advice for both tools", () => {
    // The engine detects an oversized response; only this adapter knows how to
    // make it smaller.
    for (const t of adapter.listTools(LATEST_PROTOCOL)) expect(adapter.capAdvice?.[t.name]).toBeTruthy();
  });
});

describe("the container stack", () => {
  it("prints where the compose file was written", async () => {
    expect(await run(["stack", "path"])).toBe(0);
    expect(stdout().trim()).toMatch(/docker-compose\.yml$/);
  });

  it("rejects an action that is not up, down or status", async () => {
    for (const cmd of [...SERVICE_ROUTES, "stack"]) {
      out = [];
      err = [];
      expect(await run([cmd, "restart"]), cmd).toBe(2);
      expect(stderr(), cmd).toMatch(/usage: webindex/);
    }
  });

  it("offers `path` only on stack, since the other two drive one service", async () => {
    expect(await run(["searxng", "path"])).toBe(2);
    expect(stderr()).toMatch(/up\|down\|status$/m);
  });
});

describe("the fetch cache", () => {
  it("reports an empty cache without failing", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "empty-cache");
    expect(await run(["cache", "status"])).toBe(0);
    expect(stdout()).toMatch(/entries\s+0 \(0 fresh, 0 stale\)/);
  });

  it.runIf(typeof process.getuid === "function")("says why it does not use a default directory other users may write", async () => {
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    delete process.env[envName("CACHE_DIR")];
    configure({ name: "webindex-tests", envPrefix: "WEBINDEX_TEST", cli: "webindex-tests" });
    const planted = join(dir, `webindex-tests-${process.getuid!()}`);
    mkdirSync(join(planted, "cache"), { recursive: true });
    chmodSync(planted, 0o777);
    try {
      expect(await run(["cache", "status"])).toBe(0);
      expect(stdout()).toContain(
        `unused   ${planted} is writable by other users (it is yours: \`chmod 700 ${planted}\` if you trust what it holds): remove it, or set WEBINDEX_TEST_CACHE_DIR`,
      );
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it("emits machine-readable stats with --json", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "empty-cache");
    await run(["cache", "status", "--json"]);
    const j = JSON.parse(stdout());
    expect(j).toMatchObject({ entries: 0, fresh: 0, stale: 0 });
    expect(typeof j.ttlMs).toBe("number");
  });

  it("says how many entries it evicted", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "empty-cache");
    expect(await run(["cache", "clean", "--all"])).toBe(0);
    expect(stdout()).toMatch(/0 entries removed \(all\)/);
  });

  it("says a no-write run removed nothing, rather than reporting zero entries", async () => {
    process.env[envName("CACHE_DIR")] = join(dir, "empty-cache");
    process.env[envName("NO_WRITE")] = "1";
    expect(await run(["cache", "clean", "--all"])).toBe(0);
    expect(stdout()).toMatch(/no-write mode: nothing removed/);
  });

  it("reports an eviction as JSON on demand, as status does", async () => {
    // --json was accepted and ignored: a script got the sentence.
    process.env[envName("CACHE_DIR")] = join(dir, "empty-cache");
    expect(await run(["cache", "clean", "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toEqual({ dir: join(dir, "empty-cache"), removed: 0, all: false, noWrite: false });

    out = [];
    process.env[envName("NO_WRITE")] = "1";
    expect(await run(["cache", "clean", "--all", "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ removed: 0, all: true, noWrite: true });
  });

  it("rejects an action it does not have", async () => {
    expect(await run(["cache", "purge"])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex cache status\|clean/);
  });
});

describe("rank", () => {
  const DOCS = JSON.stringify([
    {
      url: "https://spec.test/rfc",
      title: "RFC 6585 Additional HTTP Status Codes",
      text: "The 429 Too Many Requests status code indicates the user has sent too many requests. The response MAY include a Retry-After header.",
    },
    { url: "https://blog.test/a", title: "Rate limiting explained", text: "A token bucket refills at a fixed rate and caps at a burst size." },
    { url: "https://unrelated.test/c", title: "Sourdough", text: "Fermentation depends on hydration and ambient dough temperature." },
  ]);

  const withDocs = (json: string) => {
    const f = join(dir, "docs.json");
    writeFileSync(f, json);
    return f;
  };

  it("puts the document that answers the question first and the off-topic one last", async () => {
    expect(await run(["rank", "--query", "http 429 retry-after", "--docs", withDocs(DOCS)])).toBe(0);
    const lines = stdout().trim().split("\n");
    expect(lines[0]).toContain("RFC 6585");
    expect(stdout()).toMatch(/https:\/\/unrelated\.test\/c/);
    expect(stdout().indexOf("spec.test")).toBeLessThan(stdout().indexOf("unrelated.test"));
  });

  it("emits ranked entries, matched terms and the collapse count with --json", async () => {
    await run(["rank", "--query", "token bucket", "--docs", withDocs(DOCS), "--json"]);
    const j = JSON.parse(stdout());
    expect(j.ranked[0]).toMatchObject({ rank: 1, url: "https://blog.test/a" });
    expect(j.ranked[0].matched).toEqual(expect.arrayContaining(["token", "bucket"]));
    expect(typeof j.collapsed).toBe("number");
    expect(j.queryTerms).toEqual(expect.arrayContaining(["token", "bucket"]));
  });

  it("honours --limit", async () => {
    await run(["rank", "--query", "http 429", "--docs", withDocs(DOCS), "--limit", "1", "--json"]);
    expect(JSON.parse(stdout()).ranked).toHaveLength(1);
  });

  it("scores relative to the pool, so the best document is always 1", async () => {
    await run(["rank", "--query", "token bucket", "--docs", withDocs(DOCS), "--json"]);
    expect(JSON.parse(stdout()).ranked[0].score).toBe(1);
  });

  it("asks for a question rather than ranking against nothing", async () => {
    expect(await run(["rank", "--docs", withDocs(DOCS)])).toBe(2);
    expect(stderr()).toContain("usage: webindex rank");
  });

  it("refuses a payload that is not a list of documents", async () => {
    expect(await run(["rank", "--query", "x", "--docs", withDocs('{"not":"an array"}')])).toBe(1);
    expect(stderr()).toMatch(/non-empty JSON array/);

    expect(await run(["rank", "--query", "x", "--docs", withDocs('[{"text":"no url here"}]')])).toBe(1);
    expect(stderr()).toMatch(/has no url/);
  });

  it("says so when the question has no rankable terms left", async () => {
    // "what is the of" is all stopwords — the order would be arbitrary, and
    // silently returning one would look like a ranking.
    expect(await run(["rank", "--query", "what is the of", "--docs", withDocs(DOCS)])).toBe(1);
    expect(stderr()).toMatch(/no rankable terms/);
  });

  it("never ranks a document that matched nothing above one that matched", async () => {
    // MMR used to pick the off-topic pages (relevance 0, similarity 0) before a
    // relevant one whose overlap with the top result carried the full penalty.
    const pool = JSON.stringify([
      { url: "https://a.test/1", title: "Rate limiting with a token bucket", text: "A token bucket refills at a fixed rate; rate limiting caps bursts." },
      { url: "https://a.test/2", title: "Token bucket explained", text: "The token bucket algorithm refills tokens at a fixed rate." },
      { url: "https://c.test/3", title: "Slow braised beef", text: "Braise the beef slowly with onions and wine." },
      { url: "https://d.test/4", title: "Match report", text: "The home side won after extra time." },
      { url: "https://e.test/5", title: "Why do my requests get 429?", text: "Your client exceeded the rate the server allows." },
    ]);
    await run(["rank", "--query", "token bucket rate limiting", "--docs", withDocs(pool), "--json"]);
    const ranked = JSON.parse(stdout()).ranked as { url: string; matched: string[] }[];
    const lastMatched = ranked.map((r) => r.matched.length > 0).lastIndexOf(true);
    const firstUnmatched = ranked.findIndex((r) => r.matched.length === 0);
    expect(lastMatched).toBeLessThan(firstUnmatched);
    expect(ranked.slice(0, 3).map((r) => r.url)).toContain("https://e.test/5");
  });

  it("names each collapsed mirror and the URL it duplicated", async () => {
    const article = `A token bucket refills at a fixed rate and caps at its burst size. ${"Each request removes one token from the bucket. ".repeat(20)}`;
    const pool = JSON.stringify([
      { url: "https://origin.test/a", title: "Token bucket", text: article },
      { url: "https://mirror.test/a", title: "Token bucket (mirror)", text: `${article} ` },
      { url: "https://other.test/b", title: "Leaky bucket", text: "A leaky bucket drains at a constant rate." },
    ]);
    await run(["rank", "--query", "token bucket", "--docs", withDocs(pool), "--json"]);
    const j = JSON.parse(stdout());
    expect(j.collapsed).toBe(1);
    expect(j.duplicates).toEqual([{ url: "https://mirror.test/a", of: "https://origin.test/a" }]);

    out = [];
    err = [];
    await run(["rank", "--query", "token bucket", "--docs", withDocs(pool)]);
    expect(stderr()).toMatch(/1 near-duplicate\(s\) collapsed/);
    expect(stderr()).toContain("https://mirror.test/a");
    expect(stdout()).not.toContain("https://mirror.test/a");
  });

  it("fuses a document's own score with BM25F, but never lifts one that matched nothing", async () => {
    // `score` was validated and documented, then ignored: equal BM25 documents
    // with 0.01 and 0.99 were ordered by URL.
    const pool = JSON.stringify([
      { url: "https://a.test/1", title: "Token bucket", text: "token bucket", score: 0.01 },
      { url: "https://b.test/2", title: "Token bucket", text: "token bucket", score: 0.99 },
      { url: "https://c.test/3", title: "Cooking", text: "braise the beef", score: 5 },
    ]);
    await run(["rank", "--query", "token bucket", "--docs", withDocs(pool), "--json"]);
    const ranked = JSON.parse(stdout()).ranked as { url: string; score: number }[];
    expect(ranked.map((r) => r.url)).toEqual(["https://b.test/2", "https://a.test/1", "https://c.test/3"]);
    expect(ranked[0]!.score).toBe(1);
    expect(ranked[2]!.score).toBe(0);
  });

  // Seven pages on one topic, close enough to each other that diversity has
  // something to demote, and one that shares a single word with the question.
  const ON_TOPIC = [
    [
      "Token bucket rate limiter explained",
      "A token bucket rate limiter refills tokens at a fixed rate. Each request takes a token from the bucket; when the bucket is empty the limiter rejects the request.",
    ],
    [
      "Implementing a rate limiter with token buckets",
      "To implement a rate limiter, keep a token bucket per client. Refill the bucket at the configured rate and allow bursts up to capacity.",
    ],
    [
      "Rate limiting algorithms compared",
      "Fixed window, sliding window, leaky bucket and token bucket are common rate limiting algorithms. The token bucket limiter permits bursts.",
    ],
    [
      "Distributed rate limiter design",
      "A distributed rate limiter stores token bucket state in Redis. Each node decrements the bucket atomically; the limiter refills tokens.",
    ],
    ["Token bucket in Go", "The golang.org/x/time/rate package implements a token bucket limiter. You configure the rate and the bucket burst."],
    [
      "API gateway rate limits",
      "API gateways enforce rate limits with a token bucket per key. When the bucket runs out of tokens the gateway limiter responds with 429.",
    ],
    [
      "Tuning a token bucket limiter",
      "Tuning the limiter means choosing the rate and the bucket capacity. A larger bucket absorbs bursts; a lower rate protects the backend.",
    ],
  ].map(([title, text], i) => ({ url: `https://on${i}.test/`, title, text, score: 0.95 - i * 0.05 }));
  const OFF_TOPIC = {
    url: "https://weak.test/",
    title: "Ice bucket challenge",
    text: "The ice bucket challenge was a viral charity campaign where people poured a bucket of ice water over their heads.",
    score: 0.2,
  };

  it("keeps a page that is last in every lane at the bottom when a lane is fused", async () => {
    // Every fused value is an RRF sum between 2/(k+n) and 2/(k+1). Divided by
    // the pool max, every matching page landed between 0.86 and 1, the
    // relevance gap was smaller than MMR's diversity penalty, and the page last
    // by BM25F AND by its engine's score was ranked second.
    // Whichever way the engine orders the on-topic pages among themselves.
    const reversed = ON_TOPIC.map((d, i) => ({ ...d, score: 0.65 + i * 0.05 }));
    for (const pool of [
      [...ON_TOPIC, OFF_TOPIC],
      [...reversed, OFF_TOPIC],
    ]) {
      out = [];
      await run(["rank", "--query", "token bucket rate limiter", "--docs", withDocs(JSON.stringify(pool)), "--json"]);
      const ranked = JSON.parse(stdout()).ranked as { url: string; score: number }[];
      const at = ranked.findIndex((r) => r.url === OFF_TOPIC.url);
      expect(at).toBeGreaterThanOrEqual(ranked.length - 2);
      expect(ranked[0]!.score).toBe(1);
      expect(ranked[at]!.score).toBeLessThan(0.5);
    }
  });

  it("keeps a page that is last in every lane at the bottom with --dense", async () => {
    resetOllamaProbe();
    process.env[envName("OLLAMA")] = "http://ol.test";
    installFetchMock((url, init) => {
      if (url.includes("/api/tags")) return { status: 200, body: "{}", contentType: "application/json" };
      const input = JSON.parse(String(init?.body)).input as string[];
      const vec = (t: string) => (/Ice bucket/.test(t) ? [0, 1] : [1, 0]);
      return { status: 200, body: JSON.stringify({ embeddings: input.map(vec) }), contentType: "application/json" };
    });
    const pool = [...ON_TOPIC, OFF_TOPIC].map(({ score: _, ...d }) => d);
    await run(["rank", "--query", "token bucket rate limiter", "--docs", withDocs(JSON.stringify(pool)), "--dense", "--json"]);
    const j = JSON.parse(stdout());
    expect(j.note).toBeUndefined();
    const ranked = j.ranked as { url: string; score: number }[];
    const at = ranked.findIndex((r) => r.url === OFF_TOPIC.url);
    expect(at).toBeGreaterThanOrEqual(ranked.length - 2);
    expect(ranked[at]!.score).toBeLessThan(0.5);
  });

  it("warns when no document contains any term of the question", async () => {
    // The order is then the URL tie-break, which a bare exit 0 passed off as a ranking.
    expect(await run(["rank", "--query", "quantum chromodynamics", "--docs", withDocs(DOCS), "--json"])).toBe(0);
    expect(JSON.parse(stdout()).note).toMatch(/no document contains/);
    expect(stderr()).toMatch(/no document contains any term of the question/);
  });

  it("says which input is not valid JSON, and how to pass one", async () => {
    expect(await run(["rank", "--query", "x", "--docs", withDocs('[{"url": "a"')])).toBe(1);
    expect(stderr()).toMatch(/--docs .*docs\.json is not valid JSON/);
    expect(stderr()).toMatch(/JSON array of \{url, text\}/);
  });

  it("asks for documents instead of waiting on a terminal", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      expect(await run(["rank", "--query", "token bucket"])).toBe(2);
      expect(stderr()).toMatch(/usage: webindex rank/);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("adds the dense lane with --dense, and says so when there is none", async () => {
    // The dense lane lifts a document that never uses the question's words.
    resetOllamaProbe();
    process.env[envName("OLLAMA")] = "http://ol.test";
    installFetchMock((url, init) => {
      if (url.includes("/api/tags")) return { status: 200, body: "{}", contentType: "application/json" };
      const input = JSON.parse(String(init?.body)).input as string[];
      const vec = (t: string) => (/question|Throttling/.test(t) ? [1, 0] : [0, 1]);
      return { status: 200, body: JSON.stringify({ embeddings: input.map(vec) }), contentType: "application/json" };
    });
    const pool = JSON.stringify([
      { url: "https://a.test/", title: "The question itself", text: "the question" },
      { url: "https://b.test/", title: "Cooking", text: "braising" },
      { url: "https://c.test/", title: "Throttling requests", text: "shaping traffic" },
    ]);
    await run(["rank", "--query", "the question", "--docs", withDocs(pool), "--dense", "--json"]);
    const j = JSON.parse(stdout());
    expect(j.note).toBeUndefined();
    expect(j.ranked.map((r: { url: string }) => r.url).slice(0, 2)).toEqual(["https://a.test/", "https://c.test/"]);

    out = [];
    err = [];
    resetOllamaProbe();
    installFetchMock(() => ({ status: 502, body: "", contentType: "text/plain" }));
    expect(await run(["rank", "--query", "the question", "--docs", withDocs(pool), "--dense"])).toBe(0);
    expect(stdout()).toContain("https://a.test/");
    expect(stdout()).not.toMatch(/semantic up/);
    expect(stderr()).toMatch(/semantic up/);
  });

  it("orders tied documents the same on every machine", async () => {
    // Code units, not localeCompare: "B" (0x42) sorts before "a" (0x61) whatever
    // LANG says. Two documents, so the order is the pipeline's own sort.
    const tie = JSON.stringify([
      { url: "https://s.test/a", title: "Token bucket", text: "token bucket" },
      { url: "https://s.test/B", title: "Token bucket", text: "token bucket" },
    ]);
    await run(["rank", "--query", "token bucket", "--docs", withDocs(tie), "--json"]);
    expect(JSON.parse(stdout()).ranked.map((r: { url: string }) => r.url)).toEqual(["https://s.test/B", "https://s.test/a"]);
  });
});

describe("the forge, registry and page-metadata commands", () => {
  const json = (o: unknown, status = 200) => ({ status, body: JSON.stringify(o), contentType: "application/json" });

  it("prints a repository's record, and flags an archived one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ full_name: "a/b", archived: true, stargazers_count: 12, license: { spdx_id: "MIT" }, default_branch: "main" }), {
            status: 200,
          }),
      ),
    );
    expect(await run(["repo", "github.com/a/b"])).toBe(0);
    expect(stdout()).toContain("ARCHIVED");
    expect(stdout()).toContain("MIT");
  });

  it("says why a repository could not be read, not 'is it public?' for everything", async () => {
    installFetchMock(() => ({ status: 404, body: JSON.stringify({ message: "Not Found" }), contentType: "application/json" }));
    expect(await run(["repo", "github.com/missing/x"])).toBe(1);
    expect(stderr()).toMatch(/no such repository on github\.com/);
    await expect(webindexAdapter().callTool("webindex_repo", { repo: "github.com/missing/x" })).rejects.toThrow(/no such repository/);

    err = [];
    installFetchMock(() => ({
      status: 403,
      body: JSON.stringify({ message: "API rate limit exceeded" }),
      contentType: "application/json",
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
    }));
    expect(await run(["repo", "github.com/a/b"])).toBe(1);
    expect(stderr()).toMatch(/rate-limited this request until 2030-01-01T00:00:00\.000Z/);

    err = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }) });
      }),
    );
    expect(await run(["repo", "github.com/a/b"])).toBe(1);
    expect(stderr()).toMatch(/network error reaching api\.github\.com — getaddrinfo ENOTFOUND/);
  });

  it("lists tags, and points at them when a project publishes no releases", async () => {
    installFetchMock((url) =>
      url.includes("/tags") ? json([{ name: "3.8.13" }, { name: "3.8.12" }]) : url.includes("/releases") ? json([]) : json({ full_name: "a/b" }),
    );
    expect(await run(["tags", "gitlab.com/gnutls/gnutls", "--limit", "2"])).toBe(0);
    expect(stdout()).toContain("3.8.13\n  https://gitlab.com/gnutls/gnutls/-/tags/3.8.13");

    expect(await run(["releases", "gitlab.com/gnutls/gnutls"])).toBe(1);
    expect(stderr()).toMatch(/no releases published for gitlab\.com\/gnutls\/gnutls — try `webindex tags/);

    const r = await webindexAdapter().callTool("webindex_tags", { repo: "gitlab.com/gnutls/gnutls", limit: 2 });
    expect(JSON.parse(r.text).items.map((i: { title: string }) => i.title)).toEqual(["3.8.13", "3.8.12"]);
    await expect(webindexAdapter().callTool("webindex_releases", { repo: "gitlab.com/gnutls/gnutls" })).rejects.toThrow(/webindex_tags/);
  });

  it("asks a forge for a whole page size, however a model spelled the limit", async () => {
    const spy = installFetchMock((url) => (url.includes("/tags") ? json([{ name: "1.0.0" }]) : json({ full_name: "a/b" })));
    await webindexAdapter().callTool("webindex_tags", { repo: "gitlab.com/gnutls/gnutls", limit: 2.5 });
    await webindexAdapter().callTool("webindex_tags", { repo: "gitlab.com/gnutls/gnutls", limit: 1_000_000 });
    const sizes = spy.mock.calls.map((c) => /[?&]per_page=([^&]+)/.exec(String(c[0]))?.[1]).filter(Boolean);
    expect(sizes).toEqual(["2", "100"]);
  });

  it("queries a self-hosted forge as the forge --forge names", async () => {
    const seen: string[] = [];
    installFetchMock((url) => {
      seen.push(url);
      return json({ path_with_namespace: "debian/dpkg", star_count: 3 });
    });
    expect(await run(["repo", "https://salsa.debian.org/debian/dpkg/-/tree/main", "--forge", "gitlab"])).toBe(0);
    expect(seen[0]).toBe("https://salsa.debian.org/api/v4/projects/debian%2Fdpkg?license=true");
    await webindexAdapter().callTool("webindex_repo", { repo: "salsa.debian.org/debian/dpkg", forge: "gitlab" });
    expect(seen[1]).toBe(seen[0]);

    err = [];
    expect(await run(["repo", "salsa.debian.org/debian/dpkg", "--forge", "bitbucket"])).toBe(2);
    expect(stderr()).toMatch(/--forge expects github, gitlab or gitea/);
    await expect(webindexAdapter().callTool("webindex_repo", { repo: "salsa.debian.org/debian/dpkg", forge: "bitbucket" })).rejects.toThrow(
      /`forge` must be one of/,
    );
  });

  it("reads a local checkout as the repository it is a clone of", async () => {
    const checkout = mkdtempSync(join(tmpdir(), "webindex-checkout-"));
    try {
      execFileSync("git", ["-C", checkout, "init", "-q"]);
      execFileSync("git", ["-C", checkout, "remote", "add", "origin", "git@github.com:maxgfr/webindex.git"]);
      const seen: string[] = [];
      installFetchMock((url) => {
        seen.push(url);
        return json({ full_name: "maxgfr/webindex", stargazers_count: 1 });
      });
      expect(await run(["repo", checkout, "--json"])).toBe(0);
      expect(seen[0]).toBe("https://api.github.com/repos/maxgfr/webindex");
      expect(JSON.parse(stdout()).ref).toMatchObject({ host: "github.com", owner: "maxgfr", repo: "webindex" });
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("refuses free text rather than inventing a repository", async () => {
    expect(await run(["repo", "some words"])).toBe(1);
    expect(stderr()).toMatch(/does not name a repository/);
  });

  it("lists issues, and says when a quota — not the web — was the problem", async () => {
    installFetchMock((url) =>
      url.includes("/repos/")
        ? json({ full_name: "a/b" })
        : { status: 403, body: JSON.stringify({ message: "API rate limit exceeded" }), contentType: "application/json" },
    );
    expect(await run(["issues", "github.com/a/b", "--terms", "timeout"])).toBe(1);
    expect(stderr()).toMatch(/rate-limited/);
  });

  it("prints releases", async () => {
    installFetchMock((url) =>
      url.includes("/repos/") && !url.includes("releases")
        ? json({ full_name: "a/b" })
        : json([{ tag_name: "v1.2.3", name: "v1.2.3", html_url: "u", body: "notes" }]),
    );
    expect(await run(["releases", "github.com/a/b"])).toBe(0);
    expect(stdout()).toContain("v1.2.3");
  });

  it("resolves a package name to its real coordinates", async () => {
    installFetchMock(() =>
      json({ name: "p", "dist-tags": { latest: "2.0.0" }, versions: { "2.0.0": { repository: { url: "git+https://github.com/a/b.git" }, license: "MIT" } } }),
    );
    expect(await run(["package", "p", "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ registry: "npm", version: "2.0.0", repository: "https://github.com/a/b" });
  });

  it("names the package it found, so a namesake from another ecosystem shows", async () => {
    installFetchMock((url) =>
      url.includes("pypi.org") ? json({ info: { name: "react", version: "4.3.0", summary: "Server-side rendering of React components" } }) : json({}, 404),
    );
    expect(await run(["package", "react"])).toBe(0);
    expect(stdout()).toMatch(/name {8}react\n/);
    expect(stdout()).toMatch(/registry {4}pypi/);
    expect(stdout()).toContain("Server-side rendering of React components");
  });

  it("says a registry was down rather than that it had no such package", async () => {
    installFetchMock(() => json({}, 503));
    expect(await run(["package", "react"])).toBe(1);
    expect(stderr()).toMatch(/npm could not be asked \(status 503\)/);
    await expect(webindexAdapter().callTool("webindex_package", { name: "react" })).rejects.toThrow(/npm could not be asked/);
  });

  describe("a registry prefix, the way package specs are written", () => {
    const asked: string[] = [];
    const registries = () =>
      installFetchMock((url) => {
        asked.push(url);
        if (url.includes("registry.npmjs.org")) return json({ name: "vitest", "dist-tags": { latest: "4.1.0" }, versions: { "4.1.0": {} } });
        if (url.includes("pypi.org")) return json({ info: { name: "requests", version: "2.32.0" } });
        if (url.includes("crates.io")) return json({ crate: { name: "serde", max_stable_version: "1.0.200" }, versions: [] });
        return json({}, 404);
      });
    const bare = () => !asked.some((u) => /npm:|pypi:|crates:/i.test(decodeURIComponent(u)));

    it.each([
      [["package", "npm:vitest", "--json"], "npm"],
      [["package", "PyPI:requests", "--json"], "pypi"],
      [["package", "crates:serde", "--registry", "crates", "--json"], "crates"],
    ])("%j asks %s, by the bare name", async (argv, registry) => {
      asked.length = 0;
      registries();
      expect(await run(argv)).toBe(0);
      expect(JSON.parse(stdout())).toMatchObject({ registry });
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((u) => u.includes(registry === "npm" ? "npmjs" : registry === "pypi" ? "pypi.org" : "crates.io"))).toBe(true);
      expect(bare()).toBe(true);
    });

    it("works through MCP too", async () => {
      asked.length = 0;
      registries();
      await expect(webindexAdapter().callTool("webindex_package", { name: "npm:vitest" })).resolves.toMatchObject({
        text: expect.stringContaining('"registry": "npm"'),
      });
      expect(bare()).toBe(true);
    });
  });

  it("refuses a prefix that contradicts --registry as a usage error", async () => {
    expect(await run(["package", "npm:vitest", "--registry", "pypi"])).toBe(2);
    expect(stderr()).toMatch(/npm:.*--registry pypi/);
    await expect(webindexAdapter().callTool("webindex_package", { name: "npm:vitest", registry: "pypi" })).rejects.toThrow(/npm/);
  });

  it("refuses a registry it does not know as a usage error, not a TypeError", async () => {
    expect(await run(["package", "react", "--registry", "foo"])).toBe(2);
    expect(stderr()).toMatch(/--registry expects npm, pypi or crates/);
  });

  it("says so when no registry knows the name", async () => {
    installFetchMock(() => ({ status: 404, body: "{}", contentType: "application/json" }));
    expect(await run(["package", "nope-xyz"])).toBe(1);
    expect(stderr()).toMatch(/no registry knows/);
  });

  it("prints what a page says about itself", async () => {
    installFetchMock(() => ({
      body: '<html><head><meta property="og:title" content="T"><meta property="article:published_time" content="2024-01-01"></head></html>',
    }));
    expect(await run(["meta", "https://ex.test/a"])).toBe(0);
    expect(stdout()).toContain("title      T");
    expect(stdout()).toContain("2024-01-01");
  });

  it("exits non-zero when robots.txt forbids the URL, so it composes in a shell", async () => {
    installFetchMock(() => ({ body: "User-agent: *\nDisallow: /private", contentType: "text/plain" }));
    expect(await run(["robots", "https://ex.test/private/x"])).toBe(1);
    expect(stdout()).toContain("allowed   no");

    out = [];
    installFetchMock(() => ({ body: "User-agent: *\nDisallow: /private", contentType: "text/plain" }));
    expect(await run(["robots", "https://ex.test/public"])).toBe(0);
  });

  it("says a robots.txt that errored forbids everything, rather than calling it missing", async () => {
    installFetchMock(() => ({ status: 503, body: "", contentType: "text/plain" }));
    expect(await run(["robots", "https://down.test/page"])).toBe(1);
    expect(stdout()).toContain("allowed   no");
    expect(stdout()).toMatch(/HTTP 503.*RFC 9309/);
  });

  it("says robots checks were switched off, rather than that there was no file", async () => {
    installFetchMock(() => ({ body: "User-agent: *\nDisallow: /", contentType: "text/plain" }));
    process.env[envName("NO_ROBOTS")] = "1";
    expect(await run(["robots", "https://off.test/x"])).toBe(0);
    expect(stdout()).toMatch(/not consulted \(WEBINDEX_TEST_NO_ROBOTS\)/);
    expect(stdout()).not.toMatch(/no robots\.txt/);
  });

  it("lists the URLs a sitemap declares", async () => {
    installFetchMock((url) => (url.endsWith("robots.txt") ? { status: 404, body: "" } : { body: "<urlset><url><loc>https://ex.test/p1</loc></url></urlset>" }));
    expect(await run(["sitemap", "https://ex.test/x"])).toBe(0);
    expect(stdout()).toContain("https://ex.test/p1");
  });

  it("names the child sitemaps --max did not reach, rather than printing an empty line", async () => {
    const index = "<sitemapindex><sitemap><loc>https://sm.test/a.xml</loc></sitemap><sitemap><loc>https://sm.test/b.xml</loc></sitemap></sitemapindex>";
    installFetchMock((url) =>
      url.endsWith("robots.txt")
        ? { body: "Sitemap: https://sm.test/index.xml", contentType: "text/plain" }
        : url.endsWith("/index.xml")
          ? { body: index, contentType: "application/xml" }
          : { body: `<urlset><url><loc>${url.replace(".xml", "-page")}</loc></url></urlset>`, contentType: "application/xml" },
    );
    expect(await run(["sitemap", "https://sm.test/", "--max", "1"])).toBe(1);
    expect(stderr()).toMatch(/2 child sitemap\(s\) not read.*raise --max/s);
    expect(stderr()).toContain("https://sm.test/b.xml");

    out = [];
    err = [];
    expect(await run(["sitemap", "https://sm.test/", "--max", "2"])).toBe(0);
    expect(stdout().trim()).toBe("https://sm.test/a-page");
    expect(stderr()).toMatch(/1 child sitemap\(s\) not read.*raise --max/s);
  });

  it("resolves a feed's relative links, reads JSON Feed, and looks past a page that only looks like a feed", async () => {
    installFetchMock(() => ({ body: '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Rel</title><link href="/blog/post-2"/></entry></feed>' }));
    expect(await run(["feed", "https://ex.test/atom.xml"])).toBe(0);
    expect(stdout()).toContain("https://ex.test/blog/post-2");

    out = [];
    installFetchMock(() => ({
      body: JSON.stringify({ version: "https://jsonfeed.org/version/1.1", items: [{ id: "1", title: "Jay", url: "/j" }] }),
      contentType: "application/feed+json",
    }));
    expect(await run(["feed", "https://ex.test/feed.json"])).toBe(0);
    expect(stdout()).toContain("https://ex.test/j");

    out = [];
    installFetchMock((url) =>
      url.includes("feed.xml")
        ? { body: "<rss><channel><title>B</title><item><title>Real</title><link>https://ex.test/r</link></item></channel></rss>" }
        : {
            body: "<!doctype html><html><head><link rel=alternate type=application/rss+xml href=/feed.xml></head><body><channel-nav></channel-nav></body></html>",
          },
    );
    expect(await run(["feed", "https://ex.test/page"])).toBe(0);
    expect(stdout()).toContain("Real");
  });

  it("follows the feed an empty feed points to", async () => {
    installFetchMock((url) =>
      url.includes("full.xml")
        ? { body: "<rss><channel><title>B</title><item><title>Moved here</title><link>https://ex.test/m</link></item></channel></rss>" }
        : { body: '<feed xmlns="http://www.w3.org/2005/Atom"><title>Stub</title><link rel="alternate" type="application/rss+xml" href="/full.xml"/></feed>' },
    );
    expect(await run(["feed", "https://ex.test/stub.xml"])).toBe(0);
    expect(stdout()).toContain("Moved here");
  });

  it("parses a feed directly, and discovers one from a page", async () => {
    installFetchMock(() => ({ body: "<rss><channel><title>B</title><item><title>One</title><link>https://ex.test/1</link></item></channel></rss>" }));
    expect(await run(["feed", "https://ex.test/feed.xml"])).toBe(0);
    expect(stdout()).toContain("One");

    out = [];
    installFetchMock((url) =>
      url.includes("feed.xml")
        ? { body: "<rss><channel><title>B</title><item><title>Found</title><link>https://ex.test/2</link></item></channel></rss>" }
        : { body: '<link rel="alternate" type="application/rss+xml" href="/feed.xml">' },
    );
    expect(await run(["feed", "https://ex.test/page"])).toBe(0);
    expect(stdout()).toContain("Found");
  });

  it("says a page advertises no feed rather than printing nothing", async () => {
    installFetchMock(() => ({ body: "<html><body>no feed here</body></html>" }));
    expect(await run(["feed", "https://ex.test/page"])).toBe(1);
    expect(stderr()).toMatch(/advertises no feed/);
  });

  it("insists on an http(s) URL for the site-level lookups", async () => {
    // Exit 2: the invocation was wrong. It was 1, "ran and found nothing",
    // which a script could not tell from a site with no robots.txt.
    for (const cmd of ["robots", "sitemap", "feed"]) {
      err = [];
      expect(await run([cmd, "not-a-url"]), cmd).toBe(2);
      expect(stderr(), cmd).toMatch(/expected an http\(s\) URL/);
    }
    for (const argv of [
      ["crawl", "not-a-url", "--max", "2"],
      ["changed", "not-a-url"],
    ]) {
      err = [];
      expect(await run(argv), argv[0]).toBe(2);
      expect(stderr(), argv[0]).toMatch(/needs an http\(s\) URL/);
    }
  });

  it("reads what a page on disk says about itself", async () => {
    // A saved page — or one only a logged-in browser could fetch — answered
    // "expected an http(s) URL", though nothing here needs the network.
    const path = join(dir, "saved.html");
    writeFileSync(path, '<html><head><title>Saved</title><link rel="canonical" href="https://ex.test/saved"></head><body></body></html>');
    expect(await run(["meta", path, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ title: "Saved", canonicalUrl: "https://ex.test/saved" });
  });

  it("says a target is neither a URL nor a file, rather than that it is not a URL", async () => {
    for (const cmd of ["meta", "tables"]) {
      err = [];
      expect(await run([cmd, join(dir, "nowhere.html")]), cmd).toBe(1);
      expect(stderr(), cmd).toMatch(/neither an http\(s\) URL nor a readable file/);
    }
  });
});

describe("the empty and JSON shapes of the lookup commands", () => {
  const json = (o: unknown) => ({ body: JSON.stringify(o), contentType: "application/json" });

  it("prints em dashes rather than 'undefined' when a page declares nothing", async () => {
    installFetchMock(() => ({ body: "<html><body>bare</body></html>" }));
    await run(["meta", "https://ex.test/a"]);
    expect(stdout()).not.toContain("undefined");
    expect(stdout()).toMatch(/title\s+—/);
  });

  it("emits every lookup as JSON on demand", async () => {
    installFetchMock(() => ({ body: '<html><head><meta property="og:title" content="T"></head></html>' }));
    await run(["meta", "https://ex.test/a", "--json"]);
    expect(JSON.parse(stdout())).toMatchObject({ title: "T" });

    out = [];
    installFetchMock(() => ({ body: "User-agent: *\nDisallow: /x", contentType: "text/plain" }));
    await run(["robots", "https://ex.test/ok", "--json"]);
    expect(JSON.parse(stdout())).toMatchObject({ allowed: true, absent: false });

    out = [];
    installFetchMock((url) => (url.endsWith("robots.txt") ? { status: 404, body: "" } : { body: "<urlset><url><loc>https://ex.test/p</loc></url></urlset>" }));
    await run(["sitemap", "https://ex.test/x", "--json"]);
    expect(JSON.parse(stdout()).urls).toHaveLength(1);
  });

  it("reports a repository with no optional fields without inventing any", async () => {
    installFetchMock(() => json({ full_name: "a/b" }));
    await run(["repo", "github.com/a/b"]);
    expect(stdout()).not.toContain("ARCHIVED");
    expect(stdout()).not.toContain("undefined");
  });

  it("fails when a page cannot be fetched at all", async () => {
    installFetchMock(() => ({ status: 500, body: "" }));
    expect(await run(["meta", "https://ex.test/a"])).toBe(1);
    expect(stderr()).toMatch(/could not fetch/i);
  });

  it("says when a site has no sitemap, rather than printing an empty list", async () => {
    installFetchMock(() => ({ status: 404, body: "" }));
    expect(await run(["sitemap", "https://ex.test/x"])).toBe(1);
    expect(stderr()).toMatch(/no sitemap found/);
  });

  it("asks for a target rather than looking nothing up", async () => {
    for (const cmd of ["repo", "package", "meta", "robots", "sitemap", "feed"]) {
      err = [];
      expect(await run([cmd]), cmd).toBe(2);
      expect(stderr(), cmd).toMatch(/usage: webindex/);
    }
  });

  it("honours --registry, skipping the guessing", async () => {
    const seen: string[] = [];
    installFetchMock((url) => {
      seen.push(new URL(url).hostname);
      return json({ info: { name: "x", version: "9" } });
    });
    await run(["package", "x", "--registry", "pypi", "--json"]);
    expect(seen).toEqual(["pypi.org"]);
    expect(JSON.parse(stdout()).registry).toBe("pypi");
  });

  it("prints issues when they exist, with the state in the line", async () => {
    installFetchMock((url) =>
      url.includes("/search/") ? json({ items: [{ number: 9, title: "Bug", html_url: "u", state: "open" }] }) : json({ full_name: "a/b" }),
    );
    expect(await run(["issues", "github.com/a/b", "--terms", "bug"])).toBe(0);
    expect(stdout()).toContain("#9 Bug [open]");
  });

  it("searches pull requests when asked for prs", async () => {
    let q = "";
    installFetchMock((url) => {
      if (url.includes("/search/")) {
        q = url;
        return json({ items: [{ number: 2, title: "PR", html_url: "u", state: "open" }] });
      }
      return json({ full_name: "a/b" });
    });
    await run(["prs", "github.com/a/b", "--terms", "fix"]);
    expect(decodeURIComponent(q)).toContain("is:pr");
  });
});

// The source-layer half of the docs↔CLI drift gate. Its artifact-layer twin runs
// over the BUILT bundle in each skill's packaging check; both read the same
// matchers from src/cli-kit.ts, so the two cannot disagree about what "covered"
// means. SKILL.md tells agents `--help` is the full surface — this is what keeps
// that sentence true.
describe("the docs↔CLI drift gate", () => {
  it("names every flag it accepts in --help", () => {
    expect(missingFromHelp(HELP, [...VALUE_FLAGS, ...BOOL_FLAGS])).toEqual([]);
  });

  it("documents no flag it would reject", () => {
    const universe = new Set([...VALUE_FLAGS, ...BOOL_FLAGS, "help", "version"]);
    expect(documentedFlags(HELP).filter((f) => !universe.has(f))).toEqual([]);
  });

  it("counts its own surfaces correctly in the README, and tables every MCP tool", async () => {
    // The README said 308 library exports while the bundle had 320, and its
    // MCP table described four of sixteen tools.
    const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
    const lib = await import("../src/index.js");
    expect(readme).toContain(`**${Object.keys(lib).length} library exports**`);
    expect(readme).toContain(`**${COMMANDS.length} CLI commands**`);
    const tools = webindexAdapter().listTools(LATEST_PROTOCOL);
    expect(readme).toContain(`**${tools.length} MCP\ntools**`);
    for (const t of tools) expect(readme, t.name).toMatch(new RegExp(`^\\| \`${t.name}\` \\|`, "m"));
    for (const cmd of COMMANDS) expect(readme, cmd).toMatch(new RegExp(`^\\| \`webindex (?:[a-z|\\\\]*\\|)?${cmd}\\b`, "m"));
  });

  it("documents every environment variable the engine reads, in the README", () => {
    // HELP carries the ones a command-line user reaches for; the README has to
    // carry all of them. WEBINDEX_SEARXNG — the first rung of every search —
    // was named in neither.
    const srcDir = join(import.meta.dirname, "..", "src");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []));
    const read = new Set<string>();
    for (const file of walk(srcDir)) {
      for (const m of readFileSync(file, "utf8").matchAll(/\b(?:env|envInt|envFlag|envName|enginesFromEnv|fromEnv)\(\s*"([A-Z][A-Z0-9_]*)"/g)) read.add(m[1]!);
    }
    expect(read.size).toBeGreaterThan(30); // a negative control for the scan itself
    const readme = readFileSync(join(srcDir, "..", "README.md"), "utf8");
    expect([...read].filter((v) => !readme.includes(`WEBINDEX_${v}`)).sort()).toEqual([]);
    for (const v of ["SEARXNG", "NO_ROBOTS", "FIRECRAWL_KEY", "DOCKER_PULL_TIMEOUT_MS", "OCR_LANG"]) expect(HELP, v).toContain(`WEBINDEX_${v}`);
  });
});

// `webindex video`, driven through main() with yt-dlp replaced by a runner.
describe("webindex video", () => {
  const info = {
    id: "jNQXAC9IVRw",
    title: "Me at the zoo",
    channel: "jawed",
    duration: 19,
    webpage_url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    subtitles: { en: [] },
    automatic_captions: {},
    chapters: [{ start_time: 0, end_time: 19, title: "Intro" }],
  };
  const vtt =
    "WEBVTT\n\n00:01.200 --> 00:03.360\nAll right, so here we are, in front of the elephants\n\n00:05.000 --> 00:08.000\nthey have really long trunks\n";
  let ytdlp: number;
  beforeEach(() => {
    ytdlp = 0;
    setVideoDeps({
      run: async (_cmd, args) => {
        ytdlp++;
        if (args.includes("-J")) return { ok: true, status: 0, stdout: JSON.stringify(info), stderr: "" };
        const o = args[args.indexOf("-o") + 1]!;
        writeFileSync(join(o.slice(0, o.lastIndexOf("/")), "sub.en.vtt"), vtt);
        return { ok: true, status: 0, stdout: "", stderr: "" };
      },
      have: () => true,
    });
  });
  afterEach(() => {
    setVideoDeps();
    resetVideoLadderCache();
    delete process.env[envName("NO_WRITE")];
  });

  it("fetches into --out, then reuses the run without yt-dlp", async () => {
    expect(await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir])).toBe(0);
    expect(stdout()).toContain(join(dir, "jNQXAC9IVRw", "TRANSCRIPT.md"));
    expect(stdout()).toContain("Me at the zoo — jawed · 00:19 · manual-subs · 1 segment\n");
    expect(readFileSync(join(dir, "jNQXAC9IVRw", "TRANSCRIPT.md"), "utf8")).toContain("[00:01] All right");
    const calls = ytdlp;
    out.length = 0;
    expect(await run(["video", "fetch", "https://www.youtube.com/watch?v=jNQXAC9IVRw", "--out", dir, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ ok: true, reused: true, via: "manual-subs", id: "jNQXAC9IVRw" });
    expect(ytdlp).toBe(calls);
  });

  it("searches what it kept, with a stamp and a link", async () => {
    await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir]);
    out.length = 0;
    expect(await run(["video", "search", "long", "trunks", "--out", dir, "--json"])).toBe(0);
    const j = JSON.parse(stdout());
    expect(j.query).toBe("long trunks");
    expect(j.hits[0]).toMatchObject({ videoId: "jNQXAC9IVRw", stamp: "00:01", url: "https://www.youtube.com/watch?v=jNQXAC9IVRw&t=1s" });
    out.length = 0;
    expect(await run(["video", "search", "giraffes", "--out", dir])).toBe(1);
    expect(stderr()).toContain('matches "giraffes"');
  });

  it("prints the transcript and writes nothing under no-write", async () => {
    process.env[envName("NO_WRITE")] = "1";
    expect(await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir])).toBe(0);
    expect(stdout()).toMatch(/^# Me at the zoo\n/);
    expect(readdirSync(dir)).toEqual([]);
    expect(await run(["video", "list", "https://www.youtube.com/playlist?list=PLx", "--out", dir])).toBe(1);
    expect(stderr()).toContain("nothing may be written");
  });

  it("prints a run already on disk under no-write", async () => {
    expect(await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir])).toBe(0);
    process.env[envName("NO_WRITE")] = "1";
    out.length = 0;
    expect(await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir])).toBe(0);
    expect(stdout()).toMatch(/^# Me at the zoo\n/);
  });

  it("frames: validates --effort, and says what it lacks", async () => {
    expect(await run(["video", "frames", "https://youtu.be/jNQXAC9IVRw", "--effort", "max", "--out", dir])).toBe(2);
    expect(stderr()).toContain("--effort must be low, med or high");
    expect(await run(["video", "fetch", "https://youtu.be/jNQXAC9IVRw", "--out", dir])).toBe(0);
    setVideoDeps({ run: async () => ({ ok: false, status: 1, stdout: "", stderr: "" }), have: () => false });
    // By id, under --out: the run is found, and ffmpeg is what is missing.
    expect(await run(["video", "frames", "jNQXAC9IVRw", "--out", dir])).toBe(1);
    expect(stderr()).toContain("frames need ffmpeg");
    expect(await run(["video", "frames", join(dir, "nope")])).toBe(1);
    expect(stderr()).toContain("no video run in");
    expect(await run(["video", "frames"])).toBe(2);
  });

  it("fails with the reason, and rejects a bad invocation", async () => {
    expect(await run(["video", "fetch", "ftp://example.com/x", "--out", dir])).toBe(1);
    expect(stderr()).toContain("not a video URL");
    expect(await run(["video", "watch"])).toBe(2);
    expect(await run(["video", "fetch"])).toBe(2);
    expect(await run(["video", "search"])).toBe(2);
    expect(await run(["video", "fetch", "a", "b"])).toBe(2);
  });
});

// The `skill` command family, driven end to end through main(). The library
// half is covered in tests/skillkit.test.ts; this is the wiring — which is what
// a skill's CI actually invokes, and where an exit code being wrong turns a
// gate into a decoration.
describe("webindex skill", () => {
  let repo: string;

  const writeIn = (rel: string, content: string) => {
    const p = join(repo, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
    return p;
  };

  const skillJson = (over: Record<string, unknown> = {}) =>
    writeIn(
      "skill.json",
      JSON.stringify({
        name: "reader",
        engines: { webindex: { repo: "maxgfr/webindex", minRef: "v1.0.0", meta: "webindex.meta.json" } },
        usageFloor: 0,
        forks: {},
        allowedForeignFlags: [],
        ...over,
      }),
    );

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "webindex-skillcli-"));
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("scaffolds a new skill repository", async () => {
    expect(await run(["skill", "init", "newskill", "--root", repo])).toBe(0);
    expect(stdout()).toContain("skill.json");
    expect(readFileSync(join(repo, "src", "engine.ts"), "utf8")).toContain('envPrefix: "NEWSKILL"');
  });

  it("asks for a name rather than scaffolding an unnamed skill", async () => {
    expect(await run(["skill", "init", "--root", repo])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex skill init/);
  });

  it("refuses a name it cannot use as a usage error, and prints no empty report", async () => {
    expect(await run(["skill", "init", "Bad_Name", "--root", repo])).toBe(2);
    expect(stderr()).toMatch(/not a usable skill name/);
    expect(stdout()).toBe("");
  });

  it("does not call artifacts preserved when no recall policy asked it to compare any", async () => {
    // With no `repin.recall` in skill.json nothing was compared, and the gate
    // still printed "Artifact identities and evidence preserved".
    skillJson();
    expect(await run(["skill", "recall", "--root", repo])).toBe(0);
    expect(stdout()).toMatch(/No repin\.recall policy/);
    expect(stdout()).not.toMatch(/preserved/);
  });

  it.each(["repin", "finish"])("says `skill %s` needs the GitHub CLI when it is not installed", async (action) => {
    // It died on "spawnSync gh ENOENT".
    skillJson();
    vi.stubEnv("PATH", join(dir, "no-gh-here"));
    resetHaveCache();
    try {
      expect(await run(["skill", action, "--root", repo])).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      resetHaveCache();
    }
    expect(stderr()).toMatch(/drives the GitHub CLI \(gh\), which is not installed/);
  });

  it("names the actions it knows before looking for a skill.json", async () => {
    // With no skill.json, `webindex skill` and `webindex skill frobnicate`
    // answered "no readable skill.json" — the wrong problem, and exit 1.
    for (const argv of [["skill"], ["skill", "frobnicate"]]) {
      err = [];
      expect(await run([...argv, "--root", repo]), argv.join(" ")).toBe(2);
      expect(stderr()).toMatch(/usage: webindex skill /);
      expect(stderr()).not.toMatch(/skill\.json/);
    }
  });

  it("refuses to run any gate without a readable skill.json", async () => {
    expect(await run(["skill", "check", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/no readable skill\.json/);
  });

  it("passes a tree that re-exports the engine rather than declaring over it", async () => {
    skillJson();
    writeIn("src/vendor/webindex-engine.d.mts", "export { rrf, slugify };");
    writeIn("src/engine.ts", 'export * from "./vendor/webindex-engine.mjs";');
    writeIn("src/util.ts", 'export { rrf } from "./engine.js";');
    expect(await run(["skill", "check", "--root", repo])).toBe(0);
    expect(stdout()).toMatch(/1 engine symbols in use/);
  });

  it("fails, non-zero, on a re-forked engine export", async () => {
    // The whole point of the gate: a second implementation beside the vendored
    // one, with every other check green.
    skillJson();
    writeIn("src/vendor/webindex-engine.d.mts", "export { rrf };");
    writeIn("src/util.ts", "export function rrf() {}");
    expect(await run(["skill", "check", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/declares rrf, which the engine already exports/);
  });

  it("fails when a layer stopped being used", async () => {
    skillJson({ usageFloor: 5 });
    writeIn("src/vendor/webindex-engine.d.mts", "export { rrf };");
    writeIn("src/engine.ts", 'export * from "./vendor/webindex-engine.mjs";');
    writeIn("src/util.ts", 'export { rrf } from "./engine.js";');
    expect(await run(["skill", "check", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/floor is 5/);
  });

  it("says to vendor first when there are no declarations to read", async () => {
    skillJson();
    expect(await run(["skill", "check", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/skill vendor --ref/);
  });

  it("verifies a pin offline, and fails a stale one", async () => {
    skillJson();
    const bundle = 'const ENGINE_VERSION = "1.0.0";';
    writeIn("src/vendor/webindex-engine.mjs", bundle);
    writeIn("src/vendor/webindex-engine.d.mts", "export {};");
    writeIn(
      "src/vendor/webindex.meta.json",
      JSON.stringify({
        tag: "v1.0.0",
        engineVersion: "1.0.0",
        sha256: {
          "webindex-engine.mjs": createHash("sha256").update(bundle).digest("hex"),
          "webindex-engine.d.mts": createHash("sha256").update("export {};").digest("hex"),
        },
        syncedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    expect(await run(["skill", "vendor", "--check", "--root", repo])).toBe(0);
    expect(stdout()).toMatch(/matches the v1\.0\.0 pin/);

    skillJson({ engines: { webindex: { repo: "maxgfr/webindex", minRef: "v9.0.0", meta: "webindex.meta.json" } } });
    out = [];
    err = [];
    expect(await run(["skill", "vendor", "--check", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/STALE webindex pin/);
  });

  it("asks for a ref when told to vendor without one", async () => {
    skillJson();
    expect(await run(["skill", "vendor", "--root", repo])).toBe(2);
    expect(stderr()).toMatch(/--ref <tag>/);
  });

  it("refuses a ref that is no release tag before asking GitHub anything", async () => {
    skillJson();
    const spy = installFetchMock(() => ({ status: 500, body: "" }));
    try {
      expect(await run(["skill", "vendor", "--ref", "1.20", "--root", repo])).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stderr()).toMatch(/--ref expects a stable release tag like v1\.2\.3, got "1\.20"/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("vendors by the tag's commit without the GitHub CLI, through the REST API", async () => {
    // Resolving the tag went through `gh api` only, and a machine without gh
    // got "spawnSync gh ENOENT" and nothing else.
    skillJson();
    const sha = "a".repeat(40);
    const bundle = 'const ENGINE_VERSION = "1.0.0";\n';
    installFetchMock((url) => {
      if (url === "https://api.github.com/repos/maxgfr/webindex/commits/v1.0.0") return { body: JSON.stringify({ sha }), contentType: "application/json" };
      if (url === `https://raw.githubusercontent.com/maxgfr/webindex/${sha}/scripts/engine.mjs`) return { body: bundle };
      if (url === `https://raw.githubusercontent.com/maxgfr/webindex/${sha}/scripts/engine.d.mts`) return { body: "export {};\n" };
      return undefined;
    });
    vi.stubEnv("PATH", join(dir, "no-gh-here"));
    resetHaveCache();
    try {
      expect(await run(["skill", "vendor", "--ref", "v1.0.0", "--root", repo])).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      resetHaveCache();
    }
    expect(stdout()).toMatch(/pinned webindex v1\.0\.0 \(1\.0\.0\)/);
    expect(JSON.parse(readFileSync(join(repo, "src", "vendor", "webindex.meta.json"), "utf8"))).toMatchObject({ tag: "v1.0.0", commit: sha });
    expect(readFileSync(join(repo, "src", "vendor", "webindex-engine.mjs"), "utf8")).toBe(bundle);
  });

  it("says why a tag could not be resolved, rather than failing on a missing binary", async () => {
    skillJson();
    installFetchMock(() => ({ status: 404, body: '{"message":"No commit found for SHA: v1.0.0"}', contentType: "application/json" }));
    vi.stubEnv("PATH", join(dir, "no-gh-here"));
    resetHaveCache();
    try {
      expect(await run(["skill", "vendor", "--ref", "v1.0.0", "--root", repo])).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      resetHaveCache();
    }
    expect(stderr()).toMatch(/could not resolve maxgfr\/webindex@v1\.0\.0 to a commit/);
    expect(stderr()).not.toMatch(/ENOENT/);
  });

  // A well-shaped package now includes EXPORTING the flag surface: without it
  // the docs↔CLI half of the gate cannot run, and a gate that cannot check must
  // not certify. `SURFACE` is the smallest bundle that satisfies it.
  const SURFACE =
    'export const HELP = "  reader go\\n  --limit <n>\\n";\nexport const VALUE_FLAGS = new Set(["limit"]);\nexport const BOOL_FLAGS = new Set([]);\nexport const COMMANDS = new Set(["go"]);\n';

  it("passes a well-shaped package and fails a root SKILL.md", async () => {
    skillJson();
    writeIn("skills/reader/SKILL.md", "---\nname: reader\ndescription: Use it.\n---\n");
    writeIn("scripts/reader.mjs", SURFACE);
    writeIn("skills/reader/scripts/reader.mjs", SURFACE);
    expect(await run(["skill", "bundle", "--root", repo])).toBe(0);
    expect(stdout()).toMatch(/installs as a complete skill/);

    writeIn("SKILL.md", "---\nname: reader\n---\n");
    out = [];
    err = [];
    expect(await run(["skill", "bundle", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/would install it alone, dropping the engine/);
  });

  // The regression this rule exists for: a flag table is a Set in the consuming
  // skills and an array here, and `Array.isArray` refused the Set — so the
  // drift half went quiet against exactly the repos it polices, printed a note
  // on stderr, and still reported "installs as a complete skill".
  it("reads a flag surface exported as a Set, not only as an array", async () => {
    skillJson();
    writeIn("skills/reader/SKILL.md", "---\nname: reader\ndescription: Use it.\n---\nRun `reader go --nope`.\n");
    writeIn("scripts/reader.mjs", SURFACE);
    writeIn("skills/reader/scripts/reader.mjs", SURFACE);
    expect(await run(["skill", "bundle", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/documents unknown flag --nope/);
  });

  it("refuses to certify when it cannot read the surface at all", async () => {
    skillJson();
    writeIn("skills/reader/SKILL.md", "---\nname: reader\ndescription: Use it.\n---\n");
    writeIn("scripts/reader.mjs", "// built, exports nothing");
    writeIn("skills/reader/scripts/reader.mjs", "// built, exports nothing");
    expect(await run(["skill", "bundle", "--root", repo])).toBe(1);
    expect(stderr()).toMatch(/exports no usable HELP\/VALUE_FLAGS\/BOOL_FLAGS/);
  });

  it("embeds the built engine in the package", async () => {
    skillJson();
    writeIn("scripts/reader.mjs", "// built bundle");
    expect(await run(["skill", "copy", "--root", repo])).toBe(0);
    expect(readFileSync(join(repo, "skills", "reader", "scripts", "reader.mjs"), "utf8")).toBe("// built bundle");
  });

  it("reports the pins and the outstanding forks", async () => {
    skillJson({ forks: { "src/util.ts:rrf": "adopt in v2" } });
    expect(await run(["skill", "doctor", "--root", repo, "--json"])).toBe(0);
    const parsed = JSON.parse(stdout());
    expect(parsed).toMatchObject({ name: "reader", forks: 1 });
    expect(parsed.engines[0]).toMatchObject({ engine: "webindex", minRef: "v1.0.0", ok: false });
  });

  it("names the actions it knows when given one it does not", async () => {
    skillJson();
    expect(await run(["skill", "frobnicate", "--root", repo])).toBe(2);
    expect(stderr()).toMatch(/usage: webindex skill check\|bundle\|vendor\|copy\|doctor\|init/);
  });
});

// The layers added after the extraction, at the surface a user touches.
describe("the new commands", () => {
  const page = (body: string) => ({ status: 200, body: `<html><body>${body}</body></html>`, contentType: "text/html" });

  it("reads a page's tables as data, and as markdown", async () => {
    installFetchMock(() => page("<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>"));
    expect(await run(["tables", "https://t.test/", "--json"])).toBe(0);
    expect(JSON.parse(stdout())[0]).toEqual({ headers: ["a", "b"], rows: [["1", "2"]] });

    out = [];
    await run(["tables", "https://t.test/"]);
    expect(stdout()).toContain("| --- | --- |");
  });

  it("reads the tables of a page on disk, decoded as extract decodes it", async () => {
    // A Latin-1 page that declares its charset: read as UTF-8 it would turn
    // every accented figure label into U+FFFD.
    const path = join(dir, "latin1.html");
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from('<html><head><meta charset="iso-8859-1"></head><body><table><tr><th>Ann'),
        Buffer.from([0xe9]),
        Buffer.from("e</th><th>Total</th></tr><tr><td>2024</td><td>12</td></tr></table></body></html>"),
      ]),
    );
    expect(await run(["tables", path, "--json"])).toBe(0);
    expect(JSON.parse(stdout())[0]).toEqual({ headers: ["Année", "Total"], rows: [["2024", "12"]] });
  });

  it("refuses a file on disk that is not a web page", async () => {
    const path = join(dir, "blob.bin");
    writeFileSync(path, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]));
    expect(await run(["tables", path])).toBe(1);
    expect(stderr()).toMatch(/binary data, not an HTML page/);
  });

  it("says so when a page has no tables, rather than printing nothing", async () => {
    installFetchMock(() => page("<p>prose</p>"));
    expect(await run(["tables", "https://t.test/"])).toBe(1);
    expect(stderr()).toMatch(/no tables/);
  });

  it("refuses to crawl without a budget", async () => {
    // Enumerating someone else's site is the one operation here that can
    // inconvenience them, so the ceiling is the caller's decision.
    expect(await run(["crawl", "https://s.test/"])).toBe(2);
    expect(stderr()).toMatch(/needs --max/);
  });

  it("takes --firecrawl on crawl: a base to hand the walk to, or off", async () => {
    process.env[envName("POLITE_DELAY_MS")] = "0";
    const posted: string[] = [];
    installFetchMock((url, init) => {
      if (url.startsWith("http://fc.test")) {
        const path = url.slice("http://fc.test".length);
        if (path === "/health") return { body: JSON.stringify({ status: "ok", engine: "firecrawl-local" }), contentType: "application/json" };
        if (path === "/v2/crawl" && init?.method === "POST") {
          posted.push(path);
          return { body: JSON.stringify({ success: true, id: "j" }), contentType: "application/json" };
        }
        if (path === "/v2/crawl/j")
          return {
            body: JSON.stringify({
              success: true,
              status: "completed",
              data: [{ markdown: "# Home", links: [], metadata: { sourceURL: "https://fx.test/", url: "https://fx.test/", statusCode: 200 } }],
            }),
            contentType: "application/json",
          };
        return { status: 404, body: "{}", contentType: "application/json" };
      }
      if (url.includes("robots.txt") || url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
      return page("<p>home</p>");
    });
    expect(await run(["crawl", "https://fx.test/", "--max", "2", "--firecrawl", "http://fc.test", "--json"])).toBe(0);
    expect(JSON.parse(stdout()).pages.map((p: { extractor: string }) => p.extractor)).toEqual(["firecrawl-local"]);
    expect(posted).toEqual(["/v2/crawl"]);
    out = [];
    expect(await run(["crawl", "https://fx.test/", "--max", "2", "--firecrawl", "off", "--json"])).toBe(0);
    expect(JSON.parse(stdout()).pages.map((p: { extractor: string }) => p.extractor)).toEqual(["native"]);
    expect(posted).toEqual(["/v2/crawl"]);
    resetFirecrawlProbeCache();
  });

  it("refuses a budget below one page, as the MCP tool does", async () => {
    // `--max 0` used to run a one-page crawl while MCP refused `max: 0`.
    expect(await run(["crawl", "https://s.test/", "--max", "0"])).toBe(2);
    expect(stderr()).toMatch(/--max must be a positive whole number/);
    await expect(webindexAdapter().callTool("webindex_crawl", { url: "https://s.test/", max: 0 })).rejects.toThrow(/positive whole number/);
  });

  it("keeps a crawl under a path prefix, and off the sitemap when asked", async () => {
    const site = () =>
      installFetchMock((url) => {
        if (url.includes("robots.txt")) return { status: 404, body: "", contentType: "text/plain" };
        if (url.includes("sitemap")) return { body: "<urlset><url><loc>https://sc.test/docs/listed</loc></url></urlset>", contentType: "application/xml" };
        if (url === "https://sc.test/") return page('<a href="/docs/a">a</a><a href="/shop/b">b</a>');
        return page("<p>ok</p>");
      });
    const spy = site();
    expect(await run(["crawl", "https://sc.test/", "--max", "10", "--depth", "1", "--prefix", "/docs/", "--no-sitemap", "--json"])).toBe(0);
    expect(JSON.parse(stdout()).pages.map((p: { url: string }) => p.url)).toEqual(["https://sc.test/", "https://sc.test/docs/a"]);
    expect(spy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("sitemap"))).toEqual([]);

    site();
    const r = await webindexAdapter().callTool("webindex_crawl", { url: "https://sc.test/", max: 10, depth: 1, prefix: "/docs/", sitemap: true });
    expect(JSON.parse(r.text).pages.map((p: { url: string }) => p.url)).toEqual(["https://sc.test/", "https://sc.test/docs/listed", "https://sc.test/docs/a"]);
  });

  it("walks a site within its budget and reports what it was refused", async () => {
    installFetchMock((url) => {
      if (url.includes("robots.txt")) return { status: 200, body: "User-agent: *\nDisallow: /private", contentType: "text/plain" };
      if (url.includes("sitemap")) return { status: 404, body: "", contentType: "text/plain" };
      if (url === "https://s.test/") return page('<a href="/a">a</a><a href="/private">p</a>');
      return page("<p>ok</p>");
    });
    process.env[envName("POLITE_DELAY_MS")] = "0";
    expect(await run(["crawl", "https://s.test/", "--max", "5", "--json"])).toBe(0);
    const r = JSON.parse(stdout());
    expect(r.pages.map((p: { url: string }) => p.url)).toEqual(["https://s.test/", "https://s.test/a"]);
    expect(r.disallowed).toEqual(["https://s.test/private"]);
  });

  it("embeds a text, and says which command to run when nothing answers", async () => {
    installFetchMock((url) =>
      url.includes("/api/tags")
        ? { status: 200, body: "{}", contentType: "application/json" }
        : { status: 200, body: JSON.stringify({ embeddings: [[0.1, 0.2]] }), contentType: "application/json" },
    );
    process.env[envName("OLLAMA")] = "http://ol.test";
    expect(await run(["embed", "hello", "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ dimensions: 2, vector: [0.1, 0.2] });

    out = [];
    err = [];
    resetOllamaProbe();
    installFetchMock(() => ({ status: 502, body: "", contentType: "text/plain" }));
    expect(await run(["embed", "hello"])).toBe(1);
    expect(stderr()).toMatch(/semantic up/);
  });

  it("embeds a whole file of texts in one run, in input order", async () => {
    // The MCP tool took texts[]; the CLI took one argv string, so a file of
    // passages cost a process and a probe per line.
    resetOllamaProbe();
    process.env[envName("OLLAMA")] = "http://ol.test";
    const batches: string[][] = [];
    installFetchMock((url, init) => {
      if (url.includes("/api/tags")) return { status: 200, body: "{}", contentType: "application/json" };
      const input = JSON.parse(String(init?.body)).input as string[];
      batches.push(input);
      return { status: 200, body: JSON.stringify({ embeddings: input.map((t) => [t.length, 0]) }), contentType: "application/json" };
    });
    const file = join(dir, "texts.json");
    writeFileSync(file, JSON.stringify(["a", "bbb", "cc"]));
    expect(await run(["embed", "--docs", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({
      dimensions: 2,
      vectors: [
        [1, 0],
        [3, 0],
        [2, 0],
      ],
    });

    out = [];
    const lines = join(dir, "texts.txt");
    writeFileSync(lines, "first line\n\nsecond\n");
    expect(await run(["embed", "--docs", lines, "--lines"])).toBe(0);
    expect(stdout()).toBe("10 0\n6 0\n");

    out = [];
    err = [];
    writeFileSync(file, JSON.stringify(["a", 3]));
    expect(await run(["embed", "--docs", file])).toBe(1);
    expect(stderr()).toMatch(/--docs .* must be a non-empty JSON array of strings/);
  });

  it("ranks hybridly, and keeps the degradation note off stdout", async () => {
    // The reason a run ranked lexically must be visible without landing in the
    // middle of the ranking — the same rule `search` follows.
    resetOllamaProbe();
    installFetchMock(() => ({ status: 502, body: "", contentType: "text/plain" }));
    process.env[envName("OLLAMA")] = "http://ol.test";
    const docs = join(dir, "docs.json");
    writeFileSync(
      docs,
      JSON.stringify([
        { url: "https://a.test", title: "Token bucket", text: "smooths bursts" },
        { url: "https://b.test", title: "Braising", text: "a slow method" },
      ]),
    );
    expect(await run(["hybrid", "--query", "token bucket", "--docs", docs])).toBe(0);
    expect(stdout()).toContain("https://a.test");
    expect(stdout()).not.toMatch(/semantic up/);
    expect(stderr()).toMatch(/semantic up/);
  });

  it("fingerprints a URL, then answers whether it changed", async () => {
    installFetchMock(() => ({ status: 200, body: "v1", contentType: "text/html", headers: { etag: '"a"' } }));
    expect(await run(["changed", "https://c.test/", "--json"])).toBe(0);
    expect(JSON.parse(stdout()).etag).toBe('"a"');

    out = [];
    installFetchMock(() => ({ status: 200, body: "v2", contentType: "text/html", headers: { etag: '"b"' } }));
    expect(await run(["changed", "https://c.test/", "--etag", '"a"'])).toBe(0);
    expect(stdout()).toMatch(/^changed \(via etag\)/);
  });

  it("prints every validator and the status in a baseline", async () => {
    installFetchMock(() => ({ status: 200, body: "v1", contentType: "text/html", headers: { "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT" } }));
    expect(await run(["changed", "https://c.test/"])).toBe(0);
    expect(stdout()).toMatch(/^etag -$/m);
    expect(stdout()).toMatch(/^last-modified Wed, 21 Oct 2015 07:28:00 GMT$/m);
    expect(stdout()).toMatch(/^hash [0-9a-f]{64}$/m);
    expect(stdout()).toMatch(/^status 200$/m);
  });

  it.each([false, true])("fails a baseline it could not read instead of printing an empty one (json=%s)", async (json) => {
    // A watcher storing "etag - / hash -" stored nothing, and learned of the
    // failure only on its next run.
    installFetchMock(() => ({ status: 404, body: "gone", contentType: "text/html" }));
    expect(await run(["changed", "https://c.test/missing", ...(json ? ["--json"] : [])])).toBe(1);
    expect(stderr()).toMatch(/could not read https:\/\/c\.test\/missing: status 404/);
    if (json) expect(JSON.parse(stdout())).toMatchObject({ status: 404, error: "status 404" });
    else expect(stdout()).toBe("");
  });

  it("revalidates with --last-modified, for servers that send no ETag", async () => {
    let sent: Record<string, string> = {};
    installFetchMock((_url, init) => {
      sent = (init?.headers ?? {}) as Record<string, string>;
      return { status: 304, body: "" };
    });
    expect(await run(["changed", "https://c.test/", "--last-modified", "Wed, 21 Oct 2015 07:28:00 GMT"])).toBe(0);
    expect(sent["if-modified-since"]).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(stdout()).toMatch(/^unchanged \(via not-modified\)/);
  });

  it("exits non-zero when it could not tell whether a URL changed", async () => {
    // A watcher script must never read an error as "nothing to do".
    installFetchMock(() => ({ status: 500, body: "", contentType: "text/plain" }));
    expect(await run(["changed", "https://c.test/", "--etag", '"a"'])).toBe(1);
    expect(stdout()).toMatch(/unknown/);
  });
});

describe("audit regressions", () => {
  it.each(["txt", "md"])("preserves literal markup in explicit .%s files through CLI and MCP", async (extension) => {
    const file = join(dir, `literal.${extension}`);
    const text = "<html> is a literal tag in this document. <T> is a generic.\n";
    writeFileSync(file, text);
    expect(await run(["extract", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ text, extractor: "plain" });
    expect((await webindexAdapter().callTool("webindex_extract", { path: file })).text).toBe(`${text}\n\n---\nextractor: plain`);
  });

  it("does not let a quoted <meta charset> in a Markdown file change its decoding", async () => {
    const file = join(dir, "charset-example.md");
    const text = 'Declare it with `<meta charset="iso-8859-1">`.\n\nUn café.\n';
    writeFileSync(file, text, "utf8");
    expect(await run(["extract", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ text, extractor: "plain" });
  });

  it("extracts HTML fragments when the extension explicitly names HTML", async () => {
    const file = join(dir, "fragment.html");
    writeFileSync(file, "<p>Visible text</p>");
    expect(await run(["extract", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ text: "Visible text", extractor: "native" });
  });

  it("preserves a rank limit sent by an MCP client as a numeric string", async () => {
    const server = createServer(webindexAdapter());
    const messages: any[] = [];
    await server.handle(
      {
        id: 1,
        method: "tools/call",
        params: {
          name: "webindex_rank",
          arguments: {
            question: "alpha",
            limit: "1",
            documents: [
              { url: "a", text: "alpha beta" },
              { url: "b", text: "alpha zeta" },
            ],
          },
        },
      },
      (m) => {
        messages.push(m);
      },
    );
    expect(JSON.parse(messages[0].result.content[0].text).ranked).toHaveLength(1);
  });

  it("adds the dense lane to webindex_rank on request, and returns the note when there is none", async () => {
    resetOllamaProbe();
    process.env[envName("OLLAMA")] = "http://ol.test";
    installFetchMock(() => ({ status: 502, body: "", contentType: "text/plain" }));
    const adapter = webindexAdapter();
    const decl = adapter.listTools(LATEST_PROTOCOL).find((t) => t.name === "webindex_rank");
    expect(decl?.inputSchema.properties).toHaveProperty("dense");
    const r = await adapter.callTool("webindex_rank", {
      question: "alpha",
      dense: true,
      documents: [
        { url: "a", text: "alpha beta" },
        { url: "b", text: "zeta" },
      ],
    });
    const j = JSON.parse(r.text);
    expect(j.ranked.map((x: { url: string }) => x.url)).toEqual(["a", "b"]);
    expect(j.note).toMatch(/semantic up/);
  });

  it("says plainly that webindex_embed fails, with the note, when nothing answers", async () => {
    const decl = webindexAdapter()
      .listTools(LATEST_PROTOCOL)
      .find((t) => t.name === "webindex_embed");
    expect(decl?.description).not.toMatch(/rather than an error/);
    expect(decl?.description).toMatch(/fails with a note/i);
  });

  it.each(["text", "title", "headings"])("rejects an incorrectly typed rank %s as invalid params", async (field) => {
    const server = createServer(webindexAdapter());
    const messages: any[] = [];
    await server.handle(
      {
        id: 1,
        method: "tools/call",
        params: {
          name: "webindex_rank",
          arguments: {
            question: "alpha",
            documents: [{ url: "a", [field]: 123 }],
          },
        },
      },
      (m) => {
        messages.push(m);
      },
    );
    expect(messages[0].error).toMatchObject({ code: -32602 });
    expect(messages[0].error.message).toContain(field);
    expect(messages[0].error.message).toContain("[0]");
  });

  it.each([false, true])("fails a stopword-only rank consistently (json=%s)", async (json) => {
    const docs = join(dir, "docs.json");
    writeFileSync(docs, JSON.stringify([{ url: "a", text: "alpha" }]));
    expect(await run(["rank", "--query", "what is the of", "--docs", docs, ...(json ? ["--json"] : [])])).toBe(1);
    expect(stderr()).toContain("no rankable terms");
    if (json) expect(JSON.parse(stdout()).queryTerms).toEqual([]);
  });

  // extractLocal routed office files by extension only: an extension-less or
  // misnamed .docx came back as 37 KB of `PK\u0003\u0004…`, extractor "plain",
  // exit 0.
  it.each(["report", "report.txt", "report.bin"])("reads a local office document named %s by its bytes", async (name) => {
    const file = join(dir, name);
    writeFileSync(file, readFileSync(join(__dirname, "fixtures", "docs", "sample.docx")));
    expect(await run(["extract", file, "--json"])).toBe(1);
    const result = JSON.parse(stdout());
    expect(result.text).toBe("");
    expect(result.extractor).toBe("none");
    expect(result.reason).toMatch(/no document converter available/);
  });

  it("reads a local office document through the built-in rung, whatever its name", async () => {
    process.env[envName("DOC_ENGINE")] = "builtin";
    const file = join(dir, "report.bin");
    writeFileSync(file, readFileSync(join(__dirname, "fixtures", "docs", "report.docx")));
    expect(await run(["extract", file, "--json"])).toBe(0);
    const result = JSON.parse(stdout());
    expect(result.extractor).toBe("builtin");
    expect(result.text).toContain("| EMEA | 1.2 | 1.5 |");
  });

  it("reads a local PDF with no extension through the PDF ladder", async () => {
    const file = join(dir, "paper");
    writeFileSync(file, "%PDF-1.4\n1 0 obj\n<< /Length 30 >>\nstream\nBT (Local PDF text) Tj ET\nendstream\nendobj\n");
    expect(await run(["extract", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ text: "Local PDF text", extractor: "native" });
  });

  // `.csv` went to the converter before the plain-text list was consulted, and
  // with no converter (NO_NPX, offline, DOC_ENGINE=none) a CSV was refused.
  it("falls back to the plain text of a local CSV when no converter is available", async () => {
    const file = join(dir, "data.csv");
    writeFileSync(file, "region,q1,q2\nEMEA,1.2,1.5\n");
    expect(await run(["extract", file, "--json"])).toBe(0);
    expect(JSON.parse(stdout())).toMatchObject({ text: "region,q1,q2\nEMEA,1.2,1.5\n", extractor: "plain" });
  });

  it("refuses a local binary file instead of printing its bytes", async () => {
    const file = join(dir, "photo.png");
    writeFileSync(file, Buffer.from("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x10", "latin1"));
    expect(await run(["extract", file, "--json"])).toBe(1);
    expect(JSON.parse(stdout())).toMatchObject({ text: "", extractor: "none" });
    expect(JSON.parse(stdout()).reason).toMatch(/binary/);
  });

  it.each([false, true])("fails an empty local extraction consistently (json=%s)", async (json) => {
    const file = join(dir, "empty.txt");
    writeFileSync(file, "");
    expect(await run(["extract", file, ...(json ? ["--json"] : [])])).toBe(1);
    if (json) expect(JSON.parse(stdout()).chars).toBe(0);
  });

  it.each([false, true])("fails a disabled search consistently (json=%s)", async (json) => {
    expect(await run(["search", "alpha", "--engine", "off", "--searxng", "off", "--firecrawl", "off", ...(json ? ["--json"] : [])])).toBe(1);
    if (json) expect(JSON.parse(stdout()).hits).toEqual([]);
  });

  it.each([false, true])("fails an unreadable fetched page consistently (json=%s)", async (json) => {
    installFetchMock(() => ({ body: "", status: 404 }));
    expect(await run(["fetch", "https://audit.test/empty", ...(json ? ["--json"] : [])])).toBe(1);
    if (json) expect(JSON.parse(stdout()).chars).toBe(0);
  });
});
