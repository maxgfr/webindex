import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { bench, describe } from "vitest";
import { envName } from "../src/brand.js";
import { crawlSite, resetHostSchedule } from "../src/crawl.js";
import { resetRobotsCache } from "../src/robots.js";

// The built-in site walk on a 100-page site served from this process, in the
// setup Firecrawl Local's own benchmark uses: localhost, no delay between
// requests. It measures our own cost per page — robots.txt, the sitemap, the
// fetch, extraction and link-following — not a real site's, where the 400 ms
// politeness floor (and Firecrawl Local, handed the same delay, fetching one
// page at a time) sets the pace. `scripts/live-check.mjs --crawl-bench` runs
// the same site through Firecrawl Local when it is installed.

const PAGES = 100;
const para = (i: number) =>
  `<p>Page ${i} explains how a token bucket refills at a fixed rate and caps at its burst size; each request removes one token, and an empty bucket means wait.</p>`;
const page = (i: number) =>
  `<!doctype html><html><head><title>Page ${i}</title></head><body><nav><a href="/">home</a></nav><main><h1>Page ${i}</h1>${para(i).repeat(8)}` +
  [1, 2, 3].map((k) => `<a href="/p/${(i + k) % PAGES}">next ${k}</a>`).join(" ") +
  "</main></body></html>";

const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };
  if (path === "/robots.txt") return send(200, "text/plain", `User-agent: *\nAllow: /\nSitemap: http://${req.headers.host}/sitemap.xml\n`);
  if (path === "/sitemap.xml") {
    const urls = Array.from({ length: PAGES }, (_, i) => `<url><loc>http://${req.headers.host}/p/${i}</loc></url>`).join("");
    return send(200, "application/xml", `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  }
  if (path === "/") return send(200, "text/html", page(0));
  const m = /^\/p\/(\d+)$/.exec(path);
  if (m && Number(m[1]) < PAGES) return send(200, "text/html", page(Number(m[1])));
  send(404, "text/plain", "not found");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();
const seed = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

describe(`crawlSite, built-in walk (${PAGES} pages on localhost, no delay)`, () => {
  bench(
    "crawlSite native",
    async () => {
      // Per run: the brand's env is reset between cases, and a remembered
      // robots.txt or host slot would make every run after the first cheaper.
      process.env[envName("POLITE_DELAY_MS")] = "0";
      process.env[envName("FIRECRAWL")] = "off";
      resetRobotsCache();
      resetHostSchedule();
      const r = await crawlSite(seed, { maxPages: PAGES, maxDepth: 3 });
      if (r.pages.length !== PAGES) throw new Error(`expected ${PAGES} pages, got ${r.pages.length}: ${r.notes.join(" ")}`);
    },
    { iterations: 5, time: 0 },
  );
});
