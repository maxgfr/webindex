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
// pinned image, scrapes https://example.com through it — asking again for up
// to two minutes while the answer is the stack still starting (nothing, a 5xx,
// a 408/429), and failing at once on any other refusal, whose body is shown —
// then takes it down and removes the volumes it created, whatever happened —
// through the engine, falling back to plain docker compose. Needs Docker, :3002
// free, and no `skills-*` container: the stack has fixed names, and the smoke
// would otherwise take over, then remove, one somebody else is using.
//
// FIRECRAWL_SMOKE_PORT (test-only, --docker only) publishes the stack's
// Firecrawl on that host port instead, and SearXNG on none, through an
// override compose file added to every docker compose call — for a machine
// whose :3002 is taken by a Firecrawl Local in use. CI leaves it unset.
//
// Run by .github/workflows/firecrawl-update.yml before an update is merged.
// Network: example.com, books.toscrape.com, and ghcr.io for --docker. Exits
// nonzero with the reason on the first failure.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const portVar = process.env.FIRECRAWL_SMOKE_PORT?.trim();
if (portVar && (mode !== "--docker" || !/^\d+$/.test(portVar) || Number(portVar) < 1 || Number(portVar) > 65535)) {
  process.stderr.write(`firecrawl-smoke: FIRECRAWL_SMOKE_PORT=${portVar} — expected a port number, and --docker\n`);
  rmSync(cache, { recursive: true, force: true });
  process.exit(2);
}
const DOCKER_PORT = portVar ? Number(portVar) : 3002;
const PIN = {
  local: engine.FIRECRAWL_LOCAL_VERSION,
  image: `ghcr.io/firecrawl/firecrawl:${engine.FIRECRAWL_IMAGE_TAG}@${engine.FIRECRAWL_IMAGE_DIGEST}`,
};

class SmokeError extends Error {}
const fail = (message) => {
  throw new SmokeError(message);
};
const step = (message) => process.stdout.write(`firecrawl-smoke: ${message}\n`);

async function health(base = LOCAL_BASE) {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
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

// The answers a stack that is still starting gives: nothing, a 5xx, a 408 or
// a 429 — no HTTP status at all is nothing answering yet. Anything else is the
// instance refusing this request, and asking again changes nothing.
const transient = (status) => !status || status >= 500 || status === 408 || status === 429;

/**
 * Scrape https://example.com through `base` and check the page. With `waitMs`,
 * a failure that may be the stack still starting is retried until that long
 * has passed; any other is final at once, with the reason Firecrawl gave.
 */
async function scrapeExample(base, waitMs = 0) {
  const until = Date.now() + waitMs;
  const t = performance.now();
  let r;
  for (let attempt = 1; ; attempt++) {
    engine.resetFirecrawlProbeCache();
    r = await engine.scrapeViaFirecrawl("https://example.com", { firecrawl: base });
    if (r.data) break;
    const why = `scraping https://example.com through ${base} returned no page${r.why ? ` — ${r.why}` : ""}`;
    if (!transient(r.status)) fail(why);
    if (Date.now() >= until) fail(attempt > 1 ? `${why} (still, after ${attempt} attempts over ${Math.round((performance.now() - t) / 1000)} s)` : why);
    step(`not ready yet (${r.why ?? "no page"}) — asking again`);
    await new Promise((done) => setTimeout(done, 3_000));
  }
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

function docker(args, timeout = 60_000) {
  return spawnSync("docker", args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
}

// How long a stack whose healthchecks passed may take to scrape its first page.
const READY_WAIT_MS = 120_000;
const PROFILES = ["--profile", "search", "--profile", "extract"];
const composeFile = join(cache, "compose", "docker-compose.yml");
// The test-only port override (FIRECRAWL_SMOKE_PORT): a compose file laid over
// the engine's. `!override` replaces the list rather than appending to it.
let portOverride;
if (DOCKER_PORT !== 3002) {
  portOverride = join(cache, "smoke-ports.yml");
  writeFileSync(portOverride, `services:\n  firecrawl:\n    ports: !override\n      - "127.0.0.1:${DOCKER_PORT}:3002"\n  searxng:\n    ports: !reset []\n`);
}

/**
 * The engine's own runner, with the port override added to every `docker
 * compose` call it makes when there is one.
 */
function stackRun(cmd, args, opts) {
  let argv = args;
  if (portOverride && cmd === "docker" && args[0] === "compose") {
    argv = [...args];
    argv.splice(argv.indexOf("-f") + 2, 0, "-f", portOverride);
  }
  const res = spawnSync(cmd, argv, {
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: opts.capture ? "pipe" : "inherit",
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error.message) : ""),
    missing: res.error?.code === "ENOENT",
    ...(res.error?.code === "ETIMEDOUT" ? { timedOut: true } : {}),
  };
}

// The shared stack's named volumes. Not `down -v`, which removes every volume
// the compose file declares — on a developer's machine, the Qdrant index and
// the Ollama models of a stack the smoke never started.
function stackVolumes() {
  const r = docker(["volume", "ls", "-q", "--filter", "name=^skills_"]);
  return r.status === 0 ? r.stdout.trim().split("\n").filter(Boolean) : [];
}

/**
 * Take the stack down and remove the volumes it created — through the engine,
 * which is what is under test: an engine that cannot take down what it brought
 * up is a failure, and reported as one. Plain `docker compose down` then still
 * clears it. Returns why the engine failed, or undefined.
 */
function teardown(volumesBefore) {
  const down = engine.stackControl("firecrawl", "down", { run: stackRun });
  let failure;
  if (down.code === 0) step("took the stack down");
  else {
    failure = `the engine could not take the stack down: ${down.message.split("\n")[0]}`;
    step(`the engine could not take the stack down:\n${down.message}`);
    const plain = docker(["compose", "-f", composeFile, ...(portOverride ? ["-f", portOverride] : []), ...PROFILES, "down"], 300_000);
    step(
      plain.status === 0
        ? "took it down with plain docker compose instead"
        : `plain docker compose down failed too — remove the skills-* containers by hand:\n${(plain.stderr || plain.error?.message || "").trim()}`,
    );
  }
  const created = stackVolumes().filter((v) => !volumesBefore.includes(v));
  if (created.length) {
    const rm = docker(["volume", "rm", ...created]);
    step(rm.status === 0 ? `removed the volumes it created (${created.join(", ")})` : `could not remove ${created.join(", ")}: ${rm.stderr.trim()}`);
  }
  return failure;
}

async function smokeDocker() {
  if (await health(`http://127.0.0.1:${DOCKER_PORT}`))
    fail(`:${DOCKER_PORT} already answers — the Docker stack cannot be brought up beside it; stop what holds it first, or set FIRECRAWL_SMOKE_PORT`);
  const ps = docker(["ps", "-a", "--filter", "name=^skills-", "--format", "{{.Names}}"]);
  if (ps.status !== 0) fail(`docker ps failed: ${(ps.stderr || ps.error?.message || "").trim()}`);
  const present = ps.stdout.trim().split("\n").filter(Boolean);
  if (present.length)
    fail(
      `containers of the shared stack already exist (${present.join(", ")}) — the smoke would take them over and then remove them; take that stack down first`,
    );

  const volumesBefore = stackVolumes();
  step(`bringing the self-hosted stack up (${PIN.image})${portOverride ? ` on :${DOCKER_PORT}` : ""}`);
  let ok = false;
  try {
    const up = engine.stackControl("firecrawl", "up", { run: stackRun });
    if (up.code !== 0) fail(`firecrawl up failed:\n${up.message}`);
    step(up.message.split("\n")[0]);
    const image = docker(["inspect", "--format", "{{.Config.Image}}", "skills-firecrawl"]);
    if (image.status !== 0) fail(`docker inspect skills-firecrawl failed: ${image.stderr.trim()}`);
    if (image.stdout.trim() !== PIN.image) fail(`skills-firecrawl runs ${image.stdout.trim()}, the pin is ${PIN.image}`);
    step(`skills-firecrawl runs ${PIN.image}`);
    await scrapeExample(`http://localhost:${DOCKER_PORT}`, READY_WAIT_MS);
    ok = true;
  } finally {
    if (!ok) {
      const logs = docker(["logs", "--tail", "60", "skills-firecrawl"]);
      if (logs.stdout || logs.stderr) process.stderr.write(`── docker logs skills-firecrawl (last 60 lines) ──\n${logs.stdout}${logs.stderr}\n`);
    }
    // Always, whatever happened above. A failure of its own after a green
    // scrape fails the smoke; after a red one, the first failure is the one
    // reported (a throw from `finally` would replace it).
    const downFailed = teardown(volumesBefore);
    if (ok && downFailed) fail(downFailed);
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
  // Best-effort: a container may have left files in a mount that are not this
  // user's to remove, and that must neither hide the result above nor change it.
  try {
    rmSync(cache, { recursive: true, force: true });
  } catch (e) {
    process.stderr.write(`firecrawl-smoke: could not remove ${cache} (${e?.code ?? e?.message ?? e}) — left behind\n`);
  }
}
