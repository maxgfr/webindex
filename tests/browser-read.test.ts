import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HumanAnswer } from "../src/ask.js";
import { envName } from "../src/brand.js";
import type { BrowserDeps } from "../src/browser/deps.js";
import { canShowWindow, humanWall } from "../src/browser/mode.js";
import { READ_DOCUMENT } from "../src/browser/overlay.js";
import { closeBrowserReads, forgetHumanAnswer, readRenderedPage } from "../src/browser/read.js";
import { profileDir } from "../src/browser/profile.js";
import { closeBrowser } from "../src/browser/session.js";
import { readSession, type Session, writeSession } from "../src/browser/state.js";
import { FakeCdp, type FakeHandler } from "./helpers/fake-cdp.js";
import { scriptBrowser } from "./helpers/fake-browser.js";
import { fakeClock } from "./helpers/fake-page.js";
import { fakeSpawn } from "./helpers/fake-spawn.js";

let fake: FakeCdp;
let home: string;
let script: ReturnType<typeof scriptBrowser>;
/** What a page's document answers. */
interface FakeDocument {
  html: string;
  status?: number;
  mime?: string;
  finalUrl?: string;
  probe?: Record<string, unknown>;
  bare?: boolean;
  /** A password to type is on the page, wherever its form went. */
  password?: boolean;
}
let pages: Record<string, FakeDocument>;
let navigate: FakeHandler;

const ARTICLE = `<html><head><title>Rendered</title></head><body><nav>Home</nav><article><h1>Inserted by script</h1><p>${"Hydrated content. ".repeat(20)}</p></article></body></html>`;

beforeEach(async () => {
  fake = await FakeCdp.start();
  script = scriptBrowser(fake);
  home = mkdtempSync(join(tmpdir(), "wi-read-"));
  process.env[envName("BROWSER_DIR")] = home;
  pages = {};
  const urlOf = (sessionId?: string) => fake.targets.find((t) => t.id === script.sessions.get(sessionId as string))?.url ?? "";
  // The main document's response, a sub-resource and a child frame's document: only the first is the page's status.
  navigate = (p: { url: string }, sessionId) => {
    if (p.url.includes("unreachable")) return { frameId: script.sessions.get(sessionId as string), errorText: "net::ERR_NAME_NOT_RESOLVED" };
    const r = script.commit(sessionId as string, p.url);
    const status = pages[p.url]?.status;
    if (status !== undefined) {
      fake.emit(
        "Network.responseReceived",
        { requestId: "R0", frameId: "CHILD", type: "Document", response: { url: "https://ads.test/", status: 500 } },
        sessionId,
      );
      const mime = pages[p.url]?.mime;
      fake.emit(
        "Network.responseReceived",
        { requestId: "R1", frameId: r.frameId, type: "Document", response: { url: p.url, status, ...(mime ? { mimeType: mime } : {}) } },
        sessionId,
      );
      fake.emit(
        "Network.responseReceived",
        { requestId: "R2", frameId: r.frameId, type: "Script", response: { url: `${p.url}app.js`, status: 410 } },
        sessionId,
      );
    }
    return r;
  };
  fake.handle("Page.navigate", navigate);
  fake.handle("Runtime.evaluate", (p: { expression: string }, sessionId) => {
    const url = urlOf(sessionId);
    const page = pages[url];
    if (p.expression.includes("outerHTML") && page?.bare) return { result: { type: "object", value: {} } };
    if (p.expression.includes("outerHTML")) {
      const value = { html: page?.html ?? "<html></html>", url: page?.finalUrl ?? url, ...(page?.password ? { password: true } : {}) };
      return { result: { type: "object", value } };
    }
    if (p.expression.includes("document.cookie")) return { result: { type: "object", value: { url, title: "", text: "", ...page?.probe } } };
    return { result: { type: "undefined" } }; // the Navigation Timing status: not exposed
  });
});
afterEach(async () => {
  // What a case's reads launched is forgotten (closed) before its fake browser goes: the next case starts clean.
  await closeBrowserReads();
  await fake.close();
  rmSync(home, { recursive: true, force: true });
});

const deps = (over: Partial<BrowserDeps> = {}): Partial<BrowserDeps> => ({
  spawn: fakeSpawn({ port: fake.port }).spawn,
  detectBrowser: () => ({ kind: "chrome", path: "/fake/chrome" }),
  kill: () => {},
  ...over,
});
const agentSession = (): Session => ({
  version: 1,
  port: fake.port,
  launchedByUs: false,
  profile: "default",
  headless: false,
  targetId: "T1",
  tabs: { t1: "T1" },
  updatedAt: 1,
});
const created = () => fake.calls.filter((c) => c.method === "Target.createTarget").length;
const ids = () => fake.targets.map((t) => t.id);
/** Hold every Page.navigate until released, to keep reads in flight. */
function gateNavigation() {
  const held: (() => void)[] = [];
  fake.handle("Page.navigate", async (p, s) => {
    await new Promise<void>((r) => held.push(r));
    return navigate(p, s);
  });
  return held;
}

describe("readRenderedPage", () => {
  it("renders the page in a fresh tab, extracts it like a fetch would, then closes the tab and leaves the agent's tab current", async () => {
    fake.addTarget("https://agent.test/");
    writeSession(agentSession());
    pages["https://spa.test/"] = { html: ARTICLE, status: 200, mime: "text/html", finalUrl: "https://spa.test/home" };
    const r = await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r).toMatchObject({ title: "Rendered", finalUrl: "https://spa.test/home", status: 200, extractor: "browser" });
    expect(r.text).toContain("# Inserted by script");
    expect(r.text).not.toContain("Home");
    expect(r).not.toHaveProperty("html");
    expect(created()).toBe(1);
    expect(fake.requests).toContain("GET /json/close/T2");
    expect(ids()).toEqual(["T1"]);
    expect(readSession()).toEqual(agentSession());
    // Network is on before the navigation, so the document's response is heard.
    const order = fake.calls.filter((c) => c.sessionId === "S1").map((c) => c.method);
    expect(order.indexOf("Network.enable")).toBeLessThan(order.indexOf("Page.navigate"));
    // ...and downloads are refused in this tab alone, before anything loads: never browser-wide.
    const deny = fake.calls.find((c) => c.method === "Page.setDownloadBehavior");
    expect(deny).toEqual({ method: "Page.setDownloadBehavior", params: { behavior: "deny" }, sessionId: "S1" });
    expect(order.indexOf("Page.setDownloadBehavior")).toBeLessThan(order.indexOf("Page.navigate"));
    expect(fake.calls.map((c) => c.method)).not.toContain("Browser.setDownloadBehavior");
  });

  it("does not read at all when downloads cannot be refused in its tab", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    fake.handle("Page.setDownloadBehavior", () => {
      throw { message: "'Page.setDownloadBehavior' wasn't found" };
    });
    await expect(readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() })).rejects.toThrow(/downloads/);
    expect(fake.calls.map((c) => c.method)).not.toContain("Page.navigate");
    expect(ids()).toEqual(["T1"]);
  });

  it("passes the shape options through to the extraction", async () => {
    pages["https://spa.test/"] = { html: ARTICLE.replace("</p>", ' <a href="/x">x</a></p>') };
    const r = await readRenderedPage("https://spa.test/", {
      cdp: fake.port,
      waitUntil: "load",
      format: "markdown",
      fullPage: true,
      keepHtml: true,
      deps: deps(),
    });
    expect(r.text).toContain("Home");
    expect(r.text).toContain("[x](https://spa.test/x)");
    expect(r.html).toContain("<article>");
  });

  it("reads a copy of the page without its overlays, dialogs and consent panels; --full-page reads it all", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    const reads = () => fake.calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("outerHTML")).map((c) => c.params);
    await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(reads()).toEqual([{ expression: READ_DOCUMENT, returnByValue: true }]);
    await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", fullPage: true, deps: deps() });
    expect(reads()[1]?.expression).not.toContain("cloneNode");
  });

  it("reports the main document's own status, not a sub-resource's or a child frame's", async () => {
    pages["https://gone.test/"] = { html: ARTICLE, status: 404 };
    const r = await readRenderedPage("https://gone.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r.status).toBe(404);
  });

  it("says 200 when no response was heard and the page exposes no status", async () => {
    pages["https://quiet.test/"] = { html: ARTICLE };
    const r = await readRenderedPage("https://quiet.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r.status).toBe(200);
  });

  it("knows the sign-in page it was led to, as the fetch does, and not one it was asked for", async () => {
    const lost = `<html><head><title>Members</title></head><body><h1>Welcome back</h1><p>${"Read every issue of the review. ".repeat(20)}</p>`;
    const form = `<form><input name="user"><input type="password" name="p"><button>Continue</button></form>`;
    const open = (url: string) => readRenderedPage(url, { cdp: fake.port, waitUntil: "load", deps: deps() });
    fake.addTarget();
    const url = "https://review.test/article";
    const finalUrl = "https://review.test/login?next=%2Farticle";
    pages[url] = { html: `${lost}${form}</body></html>`, status: 200, finalUrl };
    const r = await open(url);
    expect(r).toMatchObject({ status: 200, obstacle: { kind: "sign-in", finalUrl } });
    expect(r.note).toContain(`led to a sign-in page (${finalUrl})`);
    // Its form was in a dialog, which the copy that is read leaves out.
    pages[url] = { html: `${lost}</body></html>`, status: 200, finalUrl, password: true };
    expect((await open(url)).obstacle).toMatchObject({ kind: "sign-in" });
    pages["https://review.test/login"] = { html: `${lost}${form}</body></html>`, status: 200 };
    expect(await open("https://review.test/login")).not.toHaveProperty("obstacle");
    pages[url] = { html: ARTICLE, status: 200, finalUrl: "https://review.test/articles/article" };
    expect(await open(url)).not.toHaveProperty("obstacle");
  });

  it("waits for a quiet network after load by default, and goes on when it never comes", async () => {
    pages["https://busy.test/"] = { html: ARTICLE };
    // A request that never finishes: the idle wait times out (capped), which is not fatal.
    fake.handle("Network.enable", (_p, sessionId) => {
      fake.emit("Network.requestWillBeSent", { requestId: "poll" }, sessionId);
      return {};
    });
    const clock = fakeClock();
    const r = await readRenderedPage("https://busy.test/", { cdp: fake.port, deps: deps({ now: clock.now, sleep: clock.sleep }) });
    expect(r.extractor).toBe("browser");
    expect(clock.at() - 1000).toBeGreaterThanOrEqual(3000);
    expect(fake.calls.map((c) => c.method).filter((m) => m === "Network.enable").length).toBeGreaterThanOrEqual(2);
  });

  it("waits for idle up to the whole budget with waitUntil: idle", async () => {
    pages["https://idle.test/"] = { html: ARTICLE };
    const clock = fakeClock();
    const r = await readRenderedPage("https://idle.test/", { cdp: fake.port, waitUntil: "idle", deps: deps({ now: clock.now, sleep: clock.sleep }) });
    expect(r.text).toContain("Inserted by script");
  });

  it("does not try to get through a blocking challenge: empty text, a blocked status and how to let a human solve it", async () => {
    pages["https://walled.test/"] = { html: "<html><body>Just a moment...</body></html>", status: 200, probe: { title: "Just a moment..." } };
    const r = await readRenderedPage("https://walled.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r).toMatchObject({ text: "", status: 403, extractor: "browser", finalUrl: "https://walled.test/" });
    expect(r.note).toMatch(/cloudflare challenge/);
    expect(r.note).toContain("webindex-tests browser open https://walled.test/");
    expect(ids()).toEqual([]);
  });

  it("keeps the origin's own error status on a challenge page", async () => {
    pages["https://dd.test/"] = { html: "<html></html>", status: 429, probe: { iframeSrcs: ["https://geo.captcha-delivery.com/x"] } };
    const r = await readRenderedPage("https://dd.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r).toMatchObject({ text: "", status: 429 });
    expect(r.note).toMatch(/datadome challenge/);
  });

  it("leaves a document that is not a web page to the fetch, closing the tab", async () => {
    pages["https://x.test/report"] = { html: "<html><embed type=application/pdf></html>", status: 200, mime: "application/pdf" };
    fake.addTarget();
    await expect(readRenderedPage("https://x.test/report", { cdp: fake.port, waitUntil: "load", deps: deps() })).rejects.toThrow(
      "https://x.test/report is not a web page but application/pdf",
    );
    expect(ids()).toEqual(["T1"]);
    pages["https://x.test/xhtml"] = { html: ARTICLE, status: 200, mime: "application/xhtml+xml" };
    expect((await readRenderedPage("https://x.test/xhtml", { cdp: fake.port, waitUntil: "load", deps: deps() })).status).toBe(200);
  });

  it("closes the tab when the navigation fails, and rethrows", async () => {
    fake.addTarget();
    await expect(readRenderedPage("https://unreachable.test/", { cdp: fake.port, deps: deps() })).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(ids()).toEqual(["T1"]);
    expect(fake.requests).toContain("GET /json/close/T2");
  });

  it("reads nothing, at the address it went to, from a page that hands back no document", async () => {
    pages["https://odd.test/"] = { html: "", bare: true };
    const r = await readRenderedPage("https://odd.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    expect(r).toMatchObject({ text: "", finalUrl: "https://odd.test/", status: 200, extractor: "browser" });
  });

  it("does not trip over a tab that closed itself", async () => {
    fake.handle("Page.navigate", (_p, sessionId) => {
      const id = script.sessions.get(sessionId as string);
      fake.targets.splice(
        fake.targets.findIndex((t) => t.id === id),
        1,
      );
      return { frameId: id, errorText: "net::ERR_ABORTED" };
    });
    await expect(readRenderedPage("https://gone.test/", { cdp: fake.port, deps: deps() })).rejects.toThrow(/ERR_ABORTED/);
    expect(fake.requests).toContain("GET /json/close/T1");
  });

  describe("a page that takes its tab away while it loads", () => {
    const URL = "https://moves.test/";
    const navigations = () => fake.calls.filter((c) => c.method === "Page.navigate").length;
    /** The browser forgets the session of a tab, and with `closed` the tab as well. */
    const drop = (sessionId: string | undefined, closed: boolean) => {
      const targetId = script.sessions.get(sessionId as string);
      script.sessions.delete(sessionId as string);
      if (closed)
        fake.targets.splice(
          fake.targets.findIndex((t) => t.id === targetId),
          1,
        );
      fake.emit("Target.detachedFromTarget", { sessionId, targetId });
    };
    /** Whether the page ever says it has finished loading. */
    let loads = true;
    /** Drop the session the first `times` times the document is asked for. */
    const dropAtRead = (times: number, closed: boolean) => {
      const page = fake.handlerOf("Runtime.evaluate") as FakeHandler;
      fake.handle("Runtime.evaluate", (p: { expression: string }, s) => {
        if (p.expression.includes("outerHTML") && times-- > 0) drop(s, closed);
        if (!script.sessions.has(s as string)) throw { code: -32001, message: "Session with given id not found." };
        return p.expression === 'document.readyState === "complete"' ? { result: { type: "boolean", value: loads } } : page(p, s);
      });
    };
    const read = () => readRenderedPage(URL, { cdp: fake.port, waitUntil: "load", deps: deps() });
    beforeEach(() => {
      loads = true;
      fake.addTarget("https://agent.test/");
      pages[URL] = { html: ARTICLE, status: 200 };
    });

    it("is read from the same tab when only its session is gone, without loading it again", async () => {
      dropAtRead(1, false);
      const r = await read();
      expect(r).toMatchObject({ extractor: "browser", status: 200, finalUrl: URL });
      expect(r.text).toContain("Inserted by script");
      expect(navigations()).toBe(1);
      expect(ids()).toEqual(["T1"]);
    });

    it("is read as it is when it never finishes loading", async () => {
      loads = false;
      dropAtRead(1, false);
      const r = await readRenderedPage(URL, { cdp: fake.port, waitUntil: "load", timeoutMs: 3000, deps: deps() });
      expect(r.text).toContain("Inserted by script");
    });

    it("is loaded once more in a new tab when the tab is gone too", async () => {
      dropAtRead(1, true);
      expect((await read()).text).toContain("Inserted by script");
      expect(navigations()).toBe(2);
      expect(ids()).toEqual(["T1"]);
    });

    it("fails in words the second time, and leaves no tab behind", async () => {
      dropAtRead(5, true);
      await expect(read()).rejects.toThrow("the page closed or replaced its own tab while it loaded, twice");
      expect(navigations()).toBe(2);
      expect(ids()).toEqual(["T1"]);
    });

    it("does not wait for the load of a tab that is gone", async () => {
      let first = true;
      fake.handle("Page.navigate", (p, s) => {
        if (!first) return navigate(p, s);
        first = false;
        const frameId = script.sessions.get(s as string);
        setTimeout(() => drop(s, true), 5);
        return { frameId, loaderId: "GONE" };
      });
      const started = Date.now();
      expect((await read()).text).toContain("Inserted by script");
      expect(Date.now() - started).toBeLessThan(4000);
    });
  });

  it("launches the dedicated browser when none is running", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    const spawned = fakeSpawn({ port: fake.port });
    const r = await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn }) });
    expect(r.extractor).toBe("browser");
    expect(spawned.calls).toHaveLength(1);
    expect(readSession()).toBeNull();
    // No session names it, but it is the browser on our own profile: a fresh `browser close` shuts it.
    expect(await closeBrowser({ deps: deps() })).toEqual({ closed: true, launchedByUs: true });
    expect(fake.calls.map((c) => c.method)).toContain("Browser.close");
  });

  describe("out of the way of whoever is at the machine", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const AREA = { left: 0, top: 25, width: 1800, height: 1000 };
    /** Answer the screen-area probe and the window lookup as a desktop browser would. */
    const desktop = (bounds = { left: 22, top: 61, width: 800, height: 600, windowState: "normal" }) => {
      const page = fake.handlerOf("Runtime.evaluate") as FakeHandler;
      fake.handle("Runtime.evaluate", (p: { expression: string }, s) =>
        p.expression.includes("screen.availLeft") ? { result: { type: "object", value: AREA } } : page(p, s),
      );
      fake.handle("Browser.getWindowForTarget", () => ({ windowId: 7, bounds }));
    };
    const targets = () => fake.calls.filter((c) => c.method === "Target.createTarget").map((c) => c.params);
    const bounds = () => fake.calls.filter((c) => c.method === "Browser.setWindowBounds").map((c) => (c.params as { bounds: unknown }).bounds);

    it("reads in a background tab, so the browser never takes the focus", async () => {
      fake.addTarget("https://agent.test/");
      writeSession(agentSession());
      pages["https://spa.test/"] = { html: ARTICLE };
      await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
      expect(targets()).toEqual([{ url: "about:blank", background: true }]);
      // A browser it did not launch: its windows stay where they are.
      expect(bounds()).toEqual([]);
    });

    it("gives a browser it launched with no window one of its own, in the background, tucked in the bottom-right corner", async () => {
      desktop();
      pages["https://spa.test/"] = { html: ARTICLE };
      const spawned = fakeSpawn({ port: fake.port });
      const r = await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn, platform: "darwin" }) });
      expect(r.text).toContain("Inserted by script");
      expect(spawned.calls[0]?.args).toContain("--no-startup-window");
      expect(targets()).toEqual([
        { url: "about:blank", background: true, newWindow: true, width: 800, height: 600 },
        { url: "about:blank", background: true },
      ]);
      expect(bounds()).toEqual([{ windowState: "normal" }, { left: 1000, top: 425, width: 800, height: 600 }]);
      // The read's tab is closed; the window it worked in stays for the next read.
      expect(ids()).toEqual(["T1"]);
    });

    it("tucks away the window a browser it launched opened, at BROWSER_WINDOW's size", async () => {
      desktop();
      vi.stubEnv(envName("BROWSER_WINDOW"), "600x400");
      fake.addTarget();
      pages["https://spa.test/"] = { html: ARTICLE };
      const spawned = fakeSpawn({ port: fake.port });
      await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn, platform: "linux" }) });
      expect(spawned.calls[0]?.args).toContain("--window-size=600,400");
      expect(targets()).toEqual([{ url: "about:blank", background: true }]);
      expect(bounds()).toEqual([{ windowState: "normal" }, { left: 1200, top: 625, width: 600, height: 400 }]);
    });
  });

  it("never reads in a browser it was only attached to: it launches the dedicated one, and the attached session stays", async () => {
    const attached = await FakeCdp.start();
    try {
      const session = { ...agentSession(), port: attached.port };
      writeSession(session);
      pages["https://spa.test/"] = { html: ARTICLE };
      fake.addTarget();
      const spawned = fakeSpawn({ port: fake.port });
      const r = await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn }) });
      expect(r.extractor).toBe("browser");
      expect(spawned.calls).toHaveLength(1);
      expect(attached.calls).toEqual([]);
      expect(attached.requests.filter((q) => !q.startsWith("GET /json/version"))).toEqual([]);
      expect(readSession()).toEqual(session);
    } finally {
      await attached.close();
    }
  });

  it("never reaches the browser once it has given up waiting for the lock", async () => {
    writeFileSync(join(home, "lock"), JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(readRenderedPage("https://spa.test/", { cdp: fake.port, timeoutMs: 100, deps: deps() })).rejects.toThrow(/did not finish within 100 ms/);
    rmSync(join(home, "lock"));
    await new Promise((r) => setTimeout(r, 150));
    expect(fake.requests).toEqual([]);
    pages["https://spa.test/"] = { html: ARTICLE };
    expect((await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() })).extractor).toBe("browser");
  });

  it("gives its slot back when cancelled the moment it got one", async () => {
    let checks = 0;
    const signal = {
      get aborted() {
        return ++checks > 1;
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;
    await expect(readRenderedPage("https://spa.test/", { cdp: fake.port, signal, deps: deps() })).rejects.toThrow(/cancelled/);
    expect(fake.requests).toEqual([]);
    pages["https://spa.test/"] = { html: ARTICLE };
    expect((await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() })).extractor).toBe("browser");
  });

  it("reads one page at a time by default: a second read waits for the first's tab to close", async () => {
    pages["https://a.test/"] = { html: ARTICLE };
    pages["https://b.test/"] = { html: ARTICLE };
    const held = gateNavigation();
    const one = readRenderedPage("https://a.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    const two = readRenderedPage("https://b.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(created()).toBe(1);
    held[0]?.();
    await one;
    await vi.waitFor(() => expect(held).toHaveLength(2));
    held[1]?.();
    expect((await two).extractor).toBe("browser");
    expect(created()).toBe(2);
  });

  it("reads as many pages at once as BROWSER_CONCURRENCY allows", async () => {
    process.env[envName("BROWSER_CONCURRENCY")] = "2";
    pages["https://a.test/"] = { html: ARTICLE };
    pages["https://b.test/"] = { html: ARTICLE };
    pages["https://c.test/"] = { html: ARTICLE };
    const held = gateNavigation();
    const reads = ["a", "b", "c"].map((h) => readRenderedPage(`https://${h}.test/`, { cdp: fake.port, waitUntil: "load", deps: deps() }));
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(held).toHaveLength(2);
    held[0]?.();
    await vi.waitFor(() => expect(held).toHaveLength(3));
    held[1]?.();
    held[2]?.();
    expect((await Promise.all(reads)).map((r) => r.extractor)).toEqual(["browser", "browser", "browser"]);
  });

  it("gives up after timeoutMs, still closes the tab, and frees its slot", async () => {
    pages["https://slow.test/"] = { html: ARTICLE };
    pages["https://next.test/"] = { html: ARTICLE };
    script.options.lifecycle = "never";
    fake.addTarget();
    await expect(readRenderedPage("https://slow.test/", { cdp: fake.port, timeoutMs: 150, deps: deps() })).rejects.toThrow(/did not finish within 150 ms/);
    await vi.waitFor(() => expect(ids()).toEqual(["T1"]));
    script.options.lifecycle = "after";
    expect((await readRenderedPage("https://next.test/", { cdp: fake.port, waitUntil: "load", deps: deps() })).extractor).toBe("browser");
  });

  it("winds down a read that ran out of time while the browser was still being reached", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    let attached: () => void = () => {};
    fake.handle("Page.enable", () => new Promise((r) => (attached = () => r({})))); // the scratch tab's attach hangs
    await expect(readRenderedPage("https://spa.test/", { cdp: fake.port, timeoutMs: 100, deps: deps() })).rejects.toThrow(/did not finish within 100 ms/);
    attached();
    await vi.waitFor(() => expect(ids()).toEqual(["T1"]));
    expect(fake.calls.map((c) => c.method)).not.toContain("Page.navigate");
  });

  it("takes its default timeout from BROWSER_TIMEOUT_MS, at least 5 s", async () => {
    process.env[envName("BROWSER_TIMEOUT_MS")] = "10";
    pages["https://spa.test/"] = { html: ARTICLE };
    expect((await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() })).extractor).toBe("browser");
  });

  it("is cancelled by its signal: before it starts, while it renders, and while it waits for a slot", async () => {
    const before = new AbortController();
    before.abort();
    await expect(readRenderedPage("https://spa.test/", { cdp: fake.port, signal: before.signal, deps: deps() })).rejects.toThrow(/cancelled/);
    expect(fake.calls).toHaveLength(0);

    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    const held = gateNavigation();
    const during = new AbortController();
    const queued = new AbortController();
    const first = readRenderedPage("https://spa.test/", { cdp: fake.port, signal: during.signal, deps: deps() });
    const second = readRenderedPage("https://spa.test/", { cdp: fake.port, signal: queued.signal, deps: deps() });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    queued.abort();
    await expect(second).rejects.toThrow(/cancelled/);
    during.abort();
    await expect(first).rejects.toThrow(/cancelled/);
    held[0]?.();
    await vi.waitFor(() => expect(ids()).toEqual(["T1"]));
    expect(created()).toBe(1);
  });
});

describe("closeBrowserReads", () => {
  const closes = () => fake.calls.filter((c) => c.method === "Browser.close").length;
  /** A read with no browser running: it launches the dedicated one (the fake spawn points at `fake`). */
  const launchingRead = (over: Partial<BrowserDeps> = {}) => {
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    const spawned = fakeSpawn({ port: fake.port });
    const read = readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn, ...over }) });
    return { read, spawned };
  };

  it("does nothing when no read ran in this process", async () => {
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(fake.calls).toEqual([]);
  });

  it("closes the browser a read of this process launched, once: a second call is a no-op", async () => {
    const { read, spawned } = launchingRead();
    expect((await read).extractor).toBe("browser");
    expect(spawned.calls).toHaveLength(1);
    expect(await closeBrowserReads()).toEqual({ closed: true });
    expect(closes()).toBe(1);
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(closes()).toBe(1);
  });

  it("kills the pid it launched when the browser refuses to close", async () => {
    const killed: [number, string][] = [];
    const { read } = launchingRead({ kill: (pid, signal) => void killed.push([pid, signal]) });
    await read;
    fake.handle("Browser.close", () => {
      throw { message: "not now" };
    });
    expect(await closeBrowserReads()).toEqual({ closed: true });
    expect(killed).toEqual([[4242, "SIGTERM"]]);
  });

  it("never throws: a browser it cannot reach any more is simply not closed", async () => {
    const { read } = launchingRead();
    await read;
    await fake.close();
    expect(await closeBrowserReads()).toEqual({ closed: false });
    fake = await FakeCdp.start(); // for afterEach
  });

  it("leaves alone a browser the reads only reused: one already running on the profile", async () => {
    // A browser of ours, started by an earlier process: still running on the dedicated profile.
    mkdirSync(profileDir("default"), { recursive: true, mode: 0o700 });
    writeFileSync(join(profileDir("default"), "DevToolsActivePort"), `${fake.port}\n/devtools/browser/fake\n`);
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    const spawned = fakeSpawn({ port: fake.port });
    expect((await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn }) })).extractor).toBe("browser");
    expect(spawned.calls).toHaveLength(0);
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(closes()).toBe(0);
  });

  it("leaves alone a browser named with cdp, or saved by the agent's session", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    fake.addTarget();
    await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", deps: deps() });
    writeSession({ ...agentSession(), launchedByUs: true, wsBrowserUrl: fake.browserWsUrl, pid: 99 });
    const spawned = fakeSpawn({ port: fake.port });
    await readRenderedPage("https://spa.test/", { waitUntil: "load", deps: deps({ spawn: spawned.spawn }) });
    expect(spawned.calls).toHaveLength(0);
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(closes()).toBe(0);
  });

  it("leaves alone the browser it launched once the agent's session has taken it over", async () => {
    const { read } = launchingRead();
    await read;
    // `browser open` in another process found it running on the profile and saved it as the agent's.
    writeSession({ ...agentSession(), launchedByUs: true, wsBrowserUrl: fake.browserWsUrl });
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(closes()).toBe(0);
  });

  it("does not close another browser that answers on the port since", async () => {
    const killed: number[] = [];
    const { read } = launchingRead({ kill: (pid) => void killed.push(pid) });
    await read;
    // Ours quit; the port went to another browser, with another socket GUID.
    Object.defineProperty(fake, "browserWsUrl", { get: () => `ws://127.0.0.1:${fake.port}/devtools/browser/someone-else` });
    expect(await closeBrowserReads()).toEqual({ closed: false });
    expect(closes()).toBe(0);
    expect(killed).toEqual([]);
  });

  it("waits for the reads still in flight in this process before closing", async () => {
    const held = gateNavigation();
    const { read } = launchingRead();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    let settled = false;
    const closing = closeBrowserReads().then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    expect(closes()).toBe(0);
    held[0]?.();
    expect((await read).extractor).toBe("browser");
    expect(await closing).toEqual({ closed: true });
    expect(closes()).toBe(1);
  });

  it("waits for them for a bounded time only", async () => {
    const held = gateNavigation();
    const { read } = launchingRead();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const started = Date.now();
    expect(await closeBrowserReads({ waitMs: 100 })).toEqual({ closed: true });
    expect(Date.now() - started).toBeLessThan(2000);
    held[0]?.();
    await read.catch(() => {});
  });
});

// `human`: a page that needs a person is handed to the person, never solved.
describe("readRenderedPage handing a walled page to the human", () => {
  const CHALLENGE = { html: "<html><body>Just a moment...</body></html>", status: 403, probe: { title: "Just a moment..." } };
  const SIGN_IN = { html: "<html><body><main><h1>Members</h1><p>Sign in to continue reading this article.</p></main></body></html>" };
  let told: string[];
  beforeEach(() => {
    told = [];
    // A window anyone can see: a desktop session, not a CI job.
    vi.stubEnv("CI", "");
    // The page a human gets through to has loaded by the time it is looked at.
    const evaluate = fake.handlerOf("Runtime.evaluate");
    fake.handle("Runtime.evaluate", (p: { expression: string }, sessionId) =>
      p.expression === 'document.readyState === "complete"' ? { result: { type: "boolean", value: true } } : evaluate?.(p, sessionId),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const tell = (m: string) => void told.push(m);
  const activations = () => fake.requests.filter((q) => q.startsWith("GET /json/activate/"));
  const navigations = () => fake.calls.filter((c) => c.method === "Page.navigate").length;

  // The person is asked first, with a native dialog (src/ask.ts), faked here as deps.askHuman.
  describe("asking the person first", () => {
    let asked: { url: string; check?: string }[][];
    let notified: [number, number][];
    beforeEach(() => {
      asked = [];
      notified = [];
      forgetHumanAnswer();
      vi.stubEnv(envName("HUMAN_ASK"), "ask");
    });
    afterEach(() => forgetHumanAnswer());
    const asking = (answer: HumanAnswer, over: Partial<BrowserDeps> = {}) =>
      deps({
        platform: "darwin",
        askHuman: async (p) => {
          asked.push(p);
          return answer;
        },
        notifyHuman: async (c, t) => {
          notified.push([c, t]);
          return true;
        },
        ...over,
      });

    it("brings nothing forward when the person says later: the read comes back declined", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      const r = await readRenderedPage("https://walled.test/", {
        cdp: fake.port,
        waitUntil: "load",
        human: { timeoutMs: 60_000, tell },
        deps: asking("later"),
      });
      expect(asked).toEqual([[{ url: "https://walled.test/", check: "cloudflare challenge" }]]);
      expect(r).toMatchObject({ text: "", status: 403, handoff: "declined" });
      expect(r.note).toContain("It needs a human, who chose to get past it later.");
      expect(activations()).toHaveLength(0);
      expect(told).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("says nobody answered when the question gave up, and brings nothing forward", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      const r = await readRenderedPage("https://walled.test/", { cdp: fake.port, waitUntil: "load", human: { tell }, deps: asking("no-answer") });
      expect(r).toMatchObject({ handoff: "declined" });
      expect(r.note).toContain("nobody answered");
      expect(activations()).toHaveLength(0);
    });

    it("hands the page over on yes, and says so in a notification once it is through", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      const clock = fakeClock((t) => {
        if (t >= 6000) pages["https://walled.test/"] = { html: ARTICLE, status: 403 };
      });
      const r = await readRenderedPage("https://walled.test/", {
        cdp: fake.port,
        waitUntil: "load",
        human: { timeoutMs: 60_000, tell },
        deps: asking("solve", { now: clock.now, sleep: clock.sleep }),
      });
      expect(r).toMatchObject({ status: 200, handoff: "cleared" });
      expect(asked).toHaveLength(1);
      expect(activations()).toHaveLength(1);
      expect(notified).toEqual([[1, 1]]);
    });

    it("asks once for the reads of the process, not once per page", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      pages["https://walled2.test/"] = CHALLENGE;
      const d = asking("later");
      await readRenderedPage("https://walled.test/", { cdp: fake.port, waitUntil: "load", human: { tell }, deps: d });
      const second = await readRenderedPage("https://walled2.test/", { cdp: fake.port, waitUntil: "load", human: { tell }, deps: d });
      expect(asked).toHaveLength(1);
      expect(second.handoff).toBe("declined");
      expect(activations()).toHaveLength(0);
    });

    it("hands the page over as before when nobody can be asked (no tool to ask with)", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      const clock = fakeClock();
      const r = await readRenderedPage("https://walled.test/", {
        cdp: fake.port,
        waitUntil: "load",
        human: { timeoutMs: 5000, tell },
        deps: asking("unavailable", { now: clock.now, sleep: clock.sleep }),
      });
      expect(r.handoff).toBe("timeout");
      expect(activations()).toHaveLength(1);
      expect(notified).toEqual([]);
    });

    it("never asks with ask: false — the caller asked already — and hands nothing over under never", async () => {
      pages["https://walled.test/"] = CHALLENGE;
      const clock = fakeClock();
      const unasked = await readRenderedPage("https://walled.test/", {
        cdp: fake.port,
        waitUntil: "load",
        human: { timeoutMs: 5000, tell, ask: false },
        deps: asking("later", { now: clock.now, sleep: clock.sleep }),
      });
      expect(unasked.handoff).toBe("timeout");
      expect(asked).toEqual([]);
      vi.stubEnv(envName("HUMAN_ASK"), "never");
      const never = await readRenderedPage("https://walled.test/", { cdp: fake.port, waitUntil: "load", human: { tell }, deps: asking("solve") });
      expect(never.handoff).toBe("declined");
      expect(never.note).toContain(`handoffs are off (${envName("HUMAN_ASK")}=never)`);
      expect(asked).toEqual([]);
      expect(activations()).toHaveLength(1);
    });
  });

  it("brings a blocking challenge to the human, waits until it clears, then reads the page from the same tab", async () => {
    pages["https://walled.test/"] = CHALLENGE;
    // The human solves it 20 s in: the challenge goes, the article is there.
    const clock = fakeClock((t) => {
      if (t >= 21_000) pages["https://walled.test/"] = { html: ARTICLE, status: 403 };
    });
    const r = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { timeoutMs: 60_000, tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject({ status: 200, extractor: "browser", handoff: "cleared" });
    expect(r.text).toContain("Inserted by script");
    expect(r.note).toBe("Read after a human got past a cloudflare challenge.");
    // Shown in the window, asked for once by name, and never navigated again: the human's tab is the one read.
    expect(activations()).toHaveLength(1);
    expect(navigations()).toBe(1);
    expect(told[0]).toMatch(/^webindex-tests: https:\/\/walled\.test\/ is behind a cloudflare challenge\. It is open in the webindex-tests browser window/);
    expect(told[0]).toContain("waiting up to 60 s");
    expect(told[1]).toBe("webindex-tests: got past it — read https://walled.test/.");
    expect(clock.at()).toBeLessThan(30_000);
    expect(ids()).toEqual([]);
  });

  it("comes back as it does without a human when nobody clears it in time", async () => {
    pages["https://walled.test/"] = CHALLENGE;
    const clock = fakeClock();
    const r = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { timeoutMs: 5000, tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject({ text: "", status: 403, extractor: "browser", handoff: "timeout" });
    expect(r.note).toContain("cloudflare challenge — open it with `webindex-tests browser open https://walled.test/` and let the human solve it");
    expect(r.note).toContain("Nobody got past it within 5 s.");
    expect(told).toHaveLength(2);
    expect(told[1]).toBe("webindex-tests: https://walled.test/ is still behind a cloudflare challenge after 5 s — read without it.");
    expect(clock.at() - 1000).toBeGreaterThanOrEqual(5000);
  });

  it.each([
    ["not solved", CHALLENGE, { text: "", handoff: "timeout" }],
    ["solved first", { html: ARTICLE, status: 200 }, { status: 200, handoff: "cleared" }],
  ])("shows no second tab to a person who closed the first: %s", async (_, then, expected) => {
    pages["https://walled.test/"] = CHALLENGE;
    const clock = fakeClock((t) => {
      if (t < 5000 || !fake.targets.some((x) => x.id === "T1")) return;
      fake.targets.splice(0, 1);
      script.sessions.clear();
      pages["https://walled.test/"] = then;
    });
    const evaluate = fake.handlerOf("Runtime.evaluate") as FakeHandler;
    fake.handle("Runtime.evaluate", (p, s) => {
      if (!script.sessions.has(s as string)) throw { code: -32001, message: "Session with given id not found." };
      return evaluate(p, s);
    });
    const r = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { timeoutMs: 60_000, tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject(expected);
    expect(activations()).toHaveLength(1);
    expect(navigations()).toBe(2);
    expect(clock.at()).toBeLessThan(10_000);
    expect(ids()).toEqual([]);
  });

  it("waits for nobody where no window can be shown: no display, or a CI run", async () => {
    pages["https://walled.test/"] = CHALLENGE;
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    const clock = fakeClock();
    const linux = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { tell },
      deps: deps({ platform: "linux", now: clock.now, sleep: clock.sleep }),
    });
    expect(linux).toMatchObject({ text: "", status: 403, handoff: "no-window" });
    expect(linux.note).toContain("cloudflare challenge — open it with");
    expect(linux.note).toContain("It needs a human, and no window can be shown here.");
    vi.stubEnv("CI", "true");
    const ci = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(ci).toMatchObject({ text: "", handoff: "no-window" });
    expect(told).toEqual([]);
    expect(activations()).toEqual([]);
    expect(clock.at()).toBe(1000);
  });

  it("waits out a sign-in wall until the page reads as a page", async () => {
    pages["https://members.test/"] = SIGN_IN;
    const clock = fakeClock((t) => {
      if (t >= 9000) pages["https://members.test/"] = { html: ARTICLE };
    });
    const r = await readRenderedPage("https://members.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { timeoutMs: 60_000, tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject({ status: 200, handoff: "cleared" });
    expect(r.text).toContain("Inserted by script");
    expect(r.note).toBe("Read after a human got past a login wall.");
    expect(told[0]).toContain("is behind a login wall");
  });

  it("brings the small window forward at a size a person can work in, and puts it back after", async () => {
    pages["https://walled.test/"] = CHALLENGE;
    const page = fake.handlerOf("Runtime.evaluate") as FakeHandler;
    fake.handle("Runtime.evaluate", (p: { expression: string }, s) =>
      p.expression.includes("screen.availLeft") ? { result: { type: "object", value: { left: 0, top: 25, width: 1800, height: 1000 } } } : page(p, s),
    );
    fake.handle("Browser.getWindowForTarget", () => ({ windowId: 7, bounds: { left: 1000, top: 425, width: 800, height: 600, windowState: "normal" } }));
    const clock = fakeClock((t) => {
      if (t >= 6000) pages["https://walled.test/"] = { html: ARTICLE, status: 403 };
    });
    const r = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { timeoutMs: 60_000, tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject({ handoff: "cleared" });
    const bounds = fake.calls.filter((c) => c.method === "Browser.setWindowBounds").map((c) => (c.params as { bounds: unknown }).bounds);
    expect(bounds).toEqual([
      { windowState: "normal" },
      { left: 350, top: 95, width: 1100, height: 860 },
      { windowState: "normal" },
      { left: 1000, top: 425, width: 800, height: 600 },
    ]);
    expect(activations()).toHaveLength(1);
  });

  it("waits HUMAN_TIMEOUT_MS by default, when the read names no timeout", async () => {
    pages["https://walled.test/"] = CHALLENGE;
    vi.stubEnv(envName("HUMAN_TIMEOUT_MS"), "20000");
    const clock = fakeClock();
    const r = await readRenderedPage("https://walled.test/", {
      cdp: fake.port,
      waitUntil: "load",
      human: { tell },
      deps: deps({ platform: "darwin", now: clock.now, sleep: clock.sleep }),
    });
    expect(r).toMatchObject({ handoff: "timeout" });
    expect(told[0]).toContain("waiting up to 20 s");
    expect(r.note).toContain("Nobody got past it within 20 s.");
    expect(clock.at() - 1000).toBeGreaterThanOrEqual(20_000);
  });

  it("asks nobody for a page with no wall", async () => {
    pages["https://spa.test/"] = { html: ARTICLE };
    const r = await readRenderedPage("https://spa.test/", { cdp: fake.port, waitUntil: "load", human: { tell }, deps: deps({ platform: "darwin" }) });
    expect(r.text).toContain("Inserted by script");
    expect(r).not.toHaveProperty("handoff");
    expect(told).toEqual([]);
    expect(activations()).toEqual([]);
  });
});

describe("canShowWindow", () => {
  it("is true on a desktop, false on Linux without a display and in any CI run", () => {
    expect(canShowWindow("darwin", {})).toBe(true);
    expect(canShowWindow("win32", {})).toBe(true);
    expect(canShowWindow("linux", {})).toBe(false);
    expect(canShowWindow("linux", { DISPLAY: ":0" })).toBe(true);
    expect(canShowWindow("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(canShowWindow("darwin", { CI: "true" })).toBe(false);
    expect(canShowWindow("linux", { CI: "1", DISPLAY: ":99" })).toBe(false);
    expect(canShowWindow("darwin", { CI: "false" })).toBe(true);
  });
});

describe("humanWall", () => {
  it("names the walls a human can get past, and not a JavaScript shell or a page", () => {
    expect(humanWall("Members\nSign in to continue reading this article.")).toBe("login wall");
    expect(humanWall("You must be logged in to view this page.")).toBe("login wall");
    expect(humanWall("Checking your browser before accessing the site. Please verify you are human.")).toBe("anti-bot interstitial");
    expect(humanWall("We use cookies. Accept all cookies to continue.")).toBe("cookie/consent wall");
    expect(humanWall("Please enable JavaScript to view this site.")).toBeUndefined();
    expect(humanWall(`${"A long article about access control. ".repeat(50)} Sign in to continue.`)).toBeUndefined();
    expect(humanWall("")).toBeUndefined();
  });
});
