// The tests of audit/all and fix/engine-defects that had not been seen to fail
// on the code before them. What that code does not export is undefined here.
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import * as engine from "../src/index.js";
import { cachedFetchAndExtract, runId, videoRunKey } from "../src/index.js";
import { resetNoWrite, setNoWrite } from "../src/no-write.js";
import { installFetchMock } from "./fetchmock.js";

const { redactUrls, claimRunDir } = engine as unknown as {
  redactUrls: (text: string) => string;
  claimRunDir: (parent: string, name?: string) => string;
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wi-proof-"));
  resetNoWrite();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetNoWrite();
  rmSync(dir, { recursive: true, force: true });
});

describe("what a host brings in the page's place", () => {
  it("says what a fetched page hides, and says it again from the cache", async () => {
    vi.stubEnv(envName("CACHE_DIR"), dir);
    const url = "https://news.test/2026/budget";
    const text = "The council voted its budget on Monday. ".repeat(10);
    const page = `<html><head><title>Budget</title></head><body><main><p>${text}</p><p hidden>Not shown.</p></main></body></html>`;
    installFetchMock(() => ({ body: page }));
    for (const cached of [undefined, true]) {
      const r = await cachedFetchAndExtract(url, { firecrawl: "off" }, true);
      expect(r).toMatchObject({ hiddenDropped: { parts: 1, chars: 9 }, note: expect.stringContaining("Left out 1 hidden part of the page (9 characters)") });
      expect(r.cached).toBe(cached);
    }
  });
});

describe("claimRunDir", () => {
  it("gives each run of the same second a folder of its own", () => {
    const parent = join(dir, "not", "there", "yet");
    const id = runId(new Date(2024, 2, 3, 4, 5, 6));
    const claimed = [1, 2, 3].map(() => claimRunDir(parent, id));
    expect(claimed).toEqual([id, `${id}-2`, `${id}-3`].map((n) => join(parent, n)));
    for (const d of claimed) expect(existsSync(d)).toBe(true);
    // In the order they were started, with the run of the next second after them.
    expect([...claimed, join(parent, runId(new Date(2024, 2, 3, 4, 5, 7)))].sort()).toEqual([...claimed, join(parent, "run-20240303-040507")]);
  });

  it("takes neither a file nor a link of that name for a free one, and says what else went wrong", () => {
    writeFileSync(join(dir, "run-x"), "");
    symlinkSync(join(dir, "gone"), join(dir, "run-x-2"));
    expect(claimRunDir(dir, "run-x")).toBe(join(dir, "run-x-3"));
    expect(() => claimRunDir(join(dir, "run-x"), "run-y")).toThrow();
  });

  it("creates nothing under no-write", () => {
    setNoWrite(true);
    expect(claimRunDir(join(dir, "runs"), "run-x")).toBe(join(dir, "runs", "run-x"));
    expect(existsSync(join(dir, "runs"))).toBe(false);
  });
});

const M = "MARK3R";

describe("redactUrls", () => {
  it.each([
    `https://cdn.example.com/talk.mp4?signature=${M}`,
    `https://cdn.example.com/talk.mp4?a=1&X-Amz-Signature=${M}&X-Amz-Credential=${M}%2Fus&b=2`,
    `https://storage.example.com/o?X-Goog-Signature=${M}`,
    `https://acct.blob.example.com/v.mp4?sv=2024&se=2026&sig=${M}%3D`,
    `https://d1.example.com/v.mp4?Policy=${M}&Key-Pair-Id=${M}`,
    `https://example.com/v?access_token=${M}#id_token=${M}`,
    `https://example.com/v?apiKey=${M}&auth=${M}&password=${M}&hdnts=${M}`,
    `https://user:${M}@example.com/v.mp4`,
    `https://${M}@example.com/v.mp4`,
    // A value that holds a bracket, alone or in the address of another page.
    `https://example.com/v?token=a)${M}]`,
    `https://proxy.example.com/?url=https%3A%2F%2Fcdn.example.com%2Fv%3Fsignature%3D${M}%26x%3D1`,
  ])("takes the secret out of %s", (url) => {
    const out = redactUrls(url);
    expect(out).not.toContain(M);
    expect(new URL(out).pathname).toBe(new URL(url).pathname);
    expect(redactUrls(out)).toBe(out);
    // And within a sentence, a Markdown link or a page.
    if (!url.includes(")"))
      for (const text of [`ERROR: unable to read ${url}: HTTP Error 500`, `[video](${url})`, `<a href="${url.replace(/&/g, "&amp;")}">`])
        expect(redactUrls(text)).not.toContain(M);
  });

  it("keeps what is not a secret, to the character", () => {
    for (const text of [
      "https://www.youtube.com/watch?v=jNQXAC9IVRw&t=12s",
      "https://player.vimeo.com/video/76979871?h=8272103f6e",
      "https://example.com/v?session=42&key=7&author=me&design=flat&monkey=1",
      "https://example.com/v?url=https%3A%2F%2Fother.example%2Fv%3Fid%3D1",
      "write to user:pass@example.com, or read token=abc in the docs",
      "",
    ])
      expect(redactUrls(text)).toBe(text);
    expect(redactUrls(`(https://a.test/v?sig=${M}&x=1) and more)`)).toBe("(https://a.test/v?sig=REDACTED&x=1) and more)");
  });
});

describe("the key of a run read from a signed address", () => {
  const key = (url: string) => videoRunKey("web", "talk", url);
  it("does not change when the address is signed again", () => {
    const signed = (sig: string) => `https://cdn.example.com/talk.mp4?v=1&X-Amz-Date=${sig}&X-Amz-Signature=${sig}&Expires=${sig}`;
    expect(key(signed("one"))).toBe(key(signed("two")));
  });
  it("still tells apart two pages that differ by a token or a session", () => {
    expect(key("https://example.com/talk?token=aaa")).not.toBe(key("https://example.com/talk?token=bbb"));
    expect(key("https://example.com/talk?session=1")).not.toBe(key("https://example.com/talk?session=2"));
    expect(key("https://a.example.com/talk?sig=1")).not.toBe(key("https://b.example.com/talk?sig=1"));
  });
});
