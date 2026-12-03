#!/usr/bin/env node
// Keep src/firecrawl-pins.ts in step with Firecrawl.
//
//   node scripts/firecrawl-update.mjs --check [--only local|docker|all]
//   node scripts/firecrawl-update.mjs --write [--only local|docker|all] [--github-output]
//
// Resolves the latest releases of the two Firecrawl products this engine pins:
//   - the self-hosted image: the highest stable `X.Y.Z` tag of
//     ghcr.io/firecrawl/firecrawl and the digest it resolves to, plus the digests
//     `latest` resolves to for its two sidecars (playwright-service and
//     nuq-postgres, which upstream tags `latest` only);
//   - Firecrawl Local: crates.io's `max_stable_version` of `firecrawl-local`.
// Prints `{ current, latest, changed, parts, title, body }` as JSON. `--write`
// rewrites the pins file when something changed; `--github-output` also appends
// `changed`, `parts`, `local`, `docker`, `title` and `body` to $GITHUB_OUTPUT.
//
// Run daily by .github/workflows/firecrawl-update.yml, which opens a PR, gates
// it and smoke-tests it against the real thing (scripts/firecrawl-smoke.mjs)
// before merging. So it fails loudly on anything unexpected — an HTTP error, a
// field missing, a digest that is not one — and never writes a half-resolved
// pin: every value is resolved and validated before the file is touched.
//
// Plain Node >= 22, no dependency, anonymous: ghcr hands out pull tokens for
// public images, and crates.io only asks for an identifying User-Agent.

import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PINS_FILE = join(root, "src", "firecrawl-pins.ts");

const USER_AGENT = "webindex-ci (+https://github.com/maxgfr/webindex)";
const TIMEOUT_MS = 30_000;
// A registry that keeps answering "next" is a bug, not a long list: ~1,500 tags today, 1,000 a page.
const MAX_PAGES = 50;

/** Each pin: the constant it is in src/firecrawl-pins.ts, and the shape its value must have. */
export const PINS = {
  imageTag: { name: "FIRECRAWL_IMAGE_TAG", shape: /^\d+\.\d+\.\d+$/ },
  imageDigest: { name: "FIRECRAWL_IMAGE_DIGEST", shape: /^sha256:[0-9a-f]{64}$/ },
  playwrightDigest: { name: "FIRECRAWL_PLAYWRIGHT_DIGEST", shape: /^sha256:[0-9a-f]{64}$/ },
  postgresDigest: { name: "FIRECRAWL_POSTGRES_DIGEST", shape: /^sha256:[0-9a-f]{64}$/ },
  local: { name: "FIRECRAWL_LOCAL_VERSION", shape: /^\d+\.\d+\.\d+$/ },
};
const DOCKER_KEYS = ["imageTag", "imageDigest", "playwrightDigest", "postgresDigest"];

function checkShape(key, value) {
  const pin = PINS[key];
  if (typeof value !== "string" || !pin.shape.test(value)) throw new Error(`${pin.name}: ${JSON.stringify(value)} does not match ${pin.shape}`);
}

const lineOf = (name) => new RegExp(`^export const ${name} = "([^"\\n]*)";$`, "m");

/** PURE. The pins in the text of src/firecrawl-pins.ts, each one validated. */
export function readPins(text) {
  const pins = {};
  for (const [key, { name }] of Object.entries(PINS)) {
    const m = lineOf(name).exec(text);
    if (!m) throw new Error(`${name} is not in the pins file as \`export const ${name} = "…";\``);
    checkShape(key, m[1]);
    pins[key] = m[1];
  }
  return pins;
}

/** PURE. The pins file with `pins` written in, every other byte kept. Throws rather than return a file that does not read back as `pins`. */
export function renderPins(text, pins) {
  let out = text;
  for (const [key, { name }] of Object.entries(PINS)) {
    checkShape(key, pins[key]);
    if (!lineOf(name).test(out)) throw new Error(`${name} is not in the pins file`);
    out = out.replace(lineOf(name), () => `export const ${name} = "${pins[key]}";`);
  }
  const back = readPins(out);
  for (const key of Object.keys(PINS)) if (back[key] !== pins[key]) throw new Error(`${PINS[key].name} did not read back as written`);
  return out;
}

/** PURE. Numeric `x.y.z` order. */
export function compareSemver(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** PURE. The highest stable `X.Y.Z` tag — no `-staging`, no `-production`, no `v`, no `latest` — or undefined. */
export function highestStable(tags) {
  const stable = tags.filter((t) => typeof t === "string" && /^\d+\.\d+\.\d+$/.test(t));
  return stable.sort(compareSemver).at(-1);
}

/** PURE. The `rel="next"` target of a Link header, absolute, or undefined. */
export function nextLink(link, base) {
  const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(link ?? "");
  return m ? new URL(m[1], base).href : undefined;
}

// ── The registries ──────────────────────────────────────────────────────────

async function request(url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`${what}: ${url} — ${e.cause?.message ?? e.message}`);
  }
  if (!res.ok) throw new Error(`${what}: ${url} answered HTTP ${res.status}`);
  return res;
}

async function json(res, what) {
  try {
    return await res.json();
  } catch {
    throw new Error(`${what}: ${res.url} did not answer JSON`);
  }
}

async function ghcrToken(repo) {
  const what = `ghcr token for ${repo}`;
  const body = await json(await request(`https://ghcr.io/token?scope=repository:${repo}:pull`, {}, what), what);
  if (typeof body?.token !== "string" || !body.token) throw new Error(`${what}: no token in the answer`);
  return body.token;
}

async function ghcrTags(repo, token) {
  const what = `tags of ghcr.io/${repo}`;
  const tags = [];
  let url = `https://ghcr.io/v2/${repo}/tags/list?n=1000`;
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) throw new Error(`${what}: still paginating after ${MAX_PAGES} pages`);
    const res = await request(url, { headers: { authorization: `Bearer ${token}` } }, what);
    const body = await json(res, what);
    if (!Array.isArray(body?.tags)) throw new Error(`${what}: no "tags" array in ${url}`);
    tags.push(...body.tags);
    url = nextLink(res.headers.get("link"), "https://ghcr.io");
  }
  return tags;
}

// A multi-arch image answers with an index (OCI) or a manifest list (Docker);
// a single-arch one with a manifest. All four are accepted, so the digest is
// the one `docker pull <ref>` resolves — the index's, for a multi-arch image.
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

async function ghcrDigest(repo, ref, token) {
  const what = `digest of ghcr.io/${repo}:${ref}`;
  const res = await request(
    `https://ghcr.io/v2/${repo}/manifests/${ref}`,
    { method: "HEAD", headers: { authorization: `Bearer ${token}`, accept: MANIFEST_ACCEPT } },
    what,
  );
  const digest = res.headers.get("docker-content-digest");
  if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${what}: Docker-Content-Digest is ${JSON.stringify(digest)}`);
  return digest;
}

async function crateVersion() {
  const what = "crates.io firecrawl-local";
  const res = await request("https://crates.io/api/v1/crates/firecrawl-local", { headers: { "user-agent": USER_AGENT, accept: "application/json" } }, what);
  const version = (await json(res, what))?.crate?.max_stable_version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${what}: crate.max_stable_version is ${JSON.stringify(version)}`);
  return version;
}

async function latestDocker(current) {
  const fc = "firecrawl/firecrawl";
  const token = await ghcrToken(fc);
  let imageTag = highestStable(await ghcrTags(fc, token));
  if (!imageTag) throw new Error(`tags of ghcr.io/${fc}: no stable X.Y.Z tag`);
  // Never backwards: a highest tag below the pin is a tag removed upstream, not a release.
  if (compareSemver(imageTag, current.imageTag) < 0) {
    process.stderr.write(`firecrawl-update: the highest stable tag ${imageTag} is below the pinned ${current.imageTag} — keeping the pin\n`);
    imageTag = current.imageTag;
  }
  const [imageDigest, playwrightDigest, postgresDigest] = await Promise.all([
    ghcrDigest(fc, imageTag, token),
    ghcrToken("firecrawl/playwright-service").then((t) => ghcrDigest("firecrawl/playwright-service", "latest", t)),
    ghcrToken("firecrawl/nuq-postgres").then((t) => ghcrDigest("firecrawl/nuq-postgres", "latest", t)),
  ]);
  return { imageTag, imageDigest, playwrightDigest, postgresDigest };
}

async function latestLocal(current) {
  const version = await crateVersion();
  if (compareSemver(version, current.local) < 0) {
    process.stderr.write(`firecrawl-update: crates.io's ${version} is below the pinned ${current.local} — keeping the pin\n`);
    return current.local;
  }
  return version;
}

// ── What changed, said for a PR ─────────────────────────────────────────────

const short = (digest) => `${digest.slice(0, 19)}…`;

/** PURE. The parts that changed, a conventional PR title, and a body listing old → new. */
export function describe(current, latest) {
  const local = current.local !== latest.local;
  const docker = DOCKER_KEYS.some((k) => current[k] !== latest[k]);
  const parts = [...(local ? ["local"] : []), ...(docker ? ["docker"] : [])];
  const bits = [];
  if (local) bits.push(`update Firecrawl Local to ${latest.local}`);
  if (docker) bits.push(current.imageTag !== latest.imageTag ? `update Firecrawl image to ${latest.imageTag}` : "refresh the Firecrawl image digests");
  const title = parts.length ? `fix(firecrawl): ${bits.join(" / ")}` : "";
  const rows = [];
  if (local) {
    const crate = (v) => `[${v}](https://crates.io/crates/firecrawl-local/${v})`;
    rows.push(`| Firecrawl Local (\`firecrawl-local\` crate) | ${crate(current.local)} | ${crate(latest.local)} |`);
  }
  const image = "https://github.com/firecrawl/firecrawl/pkgs/container";
  if (current.imageTag !== latest.imageTag) rows.push(`| [Firecrawl image](${image}/firecrawl) tag | \`${current.imageTag}\` | \`${latest.imageTag}\` |`);
  if (current.imageDigest !== latest.imageDigest)
    rows.push(`| Firecrawl image digest | \`${short(current.imageDigest)}\` | \`${short(latest.imageDigest)}\` |`);
  if (current.playwrightDigest !== latest.playwrightDigest)
    rows.push(
      `| [playwright-service](${image}/playwright-service) \`latest\` | \`${short(current.playwrightDigest)}\` | \`${short(latest.playwrightDigest)}\` |`,
    );
  if (current.postgresDigest !== latest.postgresDigest)
    rows.push(`| [nuq-postgres](${image}/nuq-postgres) \`latest\` | \`${short(current.postgresDigest)}\` | \`${short(latest.postgresDigest)}\` |`);
  const body = parts.length
    ? [
        "Updates the Firecrawl versions this engine is validated against (`src/firecrawl-pins.ts`), resolved by `scripts/firecrawl-update.mjs`.",
        "",
        "| Pin | Old | New |",
        "|---|---|---|",
        ...rows,
        "",
        "The workflow that opened this PR runs the full gate on it, then smoke-tests the new pins against the real thing " +
          "(`scripts/firecrawl-smoke.mjs`), and merges it only when both pass; a release follows. " +
          "On a failure it stays open for a human, and the next run updates this same branch.",
      ].join("\n")
    : "";
  return { changed: parts.length > 0, parts, title, body };
}

// ── The command ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { mode: undefined, only: "all", githubOutput: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check" || a === "--write") opts.mode = a.slice(2);
    else if (a === "--github-output") opts.githubOutput = true;
    else if (a === "--only") opts.only = argv[++i];
    else if (a.startsWith("--only=")) opts.only = a.slice("--only=".length);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!opts.mode) throw new Error("say --check or --write");
  if (!["all", "local", "docker"].includes(opts.only)) throw new Error(`--only ${opts.only}: expected all, local or docker`);
  return opts;
}

function writeGithubOutput(result) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) throw new Error("--github-output: GITHUB_OUTPUT is not set");
  const delimiter = `EOF_${Math.random().toString(36).slice(2)}`;
  const lines = [
    `changed=${result.changed}`,
    `parts=${result.parts.join(",")}`,
    `local=${result.parts.includes("local")}`,
    `docker=${result.parts.includes("docker")}`,
    `local_version=${result.latest.local}`,
    `title=${result.title}`,
    `body<<${delimiter}`,
    result.body,
    delimiter,
  ];
  appendFileSync(path, `${lines.join("\n")}\n`);
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(
      `firecrawl-update: ${e.message}\nusage: node scripts/firecrawl-update.mjs --check|--write [--only local|docker|all] [--github-output]\n`,
    );
    return 2;
  }
  const text = readFileSync(PINS_FILE, "utf8");
  const current = readPins(text);
  // Everything resolved first; the file is touched only once every value is in hand.
  const [docker, local] = await Promise.all([
    opts.only === "local" ? undefined : latestDocker(current),
    opts.only === "docker" ? undefined : latestLocal(current),
  ]);
  const latest = { ...current, ...(docker ?? {}), ...(local ? { local } : {}) };
  for (const [key, value] of Object.entries(latest)) checkShape(key, value);
  const result = { current, latest, ...describe(current, latest) };
  if (opts.mode === "write" && result.changed) writeFileSync(PINS_FILE, renderPins(text, latest));
  if (opts.githubOutput) writeGithubOutput(result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`firecrawl-update: ${e.message}\n`);
      process.exit(1);
    },
  );
}
