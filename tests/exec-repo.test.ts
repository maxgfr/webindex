import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brand, envName } from "../src/brand.js";
import { have, resetHaveCache, sh, shAsync } from "../src/exec.js";
import { fetchFeed, fetchSitemap } from "../src/feed.js";
import { listTags } from "../src/forge.js";
import { lookupPackage } from "../src/registry.js";
import { ensureClone, ensureHistoryDepth, headCommit, originUrl, repoCacheRoot, resetHistoryDepthCache, resolveRepo, sameCommit } from "../src/repo.js";
import { slugify } from "../src/text.js";
import { installFetchMock } from "./fetchmock.js";

afterEach(() => {
  vi.unstubAllGlobals();
  resetHaveCache();
  resetHistoryDepthCache();
});

// `node` is the one executable guaranteed present — this suite is running in it.
const NODE = process.execPath;

// A command that starts a long-lived child sharing its pipes, records the
// child's pid in the file named by its first argument, and then waits.
const SPAWN_GRANDCHILD = `
  const { spawn } = require('node:child_process');
  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
  require('node:fs').writeFileSync(process.argv[1], String(g.pid));
  setTimeout(() => {}, 30000);
`;

/** Wait (briefly) for a pid to be gone — or a zombie, which is dead but unreaped. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0);
      if (process.platform === "linux" && / Z /.test(readFileSync(`/proc/${pid}/stat`, "latin1"))) return true;
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe("running a command", () => {
  it("captures stdout and reports success", () => {
    const r = sh(NODE, ["-e", "process.stdout.write('hello')"]);
    expect(r).toMatchObject({ ok: true, status: 0, stdout: "hello" });
    expect(r.missing).toBeUndefined();
  });

  it("keeps stderr and the exit code on failure", () => {
    const r = sh(NODE, ["-e", "process.stderr.write('boom'); process.exit(3)"]);
    expect(r.ok).toBe(false);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("boom");
    // Failed, but PRESENT — the distinction the whole module exists for.
    expect(r.missing).toBeUndefined();
  });

  it("separates 'the command failed' from 'the command is not installed'", () => {
    const r = sh("definitely-not-a-real-binary-xyz", []);
    expect(r.ok).toBe(false);
    expect(r.missing).toBe(true);
    // A caller that cannot tell these apart tells the user to check their
    // network when they need to install something.
    expect(sh(NODE, ["-e", "process.exit(1)"]).missing).toBeUndefined();
  });

  it("passes stdin through", () => {
    const r = sh(NODE, ["-e", "process.stdin.pipe(process.stdout)"], { input: "piped" });
    expect(r.stdout).toBe("piped");
  });

  it("runs in a given directory", () => {
    const r = sh(NODE, ["-e", "process.stdout.write(process.cwd())"], { cwd: "/tmp" });
    expect(r.stdout).toContain("tmp");
  });

  it("answers `have` for a present and an absent binary, and memoises", () => {
    expect(have(process.platform === "win32" ? "cmd" : "sh")).toBe(true);
    expect(have("definitely-not-a-real-binary-xyz")).toBe(false);
    expect(have("definitely-not-a-real-binary-xyz")).toBe(false); // cached
  });
});

describe("running a command without blocking", () => {
  it("resolves with stdout", async () => {
    const r = await shAsync(NODE, ["-e", "process.stdout.write('async hello')"]);
    expect(r).toMatchObject({ ok: true, status: 0, stdout: "async hello" });
  });

  it("reports a non-zero exit with its stderr", async () => {
    const r = await shAsync(NODE, ["-e", "process.stderr.write('nope'); process.exit(2)"]);
    expect(r).toMatchObject({ ok: false, status: 2 });
    expect(r.stderr).toContain("nope");
  });

  it("flags a missing binary rather than hanging", async () => {
    const r = await shAsync("definitely-not-a-real-binary-xyz", []);
    expect(r.missing).toBe(true);
    expect(r.ok).toBe(false);
  });

  it("kills a command that outruns its timeout, and says so", async () => {
    const r = await shAsync(NODE, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 150 });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(124);
    expect(r.stderr).toMatch(/timed out after 150ms/);
  });

  // setTimeout holds at most 2^31-1 ms and fires a longer delay after 1 ms, so
  // a generous ceiling — passed in or set in the environment — killed every
  // command the instant it started.
  it("lets a command finish under a timeout too long for a timer", async () => {
    const slow = ["-e", "setTimeout(() => process.stdout.write('done'), 200)"];
    expect(await shAsync(NODE, slow, { timeoutMs: 2 ** 31 })).toMatchObject({ ok: true, status: 0, stdout: "done" });
    vi.stubEnv(envName("SH_TIMEOUT_MS"), String(2 ** 40));
    try {
      expect(await shAsync(NODE, slow)).toMatchObject({ ok: true, status: 0, stdout: "done" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("kills a command its caller aborts, and never starts one already aborted", async () => {
    const ctl = new AbortController();
    const started = Date.now();
    const pending = shAsync(NODE, ["-e", "setTimeout(() => {}, 10000)"], { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    const r = await pending;
    expect(r).toMatchObject({ ok: false, status: 130, stderr: "aborted" });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await shAsync(NODE, ["-e", "1"], { signal: ctl.signal })).toMatchObject({ ok: false, status: 130 });
  });

  // A command that spawns its own child (git clone and its transport) left that
  // grandchild running after the kill, holding the pipes — the process could
  // not exit until it finished.
  it("kills the command's children with it at the timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webindex-tree-"));
    const pidFile = join(dir, "grandchild.pid");
    try {
      const started = performance.now();
      const r = await shAsync(NODE, ["-e", SPAWN_GRANDCHILD, pidFile], { timeoutMs: 1500 });
      expect(r.status).toBe(124);
      expect(performance.now() - started).toBeLessThan(4000);
      expect(await gone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails on an output too long to hold, as sh does, instead of returning the start of it", async () => {
    const long = ["-e", "const l = 'x'.repeat(1023) + '\\n'; for (let i = 0; i < 25 * 1024; i++) process.stdout.write(l)"];
    const r = await shAsync(NODE, long);
    expect(r).toMatchObject({ ok: false, status: 1, stderr: "the command printed more than 24 MB and was stopped" });
    expect(sh(NODE, long)).toMatchObject({ ok: false, status: 1 });
  });

  // `stdout += String(chunk)` decoded each 64 KiB chunk on its own, so a
  // character split across two chunks became two U+FFFD.
  it("decodes a multi-byte character split across chunks", async () => {
    const text = `x${"é".repeat(200_000)}${"日本語".repeat(50_000)}`;
    const r = await shAsync(NODE, ["-e", "process.stdout.write('x' + 'é'.repeat(200000) + '日本語'.repeat(50000))"]);
    expect(r.stdout).not.toContain("�");
    expect(r.stdout).toBe(text);
  });

  // spawn validates argv synchronously; a NUL (which an MCP argument can carry
  // into a ref or branch name) threw out of the "never throws" contract.
  it("returns a result for an argument with a NUL byte instead of throwing", async () => {
    expect(sh("echo", ["a\0b"])).toMatchObject({ ok: false, status: 1 });
    await expect(shAsync("echo", ["a\0b"])).resolves.toMatchObject({ ok: false, status: 1 });
  });

  it("actually overlaps — that is the reason it exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webindex-overlap-"));
    // Each child waits for all three arrivals before it can succeed. A serial
    // implementation times out its first child; a loaded machine may take its
    // time without turning scheduler latency into a false failure.
    const child = `
      const fs = require('node:fs');
      fs.writeFileSync(process.argv[1], 'ready');
      const deadline = setTimeout(() => process.exit(3), 4000);
      const poll = setInterval(() => {
        if (fs.readdirSync('.').length !== 3) return;
        clearTimeout(deadline);
        clearInterval(poll);
        process.stdout.write('overlapped');
      }, 10);
    `;
    try {
      const results = await Promise.all([1, 2, 3].map((id) => shAsync(NODE, ["-e", child, String(id)], { cwd: dir, timeoutMs: 5000 })));
      for (const result of results) expect(result).toMatchObject({ ok: true, stdout: "overlapped" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("git helpers over a real repository", () => {
  it("reads HEAD and origin from a checkout, and nothing from a non-repo", () => {
    const head = headCommit(process.cwd());
    expect(head === undefined || /^[0-9a-f]{40}$/.test(head)).toBe(true);
    expect(headCommit("/tmp")).toBeUndefined();
    expect(originUrl("/tmp")).toBeUndefined();
  });

  it("compares commits, tolerating an absent side", () => {
    expect(sameCommit("abc", "abc")).toBe(true);
    expect(sameCommit("abc", "def")).toBe(false);
    expect(sameCommit(undefined, "abc")).toBe(false);
    expect(sameCommit(undefined, undefined)).toBe(false);
  });

  it("puts clones under the brand's own root", () => {
    expect(repoCacheRoot()).toMatch(/repos$/);
  });

  it("keeps clones per user by default, as the fetch cache does", () => {
    const uid = process.getuid?.();
    expect(repoCacheRoot()).toBe(join(tmpdir(), uid === undefined ? brand().name : `${brand().name}-${uid}`, "repos"));
  });

  it("returns the directory itself for a local ref, with no network", async () => {
    expect(await ensureClone(resolveRepo(process.cwd()))).toBe(process.cwd());
  });

  it("refuses to clone something that does not name a repository", async () => {
    await expect(ensureClone(resolveRepo("some free text"))).rejects.toThrow(/does not name a repository/);
  });

  it("says history is unavailable rather than failing the whole call", async () => {
    // /tmp is not a working tree at all. The honest answer is a NOTE saying so,
    // not an exception — and not `{ ok: true }` either, which is what this
    // returned while it only looked for `.git/shallow`: a claim that a directory
    // with no history has all of it. A caller that walks commits needs to be able
    // to tell "nothing to deepen" from "nothing to walk".
    expect(await ensureHistoryDepth("/tmp")).toEqual({ ok: false, note: expect.stringMatching(/not a git working tree/i) });
  });
});

describe("the fetching half of feeds and sitemaps", () => {
  const RSS = `<rss><channel><title>B</title><item><title>One</title><link>https://ex.test/1</link></item></channel></rss>`;

  it("fetches and parses a feed", async () => {
    installFetchMock(() => ({ body: RSS, contentType: "application/rss+xml" }));
    const f = await fetchFeed("https://ex.test/feed.xml");
    expect(f?.items[0]).toMatchObject({ title: "One", url: "https://ex.test/1" });
  });

  it("returns undefined for a feed URL that answers with nothing usable", async () => {
    installFetchMock(() => ({ status: 404, body: "" }));
    expect(await fetchFeed("https://ex.test/feed.xml")).toBeUndefined();
    installFetchMock(() => ({ body: "<html>not a feed</html>" }));
    expect(await fetchFeed("https://ex.test/feed.xml")).toBeUndefined();
  });

  it("follows a sitemap index, bounded by max", async () => {
    installFetchMock((url) => {
      if (url.endsWith("/sitemap.xml"))
        return { body: `<sitemapindex><sitemap><loc>https://ex.test/a.xml</loc></sitemap><sitemap><loc>https://ex.test/b.xml</loc></sitemap></sitemapindex>` };
      return { body: `<urlset><url><loc>${url.replace(".xml", "/page")}</loc></url></urlset>` };
    });
    const s = await fetchSitemap("https://ex.test/anything", { max: 2 });
    // index + one child = the budget. Enumerating a site is the caller's spend.
    expect(s.urls).toHaveLength(1);
    expect(s.sitemaps).toEqual(["https://ex.test/a.xml", "https://ex.test/b.xml"]);
  });

  it("prefers the sitemaps robots.txt names", async () => {
    const seen: string[] = [];
    installFetchMock((url) => {
      seen.push(url);
      return { body: `<urlset><url><loc>https://ex.test/p</loc></url></urlset>` };
    });
    await fetchSitemap("https://ex.test/x", { sitemaps: ["https://ex.test/declared.xml"], max: 1 });
    expect(seen[0]).toBe("https://ex.test/declared.xml");
  });

  it("returns empty for a target that is not a URL", async () => {
    expect(await fetchSitemap("not a url")).toEqual({ urls: [], sitemaps: [] });
  });
});

describe("remaining forge and registry paths", () => {
  it("lists tags, which exist where releases do not", async () => {
    installFetchMock(() => ({ body: JSON.stringify([{ name: "v1.0.0" }, { name: "v1.1.0" }]), contentType: "application/json" }));
    const r = await listTags(resolveRepo("github.com/a/b"));
    expect(r.items.map((i) => i.title)).toEqual(["v1.0.0", "v1.1.0"]);
    expect(r.items[0]!.url).toContain("/releases/tag/v1.0.0");
  });

  it("declines tags for something that is not a repository", async () => {
    const r = await listTags(resolveRepo("free text"));
    expect(r.items).toEqual([]);
    expect(r.note).toMatch(/Cannot list tags/);
  });

  it("returns undefined for a registry that does not know the name", async () => {
    installFetchMock(() => ({ status: 404, body: "{}", contentType: "application/json" }));
    expect(await lookupPackage("npm", "nope-xyz")).toBeUndefined();
    expect(await lookupPackage("npm", "  ")).toBeUndefined();
  });

  it("reads a PyPI release whose files are all yanked as deprecated", async () => {
    installFetchMock(() => ({
      body: JSON.stringify({ info: { name: "x", version: "1" }, urls: [{ yanked: true }, { yanked: true }] }),
      contentType: "application/json",
    }));
    expect((await lookupPackage("pypi", "x"))?.deprecated).toMatch(/yanked/);
  });
});

describe("the branches a forge and a repo ref actually take", () => {
  const json = (o: unknown) => ({ body: JSON.stringify(o), contentType: "application/json" });

  it("handles a ref with an owner but no repo, and a bare host", () => {
    // `host/owner` with nothing after it: an owner and no repo. The forge calls
    // must decline rather than build `/repos/undefined`.
    const partial = resolveRepo("github.com/onlyowner");
    expect(partial.repo).toBe("onlyowner");
    expect(partial.owner).toBeUndefined();
  });

  it("declines every forge call for a ref that names no owner/repo", async () => {
    const bare = resolveRepo("github.com/onlyowner");
    const { searchIssues, listReleases, repoFacts, canonicalRepo } = await import("../src/forge.js");
    expect((await searchIssues(bare, ["x"], "issue")).note).toMatch(/does not name owner\/repo/);
    expect((await listReleases(bare)).note).toMatch(/Cannot list releases/);
    expect(await repoFacts(bare)).toBeUndefined();
    expect(await canonicalRepo(bare)).toBeUndefined();
  });

  it("falls back to owner/repo when the rename lookup fails", async () => {
    const { canonicalRepo } = await import("../src/forge.js");
    installFetchMock(() => ({ status: 500, body: "{}", contentType: "application/json" }));
    expect(await canonicalRepo(resolveRepo("github.com/a/b"))).toBe("a/b");
  });

  it("does not ask GitHub for a canonical name on other forges", async () => {
    const { canonicalRepo } = await import("../src/forge.js");
    const spy = installFetchMock(() => json({}));
    expect(await canonicalRepo(resolveRepo("gitlab.com/g/p"))).toBe("g/p");
    expect(spy).not.toHaveBeenCalled();
  });

  it("reports a plain failure differently from a quota one", async () => {
    const { searchIssues } = await import("../src/forge.js");
    installFetchMock((url) => (url.includes("/repos/") ? json({ full_name: "a/b" }) : { status: 500, body: "{}", contentType: "application/json" }));
    const r = await searchIssues(resolveRepo("github.com/a/b"), ["x"], "issue");
    expect(r.rateLimited).toBeUndefined();
    expect(r.note).toMatch(/failed \(status 500\)/);
  });

  it("reads Gitea's shape too", async () => {
    const { searchIssues } = await import("../src/forge.js");
    installFetchMock(() => json([{ number: 4, title: "G", html_url: "u", state: "open", body: "b", labels: [{ name: "l" }] }]));
    const r = await searchIssues(resolveRepo("codeberg.org/a/b"), ["x"], "issue");
    expect(r.items[0]).toMatchObject({ number: 4, url: "u", labels: ["l"] });
  });

  it("uses a token when one is in the environment, and none when there is not", async () => {
    const { forgeAuthHeaders } = await import("../src/forge.js");
    // Both, blank: an empty GITHUB_TOKEN no longer hides a GH_TOKEN the machine set.
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    expect(forgeAuthHeaders("github")).toEqual({});
    vi.stubEnv("GITHUB_TOKEN", "tok");
    expect(forgeAuthHeaders("github")).toEqual({ authorization: "Bearer tok" });
    vi.stubEnv("GITLAB_TOKEN", "gl");
    // Authorization, not GitLab's own `private-token`: a runtime strips the
    // former on a cross-origin redirect and forwarded the latter.
    expect(forgeAuthHeaders("gitlab")).toEqual({ authorization: "Bearer gl" });
    vi.stubEnv("GITEA_TOKEN", "gt");
    expect(forgeAuthHeaders("gitea")).toEqual({ authorization: "token gt" });
    vi.unstubAllEnvs();
  });

  it("keeps a registry's own repository field when it is already a plain URL", async () => {
    installFetchMock(() => json({ crate: { name: "c", newest_version: "0.1.0", repository: "https://gitlab.com/a/b" } }));
    const p = await lookupPackage("crates", "c");
    // No max_stable_version — falls through to newest_version.
    expect(p).toMatchObject({ version: "0.1.0", repository: "https://gitlab.com/a/b" });
  });

  it("reads an npm package with no deprecation and no repository", async () => {
    installFetchMock(() => json({ name: "p", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { description: "d" } } }));
    const p = await lookupPackage("npm", "p");
    expect(p?.deprecated).toBeUndefined();
    expect(p?.repository).toBeUndefined();
    expect(p?.description).toBe("d");
  });

  it("resolves a large npm package through the compact latest-version endpoint", async () => {
    const seen: { url: string; range?: string }[] = [];
    installFetchMock((url, init) => {
      seen.push({ url, range: (init?.headers as Record<string, string> | undefined)?.range });
      if (url.endsWith("/typescript/latest"))
        return json({
          name: "typescript",
          version: "7.0.2",
          description: "TypeScript is a language for application scale JavaScript development",
          repository: { url: "git+https://github.com/microsoft/TypeScript.git" },
          license: "Apache-2.0",
        });
      if (url.endsWith("/typescript"))
        return json({
          ignored: "the response starts in the middle of the packument",
          time: { "7.0.2": "2026-07-08T15:55:18.431Z" },
          maintainers: [],
        });
      return { status: 413, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "typescript")).toMatchObject({
      registry: "npm",
      name: "typescript",
      version: "7.0.2",
      repository: "https://github.com/microsoft/TypeScript",
      license: "Apache-2.0",
      publishedAt: "2026-07-08T15:55:18.431Z",
    });
    // 256 KiB first: the map opens 80–190 KB from the end of the biggest
    // packuments, and a 2 MiB read did not finish inside the budget on a slow link.
    expect(seen).toEqual([
      { url: "https://registry.npmjs.org/typescript/latest", range: undefined },
      { url: "https://registry.npmjs.org/typescript", range: "bytes=-262144" },
    ]);
  });

  it("reads further back only when a real range came back without a closed time map", async () => {
    const ranges: string[] = [];
    installFetchMock((url, init) => {
      const range = (init?.headers as Record<string, string> | undefined)?.range;
      if (url.endsWith("/deep/latest")) return json({ name: "deep", version: "2.0.0", license: "MIT" });
      if (!url.endsWith("/deep") || !range) return { status: 404, body: "{}", contentType: "application/json" };
      ranges.push(range);
      // The short suffix opens INSIDE the time map, so no map closes in it.
      return range === "bytes=-262144"
        ? { status: 206, body: '"1.0.0":"2020-01-01T00:00:00.000Z","2.0.0":"2021-0', contentType: "application/json" }
        : { status: 206, body: '"x":1,"time":{"2.0.0":"2021-02-03T04:05:06.000Z"}}', contentType: "application/json" };
    });
    expect((await lookupPackage("npm", "deep"))?.publishedAt).toBe("2021-02-03T04:05:06.000Z");
    expect(ranges).toEqual(["bytes=-262144", "bytes=-2097152"]);
  });

  it("preserves npm publication time for an explicit scoped version", async () => {
    installFetchMock((url, init) => {
      if (url.endsWith("/@types%2Fnode/22.0.0")) return json({ name: "@types/node", version: "22.0.0", license: "MIT" });
      if (url.endsWith("/@types%2Fnode") && (init?.headers as Record<string, string> | undefined)?.range === "bytes=-262144") {
        return json({ time: { "22.0.0": "2024-07-22T17:04:35.367Z" } });
      }
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "@types/node", "22.0.0")).toMatchObject({
      name: "@types/node",
      version: "22.0.0",
      publishedAt: "2024-07-22T17:04:35.367Z",
    });
  });

  it("does not retry optional npm publication-time recovery", async () => {
    let requests = 0;
    installFetchMock((url) => {
      requests++;
      if (url.endsWith("/left-pad/latest")) return json({ name: "left-pad", version: "1.3.0", license: "WTFPL" });
      if (url.endsWith("/left-pad")) return { status: 503, body: "{}", contentType: "application/json" };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "left-pad")).toMatchObject({ name: "left-pad", version: "1.3.0" });
    expect(requests).toBe(2);
  });

  it("spends no suffix request when the response already carries the publication time", async () => {
    let requests = 0;
    installFetchMock((url) => {
      requests++;
      // What an embedder's own fetch adapter does: answer the version endpoint
      // with the whole packument, publication times included.
      if (url.endsWith("/left-pad/latest"))
        return json({
          name: "left-pad",
          "dist-tags": { latest: "1.3.0" },
          time: { "1.3.0": "2018-01-01T00:00:00.000Z" },
          versions: { "1.3.0": { license: "WTFPL" } },
        });
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "left-pad")).toMatchObject({
      name: "left-pad",
      version: "1.3.0",
      license: "WTFPL",
      publishedAt: "2018-01-01T00:00:00.000Z",
    });
    // The date was already in hand — buying it again costs a 2 MiB range read
    // against a 2.5s budget, for a value this document already stated.
    expect(requests).toBe(1);
  });

  // The publication-time suffix is the one request in this file whose input is a
  // PARTIAL document by construction: a byte range that opens mid-JSON, or — when
  // a registry or a corporate proxy ignores `Range` altogether — the capped head
  // of a document that was never meant to be cut. Both arrive as malformed JSON
  // whose shape a package author partly controls, since a packument carries that
  // package's own README and manifest fields verbatim. The contract on all of
  // them is the same: the timestamp is optional, the package facts are not.

  it("degrades to no timestamp when a proxy ignores Range and streams the whole packument", async () => {
    let pulled = 0;
    const CHUNK = 64 * 1024;
    // Six megabytes served whole, chunked and with no content-length — the shape
    // a proxy produces when it drops the Range header and re-encodes the body.
    // Nothing in it opens a `time` map, so no timestamp is the honest answer;
    // what matters is that the transfer stops at the cap instead of at the end.
    const oversized = `{"name":"wide","dist-tags":{"latest":"9.9.9"},"readme":"${"z".repeat(6 * 1024 * 1024)}"}`;
    installFetchMock((url, init) => {
      if (url.endsWith("/wide/latest")) return json({ name: "wide", version: "9.9.9", license: "MIT" });
      if (url.endsWith("/wide")) {
        // The header went out; this registry simply answers 200 with everything.
        ranges.push((init?.headers as Record<string, string> | undefined)?.range);
        return { body: oversized, contentType: "application/json", chunkSize: CHUNK, onPull: (n: number) => (pulled += n) };
      }
      return { status: 404, body: "{}", contentType: "application/json" };
    });
    const ranges: (string | undefined)[] = [];

    const p = await lookupPackage("npm", "wide");
    expect(p).toMatchObject({ registry: "npm", name: "wide", version: "9.9.9", license: "MIT" });
    expect(p?.publishedAt).toBeUndefined();
    // One read: a 200 is the document's head, and reading more of it cannot
    // reach the tail. At most the 256 KiB cap plus the chunk that crossed it —
    // not the whole 6 MiB.
    expect(ranges).toEqual(["bytes=-262144"]);
    expect(pulled).toBeLessThanOrEqual(256 * 1024 + CHUNK);
  });

  it("degrades to no timestamp when a proxy declares a packument larger than the cap", async () => {
    let pulled = 0;
    installFetchMock((url) => {
      if (url.endsWith("/declared/latest")) return json({ name: "declared", version: "3.2.1", license: "MIT" });
      if (url.endsWith("/declared"))
        return {
          body: "{}",
          contentType: "application/json",
          headers: { "content-length": String(6 * 1024 * 1024) },
          onPull: (n: number) => (pulled += n),
        };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    const p = await lookupPackage("npm", "declared");
    expect(p).toMatchObject({ name: "declared", version: "3.2.1", license: "MIT" });
    expect(p?.publishedAt).toBeUndefined();
    // Refused on the declared length: not one byte of the body is read.
    expect(pulled).toBe(0);
  });

  it("survives a suffix whose time map is cut in half", async () => {
    installFetchMock((url) => {
      if (url.endsWith("/halved/latest")) return json({ name: "halved", version: "2.0.0", license: "MIT" });
      // A range that landed inside the `time` map: the key is there, the closing
      // brace never arrives. Parsing it is impossible; throwing is not allowed.
      if (url.endsWith("/halved")) return { body: '0.9.0":{}}},"time":{"1.0.0":"2020-01-01T00:00:00.000Z","2.0.0":"2021-0', contentType: "application/json" };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    const p = await lookupPackage("npm", "halved");
    expect(p).toMatchObject({ name: "halved", version: "2.0.0", license: "MIT" });
    expect(p?.publishedAt).toBeUndefined();
  });

  it("still reads the time map out of a suffix that opens mid-document", async () => {
    installFetchMock((url) => {
      if (url.endsWith("/mid/latest")) return json({ name: "mid", version: "4.1.0", license: "MIT" });
      // What a real `bytes=-N` range looks like: it starts in the middle of a
      // string, closes braces it never opened, and only then reaches `time`.
      if (url.endsWith("/mid"))
        return {
          body: 'ate":"2019-04-02T10:00:00.000Z"}},"5.0.0":{"dist":{"tarball":"https://r/x.tgz"}}},"time":{"4.1.0":"2020-05-06T07:08:09.000Z"},"users":{}}',
          contentType: "application/json",
        };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "mid")).toMatchObject({ version: "4.1.0", publishedAt: "2020-05-06T07:08:09.000Z" });
  });

  it("still reads the time map out of a suffix that opens on an escaped character", async () => {
    installFetchMock((url) => {
      if (url.endsWith("/escaped/latest")) return json({ name: "escaped", version: "6.2.0", license: "MIT" });
      // The cut a `bytes=-N` range makes is a byte offset, so it can fall
      // BETWEEN the two bytes of a `\\` escape inside the README string that a
      // packument carries verbatim. The suffix then opens on a character that
      // the document says is escaped: read as an ordinary one it ends the
      // string here, which inverts every quote after it and hides the `time`
      // map that follows.
      if (url.endsWith("/escaped")) return { body: '\\","time":{"6.2.0":"2021-03-04T05:06:07.000Z"},"users":{}}', contentType: "application/json" };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    expect(await lookupPackage("npm", "escaped")).toMatchObject({ version: "6.2.0", publishedAt: "2021-03-04T05:06:07.000Z" });
  });

  it("scans a suffix full of unclosed time markers in linear time", async () => {
    // 256 KiB of `"time":{` and not one closing brace — every marker opens a
    // candidate object that runs to the end of the body without ever balancing.
    // A README is carried verbatim in a packument, so the bytes that land in
    // this window are partly the package author's to choose.
    //
    // Rescanning to the end per marker is quadratic: this input costs ~7s, and
    // the 2 MiB the cap actually permits costs minutes of a pinned event loop —
    // inside an enrichment step that is budgeted 2.5 seconds and whose whole
    // point is that it may be skipped.
    const decoys = '"time":{'.repeat((256 * 1024) / 8);
    installFetchMock((url) => {
      if (url.endsWith("/decoy/latest")) return json({ name: "decoy", version: "1.0.0", license: "MIT" });
      if (url.endsWith("/decoy")) return { body: decoys, contentType: "application/json" };
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    const started = Date.now();
    const p = await lookupPackage("npm", "decoy");
    const elapsed = Date.now() - started;

    expect(p).toMatchObject({ name: "decoy", version: "1.0.0", license: "MIT" });
    // No timestamp is the honest answer for a body that never closes an object.
    expect(p?.publishedAt).toBeUndefined();
    // One pass over the body finishes in single-digit milliseconds; the bound is
    // loose enough that only a superlinear scan can cross it.
    expect(elapsed).toBeLessThan(1_000);
  }, 60_000);

  it("scans a full-cap suffix in linear time in every start phase", async () => {
    // The worst input the cap actually permits, aimed at the two places where a
    // scan could go superlinear: 2 MiB of `time` markers that DO balance — so
    // the candidate stack drains and every brace pays for the backwards walk
    // over the key — each one held away from its key by a whitespace run. The
    // leading backslash leaves the opening state genuinely ambiguous, so none of
    // the three phases finds a timestamp and all three run the body end to end.
    const CHUNK = `"time":${" ".repeat(55)}{}`;
    const adversarial = `\\${CHUNK.repeat((2 * 1024 * 1024 - 64) / CHUNK.length)}`;
    const ranges: string[] = [];
    installFetchMock((url, init) => {
      if (url.endsWith("/adversarial/latest")) return json({ name: "adversarial", version: "1.0.0", license: "MIT" });
      if (url.endsWith("/adversarial")) {
        const range = (init?.headers as Record<string, string> | undefined)?.range ?? "";
        ranges.push(range);
        // The short suffix closes no map, so the full-cap one is read after it.
        return range === "bytes=-262144"
          ? { status: 206, body: '"readme":"no braces here', contentType: "application/json" }
          : { status: 206, body: adversarial, contentType: "application/json" };
      }
      return { status: 404, body: "{}", contentType: "application/json" };
    });

    const started = Date.now();
    const p = await lookupPackage("npm", "adversarial");
    const elapsed = Date.now() - started;

    expect(p).toMatchObject({ name: "adversarial", version: "1.0.0", license: "MIT" });
    // Every `time` map here is empty, so no timestamp is the honest answer.
    expect(p?.publishedAt).toBeUndefined();
    expect(ranges).toEqual(["bytes=-262144", "bytes=-2097152"]);
    // Three linear passes over 2 MiB are tens of milliseconds; the bound is
    // loose enough that only a superlinear scan can cross it.
    expect(elapsed).toBeLessThan(2_000);
  }, 60_000);

  it("gives up on the optional suffix after 2.5 seconds, without retrying", async () => {
    // Pinned on fake timers rather than by waiting: a registry that accepts the
    // connection and then says nothing is exactly what the budget is for, and
    // the clock says precisely when the enrichment abandoned it.
    const answer = installFetchMock(() => json({ name: "slow", version: "1.0.0", license: "MIT" }));
    let requests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        requests++;
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/slow/latest")) return answer(input, init);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
        });
      }),
    );

    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = lookupPackage("npm", "slow").then((p) => {
        settled = true;
        return p;
      });

      await vi.advanceTimersByTimeAsync(2_400);
      // Still waiting: the budget is 2.5s, not something shorter.
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      // Done: the budget is 2.5s, not httpGet's 20s default nor the 12s the
      // primary lookup uses — and the abort was not followed by a second try.
      expect(settled).toBe(true);

      const p = await pending;
      expect(p).toMatchObject({ name: "slow", version: "1.0.0", license: "MIT" });
      expect(p?.publishedAt).toBeUndefined();
      expect(requests).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats npm's boolean deprecation flag as a notice", async () => {
    installFetchMock(() => json({ name: "p", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { deprecated: true } } }));
    expect((await lookupPackage("npm", "p"))?.deprecated).toBe("deprecated");
  });
});

describe("cloning, against a real local repository", () => {
  // A file:// remote is a real git clone — same code path as a network one,
  // no network. This is the half of repo.ts that a pure-parsing test cannot
  // reach, and it is the half that shells out.
  let origin: string;
  let cacheDir: string;
  const PREV = process.env[envName("REPO_DIR")];

  beforeEach(() => {
    origin = mkdtempSync(join(tmpdir(), "wi-origin-"));
    cacheDir = mkdtempSync(join(tmpdir(), "wi-clones-"));
    process.env[envName("REPO_DIR")] = cacheDir;
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["config", "user.email", "t@t.test"],
      ["config", "user.name", "T"],
    ])
      sh("git", ["-C", origin, ...args]);
    writeFileSync(join(origin, "README.md"), "# fixture\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "first"]);
  });

  afterEach(() => {
    if (PREV === undefined) delete process.env[envName("REPO_DIR")];
    else process.env[envName("REPO_DIR")] = PREV;
    rmSync(origin, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });

  it("clones into the cache and reuses the clone on the next call", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    expect(existsSync(join(dir, "README.md"))).toBe(true);
    expect(dir.startsWith(cacheDir)).toBe(true);

    // Second call must not re-clone — the marker proves it is the same tree.
    writeFileSync(join(dir, "MARKER"), "x");
    expect(await ensureClone(ref)).toBe(dir);
    expect(existsSync(join(dir, "MARKER"))).toBe(true);
  });

  it("clones again over one that lost its .git, and keeps what was in it under another name", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    writeFileSync(join(dir, "ANSWER.md"), "three hours of notes");
    rmSync(join(dir, ".git"), { recursive: true });
    expect(await ensureClone(ref)).toBe(dir);
    expect(existsSync(join(dir, ".git"))).toBe(true);
    expect(existsSync(join(dir, "ANSWER.md"))).toBe(false);
    const beside = readdirSync(cacheDir).filter((n) => n !== ".partial" && n !== basename(dir));
    expect(beside).toEqual([expect.stringMatching(new RegExp(`^${basename(dir)}\\.not-a-clone-[0-9a-f]{8}$`))]);
    expect(readFileSync(join(cacheDir, beside[0]!, "ANSWER.md"), "utf8")).toBe("three hours of notes");
    // An empty directory holds nothing to keep.
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    expect(await ensureClone(ref)).toBe(dir);
    expect(readdirSync(cacheDir).filter((n) => n.includes(".not-a-clone-"))).toHaveLength(1);
  });

  it("leaves a damaged clone where it is when the new one cannot be made", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    rmSync(join(dir, ".git"), { recursive: true });
    rmSync(origin, { recursive: true });
    await expect(ensureClone(ref)).rejects.toThrow(/git clone failed/);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# fixture\n");
  });

  it("leaves a clone that already has everything alone", async () => {
    expect(await ensureHistoryDepth(origin)).toEqual({ ok: true });
  });

  it("undoes a blobless FILTER, not just a shallow depth", async () => {
    const dir = await ensureClone(resolveRepo(`file://${origin}`));
    // Pinned explicitly rather than relying on what the local transport
    // negotiated: the state under test is a clone whose depth is fine and whose
    // object database is missing blob content. `ensureClone` produces exactly
    // that against a real remote.
    sh("git", ["-C", dir, "config", "remote.origin.partialclonefilter", "blob:none"]);

    expect(await ensureHistoryDepth(dir)).toEqual({ ok: true });
    // The filter is gone. Leaving it in place was the real failure of the
    // version that only looked for `.git/shallow`: history became walkable while
    // every `git log -S` comparison still fetched each blob over the wire, one
    // promisor request at a time.
    expect(sh("git", ["-C", dir, "config", "remote.origin.partialclonefilter"]).stdout.trim()).toBe("");
  });

  it("still brings the blobs back after a first attempt that failed", async () => {
    // A real blobless clone: the old version of the file is not in it.
    writeFileSync(join(origin, "README.md"), "rewritten\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "rewrite"]);
    sh("git", ["-C", origin, "config", "uploadpack.allowFilter", "true"]);
    const dir = await ensureClone(resolveRepo(`file://${origin}`));
    const missingBlobs = () =>
      sh("git", ["-C", dir, "rev-list", "--objects", "--all", "--missing=print"])
        .stdout.split("\n")
        .filter((l) => l.startsWith("?"));

    sh("git", ["-C", dir, "remote", "set-url", "origin", `file://${join(origin, "gone")}`]);
    expect((await ensureHistoryDepth(dir)).ok).toBe(false);
    expect(sh("git", ["-C", dir, "config", "remote.origin.partialclonefilter"]).stdout.trim()).toBe("blob:none");

    sh("git", ["-C", dir, "remote", "set-url", "origin", `file://${origin}`]);
    expect(await ensureHistoryDepth(dir)).toEqual({ ok: true });
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("2");
    expect(missingBlobs()).toEqual([]);
  });

  it("picks up new upstream commits with refresh", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    expect(existsSync(join(dir, "SECOND.md"))).toBe(false);

    writeFileSync(join(origin, "SECOND.md"), "more\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);

    await ensureClone(ref, { refresh: true });
    expect(existsSync(join(dir, "SECOND.md"))).toBe(true);
  });

  it("reads HEAD and origin back out of the clone", async () => {
    const dir = await ensureClone(resolveRepo(`file://${origin}`));
    expect(headCommit(dir)).toMatch(/^[0-9a-f]{40}$/);
    expect(originUrl(dir)).toContain(origin);
    expect(sameCommit(headCommit(dir), headCommit(origin))).toBe(true);
  });

  it("reports both attempts when a clone cannot succeed", async () => {
    const missing = resolveRepo(`file://${join(origin, "nope")}`);
    await expect(ensureClone(missing)).rejects.toThrow(/git clone failed[\s\S]*attempt 1[\s\S]*attempt 2/);
  });

  it.each([
    [401, /repository not found, or private and git has no credentials for it/],
    [404, /repository 'http:\/\/127\.0\.0\.1:\d+\/acme\/typo\.git\/' not found/],
  ])("says a repository is missing when the forge answers %i, and asks once", async (status, said) => {
    // A forge does not say whether a repository is missing or private: it asks
    // for a sign-in, and git then reported the prompt it could not show
    // ("could not read Username for 'https://github.com'"), twice.
    const asked: string[] = [];
    const forge = createServer((req, res) => {
      asked.push(req.url ?? "");
      res.writeHead(status, status === 401 ? { "WWW-Authenticate": 'Basic realm="forge"' } : {}).end();
    });
    await new Promise<void>((done) => forge.listen(0, "127.0.0.1", done));
    // This machine's own helpers and language stay out of it.
    vi.stubEnv("GIT_CONFIG_GLOBAL", process.platform === "win32" ? "NUL" : "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_ASKPASS", "");
    vi.stubEnv("SSH_ASKPASS", "");
    vi.stubEnv("LC_ALL", "fr_FR.UTF-8");
    try {
      const err = await ensureClone(resolveRepo(`http://127.0.0.1:${(forge.address() as AddressInfo).port}/acme/typo`)).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toMatch(/^git clone failed for http/);
      expect(err?.message).toMatch(said);
      expect(err?.message).not.toContain("attempt 2");
      expect(asked).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      await new Promise((done) => forge.close(done));
    }
  });

  it("refuses a ref whose slug names a path, before anything is cloned or removed", async () => {
    // A RepoRef is a plain object any caller can build. Joined to the cache
    // root as it was, a slug of "../x" put the clone — and the rmSync that
    // clears an interrupted one — outside the root.
    const outside = join(dirname(cacheDir), "wi-escape-target");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "KEEP"), "x");
    try {
      for (const slug of ["../wi-escape-target", "..", ".", "a/b", "a\\b", ""]) {
        await expect(ensureClone({ ...resolveRepo(`file://${origin}`), slug }), slug).rejects.toThrow(/not a repository slug/);
      }
      expect(existsSync(join(outside, "KEEP"))).toBe(true);
      expect(readdirSync(cacheDir)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  describe("the default clone cache, under the temp dir", () => {
    // <tmp>/<brand>-<uid>/repos is a name any local user can predict and create
    // first. The fetch cache beside it has refused such a directory since 1.22;
    // the clones — private repositories among them — were made with the umask's
    // mode, and a tree planted there was returned as the repository.
    const SETUP_TMPDIR = process.env.TMPDIR;
    const hasUids = typeof process.getuid === "function";
    let tmp: string;
    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), "wi-tmp-"));
      process.env.TMPDIR = tmp;
      delete process.env[envName("REPO_DIR")];
    });
    afterEach(() => {
      if (SETUP_TMPDIR === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = SETUP_TMPDIR;
      rmSync(tmp, { recursive: true, force: true });
    });

    it.runIf(hasUids)("is created private to the caller, and used", async () => {
      const umask = process.umask(0o022);
      try {
        const dir = await ensureClone(resolveRepo(`file://${origin}`));
        expect(dir.startsWith(repoCacheRoot())).toBe(true);
        expect(existsSync(join(dir, "README.md"))).toBe(true);
      } finally {
        process.umask(umask);
      }
      expect(statSync(repoCacheRoot()).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(repoCacheRoot())).mode & 0o777).toBe(0o700);
    });

    it.runIf(hasUids)("is not used when other users may write it", async () => {
      const ref = resolveRepo(`file://${origin}`);
      // What an attacker leaves there: the directory, and a tree under the slug.
      mkdirSync(join(repoCacheRoot(), ref.slug, ".git"), { recursive: true });
      chmodSync(dirname(repoCacheRoot()), 0o777);
      chmodSync(repoCacheRoot(), 0o777);
      const err = await ensureClone(ref).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toMatch(/writable by other users/);
      expect(err?.message).toContain(envName("REPO_DIR"));
    });

    it.runIf(hasUids)("creates nothing through a symbolic link planted above it", async () => {
      const elsewhere = mkdtempSync(join(tmp, "elsewhere-"));
      symlinkSync(elsewhere, dirname(repoCacheRoot()));
      await expect(ensureClone(resolveRepo(`file://${origin}`))).rejects.toThrow(/symbolic link/);
      expect(readdirSync(elsewhere)).toEqual([]);
    });
  });

  it("keeps a clone URL's credential out of the error it reports", async () => {
    // The clone URL keeps its userinfo on purpose — a private repository may be
    // reachable no other way — but the error travels into tool output and logs.
    // Port 1 on loopback refuses at once: no network, two failed attempts.
    const ref = resolveRepo("https://deploy:ghp_SECRETTOKEN@127.0.0.1:1/acme/private");
    expect(ref.cloneUrl).toContain("ghp_SECRETTOKEN");
    const err = await ensureClone(ref).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/git clone failed for https:\/\/127\.0\.0\.1:1\/acme\/private\.git/);
    expect(err?.message).not.toContain("ghp_SECRETTOKEN");
    expect(err?.message).not.toContain("deploy:");
  });

  it("names a missing git binary instead of reporting a clone failure", async () => {
    // "there is no git on this machine" and "git could not clone that" want
    // completely different answers, and a caller told the second when the first
    // is true goes looking at their network.
    const PATH = process.env.PATH;
    process.env.PATH = mkdtempSync(join(tmpdir(), "wi-nopath-"));
    resetHaveCache();
    try {
      await expect(ensureClone(resolveRepo(`file://${origin}`))).rejects.toThrow(/git is not installed or not on PATH/);
    } finally {
      process.env.PATH = PATH;
      resetHaveCache();
    }
  });

  it("clones a named branch", async () => {
    sh("git", ["-C", origin, "checkout", "-q", "-b", "side"]);
    writeFileSync(join(origin, "SIDE.md"), "s\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "side"]);
    sh("git", ["-C", origin, "checkout", "-q", "main"]);

    const dir = await ensureClone(resolveRepo(`file://${origin}`), { branch: "side" });
    expect(existsSync(join(dir, "SIDE.md"))).toBe(true);
  });

  it("deepens a shallow clone so history can be walked", async () => {
    writeFileSync(join(origin, "b.md"), "b\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);

    const dir = await ensureClone(resolveRepo(`file://${origin}`));
    expect(existsSync(join(dir, ".git", "shallow"))).toBe(true);
    const r = await ensureHistoryDepth(dir);
    expect(r.ok).toBe(true);
    // Two commits reachable once it is no longer shallow.
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("2");
  });

  it("retries a deepen that failed instead of remembering the failure", async () => {
    writeFileSync(join(origin, "b.md"), "b\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);
    const dir = await ensureClone(resolveRepo(`file://${origin}`));

    // The remote is unreachable for one call — the "bad minute" of a long-lived
    // server. That verdict is about the network, not the clone, and must not
    // stand for the rest of the process.
    sh("git", ["-C", dir, "remote", "set-url", "origin", `file://${join(origin, "gone")}`]);
    expect((await ensureHistoryDepth(dir)).ok).toBe(false);

    sh("git", ["-C", dir, "remote", "set-url", "origin", `file://${origin}`]);
    expect((await ensureHistoryDepth(dir)).ok).toBe(true);
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("2");
  });

  it("clones under a clone timeout too long for a timer", async () => {
    vi.stubEnv(envName("GIT_CLONE_TIMEOUT_MS"), String(2 ** 40));
    try {
      expect(existsSync(join(await ensureClone(resolveRepo(`file://${origin}`)), "README.md"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** A second origin repository at `rel` under a fresh parent, saying who it is. */
  function originAt(parent: string, rel: string): string {
    const at = join(parent, rel);
    mkdirSync(at, { recursive: true });
    sh("git", ["-C", at, "init", "-q", "-b", "main"]);
    sh("git", ["-C", at, "config", "user.email", "t@t.test"]);
    sh("git", ["-C", at, "config", "user.name", "T"]);
    writeFileSync(join(at, "WHO"), `I am ${rel}\n`);
    sh("git", ["-C", at, "add", "-A"]);
    sh("git", ["-C", at, "commit", "-q", "-m", "who"]);
    return at;
  }

  it("gives two repositories whose names differ only in '/' versus '-' two clones", async () => {
    // slugify folds both to "-": a-b/c and a/b-c shared one cache directory,
    // and the second was handed the first one's tree — a squatter's too.
    expect(resolveRepo("github.com/a-b/c").slug).not.toBe(resolveRepo("github.com/a/b-c").slug);
    expect(resolveRepo("gitlab.com/g/sub/p").slug).not.toBe(resolveRepo("gitlab.com/g-sub/p").slug);
    // A name slugify keeps exactly stays readable and unsuffixed.
    expect(resolveRepo("github.com/expressjs/express").slug).toBe("github.com-expressjs-express");
    // ...and can never spell a hashed slug: a readable path ending in the right
    // eight hex characters used to reproduce another repository's exactly.
    const victim = "gitlab.com/foo-bar/proj";
    const sha8 = createHash("sha256").update(victim).digest("hex").slice(0, 8);
    expect(resolveRepo(`https://${victim}`).slug).not.toBe(resolveRepo(`https://gitlab.com/foo/bar/proj/${sha8}`).slug);
    // Nor can a key slugify had to cut, hash or strip: `x.git` lost its `.git`.
    expect(resolveRepo("https://gitlab.com/o/x.git.git").slug).not.toBe(resolveRepo("https://gitlab.com/o/x").slug);
    const long = `gitlab.com/${"g/".repeat(60)}p`;
    const slugs = [`https://${long}`, `https://${long.replace("g/g", "g-g")}`, "https://gitlab.com/o/x.git.git", "file:///srv/git/项目"].map(
      (s) => resolveRepo(s).slug,
    );
    for (const s of slugs) expect(s.length, s).toBeLessThanOrEqual(120);
    expect(new Set(slugs).size).toBe(slugs.length);

    const parent = mkdtempSync(join(tmpdir(), "wi-twins-"));
    try {
      const one = resolveRepo(`file://${originAt(parent, "a-b/c")}`);
      const two = resolveRepo(`file://${originAt(parent, "a/b-c")}`);
      const d1 = await ensureClone(one);
      const d2 = await ensureClone(two);
      expect(d1).not.toBe(d2);
      expect(readFileSync(join(d2, "WHO"), "utf8")).toBe("I am a/b-c\n");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("keeps using a clone made under the old slug when its origin is this repository", async () => {
    // Otherwise every existing checkout of a hyphenated repository is orphaned
    // and fetched again.
    const ref = resolveRepo(`file://${origin}`);
    const legacy = join(cacheDir, `file-${slugify(origin)}`);
    expect(legacy).not.toBe(join(cacheDir, ref.slug));
    sh("git", ["clone", "-q", "--depth", "1", ref.cloneUrl!, legacy]);
    writeFileSync(join(legacy, "MARKER"), "old");
    expect(await ensureClone(ref)).toBe(legacy);

    // A legacy directory holding ANOTHER repository is not adopted.
    rmSync(legacy, { recursive: true, force: true });
    const parent = mkdtempSync(join(tmpdir(), "wi-other-"));
    try {
      sh("git", ["clone", "-q", `file://${originAt(parent, "other")}`, legacy]);
      const dir = await ensureClone(ref);
      expect(dir).toBe(join(cacheDir, ref.slug));
      expect(existsSync(join(dir, "README.md"))).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("keeps using a clone made under the 1.21.0 slug when its origin is this repository", async () => {
    // That release suffixed a hyphenated key with eight hex characters, which a
    // readable key could spell; the slug moved again, and its clones must not
    // all be fetched a second time.
    // A name of its own, not the origin's path: that release suffixed no key of
    // over 120 characters, and a long TMPDIR made one of it.
    const ref = resolveRepo("https://forge.test/acme/my-repo");
    const k = "forge.test/acme/my-repo";
    const v121 = join(cacheDir, `${slugify(k, { max: 111 })}-${createHash("sha256").update(k).digest("hex").slice(0, 8)}`);
    expect(v121).not.toBe(join(cacheDir, ref.slug));
    sh("git", ["clone", "-q", "--depth", "1", `file://${origin}`, v121]);
    sh("git", ["-C", v121, "remote", "set-url", "origin", ref.cloneUrl!]);
    expect(await ensureClone(ref)).toBe(v121);
  });

  it("clones a named branch beside the default one, not in place of it", async () => {
    sh("git", ["-C", origin, "checkout", "-q", "-b", "side"]);
    writeFileSync(join(origin, "SIDE.md"), "s\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "side"]);
    sh("git", ["-C", origin, "checkout", "-q", "main"]);

    const ref = resolveRepo(`file://${origin}`);
    const main = await ensureClone(ref);
    // The cache used to answer any branch with whatever clone it already had.
    const side = await ensureClone(ref, { branch: "side" });
    expect(side).not.toBe(main);
    expect(existsSync(join(side, "SIDE.md"))).toBe(true);
    expect(existsSync(join(main, "SIDE.md"))).toBe(false);
    // An empty branch is no branch — the default clone, as it always was.
    expect(await ensureClone(ref, { branch: "" })).toBe(main);
    await expect(ensureClone(ref, { branch: "--upload-pack=touch /tmp/x" })).rejects.toThrow(/not a branch name/);
  });

  it("refuses to refresh a checkout somebody works in, and refreshes a clone it made", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    const refresh = () => ensureClone(ref, { refresh: true });
    const mine = /refresh refused .*unchanged/s;
    writeFileSync(join(dir, "README.md"), "my edit\n");
    await expect(refresh()).rejects.toThrow(mine);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("my edit\n");
    // The tree is still there for a caller that did not ask for a refresh.
    expect(await ensureClone(ref)).toBe(dir);
    expect(sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qam", "my commit"]).ok).toBe(true);
    const commit = headCommit(dir);
    await expect(refresh()).rejects.toThrow(mine);
    expect(headCommit(dir)).toBe(commit);
    sh("git", ["-C", dir, "reset", "-q", "--hard", "HEAD~1"]);
    // A file git calls modified in the clone as it was made is nobody's edit.
    writeFileSync(join(dir, "README.md"), "renormalised\n");
    writeFileSync(join(dir, ".git", "checked-out"), `${headCommit(dir)}\nM README.md`);
    writeFileSync(join(origin, "b.md"), "b\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);
    await refresh();
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe(readme);
    // Without the record: the user's own checkout, or the clone of an earlier version.
    rmSync(join(dir, ".git", "checked-out"));
    sh("git", ["-C", dir, "branch", "topic"]);
    await expect(refresh()).rejects.toThrow(mine);
    sh("git", ["-C", dir, "branch", "-D", "topic"]);
    writeFileSync(join(origin, "c.md"), "c\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "third"]);
    await refresh();
    await refresh();
    expect(existsSync(join(dir, "c.md"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("does not start a clone that ran out of time over again", async () => {
    const bin = mkdtempSync(join(tmpdir(), "webindex-git-"));
    const path = process.env.PATH;
    try {
      vi.stubEnv(envName("GIT_CLONE_TIMEOUT_MS"), "1000");
      process.env.PATH = `${bin}:${path}`;
      writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> "${join(bin, "calls")}"\nexec sleep 20\n`, { mode: 0o755 });
      await expect(ensureClone(resolveRepo(`file://${origin}`))).rejects.toThrow(/did not finish in 1 s \(raise \w+GIT_CLONE_TIMEOUT_MS\)/);
      expect(readFileSync(join(bin, "calls"), "utf8")).toBe("x\n");
    } finally {
      process.env.PATH = path;
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses to refresh when git cannot look for work", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    writeFileSync(join(dir, "README.md"), "my edit\n");
    expect(sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qam", "my commit"]).ok).toBe(true);
    const commit = headCommit(dir);
    const git = sh("which", ["git"]).stdout.trim();
    const bin = mkdtempSync(join(tmpdir(), "webindex-git-"));
    const path = process.env.PATH;
    try {
      process.env.PATH = `${bin}:${path}`;
      for (const command of ["status", "rev-parse --verify", "rev-list"]) {
        writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${command} "*) echo "disk on fire" >&2; exit 128;; esac\nexec ${git} "$@"\n`, {
          mode: 0o755,
        });
        await expect(ensureClone(ref, { refresh: true }), command).rejects.toThrow(/refresh refused .*could not .*disk on fire.*unchanged/s);
        expect(headCommit(dir), command).toBe(commit);
      }
    } finally {
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("still refreshes the clone of an earlier version after a fetch that failed", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    rmSync(join(dir, ".git", "checked-out"));
    const push = (name: string) => {
      writeFileSync(join(origin, name), "x\n");
      sh("git", ["-C", origin, "add", "-A"]);
      sh("git", ["-C", origin, "commit", "-q", "-m", name]);
    };
    push("b.md");
    await ensureClone(ref, { refresh: true });
    // What a failed fetch leaves behind.
    writeFileSync(join(dir, ".git", "FETCH_HEAD"), "");
    push("c.md");
    await ensureClone(ref, { refresh: true });
    expect(existsSync(join(dir, "c.md"))).toBe(true);
  });

  it("refuses a refresh that would overwrite an untracked file", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    const add = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    const refresh = () => ensureClone(ref, { refresh: true });
    for (const name of ["plain.md", "ignored.md", "deep/file.md", "folder", "blocked/file.md", "nested/file.md", "[a]*.md"])
      add(join(origin, name), "theirs\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);
    writeFileSync(join(dir, ".git", "info", "exclude"), "ignored.md\n");
    // Where the commit adds a file: a file, one that is ignored, a folder, a file where it needs a folder, a repository.
    for (const [name, top] of [
      ["plain.md", "plain.md"],
      ["ignored.md", "ignored.md"],
      ["deep/file.md", "deep"],
      ["folder/mine.md", "folder"],
      ["blocked", "blocked"],
      ["nested/file.md", "nested"],
      ["[a]*.md", "[a]*.md"],
    ] as const) {
      add(join(dir, name), "mine\n");
      if (top === "nested") sh("git", ["init", "-q", join(dir, top)]);
      await expect(refresh(), name).rejects.toThrow(/refresh refused .*unchanged/s);
      expect(readFileSync(join(dir, name), "utf8"), name).toBe("mine\n");
      rmSync(join(dir, top), { recursive: true });
    }
    // One the commit does not touch is in nobody's way.
    add(join(dir, "deep/notes.md"), "mine\n");
    await refresh();
    expect(readFileSync(join(dir, "plain.md"), "utf8")).toBe("theirs\n");
    expect(readFileSync(join(dir, "deep/notes.md"), "utf8")).toBe("mine\n");
  });

  it("refreshes a deepened clone without cutting its history back to one commit", async () => {
    writeFileSync(join(origin, "b.md"), "b\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    expect(await ensureHistoryDepth(dir)).toEqual({ ok: true });

    writeFileSync(join(origin, "c.md"), "c\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "third"]);
    await ensureClone(ref, { refresh: true });
    expect(existsSync(join(dir, "c.md"))).toBe(true);
    expect(sh("git", ["-C", dir, "rev-parse", "--is-shallow-repository"]).stdout.trim()).toBe("false");
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("3");
  });

  it("says a refresh failed instead of returning the stale tree as fresh", async () => {
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    rmSync(origin, { recursive: true, force: true });
    await expect(ensureClone(ref, { refresh: true })).rejects.toThrow(/refresh failed for .*unchanged/s);
    expect(existsSync(join(dir, "README.md"))).toBe(true);
  });

  it("refreshes for a caller who asks while another call is in flight", async () => {
    // The in-flight call was shared whatever `refresh` said: the refresh
    // caller got the plain caller's stale tree, and nothing was fetched.
    const ref = resolveRepo(`file://${origin}`);
    await ensureClone(ref);
    writeFileSync(join(origin, "SECOND.md"), "more\n");
    sh("git", ["-C", origin, "add", "-A"]);
    sh("git", ["-C", origin, "commit", "-q", "-m", "second"]);
    const [plain, fresh] = await Promise.all([ensureClone(ref), ensureClone(ref, { refresh: true })]);
    expect(fresh).toBe(plain);
    expect(headCommit(fresh)).toBe(headCommit(origin));
  });

  it("still hands a plain caller the cached tree when a refresh beside it fails", async () => {
    // ...and in the other order, a caller that never asked for a refresh was
    // failed by one it happened to overlap.
    const ref = resolveRepo(`file://${origin}`);
    const dir = await ensureClone(ref);
    rmSync(origin, { recursive: true, force: true });
    const refreshing = ensureClone(ref, { refresh: true });
    const plain = ensureClone(ref);
    await expect(refreshing).rejects.toThrow(/refresh failed/);
    await expect(plain).resolves.toBe(dir);
  });

  it("clones once when several callers ask at the same moment", async () => {
    // Each one used to run its own `git clone` into the same directory; the
    // losers failed, deleted the winner's half-written tree and retried.
    const ref = resolveRepo(`file://${origin}`);
    const dirs = await Promise.all([ensureClone(ref), ensureClone(ref), ensureClone(ref)]);
    expect(new Set(dirs).size).toBe(1);
    expect(existsSync(join(dirs[0]!, "README.md"))).toBe(true);
  });
});
