// `setCacheMode({ offline: true })` used to be read by the page cache alone:
// httpGet, httpJson, fetchAndExtract, the search rungs and the forge client went
// to the network anyway, and three skills had to wrap them.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchAndExtract,
  httpGet,
  httpJson,
  resetCacheMode,
  search,
  searchViaFirecrawl,
  searchViaKeyless,
  searchViaSearxng,
  setCacheMode,
} from "../src/index.js";
import {
  canonicalRepo,
  crawlSite,
  ensureClone,
  ensureHistoryDepth,
  extractPdf,
  listReleases,
  listVideos,
  probeVideo,
  rescueViaHarnesses,
  resolveRepo,
  scrapeViaFirecrawl,
  sh,
} from "../src/index.js";
import { envName } from "../src/brand.js";
import { resetHaveCache } from "../src/exec.js";
import { resetNpxState } from "../src/pdf/npx.js";
import { resetPdfLadderCache } from "../src/pdf/ladder.js";
import { extractDocument, resetDocLadderCache } from "../src/doc/ladder.js";
import { firecrawlReady, probeFirecrawl, resetFirecrawlProbeCache } from "../src/firecrawl.js";
import { readVia, searchVia } from "../src/harness.js";
import { readRenderedPage } from "../src/browser/read.js";
import { probeSearxng, resetSearxngProbeCache } from "../src/search.js";
import { stackControl } from "../src/stack.js";

let asked: string[];

beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    return new Response("OK", { status: 200, headers: { "content-type": "text/html" } });
  });
  setCacheMode({ offline: true });
});
afterEach(() => {
  resetCacheMode();
  vi.unstubAllGlobals();
});

describe("offline mode", () => {
  it("refuses httpGet and httpJson, and says it is offline rather than down", async () => {
    expect(await httpGet("https://example.org/a")).toMatchObject({ ok: false, status: 0, error: "offline: example.org was not asked" });
    expect(await httpJson("GET", "https://api.example.org/x")).toMatchObject({ ok: false, status: 0, error: "offline: api.example.org was not asked" });
    expect(asked).toEqual([]);
  });

  it("returns a note from fetchAndExtract, for a page and for a video", async () => {
    for (const url of ["https://example.org/a", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]) {
      expect(await fetchAndExtract(url)).toMatchObject({ text: "", status: 0, note: `Offline: ${url} was not fetched.` });
    }
    expect(asked).toEqual([]);
  });

  it("never reports a search it did not make as an empty web", async () => {
    const r = await search("whales", { searxng: "http://127.0.0.1:8888" });
    expect(r).toMatchObject({ hits: [], searched: false, notes: ["Offline: nothing was searched."] });
    expect(r.rungs?.every((x) => x.outcome === "not-tried" || x.outcome === "disabled")).toBe(true);
    const keyless = await searchViaKeyless("mojeek", "whales");
    expect(keyless).toMatchObject({ hits: [], stopped: true });
    expect(keyless.answered).toBeUndefined();
    expect(await searchViaSearxng("whales", { searxng: "http://127.0.0.1:8888" })).toMatchObject({ searched: false });
    expect((await searchViaFirecrawl("whales", 5, { firecrawl: "http://127.0.0.1:3002" })).why).toMatch(/offline/);
    expect(asked).toEqual([]);
  });

  it("refuses the forge API", async () => {
    const r = await listReleases(resolveRepo("github.com/a/b"));
    expect(asked).toEqual([]);
    expect(JSON.stringify(r)).toMatch(/offline/);
  });

  it("still asks a service on this machine", async () => {
    vi.unstubAllGlobals();
    const server = createServer((_q, res) => res.end("local"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      expect(await httpGet(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).toMatchObject({ ok: true, body: "local" });
    } finally {
      server.close();
    }
  });

  it("does not take a hostname that merely starts like loopback for this machine", async () => {
    expect((await httpGet("http://127.0.0.1.example.org/")).error).toMatch(/offline/);
    expect((await httpGet("http://localhost.example.org/")).error).toMatch(/offline/);
    expect(asked).toEqual([]);
  });
});

describe("offline mode, beyond this engine's own HTTP client", () => {
  it("does not follow a local service's redirect out of the machine", async () => {
    vi.unstubAllGlobals();
    const real = globalThis.fetch;
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(String(url));
      return new URL(url).hostname === "127.0.0.1" ? real(url, init) : new Response("the web");
    });
    const server = createServer((_q, res) => res.writeHead(302, { location: "https://example.org/a" }).end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const refused = { ok: false, status: 0, error: "offline: example.org was not asked" };
      expect(await httpGet(at)).toMatchObject(refused);
      expect(await httpGet(at, { authorizeUrl: async () => true })).toMatchObject(refused);
      expect(await httpJson("GET", at)).toMatchObject(refused);
      expect(urls.every((u) => u === at)).toBe(true);
    } finally {
      server.close();
    }
  });

  it("does not have Firecrawl Local open a page, or walk a site", async () => {
    resetFirecrawlProbeCache();
    vi.stubEnv(envName("POLITE_DELAY_MS"), "0");
    const local = { firecrawl: "http://127.0.0.1:3002" };
    expect(await scrapeViaFirecrawl("https://example.org/a", local)).toEqual({ why: "Firecrawl was not asked: offline." });
    expect((await crawlSite("https://example.org/", { ...local, delayMs: 0, ignoreRobots: true })).pages.filter((p) => p.text)).toEqual([]);
    expect(asked).toEqual([]);
    vi.unstubAllEnvs();
  });

  it("does not ask another agent for a page", async () => {
    expect(await rescueViaHarnesses("https://example.org/a", { status: 403, text: "" }, ["claude"])).toEqual({ notes: ["No other agent was asked: offline."] });
  });

  it("does not probe a remote service, and does not remember it as down", async () => {
    resetFirecrawlProbeCache();
    resetSearxngProbeCache();
    const start = vi.fn();
    expect(await probeFirecrawl("https://fc.example.org", true)).toBe(false);
    expect(await firecrawlReady("https://fc.example.org", { firecrawl: "https://fc.example.org" })).toBe(false);
    expect(await firecrawlReady("http://localhost:3002", {}, start, start)).toBe(false);
    expect(await probeSearxng("https://sx.example.org", true)).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    setCacheMode({ offline: false });
    expect(await probeFirecrawl("https://fc.example.org", true)).toBe(true);
    expect(await probeSearxng("https://sx.example.org", true)).toBe(true);
    resetFirecrawlProbeCache();
    resetSearxngProbeCache();
  });

  it("renders no public page in the browser", async () => {
    const spawn = vi.fn();
    await expect(readRenderedPage("https://example.org/a", { deps: { spawn } })).rejects.toThrow("offline: example.org was not asked");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not bring the stack up: that pulls images", () => {
    const run = vi.fn(() => ({ ok: true, status: 0, stdout: "", stderr: "" }));
    for (const service of ["searxng", "firecrawl", "semantic"]) {
      const r = stackControl(service, "up", { run, has: () => true });
      expect(r.code, service).toBe(1);
      expect(r.message, service).toContain("offline");
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("does not run yt-dlp", async () => {
    const run = vi.fn();
    expect(await probeVideo("https://www.youtube.com/watch?v=dQw4w9WgXcQ", run)).toEqual({ error: "offline: yt-dlp was not run" });
    expect(await listVideos("https://www.youtube.com/@x/videos", { deps: { run } })).toEqual({ error: "offline: yt-dlp was not run" });
    expect(run).not.toHaveBeenCalled();
  });

  // Stand-ins that write down what they were asked.
  describe.skipIf(process.platform === "win32")("the programs it runs", () => {
    let dir: string;
    const log = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : "");
    const standIn = (name: string, body: string) => {
      writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, "bin", name), 0o755);
    };
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "wi-offline-"));
      mkdirSync(join(dir, "bin"));
      vi.stubEnv("PATH", `${join(dir, "bin")}${delimiter}${process.env.PATH}`);
      vi.stubEnv(envName("REPO_DIR"), join(dir, "repos"));
      resetHaveCache();
      resetNpxState();
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      resetHaveCache();
      resetNpxState();
      rmSync(dir, { recursive: true, force: true });
    });

    it("does not start another agent to search or to read", async () => {
      standIn("claude", `echo "claude $*" >> "${join(dir, "log")}"; echo '{}'`);
      expect(await searchVia("claude", ["whales"])).toEqual({ harness: "claude", hits: [], notes: ["claude was not asked to search: offline."] });
      expect(await readVia("claude", "https://example.org/a")).toMatchObject({
        status: "failed",
        note: "claude was not asked to read https://example.org/a: offline.",
      });
      expect(log()).toBe("");
    });

    it("does not look a repository's name up through gh", async () => {
      vi.stubEnv(envName("NO_GH"), "");
      standIn("gh", `echo "gh $*" >> "${join(dir, "log")}"; echo new/name`);
      expect(await canonicalRepo(resolveRepo("github.com/a/offline-only"))).toBe("a/offline-only");
      expect(log()).toBe("");
    });

    it("does not clone, refresh or deepen from another machine, and still does from this one", async () => {
      const origin = join(dir, "origin");
      const git = (...args: string[]) =>
        expect(sh("git", ["-c", "user.name=t", "-c", "user.email=t@t.test", "-c", "commit.gpgsign=false", ...args]).ok).toBe(true);
      git("init", "-q", origin);
      for (const n of ["one", "two"]) git("-C", origin, "commit", "-q", "--allow-empty", "-m", n);
      const tree = await ensureClone(resolveRepo(`file://${origin}`));
      expect(await ensureHistoryDepth(tree)).toEqual({ ok: true });

      standIn(
        "git",
        `case "$*" in *" clone "*|"clone "*|*" fetch "*) echo "git $*" >> "${join(dir, "log")}"; exit 1;; esac; exec "${sh("which", ["-a", "git"]).stdout.trim().split("\n").pop()}" "$@"`,
      );
      for (const at of ["https://example.org/a/b.git", "git@example.org:a/b.git", "ssh://git@example.org/a/b.git"]) {
        await expect(ensureClone(resolveRepo(at)), at).rejects.toThrow(/^offline: .* was not cloned$/);
      }
      git("-C", tree, "remote", "set-url", "origin", "https://example.org/a/b.git");
      git("-C", tree, "config", "remote.origin.partialclonefilter", "blob:none");
      const again = join(dir, "again"); // a path with no verdict yet
      sh("cp", ["-R", tree, again]);
      expect(await ensureHistoryDepth(again)).toMatchObject({ ok: false, note: expect.stringMatching(/offline/) });
      expect(log()).toBe("");
    });

    it("has npx run what it holds, and download nothing", async () => {
      standIn("npx", `echo "npx offline=$npm_config_offline" >> "${join(dir, "log")}"; echo "npm error code ENOTCACHED" >&2; exit 1`);
      vi.stubEnv(envName("NO_NPX"), "");
      vi.stubEnv(envName("PDF_ENGINE"), "pdf-inspector");
      await extractPdf(Buffer.from("%PDF-1.4\n%%EOF"), {});
      expect(log()).toMatch(/^(?:npx offline=true\n)+$/);
    });

    it("asks npx again once offline mode is left, for a document as for a PDF", async () => {
      standIn("npx", `echo "offline=$npm_config_offline" >> "${join(dir, "log")}"; echo "npm error code ENOTCACHED" >&2; exit 1`);
      vi.stubEnv(envName("NO_NPX"), "");
      vi.stubEnv(envName("PDF_ENGINE"), "pdf-inspector");
      const pdf = () => extractPdf(Buffer.from("%PDF-1.4\n%%EOF"), {});
      const doc = () => extractDocument(Buffer.from("PK"), { format: "docx", textFallback: false }, { engines: ["anydoc"] });
      for (const read of [pdf, doc]) {
        resetPdfLadderCache();
        resetDocLadderCache();
        writeFileSync(join(dir, "log"), "");
        setCacheMode({ offline: true });
        await read();
        const once = log();
        expect(once).toMatch(/^(?:offline=true\n)+$/);
        await read(); // still remembered while offline: one probe for a whole run
        expect(log()).toBe(once);
        setCacheMode({ offline: false });
        await read();
        expect(log().slice(once.length)).toMatch(/^(?:offline=\n)+$/);
      }
    });
  });
});
