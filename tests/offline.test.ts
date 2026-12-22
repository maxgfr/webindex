// `setCacheMode({ offline: true })` used to be read by the page cache alone:
// httpGet, httpJson, fetchAndExtract, the search rungs and the forge client went
// to the network anyway, and three skills had to wrap them.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
import { listReleases, resolveRepo } from "../src/index.js";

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
