import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { main, webindexAdapter } from "../src/cli.js";
import { cachedFetchAndExtract, readHostPage, resetCacheMode, storeHostPage } from "../src/index.js";
import { installFetchMock } from "./fetchmock.js";

// A page behind a signed address: the part of it that grants access stays out
// of what is printed and of what is kept, and still tells two pages apart.
const MARK = "MARK3R";
const URL_ = `https://files.test/report?v=1&token=${MARK}`;
const SHOWN = "https://files.test/report?v=1&token=REDACTED";
const off = { firecrawl: "off" };
const page = (word: string) =>
  `<html><head><title>Report</title><link rel="canonical" href="${URL_.replace("&", "&amp;")}"></head><body><main><h1>Report</h1><p>${`The ${word} figures of the year. `.repeat(20)}</p></main></body></html>`;

let dir: string;
let printed: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "signed-page-"));
  vi.stubEnv(envName("CACHE_DIR"), dir);
  vi.stubEnv(envName("FIRECRAWL"), "off");
  printed = [];
  for (const stream of [process.stdout, process.stderr])
    vi.spyOn(stream, "write").mockImplementation((s) => {
      printed.push(String(s));
      return true;
    });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetCacheMode();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});
const kept = () => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8"));

describe("a page read from a signed address", () => {
  it("is kept without the secret, and given back whole to whoever has the address", async () => {
    installFetchMock((url) => ({ body: page(url.includes(MARK) ? "first" : "second") }));
    expect(await cachedFetchAndExtract(URL_, off, true)).toMatchObject({ finalUrl: URL_, canonical: URL_ });
    expect(kept().join("")).toContain(SHOWN);
    expect(kept().join("")).not.toContain(MARK);
    expect(await cachedFetchAndExtract(URL_, off, true)).toMatchObject({ cached: true, finalUrl: URL_, canonical: URL_ });
    // Shown alike, another token is another page.
    const other = await cachedFetchAndExtract(URL_.replace(MARK, "another"), off, true);
    expect(other.cached).toBeUndefined();
    expect(other.text).toContain("second figures");
    expect((await cachedFetchAndExtract(URL_, off, true)).text).toContain("first figures");
  });

  it("is kept the same way when the host brought it, after a check or a redirect too", async () => {
    installFetchMock(() => ({ status: 403, body: "" }));
    const finalUrl = `https://store.test/o?X-Amz-Signature=${MARK}`;
    expect(storeHostPage(URL_, readHostPage({ url: URL_, text: page("brought"), by: "WebFetch", finalUrl }))).toBe(true);
    expect(kept().join("")).not.toContain(MARK);
    expect(await cachedFetchAndExtract(URL_, off, true)).toMatchObject({
      provided: { by: "WebFetch", url: URL_ },
      finalUrl: "https://store.test/o?X-Amz-Signature=REDACTED",
    });
  });

  it("is printed without it: as JSON, as text, in a failure, over MCP", async () => {
    installFetchMock((url) => (url.includes("gone") ? { status: 404, body: "" } : { body: page("printed") }));
    await main(["fetch", URL_, "--json", "--cache"]);
    expect(JSON.parse(printed.join(""))).toMatchObject({ url: SHOWN, finalUrl: SHOWN, canonical: SHOWN });
    await main(["fetch", URL_, URL_.replace("report", "gone")]);
    expect(printed.join("")).toContain(`==> ${SHOWN} <==`);
    expect(printed.join("")).toContain("nothing readable at https://files.test/gone?v=1&token=REDACTED");
    const tool = await webindexAdapter().callTool("webindex_fetch", { url: URL_ });
    expect(tool.text).toContain(`url: ${SHOWN}`);
    expect(printed.join("") + tool.text).not.toContain(MARK);
  });
});
