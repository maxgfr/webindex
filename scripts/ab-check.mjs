#!/usr/bin/env node
// The Firecrawl Local A/B: does a machine with Firecrawl Local read pages at
// least as well as one without it? Live, opt-in, on the network.
//
// Each URL is read twice by the BUILT engine (scripts/engine.mjs — run
// `pnpm build` first): with Firecrawl off, the baseline every machine has, and
// with the defaults, where Firecrawl Local — running, or installed and started
// on first need — rescues the pages the built-in reader could not read. Printed
// per URL: which extractor answered, characters, words (Markdown link syntax
// stripped, so a link's target is not counted as words), milliseconds, and the
// note.
//
//   pnpm ab                       the eight pages below
//   pnpm ab -- <url> [<url> …]    those pages instead
//   pnpm ab -- --json             the rows as JSON too
//
// Fails (exit 1) when, on a page the baseline read, the default read has fewer
// than 97 % of its words or more than 105 % of its characters — Firecrawl
// Local must never cost a page the built-in reader reads — or when, on a page
// the baseline read only thinly (a read the engine's readFellShort flags), the
// default has fewer words. A page both runs
// failed on, with Local reachable, is reported and does not fail the check:
// the network is flaky, and some sites refuse every reader. Skipped (exit 0)
// when `firecrawl-local` is not installed and no Firecrawl Local answers.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_URLS = [
  "https://en.wikipedia.org/wiki/Web_crawler",
  "https://github.com/firecrawl/firecrawl",
  "https://www.bbc.com/news",
  "https://docs.python.org/3/tutorial/classes.html",
  "https://react.dev/learn",
  "https://www.lemonde.fr/pixels/",
  "https://arxiv.org/abs/1706.03762",
  "https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control",
];
const MIN_WORDS = 0.97;
const MAX_CHARS = 1.05;

const args = process.argv.slice(2).filter((a) => a !== "--");
const asJson = args.includes("--json");
const urls = args.filter((a) => !a.startsWith("--"));
const URLS = urls.length ? urls : DEFAULT_URLS;

// No cache, no browser, nothing the developer's shell turned on but Firecrawl.
const scratch = mkdtempSync(join(tmpdir(), "webindex-ab-"));
process.env.WEBINDEX_CACHE_DIR = join(scratch, "cache");
process.env.WEBINDEX_BROWSER_FETCH = "off";

const engine = await import(join(root, "scripts", "engine.mjs"));
const { fetchAndExtract, firecrawlRole, firecrawlBase, firecrawlEngine, probeFirecrawl, readFellShort } = engine;

function installed(cmd) {
  try {
    return execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0;
  } catch {
    return false;
  }
}

async function localAnswers() {
  const base = firecrawlBase();
  if (!base || !(await probeFirecrawl(base))) return false;
  return (await firecrawlEngine(base)).kind === "firecrawl-local";
}

const hasBinary = installed("firecrawl-local");
if (!hasBinary && !(await localAnswers())) {
  console.log("ab-check: skipped — firecrawl-local is not installed and no Firecrawl Local answers.");
  rmSync(scratch, { recursive: true, force: true });
  process.exit(0);
}

/** Words of a read: Markdown links reduced to their label, images dropped. */
function words(text) {
  const plain = text.replace(/!\[[^\]]*\]\([^)\s]*(?:\s+"[^"]*")?\)/g, " ").replace(/\[([^\]]*)\]\([^)\s]*(?:\s+"[^"]*")?\)/g, "$1");
  return plain.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

async function read(url, opts) {
  const t0 = performance.now();
  let r;
  try {
    r = await fetchAndExtract(url, opts);
  } catch (e) {
    r = { text: "", status: 0, note: `threw: ${e instanceof Error ? e.message : String(e)}` };
  }
  const ms = Math.round(performance.now() - t0);
  const text = r.text ?? "";
  const ok = !!text.trim() && r.status >= 200 && r.status < 300;
  // A read the engine itself would try to better: thin, a wall, a JavaScript shell.
  const short = readFellShort({ status: r.status, text });
  return { ok, short: short ?? "", status: r.status, extractor: r.extractor ?? "native", chars: text.length, words: words(text), ms, note: r.note ?? "" };
}

const rows = [];
for (const url of URLS) {
  const baseline = await read(url, { firecrawl: "off" });
  const role = await firecrawlRole();
  const dflt = await read(url, {});
  const reachable = await localAnswers();
  let verdict = "ok";
  const fewerWords = dflt.words < baseline.words * MIN_WORDS;
  if (baseline.ok && !baseline.short) {
    // The baseline read the page: the default must read it as well, no longer.
    if (!dflt.ok) verdict = "FAIL: default read nothing";
    else if (fewerWords) verdict = `FAIL: words ${dflt.words} < ${MIN_WORDS} × ${baseline.words}`;
    else if (dflt.chars > baseline.chars * MAX_CHARS) verdict = `FAIL: chars ${dflt.chars} > ${MAX_CHARS} × ${baseline.chars}`;
  } else if (dflt.ok && fewerWords) verdict = `FAIL: words ${dflt.words} < ${MIN_WORDS} × ${baseline.words}`;
  else if (dflt.ok && dflt.extractor === "firecrawl") verdict = "rescued";
  else if (dflt.ok) verdict = "kept the built-in read";
  else if (reachable) verdict = "both failed (Local reachable) — reported";
  else verdict = "both failed";
  rows.push({ url, role, baseline, default: dflt, verdict });
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const cell = (r) => (r.ok ? `${r.extractor} · ${r.chars} ch · ${r.words} w · ${r.ms} ms` : `HTTP ${r.status} · ${r.chars} ch · ${r.ms} ms`);
console.log(
  `ab-check: ${URLS.length} page(s); firecrawl-local ${hasBinary ? "installed" : "not installed"}, Firecrawl Local ${(await localAnswers()) ? "answering" : "not answering"} at the end.\n`,
);
console.log("| URL | baseline (Firecrawl off) | default (Local as rescue) | verdict | default note |");
console.log("|---|---|---|---|---|");
for (const r of rows) {
  console.log(
    `| ${r.url.replace(/^https?:\/\//, "")} | ${cell(r.baseline)} | ${cell(r.default)} | ${r.verdict} | ${cut(r.default.note.replace(/\|/g, "\\|"), 120)} |`,
  );
}
if (asJson) console.log(`\n${JSON.stringify(rows, null, 2)}`);

rmSync(scratch, { recursive: true, force: true });
const failed = rows.filter((r) => r.verdict.startsWith("FAIL"));
if (failed.length) {
  console.error(`\nab-check: ${failed.length} page(s) read worse with Firecrawl Local available.`);
  process.exit(1);
}
console.log("\nab-check: no page read worse with Firecrawl Local available.");
