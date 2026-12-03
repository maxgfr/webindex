#!/usr/bin/env node
// Validate the pinned Firecrawl versions (src/firecrawl-pins.ts) against the
// real thing, through the freshly built engine (scripts/engine.mjs — run
// `pnpm build` first).
//
//   node scripts/firecrawl-smoke.mjs --local    Firecrawl Local: the pinned firecrawl-local
//   node scripts/firecrawl-smoke.mjs --docker   the self-hosted stack: the pinned images
//
// --local starts Firecrawl Local the way the engine does (`firecrawl up` with
// the Local engine), checks /health reports the pinned version, scrapes
// https://example.com through it and hands it a zero-delay crawl of a small
// public site, then stops it. A Local of the pinned version already answering
// on :3002 is used as it is and left running: only what this script started is
// stopped. Needs firecrawl-local on PATH at the pinned version.
//
// --docker brings the self-hosted stack up (`firecrawl up` with the Docker
// engine: pull, up, wait for the healthchecks), checks the container runs the
// pinned image, scrapes https://example.com through it, then takes it down.
// Needs Docker, and :3002 free.
//
// Run by .github/workflows/firecrawl-update.yml before an update is merged.
// Network: example.com, books.toscrape.com, and ghcr.io for --docker. Exits
// nonzero with the reason on the first failure.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2];
if (process.argv.length !== 3 || (mode !== "--local" && mode !== "--docker")) {
  process.stderr.write("usage: node scripts/firecrawl-smoke.mjs --local|--docker\n");
  process.exit(2);
}

// The engine reads its configuration at call time, so this is in place before
// anything runs. A cache of its own: the smoke must neither be served a page
// from the developer's cache nor see their pid files as its own.
const cache = mkdtempSync(join(tmpdir(), "webindex-firecrawl-smoke-"));
Object.assign(process.env, {
  WEBINDEX_CACHE_DIR: cache,
  WEBINDEX_FIRECRAWL_ENGINE: mode === "--local" ? "local" : "docker",
  // Started here explicitly, and never updated from here: the binary under
  // test is the one CI installed at the pin.
  WEBINDEX_FIRECRAWL_AUTOSTART: "0",
  WEBINDEX_FIRECRAWL_AUTOUPDATE: "0",
});

const engine = await import(pathToFileURL(join(root, "scripts", "engine.mjs")).href);
const LOCAL_BASE = "http://127.0.0.1:3002";
const PIN = {
  local: engine.FIRECRAWL_LOCAL_VERSION,
  image: `ghcr.io/firecrawl/firecrawl:${engine.FIRECRAWL_IMAGE_TAG}@${engine.FIRECRAWL_IMAGE_DIGEST}`,
};

class SmokeError extends Error {}
const fail = (message) => {
  throw new SmokeError(message);
};
const step = (message) => process.stdout.write(`firecrawl-smoke: ${message}\n`);

async function health() {
  try {
    const res = await fetch(`${LOCAL_BASE}/health`, { signal: AbortSignal.timeout(2_000) });
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text), text };
    } catch {
      return { status: res.status, text };
    }
  } catch {
    return undefined;
  }
}

async function scrapeExample(base) {
  engine.resetFirecrawlProbeCache();
  const t = performance.now();
  const r = await engine.scrapeViaFirecrawl("https://example.com", { firecrawl: base });
  if (!r.data) fail(`scraping https://example.com through ${base} returned no page${r.why ? ` — ${r.why}` : ""}`);
  // The page's one heading is "Example Domain"; main-content extraction may
  // keep it in the Markdown or lift it into the title (Firecrawl Local 0.1.1
  // does the latter), so either counts — and the body sentence must be there.
  const { markdown, title = "" } = r.data;
  if (!`${title}\n${markdown}`.includes("Example Domain"))
    fail(`neither the title nor the Markdown of https://example.com says "Example Domain":\n${markdown.slice(0, 400)}`);
  if (!markdown.includes("documentation examples")) fail(`the Markdown of https://example.com lacks its body text:\n${markdown.slice(0, 400)}`);
  step(`scraped https://example.com through ${base}: "${title}", ${markdown.length} chars of Markdown in ${Math.round(performance.now() - t)} ms`);
}

async function smokeLocal() {
  const installed = engine.firecrawlLocalInstalled();
  if (!installed) fail(`firecrawl-local is not on PATH — cargo install firecrawl-local --version ${PIN.local} --locked`);
  if (installed.version !== PIN.local)
    fail(
      `${installed.path} is firecrawl-local ${installed.version ?? "(no version)"}, the pin is ${PIN.local} — cargo install firecrawl-local --version ${PIN.local} --locked`,
    );
  step(`firecrawl-local ${installed.version} at ${installed.path}`);

  let started = false;
  const before = await health();
  if (before) {
    // Something holds the port. A Local of the pinned version is exactly what
    // would be started: it is used, and left to whoever started it.
    if (before.json?.engine !== "firecrawl-local")
      fail(`:3002 is held by something other than Firecrawl Local (/health: ${before.text.slice(0, 120)}) — stop it first`);
    if (before.json.version !== PIN.local)
      fail(`a firecrawl-local ${before.json.version} already answers on :3002, not the pinned ${PIN.local} — stop it first (webindex firecrawl down)`);
    step(`reusing the firecrawl-local ${before.json.version} already answering on :3002 (left running)`);
  } else {
    const up = engine.stackControl("firecrawl", "up");
    if (up.code !== 0) fail(`firecrawl up failed:\n${up.message}`);
    started = true;
    step("started it with `firecrawl up` (Local engine)");
  }

  try {
    const h = await health();
    if (h?.json?.engine !== "firecrawl-local") fail(`/health does not say firecrawl-local: ${h?.text?.slice(0, 200) ?? "no answer"}`);
    if (h.json.version !== PIN.local) fail(`/health reports ${h.json.version}, the pin is ${PIN.local}`);
    step(`/health: ${h.text.trim()}`);
    const state = engine.firecrawlLocalUpdateState({ running: h.json.version });
    if (state.state !== "current" || state.restartPending)
      fail(`firecrawlLocalUpdateState says ${state.state}${state.restartPending ? ", restart pending" : ""}: ${state.summary}`);
    step(`state: ${state.summary}`);

    await scrapeExample(LOCAL_BASE);

    // The crawl hand-off: Local takes a walk only at zero per-host delay.
    engine.resetFirecrawlProbeCache();
    engine.resetRobotsCache();
    engine.resetHostSchedule();
    const seed = "https://books.toscrape.com/";
    const t = performance.now();
    const crawl = await engine.crawlSite(seed, { maxPages: 5, maxDepth: 2, delayMs: 0, firecrawl: LOCAL_BASE });
    const extractors = [...new Set(crawl.pages.map((p) => p.extractor))];
    if (crawl.pages.length < 3) fail(`crawling ${seed} returned ${crawl.pages.length} page(s), expected at least 3. Notes: ${crawl.notes.join(" | ")}`);
    if (extractors.length !== 1 || extractors[0] !== "firecrawl-local")
      fail(`crawling ${seed} was not handed to Firecrawl Local (extractors: ${extractors.join(", ")}). Notes: ${crawl.notes.join(" | ")}`);
    step(`crawled ${seed}: ${crawl.pages.length} pages by firecrawl-local in ${Math.round(performance.now() - t)} ms`);
  } finally {
    if (started) {
      const down = engine.stackControl("firecrawl", "down");
      step(down.code === 0 ? "stopped the firecrawl-local it started" : `could not stop it:\n${down.message}`);
    }
  }
}

function docker(args) {
  return spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
}

async function smokeDocker() {
  if (await health()) fail(":3002 already answers — the Docker stack cannot be brought up beside it; stop what holds it first");
  step(`bringing the self-hosted stack up (${PIN.image})`);
  const up = engine.stackControl("firecrawl", "up");
  let ok = false;
  try {
    if (up.code !== 0) fail(`firecrawl up failed:\n${up.message}`);
    step(up.message.split("\n")[0]);
    const image = docker(["inspect", "--format", "{{.Config.Image}}", "skills-firecrawl"]);
    if (image.status !== 0) fail(`docker inspect skills-firecrawl failed: ${image.stderr.trim()}`);
    if (image.stdout.trim() !== PIN.image) fail(`skills-firecrawl runs ${image.stdout.trim()}, the pin is ${PIN.image}`);
    step(`skills-firecrawl runs ${PIN.image}`);
    await scrapeExample("http://localhost:3002");
    ok = true;
  } finally {
    if (!ok) {
      const logs = docker(["logs", "--tail", "60", "skills-firecrawl"]);
      if (logs.stdout || logs.stderr) process.stderr.write(`── docker logs skills-firecrawl (last 60 lines) ──\n${logs.stdout}${logs.stderr}\n`);
    }
    const down = engine.stackControl("firecrawl", "down");
    step(down.code === 0 ? "took the stack down" : `could not take it down:\n${down.message}`);
  }
}

try {
  await (mode === "--local" ? smokeLocal() : smokeDocker());
  step(`OK (${mode.slice(2)})`);
  process.exitCode = 0;
} catch (e) {
  process.stderr.write(`firecrawl-smoke: FAILED (${mode.slice(2)}) — ${e instanceof SmokeError ? e.message : (e?.stack ?? e)}\n`);
  process.exitCode = 1;
} finally {
  rmSync(cache, { recursive: true, force: true });
}
