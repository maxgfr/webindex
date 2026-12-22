import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { brand, env, envFlag, envInt, envName } from "./brand.js";
import { cacheDir } from "./cache.js";
import { cacheMode } from "./cache-mode.js";
import { engineFromHealth, looksLikeFirecrawl } from "./firecrawl.js";
import {
  FIRECRAWL_IMAGE_DIGEST,
  FIRECRAWL_IMAGE_TAG,
  FIRECRAWL_LOCAL_VERSION,
  FIRECRAWL_PLAYWRIGHT_DIGEST,
  FIRECRAWL_POSTGRES_DIGEST,
} from "./firecrawl-pins.js";

// The optional local Docker stack, embedded so `webindex semantic up|down|status`
// and `webindex firecrawl up|down|status` work from ANY install location (npx
// skills add, npm, a curled bundle) — not just a dev checkout where
// docker-compose.yml sits beside the source.
//
// The constants below are the ONLY copy. There is no docker-compose.yml,
// docker/searxng/settings.yml or docker/firecrawl/firecrawl.env in the repo to
// drift from — an earlier version of this comment named a tests/compose.test.ts
// that guarded exactly that, and neither the sibling files nor the test exist
// any more. Edit the strings here; `ensureComposeMaterialized()` writes them out
// under <PREFIX>_CACHE_DIR on demand, and tests/stack.test.ts covers that path.
//
// Except the three Firecrawl images: their tags and digests come from
// src/firecrawl-pins.ts, which CI rewrites when Firecrawl ships (see
// scripts/firecrawl-update.mjs). Interpolated once, at module load, so the
// rendered file is the same bytes it was when they were written inline.

export const COMPOSE_YAML = `# Optional, fully-local, no-API-key stack for a semantic mode, web
# search and content extraction. Start it with \`{{CLI}} semantic up\` (or
# \`docker compose --profile all up -d\`). The published bundle stays
# dependency-free — it only speaks HTTP to these containers on localhost;
# nothing here is required for Tier-1 retrieval.
#
# Profiles let you start subsets:
#   --profile semantic  → qdrant + ollama (vector search)
#   --profile search    → searxng (web discovery)
#   --profile all       → everything above
#   --profile extract   → firecrawl (content cleaning; \`{{CLI}} firecrawl up\`)
# ── One stack, however many tools use it ─────────────────────────────────────
# Any tool needing SearXNG or Firecrawl binds the SAME host ports. Run two from
# separate compose projects and only one can ever be up: the second fails with
# "port is already allocated", after leaving its sidecars running.
#
# So this file uses one fixed project name, one set of container names and one
# set of volumes. A second tool bringing the stack up is a no-op against the
# containers already running, and the whole thing costs one machine's worth of
# RAM rather than one per tool.
#
# WARNING: any tool shipping its own copy of these service blocks must keep them
# byte-identical. Docker compares the RESOLVED config, so a divergence makes an
# up from one recreate the other's running containers.

name: skills

services:
  # Vector database — Apache-2.0, self-hosted, no key.
  qdrant:
    image: qdrant/qdrant:v1.18.2
    container_name: skills-qdrant
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant:/qdrant/storage
    restart: unless-stopped
    profiles: ["semantic", "all"]
    healthcheck:
      # The image ships no curl/wget — probe the REST port over bash's /dev/tcp.
      test: ["CMD-SHELL", "bash -c ':> /dev/tcp/127.0.0.1/6333' || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s

  # Local embedding server — no key, no data leaves the machine. Pull the model
  # once: \`docker compose exec ollama ollama pull nomic-embed-text\`
  # (\`{{CLI}} semantic up\` does this for you).
  ollama:
    image: ollama/ollama:0.30.7
    container_name: skills-ollama
    ports:
      - "127.0.0.1:11434:11434"
    volumes:
      - ollama:/root/.ollama
    restart: unless-stopped
    profiles: ["semantic", "all"]
    healthcheck:
      test: ["CMD", "ollama", "list"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s

  # Self-hosted metasearch for keyless web discovery. JSON output is enabled in
  # docker/searxng/settings.yml so the engine can be queried programmatically.
  # Also backs Firecrawl's keyless /search through SEARXNG_ENDPOINT.
  searxng:
    image: searxng/searxng:2026.6.11-a1490676e
    container_name: skills-searxng
    ports:
      - "127.0.0.1:8888:8080"
    environment:
      - SEARXNG_BASE_URL=http://localhost:8888/
      # The image's entrypoint runs as root and, by default, chowns its config
      # mount to its own user (uid 977) — on Linux that is the host directory,
      # which then belongs to someone else, cannot even be read back, and the
      # stack refuses to be driven from it. Told not to, it only warns.
      - FORCE_OWNERSHIP=false
    volumes:
      # Read-only: the settings are this binary's, verified before every docker
      # call, and nothing in the container may change them — not the chown
      # above, nor the settings.yml.new it drops beside a file older than its
      # own template.
      - ./docker/searxng:/etc/searxng:ro
    restart: unless-stopped
    profiles: ["search", "all"]
    healthcheck:
      # busybox wget is in the image; /healthz answers on the container port.
      test: ["CMD-SHELL", "wget -qO- http://localhost:8080/healthz || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s

  # Self-hosted Firecrawl — keyless content cleaning. Fetches a page with a real
  # browser and returns main-content markdown, which beats the built-in regex
  # HTML stripper on nav/cookie chrome and is the only way JS-rendered pages
  # yield any text at all. Keyless because USE_DB_AUTHENTICATION=false; see
  # docker/firecrawl/firecrawl.env for the tunables.
  #
  # Deliberately NOT in the "all" profile: it is ~3 GB of images and 5
  # containers, and \`{{CLI}} semantic up\` must stay cheap.
  #
  #   docker compose --profile search --profile extract up -d --wait
  firecrawl:
    image: ghcr.io/firecrawl/firecrawl:${FIRECRAWL_IMAGE_TAG}@${FIRECRAWL_IMAGE_DIGEST}
    container_name: skills-firecrawl
    ports:
      - "127.0.0.1:3002:3002"
    env_file:
      - ./docker/firecrawl/firecrawl.env
    environment:
      # Wiring lives here; tunables live in the env file above.
      - HOST=0.0.0.0
      - PORT=3002
      - ENV=local
      - REDIS_URL=redis://firecrawl-redis:6379
      - REDIS_RATE_LIMIT_URL=redis://firecrawl-redis:6379
      - PLAYWRIGHT_MICROSERVICE_URL=http://firecrawl-playwright:3000/scrape
      - POSTGRES_HOST=firecrawl-postgres
      - NUQ_RABBITMQ_URL=amqp://firecrawl-rabbitmq:5672
      # Keeps /search keyless by delegating to the searxng service above.
      # Unreachable when the \`search\` profile is down — Firecrawl then falls
      # back to DuckDuckGo on its own.
      - SEARXNG_ENDPOINT=http://searxng:8080
    command: node dist/src/harness.js --start-docker
    depends_on:
      firecrawl-redis:
        condition: service_started
      firecrawl-playwright:
        condition: service_started
      firecrawl-postgres:
        condition: service_started
      firecrawl-rabbitmq:
        condition: service_healthy
    restart: unless-stopped
    profiles: ["extract"]
    # The image ships no curl/wget, but it is a Node image — probe with node.
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3002/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      retries: 10
      start_period: 60s
    # Trimmed for a 16 GB laptop; upstream asks for 4 CPU / 8 GB. Measured at
    # 2.3 GB steady under 5 concurrent scrapes, so 3 GB was too tight a cap —
    # MAX_RAM=0.8 in the env file makes Firecrawl self-throttle at ~3.2 GB
    # (through 2.10; 2.11 no longer reads it, and this cap is what bounds it).
    cpus: 2.0
    mem_limit: 4g
    memswap_limit: 4g

  # Headless-browser sidecar — this is what makes JS-rendered pages extractable.
  firecrawl-playwright:
    image: ghcr.io/firecrawl/playwright-service:latest@${FIRECRAWL_PLAYWRIGHT_DIGEST}
    container_name: skills-firecrawl-playwright
    environment:
      - PORT=3000
      - BLOCK_MEDIA=true
      - MAX_CONCURRENT_PAGES=4
    restart: unless-stopped
    profiles: ["extract"]
    cpus: 1.5
    mem_limit: 2g
    memswap_limit: 2g
    tmpfs:
      - /tmp/.cache:noexec,nosuid,size=512m

  firecrawl-redis:
    image: redis:alpine
    container_name: skills-firecrawl-redis
    command: redis-server --bind 0.0.0.0
    restart: unless-stopped
    profiles: ["extract"]

  firecrawl-rabbitmq:
    image: rabbitmq:3-management
    container_name: skills-firecrawl-rabbitmq
    restart: unless-stopped
    profiles: ["extract"]
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "check_running"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 20s

  firecrawl-postgres:
    image: ghcr.io/firecrawl/nuq-postgres:latest@${FIRECRAWL_POSTGRES_DIGEST}
    container_name: skills-firecrawl-postgres
    environment:
      - POSTGRES_USER=postgres
      - POSTGRES_PASSWORD=postgres
      - POSTGRES_DB=postgres
    volumes:
      - firecrawl_pg:/var/lib/postgresql/data
    restart: unless-stopped
    profiles: ["extract"]

volumes:
  qdrant:
  ollama:
  firecrawl_pg:
`;

export const SEARXNG_SETTINGS_YAML = `# Minimal SearXNG config for keyless, self-hosted web discovery. The important
# bit is enabling the JSON output format so the CLI can query it
# programmatically (\`/search?format=json\`) — most PUBLIC instances disable it,
# which is why a local one ships here.
#
# The service names and ports below are deliberately stable, so several tools on
# one machine share a single container rather than each starting their own.
use_default_settings: true

server:
  # Override with a real random secret if you expose this beyond localhost.
  secret_key: "searxng-local-dev-change-me"
  # The limiter/bot-detection middleware answers 403 to format=json requests.
  limiter: false
  image_proxy: false

search:
  safe_search: 0
  autocomplete: ""
  formats:
    - html
    - json
`;

// Firecrawl's tunables. The compose file references it with `env_file:
// ./docker/firecrawl/firecrawl.env`, a path relative to the compose file — so
// this has to be materialized beside the materialized compose or `firecrawl up`
// fails before Docker is even reached.
export const FIRECRAWL_ENV = `# Tunables for the self-hosted Firecrawl stack (docker compose --profile extract).
# Wiring (hostnames, ports, SEARXNG_ENDPOINT) lives in docker-compose.yml and
# overrides anything set here.

# THIS is what makes the API keyless through 2.10. Turning it on would require a
# Supabase project; there is no reason to for a localhost stack. 2.11 dropped
# the setting: its open-source build has no authentication to turn on.
USE_DB_AUTHENTICATION=false

# Firecrawl's Rust PDF extractor, which is OFF by default upstream. Without it
# Firecrawl falls back to pdf-parse (JS) for PDFs. Still keyless: this is the
# local Rust path, not the MinerU / Fire PDF routes, which need API credentials.
# Reached as a rung of the PDF ladder when the built-in reader finds no text.
PDF_RUST_EXTRACT_ENABLE=true

# Postgres credentials for the bundled nuq-postgres container. It is not
# published on a host port, so these never leave the compose network.
POSTGRES_USER=postgres
POSTGRES_PASSWORD=postgres
POSTGRES_DB=postgres
POSTGRES_PORT=5432

# Admin queue dashboard at http://localhost:3002/admin/CHANGEME/queues
BULL_AUTH_KEY=CHANGEME

# Concurrency, trimmed for a laptop. Upstream defaults are 8/5/5/10 and assume
# a 4-CPU / 8-GB box; these keep the stack near ~4 GB total. Read through 2.10
# only, like MAX_CPU / MAX_RAM below: 2.11 runs NUQ_WORKER_COUNT scrape workers
# (5 by default) and is bounded by the container's cpus / mem_limit.
NUM_WORKERS_PER_QUEUE=2
MAX_CONCURRENT_JOBS=3
BROWSER_POOL_SIZE=2
CRAWL_CONCURRENT_REQUESTS=4

# Back off before the host runs out of headroom.
MAX_CPU=0.8
MAX_RAM=0.8

LOGGING_LEVEL=info
`;

/**
 * The embedded assets with `{{CLI}}` resolved to the consumer's command.
 *
 * The templates name a tool in their comments, and the tool they name is
 * whoever wrote the file out — not this engine. A vendored copy that told the
 * reader to run `webindex semantic up` would be naming a binary they do not
 * have. Substituted at CALL time, per the lazy rule in src/brand.ts.
 */
export function renderAsset(template: string): string {
  return template.replaceAll("{{CLI}}", brand().cli);
}

/**
 * The files the stack is materialised as, and what each must hold.
 *
 * They live in `compose/` under the fetch cache's own directory, resolved by
 * the very function the cache uses — `<PREFIX>_CACHE_DIR`, then the declared
 * cacheDir, then a per-user directory under the OS temp dir. An earlier copy of
 * that resolution here claimed to match it and did not: when the cache moved to
 * `<tmp>/<brand>-<uid>/` because one fixed name in the shared temp dir is a name
 * any other user can take first, the compose file stayed at `<tmp>/<brand>/` —
 * and a compose file is a thing `docker compose up` runs with the caller's
 * Docker rights.
 *
 * Reading the env var matters too: without it a caller who redirected the cache
 * got their fetch cache moved and their compose file left behind in the temp
 * dir, which on a machine that sweeps /tmp is a stack that quietly stops being
 * controllable from its own state. The cache never touches `compose/`: it only
 * counts and removes files named the way it names them.
 */
function composeAssets(): { path: string; content: string }[] {
  const base = join(cacheDir(), "compose");
  return [
    { path: join(base, "docker-compose.yml"), content: renderAsset(COMPOSE_YAML) },
    { path: join(base, "docker", "searxng", "settings.yml"), content: renderAsset(SEARXNG_SETTINGS_YAML) },
    { path: join(base, "docker", "firecrawl", "firecrawl.env"), content: renderAsset(FIRECRAWL_ENV) },
  ];
}

/**
 * Write the stack out under the cache dir's `compose/` (rewriting only what
 * changed, so an upgrade refreshes it) and return the compose file's path. The
 * SearXNG settings and the Firecrawl env file sit at the `./docker/...` paths
 * the compose file names relative to itself.
 */
export function ensureComposeMaterialized(): string {
  const assets = composeAssets();
  for (const a of assets) writeIfChanged(a.path, a.content);
  return assets[0]!.path;
}

/**
 * Why the materialised stack must not be handed to docker, or undefined when
 * it may.
 *
 * `docker compose -f <file>` does whatever that file says — mount the host's
 * root, run a privileged container — with rights that amount to root's. The
 * writes above are best-effort, so a file planted in a predictable directory
 * before the first run, which the write then failed to replace, used to be the
 * one docker ran. So the content is read back, and on a platform with uids every
 * directory from the cache root down, and every file, must belong to the caller
 * and be no symbolic link: whoever owns any of them can swap the file after
 * this check and before docker reads it — and so, for the same reason, can anyone
 * when a directory is world-writable.
 */
function untrustedStack(): string | undefined {
  const assets = composeAssets();
  // Before the SearXNG mount was read-only, its container chowned the settings
  // directory to its own uid on every start, and on Linux that is the host
  // directory: every later call landed here, unable even to read it back. The
  // compose file no longer lets it, but a machine it already happened on says
  // so, and how to get out — nothing here can undo a chown to another user.
  // Only for what that chown leaves: a file that cannot be read, a path owned
  // by someone else. A settings file that reads back different is not it.
  const searxngDir = resolve(dirname(assets[1]!.path));
  const hint = (p: string, why: string) =>
    p === searxngDir || resolve(p).startsWith(`${searxngDir}${sep}`)
      ? `${why} (a SearXNG container started by an earlier version took ${searxngDir} over — its entrypoint chowned its config mount; remove that directory, with sudo if need be, and retry)`
      : why;
  for (const a of assets) {
    let body: string | undefined;
    let unreadable = false;
    try {
      body = readFileSync(a.path, "utf8");
    } catch (e) {
      unreadable = (e as NodeJS.ErrnoException).code === "EACCES";
    }
    if (body !== a.content) {
      const why = `${a.path} does not hold the stack this binary ships, and could not be rewritten`;
      return unreadable ? hint(a.path, why) : why;
    }
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid === undefined) return undefined;
  // Resolved, so "/x/cache/" and "./cache" end the walk up where they should
  // rather than at / — which belongs to root. A directory the caller chose is
  // where it ends; the default one sits in `<tmp>/<brand>-<uid>`, a name anyone
  // can predict and create first, and whoever owns that can swap the whole
  // cache directory inside it — so the walk ends there instead.
  const root = resolve(cacheDir());
  const chosen = !!(env("CACHE_DIR") ?? brand().cacheDir);
  const top = chosen ? root : dirname(root);
  const paths = new Set<string>();
  for (const a of assets) {
    for (let p = resolve(a.path); p !== top && p !== dirname(p); p = dirname(p)) paths.add(p);
  }
  for (const p of [top, ...paths]) {
    try {
      // A top the caller chose may be reached through a link of their own
      // making (`<PREFIX>_CACHE_DIR=~/.cache/x`); below it, nothing may be. The
      // default top was chosen by nobody: a link there is one anyone could have
      // planted pointing into a directory the caller owns — every check below
      // it would then pass — and, owning that link in a sticky temp dir, still
      // re-point after this check.
      const st = p === top && chosen ? statSync(p) : lstatSync(p);
      if (st.isSymbolicLink()) return `${p} is a symbolic link`;
      if (st.uid !== uid) return hint(p, `${p} belongs to another user`);
      // Owned is not enough when anyone may write it: in a world-writable
      // directory without the sticky bit, anyone can replace what is inside.
      if (st.mode & 0o002 && !(st.isDirectory() && st.mode & 0o1000)) return `${p} is writable by anyone`;
    } catch (e) {
      return `${p} cannot be inspected (${(e as Error).message})`;
    }
  }
  return undefined;
}

function writeIfChanged(path: string, content: string): void {
  try {
    if (existsSync(path) && readFileSync(path, "utf8") === content) return;
    // Private, like the fetch cache it sits in: the first run may be this one,
    // and a default cache directory other users may write is one the cache
    // refuses (see openCacheDir in cache.ts).
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content);
  } catch {
    /* best-effort — composeControl surfaces docker errors if the path is unusable */
  }
}

// ── Driving the stack ───────────────────────────────────────────────────────

/** What one `docker` invocation produced. Mirrors the shape a caller can act on. */
export interface StackRun {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** The binary was not on PATH — a different problem from a non-zero exit. */
  missing?: boolean;
  /** It was killed at its budget — the one failure a longer budget fixes. */
  timedOut?: boolean;
}

/**
 * The two host effects `stackControl` needs, injectable so its orchestration is
 * unit-testable without a Docker daemon. Both default to the real thing.
 */
export interface StackDeps {
  run?: (cmd: string, args: string[], opts: { timeoutMs: number; capture?: boolean }) => StackRun;
  has?: (cmd: string) => boolean;
  /**
   * Firecrawl Local only. Start `cmd args` detached, in its own process group,
   * with stdout and stderr appended to `logPath`: its pid, or why it did not start.
   */
  spawnDetached?: (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; logPath: string }) => { pid?: number; error?: string };
  /**
   * Firecrawl Local only. `GET url` until something answers or `waitMs` has
   * passed (0: one attempt): what answered, or undefined when nothing did.
   * Synchronous, because stackControl is.
   */
  probe?: (url: string, waitMs: number) => LocalProbe | undefined;
  /** Firecrawl Local only. Ask `pid` to stop (SIGTERM); false when there is no such process. */
  kill?: (pid: number) => boolean;
  /** Firecrawl Local only. The command line `pid` runs, or undefined when no process has it. */
  commandOf?: (pid: number) => string | undefined;
  /** Firecrawl Local only. The absolute path `cmd` resolves to on PATH, or undefined. Read by `status` for the installed version. */
  which?: (cmd: string) => string | undefined;
  /** Firecrawl Local only. A file's mtime in ms, or undefined when it cannot be read. */
  mtimeOf?: (path: string) => number | undefined;
}

/** What answered one HTTP probe of the Firecrawl port. */
export interface LocalProbe {
  status: number;
  contentType?: string | null;
  body: string;
}

export interface StackResult {
  /** Ready to print. Multi-line for `up`, which reports what to do next. */
  message: string;
  code: number;
}

export type StackAction = "up" | "down" | "status";

// Budgets. Only the image pull is configurable: it is the one that legitimately
// takes tens of minutes on a cold machine, and the one whose failure is most
// often just "the network was slow", not "this is broken".
const DEFAULT_PULL_TIMEOUT_MS = 1_200_000; // 20 min — the Ollama image alone is >1.6 GB
const UP_TIMEOUT_MS = 300_000;
const DOWN_TIMEOUT_MS = 120_000;
const PS_TIMEOUT_MS = 30_000;
const MODEL_PULL_TIMEOUT_MS = 600_000;
const DAEMON_PROBE_TIMEOUT_MS = 15_000;

function pullTimeoutMs(): number {
  return envInt("DOCKER_PULL_TIMEOUT_MS", DEFAULT_PULL_TIMEOUT_MS);
}

/** The embedding model the `ollama` service is expected to serve. */
export function embedModel(): string {
  return env("EMBED_MODEL") ?? "nomic-embed-text";
}

function defaultRun(cmd: string, args: string[], opts: { timeoutMs: number; capture?: boolean }): StackRun {
  // `capture: false` inherits the terminal, which is the point for `pull` and
  // `up`: those are the slow ones, and a 20-minute silence is indistinguishable
  // from a hang. Their output is progress, not data — nothing reads it back.
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: opts.capture ? "pipe" : "inherit",
  });
  const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? String(res.error.message) : ""),
    missing: code === "ENOENT",
    ...(code === "ETIMEDOUT" ? { timedOut: true } : {}),
  };
}

function defaultHas(cmd: string): boolean {
  const probe = defaultRun(process.platform === "win32" ? "where" : "which", [cmd], { timeoutMs: 10_000, capture: true });
  return probe.ok && probe.stdout.trim().length > 0;
}

/**
 * One controllable subset of the compose file: which profiles it starts, what a
 * successful `up` reports, and any work that only makes sense once the
 * containers answer.
 */
interface StackSpec {
  profiles: string[];
  summary: string;
  /** The host ports it publishes: [port, service, the variable pointing the engine at it]. */
  ports: [number, string, string][];
  /** Extra steps after a green `up`. Returns the lines appended to the report. */
  postUp?: (file: string, run: NonNullable<StackDeps["run"]>) => string[];
}

// Firecrawl delegates its keyless `/search` to SearXNG, so bringing it up alone
// would give an extractor that cannot discover anything — hence `search` too.
const STACKS: Record<string, StackSpec> = {
  searxng: {
    profiles: ["search"],
    summary: "SearXNG is up (:8888) — keyless discovery, JSON API enabled.",
    ports: [[8888, "SearXNG", "SEARXNG"]],
  },
  firecrawl: {
    profiles: ["search", "extract"],
    summary: "Firecrawl is up (:3002 · playwright · redis · rabbitmq · postgres), with SearXNG behind it.",
    ports: [
      [8888, "SearXNG", "SEARXNG"],
      [3002, "Firecrawl", "FIRECRAWL"],
    ],
    postUp: () => [
      "  keyless: USE_DB_AUTHENTICATION=false — no API key is sent or needed.",
      "  effect:  pages are now cleaned by a real browser; --firecrawl off opts out.",
    ],
  },
  semantic: {
    profiles: ["semantic"],
    summary: "Qdrant (:6333) and Ollama (:11434) are up.",
    ports: [
      [6333, "Qdrant", "QDRANT"],
      [11434, "Ollama", "OLLAMA"],
    ],
    postUp: (file, run) => {
      // Idempotent, and embeddings do not work until it has run once. A failure
      // here is not a failed `up` — the containers are fine, one model is not
      // there yet — so it degrades to the command to run by hand.
      const model = embedModel();
      const pull = run("docker", ["compose", "-f", file, "exec", "-T", "ollama", "ollama", "pull", model], { timeoutMs: MODEL_PULL_TIMEOUT_MS, capture: true });
      return [pull.ok ? `  model:   ${model} ready` : `  model:   pull it yourself: docker compose -f ${file} exec ollama ollama pull ${model}`];
    },
  },
  all: {
    profiles: ["all", "extract"],
    summary: "The whole stack is up (Qdrant · Ollama · SearXNG · Firecrawl).",
    ports: [
      [6333, "Qdrant", "QDRANT"],
      [11434, "Ollama", "OLLAMA"],
      [8888, "SearXNG", "SEARXNG"],
      [3002, "Firecrawl", "FIRECRAWL"],
    ],
    postUp: (file, run) => STACKS.semantic!.postUp!(file, run),
  },
};

/**
 * Fold several services into one. A tool whose own command means more than one
 * of these — "start the cheap local stack" covering both semantic search and
 * discovery — should bring them up in ONE `docker compose` call: two calls
 * against the same project make the second recreate what the first started.
 *
 * Returns null if any name is unknown, so the caller can say which.
 */
function combine(names: string[]): StackSpec | null {
  const specs = names.map((n) => STACKS[n]);
  if (specs.some((x) => !x)) return null;
  const found = specs as StackSpec[];
  if (found.length === 1) return found[0]!;
  return {
    profiles: [...new Set(found.flatMap((x) => x.profiles))],
    summary: found.map((x) => x.summary).join("\n  "),
    ports: [...new Map(found.flatMap((x) => x.ports).map((p) => [p[0], p])).values()],
    postUp: (file, run) => found.flatMap((x) => x.postUp?.(file, run) ?? []),
  };
}

/** The services this stack knows how to drive. */
export const STACK_SERVICES = Object.keys(STACKS);

/** Which compose profiles each service needs. */
export const SERVICE_PROFILES: Record<string, string[]> = Object.fromEntries(Object.entries(STACKS).map(([k, v]) => [k, v.profiles]));

/**
 * Run `docker compose` for a service, against the embedded stack.
 *
 * Materialises the compose file first, so this works from any install — a
 * global npm install, a Homebrew cellar, a vendored bundle — and not only from
 * a checkout with docker-compose.yml beside the source. That last assumption is
 * what made the equivalent command fail for everyone who installed the tool
 * rather than cloned it.
 *
 * Never throws. Every failure comes back as a message and a non-zero code,
 * because not having Docker is a normal state for this tool: everything the
 * stack provides is optional and degrades to a note.
 */
export function stackControl(service: string | string[], action: string, deps: StackDeps = {}): StackResult {
  const run = deps.run ?? defaultRun;
  const has = deps.has ?? defaultHas;
  const names = Array.isArray(service) ? service : [service];
  const tag = `${brand().cli} ${names.join("+")}`;

  const spec = combine(names);
  if (!spec) {
    const bad = names.filter((n) => !STACKS[n]);
    return { message: `${brand().cli}: unknown service ${bad.map((b) => `"${b}"`).join(", ")} — expected one of ${STACK_SERVICES.join(", ")}`, code: 1 };
  }
  if (action !== "up" && action !== "down" && action !== "status") {
    return { message: `${tag}: unknown action "${action}" (use: up | down | status)`, code: 1 };
  }
  if (action === "up" && cacheMode().offline) {
    return { message: `${tag}: not started: offline. \`up\` pulls images and models, and what it starts answers from the web.`, code: 1 };
  }

  // Firecrawl alone may be the one binary rather than the five containers.
  // Only alone: `stack` and combinations are one compose call by design.
  if (names.length === 1 && names[0] === "firecrawl") {
    const engine = firecrawlStackEngine({ ...deps, has });
    if (typeof engine !== "string") return { message: `${tag}: ${engine.error}`, code: 1 };
    if (engine === "local") return localControl(action, tag, { ...deps, has });
  }
  if (!has("docker")) {
    return { message: `${tag}: docker not found on PATH. The stack is optional — everything it provides degrades to a note.`, code: 1 };
  }

  const file = ensureComposeMaterialized();
  const distrust = untrustedStack();
  if (distrust) {
    return {
      message: `${tag}: refusing to run docker against the stack in ${dirname(file)} — ${distrust}. Set ${envName("CACHE_DIR")} to a directory only you can write.`,
      code: 1,
    };
  }

  // The client on PATH with no daemon behind it is the ordinary state of a
  // laptop where Docker Desktop is not running. Asked first, it is one clear
  // sentence; left to each action, `status` reported it as a status and `up`
  // blamed the image-pull budget for a pull that never started.
  const daemon = run("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: DAEMON_PROBE_TIMEOUT_MS, capture: true });
  if (!daemon.ok) {
    const why = daemon.stderr.trim().split("\n")[0];
    return {
      message: `${tag}: docker is installed but its daemon is not answering — start Docker (Docker Desktop, colima, or \`systemctl start docker\`) and retry.${why ? `\n${why}` : ""}`,
      code: 1,
    };
  }

  const profiles = spec.profiles.flatMap((p) => ["--profile", p]);
  // Asked only once a compose command has failed: the working case pays nothing.
  const pluginMissing = (): StackResult | undefined =>
    run("docker", ["compose", "version"], { timeoutMs: DAEMON_PROBE_TIMEOUT_MS, capture: true }).ok
      ? undefined
      : {
          message: `${tag}: docker is running but its Compose plugin is not installed (\`docker compose version\` fails) — install Docker Compose v2 (https://docs.docker.com/compose/install/) and retry. The stack is optional — everything it provides degrades to a note.`,
          code: 1,
        };

  if (action === "down") {
    const r = run("docker", ["compose", "-f", file, ...profiles, "down"], { timeoutMs: DOWN_TIMEOUT_MS, capture: true });
    const missing = r.ok ? undefined : pluginMissing();
    if (missing) return missing;
    return { message: r.ok ? `${tag}: stopped.` : `${tag}: down failed.\n${r.stderr}`, code: r.ok ? 0 : 1 };
  }

  if (action === "status") {
    const r = run("docker", ["compose", "-f", file, ...profiles, "ps"], { timeoutMs: PS_TIMEOUT_MS, capture: true });
    const missing = r.ok ? undefined : pluginMissing();
    if (missing) return missing;
    // "Nothing is running" is a legitimate answer to a question, so an empty
    // listing is a zero exit. A listing that could not be read is not one.
    return { message: r.ok ? r.stdout.trim() || `${tag}: no services running.` : `${tag}: status failed.\n${r.stderr}`, code: r.ok ? 0 : 1 };
  }

  // Pull FIRST, on a budget that assumes a cold machine. `up` carries its own
  // shorter deadline, and letting it do the downloading means a first run dies
  // partway through a multi-gigabyte pull and reports it as a failed start.
  const pulled = run("docker", ["compose", "-f", file, ...profiles, "pull"], { timeoutMs: pullTimeoutMs() });
  if (!pulled.ok) {
    const missing = pulled.timedOut ? undefined : pluginMissing();
    if (missing) return missing;
    // Only a pull that ran out of time is fixed by more time. The rest —
    // an unknown tag, a registry that refused — are in docker's own output,
    // which streamed to the terminal above.
    const why = pulled.timedOut
      ? ` after ${pullTimeoutMs()}ms (the images are large — raise ${envName("DOCKER_PULL_TIMEOUT_MS")})`
      : " — docker's output above says why";
    return { message: `${tag}: pulling the images failed${why}.${pulled.stderr ? `\n${pulled.stderr}` : ""}`, code: 1 };
  }

  // `--wait` blocks until every healthcheck passes, so a green `up` means the
  // endpoints actually answer — without it the very next probe can fail against
  // a container that is merely "started".
  const up = run("docker", ["compose", "-f", file, ...profiles, "up", "-d", "--wait"], { timeoutMs: UP_TIMEOUT_MS });
  if (!up.ok) {
    const why = up.timedOut ? ` — the services were not healthy within ${UP_TIMEOUT_MS / 1000}s` : "";
    // Docker's own words streamed above; what they leave out is what to do
    // about a port another program holds — a desktop Ollama on 11434 is the
    // usual one. That program can serve instead, through the engine's variable.
    const taken = up.timedOut
      ? ""
      : `\n  a port already taken? ${spec.ports.map(([port, name, variable]) => `:${port} (${name}, ${envName(variable)})`).join(", ")} — stop what holds it, or point that variable at it and leave this service down.`;
    return { message: `${tag}: up failed${why}.${taken}${up.stderr ? `\n${up.stderr}` : ""}`, code: 1 };
  }

  return { message: [`${tag}: ${spec.summary}`, ...(spec.postUp?.(file, run) ?? [])].join("\n"), code: 0 };
}

// ── Firecrawl Local: one binary instead of five containers ──────────────────
//
// `firecrawl-local serve` (crate firecrawl-local, AGPL-3.0) serves the same v2
// API as the Docker stack — scrape, map, crawl, batch scrape — from one Rust
// binary on the same port, without the ~3 GB of images. It is started here
// with FIRECRAWL_CLOUD=off: by default it passes every route it does not serve
// itself (search first) and every page it cannot load on to Firecrawl Cloud,
// with an install id, and this engine's promise is that nothing needs a key
// and nothing leaves the machine unasked.
//
// It is a plain process, not a container, so there is no daemon to ask what
// runs: a pid file under the cache dir says which process this engine started,
// and `down` stops that one only — and only while it still runs firecrawl-local,
// so a pid the system has since handed to another program is never signalled.

const LOCAL_BIN = "firecrawl-local";
const LOCAL_PORT = 3002;
// 127.0.0.1 rather than localhost: it binds IPv4 loopback, and `localhost` may
// resolve to ::1 first.
const LOCAL_BASE = `http://127.0.0.1:${LOCAL_PORT}`;
// It answers in well under a second; the rest is for a cold disk.
const LOCAL_UP_TIMEOUT_MS = 20_000;
const LOCAL_STOP_WAIT_MS = 5_000;

/**
 * Where `firecrawl up` keeps the pid and the log of the Firecrawl Local it
 * started, and where the auto-update keeps its claim, its last attempt and its log.
 */
function localFiles(): { dir: string; pid: string; log: string; updateLock: string; updateState: string; updateLog: string } {
  const dir = join(cacheDir(), "firecrawl-local");
  return {
    dir,
    pid: join(dir, "serve.pid"),
    log: join(dir, "serve.log"),
    updateLock: join(dir, "update.lock"),
    updateState: join(dir, "update.json"),
    updateLog: join(dir, "update.log"),
  };
}

/**
 * Which Firecrawl `firecrawl up|down|status` drives: `<PREFIX>_FIRECRAWL_ENGINE`
 * = `local` (Firecrawl Local), `docker` (the self-hosted stack), or `auto` —
 * the default — which is local while a Firecrawl Local this engine started
 * still runs, or when `firecrawl-local` is on PATH, and docker otherwise.
 */
export function firecrawlStackEngine(deps: StackDeps = {}): "local" | "docker" | { error: string } {
  const raw = (env("FIRECRAWL_ENGINE") ?? "auto").trim().toLowerCase();
  if (raw === "local" || raw === "docker") return raw;
  if (raw !== "auto" && raw !== "") return { error: `${envName("FIRECRAWL_ENGINE")}=${raw} is not one of auto, local, docker.` };
  if (firecrawlLocalPid(deps) !== undefined) return "local";
  return (deps.has ?? defaultHas)(LOCAL_BIN) ? "local" : "docker";
}

/**
 * The pid of the Firecrawl Local this engine started, while it still runs —
 * or undefined: no pid file, or its process is gone or is something else now.
 * What `doctor` reads to say the instance it sees runs with the cloud off.
 */
export function firecrawlLocalPid(deps: StackDeps = {}): number | undefined {
  return liveLocal(deps)?.pid;
}

/**
 * True when the Firecrawl Local this engine started, still running, was
 * started on first use (see autostartFirecrawlLocal) rather than by
 * `firecrawl up`. What `doctor` reads to say which.
 */
export function firecrawlLocalAutoStarted(deps: StackDeps = {}): boolean {
  return liveLocal(deps)?.auto === true;
}

// The pid file holds the pid on its first line and, for a server started on
// first use, `auto` on its second. Read as "<pid>" alone by older versions.
function readPidFile(path: string): { pid: number; auto: boolean } | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const [first, second] = raw.trim().split(/\s+/);
  const pid = Number.parseInt(first ?? "", 10);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return { pid, auto: second === "auto" };
}

function liveLocal(deps: StackDeps): { pid: number; auto: boolean } | undefined {
  const rec = readPidFile(localFiles().pid);
  if (!rec) return undefined;
  const cmd = (deps.commandOf ?? defaultCommandOf)(rec.pid);
  return cmd?.includes(LOCAL_BIN) ? rec : undefined;
}

type Holder = { kind: "firecrawl-local"; version?: string } | { kind: "self-hosted" } | { kind: "other" };

/** What holds the Firecrawl port: its /health answer, and failing that, its root. */
function describeHolder(health: LocalProbe, probe: NonNullable<StackDeps["probe"]>): Holder {
  const engine = engineFromHealth(health.body);
  if (engine.kind === "firecrawl-local") return engine;
  const root = probe(`${LOCAL_BASE}/`, 0);
  // The availability probe's own rule (looksLikeFirecrawl): the self-hosted
  // root answers in plain text, a dev server squatting the port in HTML.
  return root && looksLikeFirecrawl(root.contentType ?? null, root.body) ? { kind: "self-hosted" } : { kind: "other" };
}

function localControl(action: "up" | "down" | "status", tag: string, deps: StackDeps & { has: (cmd: string) => boolean }): StackResult {
  const probe = deps.probe ?? defaultProbe;
  const kill = deps.kill ?? defaultKill;
  const commandOf = deps.commandOf ?? defaultCommandOf;
  const files = localFiles();
  const live = liveLocal(deps);
  const ours = live?.pid;
  const cli = brand().cli;
  const docker = `${envName("FIRECRAWL_ENGINE")}=docker ${cli} firecrawl`;
  const versionOf = (h: LocalProbe): string | undefined => {
    const engine = engineFromHealth(h.body);
    return engine.kind === "firecrawl-local" ? engine.version : undefined;
  };
  const localLine = (version: string | undefined) =>
    `firecrawl-local${version ? ` ${version}` : ""} answering at ${LOCAL_BASE}` +
    (ours !== undefined
      ? ` — started by ${cli}${live?.auto ? " on first use" : ""} (pid ${ours}), cloud off`
      : ` — not started by ${cli}: its own FIRECRAWL_CLOUD decides what it passes on to Firecrawl Cloud`);
  // Something other than Firecrawl Local on the port: say which, and what drives it.
  const heldBy = (h: LocalProbe): StackResult | undefined => {
    const who = describeHolder(h, probe);
    if (who.kind === "firecrawl-local") return undefined;
    return {
      message:
        who.kind === "self-hosted"
          ? `${tag}: :${LOCAL_PORT} is held by the self-hosted Firecrawl (Docker), not firecrawl-local — \`${docker} ${action === "status" ? "status" : "down"}\` drives that one.`
          : `${tag}: :${LOCAL_PORT} is held by another program, not Firecrawl — stop it, or point ${envName("FIRECRAWL")} at a Firecrawl elsewhere.`,
      // A status is an answer either way; up and down did not do what was asked.
      code: action === "status" ? 0 : 1,
    };
  };

  if (action === "status") {
    const h = probe(`${LOCAL_BASE}/health`, 0);
    // Installed vs running vs validated, once there is a binary to speak of —
    // the same line doctor prints (firecrawlLocalUpdateState).
    const versions = (running: string | undefined): string => {
      const state = firecrawlLocalUpdateState({ running, ours: running !== undefined && ours !== undefined }, deps);
      return state.binary ? `\n  versions: ${state.summary}` : "";
    };
    if (!h) return { message: `${tag}: firecrawl-local is not running${deps.has(LOCAL_BIN) ? "" : " (and not on PATH)"}.${versions(undefined)}`, code: 0 };
    return heldBy(h) ?? { message: `${tag}: ${localLine(versionOf(h))}.${versions(versionOf(h))}`, code: 0 };
  }

  if (action === "down") {
    if (ours !== undefined) {
      kill(ours);
      // Waited out, briefly, so an `up` right after finds the port free.
      for (const end = Date.now() + LOCAL_STOP_WAIT_MS; Date.now() < end && commandOf(ours)?.includes(LOCAL_BIN); ) sleepSync(100);
      rmSync(files.pid, { force: true });
      return { message: `${tag}: stopped firecrawl-local (pid ${ours}).`, code: 0 };
    }
    // A pid file whose process is gone, or is another program now, is stale.
    rmSync(files.pid, { force: true });
    const h = probe(`${LOCAL_BASE}/health`, 0);
    if (!h) return { message: `${tag}: firecrawl-local is not running.`, code: 0 };
    return heldBy(h) ?? { message: `${tag}: firecrawl-local answers at ${LOCAL_BASE} but was not started by ${cli} — stop it where it was started.`, code: 1 };
  }

  // up
  if (!deps.has(LOCAL_BIN)) {
    return {
      message: `${tag}: firecrawl-local not found on PATH — install it (\`cargo install firecrawl-local\`), or set ${envName("FIRECRAWL_ENGINE")}=docker for the Docker stack.`,
      code: 1,
    };
  }
  const before = probe(`${LOCAL_BASE}/health`, 0);
  if (before) return heldBy(before) ?? { message: `${tag}: already up — ${localLine(versionOf(before))}.`, code: 0 };
  try {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  } catch {
    /* reported by the spawn below, which cannot open its log */
  }
  const started = (deps.spawnDetached ?? defaultSpawnDetached)(LOCAL_BIN, ["serve", "--port", String(LOCAL_PORT)], {
    env: { ...process.env, FIRECRAWL_CLOUD: "off" },
    logPath: files.log,
  });
  if (!started.pid) return { message: `${tag}: could not start firecrawl-local${started.error ? ` — ${started.error}` : ""}.`, code: 1 };
  try {
    writeFileSync(files.pid, `${started.pid}\n`, { mode: 0o600 });
  } catch {
    /* without it `down` cannot stop this one, and status says it was not started here */
  }
  const h = probe(`${LOCAL_BASE}/health`, LOCAL_UP_TIMEOUT_MS);
  const version = h ? engineFromHealth(h.body) : undefined;
  if (version?.kind !== "firecrawl-local") {
    // Never left half-started: a server that did not answer in time is stopped.
    kill(started.pid);
    rmSync(files.pid, { force: true });
    const tail = logTail(files.log);
    return {
      message: `${tag}: firecrawl-local did not answer ${LOCAL_BASE}/health within ${LOCAL_UP_TIMEOUT_MS / 1000} s — stopped it. Its log: ${files.log}${tail ? `\n${tail}` : ""}`,
      code: 1,
    };
  }
  return {
    message: [
      `${tag}: firecrawl-local${version.version ? ` ${version.version}` : ""} is up (:${LOCAL_PORT}, pid ${started.pid}) — one binary, no Docker.`,
      "  cloud:   off (FIRECRAWL_CLOUD=off) — nothing is passed on to Firecrawl Cloud; search skips it rather than ask.",
      "  effect:  it rescues the pages the built-in reader cannot read (refused, walled, a JavaScript shell, almost no text); a site crawl is handed to it only when the per-host delay is 0 (at any other delay the built-in walk is faster); --firecrawl off opts out of both.",
      `  next:    optional — on the default base the engine starts it on first need (${envName("FIRECRAWL_AUTOSTART")}=0 turns that off); it runs until \`firecrawl down\`.`,
      `  log:     ${files.log}`,
    ].join("\n"),
    code: 0,
  };
}

// ── Starting Firecrawl Local on first use ───────────────────────────────────
//
// With `firecrawl-local` installed, nothing else should be needed: the first
// page that needs Firecrawl — one the built-in reader could not read, a PDF or
// office Firecrawl rung, a zero-delay crawl — starts the same server `firecrawl up` starts — same
// binary, port, pid file and log, FIRECRAWL_CLOUD=off — and it keeps running
// for every later call and process until `firecrawl down`. Only on the default
// base: a base the user named is a statement about where Firecrawl lives.

/** The host effects of an auto-start, injectable so it is testable without the binary. */
export interface AutostartDeps {
  has?: (cmd: string) => boolean;
  spawnDetached?: StackDeps["spawnDetached"];
  commandOf?: StackDeps["commandOf"];
  /** One GET of `url`, short: what answered, or undefined when nothing did. */
  health?: (url: string) => Promise<LocalProbe | undefined>;
  /** Whether `pid` still runs. */
  alive?: (pid: number) => boolean;
  /** How long to wait for /health after a start (default 3 s). */
  waitMs?: number;
  /** How often /health is asked while waiting (default 100 ms). */
  pollMs?: number;
  /** The absolute path `cmd` resolves to on PATH, or undefined. For the installed binary, and cargo. */
  which?: (cmd: string) => string | undefined;
  /** A file's mtime in ms, or undefined. What invalidates the memoised installed version. */
  mtimeOf?: (path: string) => number | undefined;
  /** Run a command and capture its output. For `firecrawl-local --version`. */
  run?: StackDeps["run"];
  /** Ask `pid` to stop (SIGTERM). Only a restart of a server this engine started uses it. */
  kill?: StackDeps["kill"];
}

/** What an auto-start attempt left behind. */
export interface AutostartResult {
  /** Something answers on the Firecrawl port now: the caller should probe it again. */
  answered: boolean;
  /** The pid of the server this attempt started, when it started one. */
  pid?: number;
  /** Why nothing answers, when nothing does. Never printed by the engine. */
  why?: string;
}

// One attempt per window, its failure included: an install that cannot start
// costs one try per burst of calls, not one per page.
const AUTOSTART_RETRY_MS = 30_000;
// /health answers in about 0.13 s; the rest is a cold disk. Short, because a
// page is waiting on it and the built-in extractor is a fine answer meanwhile.
const AUTOSTART_WAIT_MS = 3_000;
const AUTOSTART_POLL_MS = 100;
// An empty pid file younger than this is another process between claiming the
// start and writing its pid; older, it is a crash's leftover.
const CLAIM_STALE_MS = 10_000;

let autostartAttempt: { at: number; result: Promise<AutostartResult> } | undefined;

/** Test seam: forget the last auto-start attempt, the last upkeep and the memoised installed version. */
export function resetFirecrawlAutostart(): void {
  autostartAttempt = undefined;
  upkeepAttempt = undefined;
  installedMemo.clear();
}

/**
 * Whether Firecrawl Local may be started on first use: `<PREFIX>_FIRECRAWL_AUTOSTART`
 * (default on; `0`, `off`, `false`, `no` turn it off), and not when
 * `<PREFIX>_FIRECRAWL_ENGINE` is `docker` or not a known engine. Says nothing
 * of the base or the binary — those are the caller's and the attempt's.
 */
export function firecrawlAutostartSetting(): { enabled: true } | { enabled: false; why: string } {
  const raw = env("FIRECRAWL_AUTOSTART");
  if (raw !== undefined && !envFlag("FIRECRAWL_AUTOSTART")) return { enabled: false, why: `${envName("FIRECRAWL_AUTOSTART")}=${raw}` };
  const engine = (env("FIRECRAWL_ENGINE") ?? "auto").toLowerCase();
  if (engine !== "auto" && engine !== "local") return { enabled: false, why: `${envName("FIRECRAWL_ENGINE")}=${engine}` };
  return { enabled: true };
}

/** What `doctor` says of auto-start: whether it is on, and whether it could start anything. */
export function firecrawlAutostartState(deps: Pick<AutostartDeps, "has"> = {}): { enabled: boolean; why?: string; binary: boolean } {
  const setting = firecrawlAutostartSetting();
  const binary = (deps.has ?? defaultHas)(LOCAL_BIN);
  return setting.enabled ? { enabled: true, binary } : { enabled: false, why: setting.why, binary };
}

/**
 * Start Firecrawl Local because a page needs Firecrawl now and nothing answers
 * on the default base. Called by the engine only on that base (see
 * `firecrawlReady` in firecrawl.ts), never by `doctor` or search.
 *
 * Starts exactly what `firecrawl up` starts — `firecrawl-local serve --port 3002`,
 * detached, FIRECRAWL_CLOUD=off, pid and log under the cache dir — records in
 * the pid file that it was started on first use, and waits for `/health` at
 * most 3 s without blocking the event loop. A server that has not answered by
 * then is left running (it is recorded, and the next probe finds it).
 *
 * Safe across processes: the pid file is claimed with an exclusive create
 * before anything is spawned, so of two processes racing only one starts a
 * server and the other waits for its /health. A server started elsewhere
 * (`firecrawl up` in another shell, a Local someone runs by hand) wins the port
 * from ours: ours fails to bind and exits, the claim is released, and the
 * caller probes again and uses the winner. Nothing here ever signals a process.
 *
 * Memoised: one attempt per 30 s window, a failure included. Never throws, and
 * prints nothing — `why` is for the caller, which surfaces nothing on success.
 */
export function autostartFirecrawlLocal(deps: AutostartDeps = {}): Promise<AutostartResult> {
  const setting = firecrawlAutostartSetting();
  if (!setting.enabled) return Promise.resolve({ answered: false, why: `auto-start is off (${setting.why})` });
  if (autostartAttempt && Date.now() - autostartAttempt.at < AUTOSTART_RETRY_MS) return autostartAttempt.result;
  const result = (async () => {
    // A binary older than the pin is replaced in the background; the server
    // started below is the binary there now, and a later upkeep restarts it.
    if (firecrawlAutoupdateSetting().enabled) updateLocalInBackground(deps);
    return startLocalOnce(deps, { auto: true });
  })().catch((e): AutostartResult => ({ answered: false, why: (e as Error).message }));
  autostartAttempt = { at: Date.now(), result };
  return result;
}

/**
 * Start `firecrawl-local serve` on the default port unless something answers
 * there: claimed, spawned, recorded in the pid file (`auto` on its second line
 * when `opts.auto`), and waited for. Shared by the auto-start and by the
 * upkeep's restart, which keeps the marker the server it replaces had.
 */
async function startLocalOnce(deps: AutostartDeps, opts: { auto: boolean }): Promise<AutostartResult> {
  const has = deps.has ?? defaultHas;
  const health = deps.health ?? defaultHealth;
  const alive = deps.alive ?? defaultAlive;
  const commandOf = deps.commandOf ?? defaultCommandOf;
  const waitMs = deps.waitMs ?? AUTOSTART_WAIT_MS;
  const pollMs = deps.pollMs ?? AUTOSTART_POLL_MS;
  const url = `${LOCAL_BASE}/health`;
  const files = localFiles();
  // One deadline for the whole attempt, however it goes.
  const end = Date.now() + waitMs;
  const waitForHealth = async (stop?: () => boolean): Promise<boolean> => {
    for (;;) {
      if (await health(url)) return true;
      if (stop?.() || Date.now() >= end) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  };

  if (!has(LOCAL_BIN)) return { answered: false, why: `${LOCAL_BIN} is not on PATH` };
  // The caller's "down" may be up to 30 s old: another process may have started it since.
  if (await health(url)) return { answered: true };

  try {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  } catch {
    /* the claim below fails too, and the start goes ahead unrecorded */
  }
  const claim = claimStart(files.pid, commandOf);
  if (claim === "busy") {
    // Another process is starting it, or one we started runs and has not answered yet.
    return (await waitForHealth()) ? { answered: true } : { answered: false, why: `${LOCAL_BIN} is starting elsewhere and has not answered ${url} yet` };
  }

  const started = (deps.spawnDetached ?? defaultSpawnDetached)(LOCAL_BIN, ["serve", "--port", String(LOCAL_PORT)], {
    env: { ...process.env, FIRECRAWL_CLOUD: "off" },
    logPath: files.log,
  });
  const release = (pid?: number): void => {
    if (claim !== "ours") return;
    // Only a file that is still ours: an empty claim, or our own pid.
    const rec = readPidFile(files.pid);
    if (rec === undefined ? isEmptyFile(files.pid) : rec.pid === pid) rmSync(files.pid, { force: true });
  };
  if (!started.pid) {
    release();
    return { answered: false, why: `could not start ${LOCAL_BIN}${started.error ? ` — ${started.error}` : ""}` };
  }
  const pid = started.pid;
  if (claim === "ours") {
    try {
      writeFileSync(files.pid, `${pid}\n${opts.auto ? "auto\n" : ""}`, { mode: 0o600 });
    } catch {
      /* without it `down` cannot stop this one, and doctor says it was not started here */
    }
  }

  // Our server exiting is the one way to lose the port race: it could not bind.
  let exited = false;
  const answered = await waitForHealth(() => (exited = !alive(pid)));
  if (answered && !exited && alive(pid)) return { answered: true, pid };
  if (exited || !alive(pid)) {
    release(pid);
    // Lost the race, most likely: whoever holds the port answers now, or soon.
    if (answered || (await waitForHealth())) return { answered: true };
    return { answered: false, why: `${LOCAL_BIN} exited at once — its log: ${files.log}` };
  }
  // Still starting: left running and recorded, so the next probe finds it.
  return { answered: false, pid, why: `${LOCAL_BIN} (pid ${pid}) did not answer ${url} within ${waitMs / 1000} s — left running; its log: ${files.log}` };
}

/**
 * Claim the start by creating the pid file exclusively: `ours` (created),
 * `busy` (another start holds it, or a live server we started), or `unclaimed`
 * (the file cannot be written — the start goes ahead, unrecorded, as `up`'s does).
 * A leftover naming no live firecrawl-local is removed and claimed again, once.
 */
function claimStart(path: string, commandOf: NonNullable<StackDeps["commandOf"]>): "ours" | "busy" | "unclaimed" {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      return "ours";
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return "unclaimed";
    }
    const rec = readPidFile(path);
    if (rec ? commandOf(rec.pid)?.includes(LOCAL_BIN) : isEmptyFile(path) && fileAgeMs(path) < CLAIM_STALE_MS) return "busy";
    rmSync(path, { force: true });
  }
  return "busy";
}

function isEmptyFile(path: string): boolean {
  try {
    return readFileSync(path, "utf8").trim() === "";
  } catch {
    return false;
  }
}

function fileAgeMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// ── Keeping Firecrawl Local current ─────────────────────────────────────────
//
// FIRECRAWL_LOCAL_VERSION (firecrawl-pins.ts) is the firecrawl-local release CI
// validated this engine against, and it ships with each engine release. On the
// auto-start path — the same switch, the same default base — the engine keeps
// the machine at that version, in two moves that no page waits on or sees:
//
//   1. an installed binary OLDER than the pin, which cargo installed, is
//      replaced by `cargo install firecrawl-local --version <pin> --locked`,
//      detached, logged to update.log; the server already running keeps
//      serving meanwhile (cargo swaps the file, not the process);
//   2. a server this engine started that answers an OLDER version than the
//      binary now installed is stopped and started again from it, through the
//      same start path, keeping its `auto` marker or the lack of one.
//
// Never past the pin (CI has not seen that release), never down to it
// (whoever installed something newer meant to), never a binary cargo did not
// put there (a package manager owns that one), never a server this engine did
// not start (doctor names it instead). `<PREFIX>_FIRECRAWL_AUTOUPDATE=0` turns
// both off, and so does everything that turns the auto-start off. Nothing here
// reaches the network but cargo itself: the pin is the source of truth.

// One upkeep per process per window, like an auto-start.
const UPKEEP_RETRY_MS = 30_000;
// At most one install attempt per pinned version per day, a failed one
// included: a machine that cannot build it (no network, no linker) pays one
// cargo run a day, not one per process.
const UPDATE_RETRY_MS = 24 * 60 * 60 * 1000;
// An update claim older than this is a crash's leftover. Longer than the
// install's own budget below, so a live install is never mistaken for one.
const UPDATE_STALE_MS = 30 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 25 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;

// The first `x.y.z`, with an optional pre-release: what `firecrawl-local
// --version` prints after its name, and what /health reports.
const VERSION_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

/**
 * PURE. Compare two versions by their numeric `x.y.z`: negative when `a` is
 * older than `b`, 0 when they are the same release, positive when newer —
 * undefined when either holds no `x.y.z`. A pre-release is older than its
 * release (`0.2.0-rc.1` < `0.2.0`); two pre-releases of one release compare
 * equal, since neither is ever a pin and so neither is a reason to install or
 * restart anything. A leading name or `v` and build metadata are ignored.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const x = VERSION_RE.exec(a);
  const y = VERSION_RE.exec(b);
  if (!x || !y) return undefined;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  const preX = x[4] !== undefined;
  const preY = y[4] !== undefined;
  return preX === preY ? 0 : preX ? -1 : 1;
}

/** Whether `<PREFIX>_FIRECRAWL_AUTOUPDATE` (default on) and the auto-start allow the engine to keep Firecrawl Local current. */
export function firecrawlAutoupdateSetting(): { enabled: true } | { enabled: false; why: string } {
  const raw = env("FIRECRAWL_AUTOUPDATE");
  if (raw !== undefined && !envFlag("FIRECRAWL_AUTOUPDATE")) return { enabled: false, why: `${envName("FIRECRAWL_AUTOUPDATE")}=${raw}` };
  return firecrawlAutostartSetting();
}

type VersionDeps = Pick<AutostartDeps, "which" | "mtimeOf" | "run">;

// One entry per binary path: the mtime its version was read at.
const installedMemo = new Map<string, { mtime: number; version?: string }>();

/**
 * The `firecrawl-local` on PATH — its path, and the version its `--version`
 * prints — or undefined when there is none. Memoised per process and path,
 * and read again when the binary's mtime changes, which is what `cargo
 * install` replacing it looks like: after the first, a check costs one stat.
 */
export function firecrawlLocalInstalled(deps: VersionDeps = {}): { path: string; version?: string } | undefined {
  const path = (deps.which ?? defaultWhich)(LOCAL_BIN);
  if (!path) return undefined;
  const mtime = (deps.mtimeOf ?? defaultMtime)(path);
  const hit = installedMemo.get(path);
  if (hit && mtime !== undefined && hit.mtime === mtime) return { path, ...(hit.version ? { version: hit.version } : {}) };
  const r = (deps.run ?? defaultRun)(path, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS, capture: true });
  const version = r.ok ? VERSION_RE.exec(r.stdout)?.[0] : undefined;
  if (mtime !== undefined) installedMemo.set(path, { mtime, ...(version ? { version } : {}) });
  return { path, ...(version ? { version } : {}) };
}

/** What `cargo install` would put where, and whether it is the binary on PATH. */
interface LocalUpdateFacts {
  validated: string;
  binary?: string;
  installed?: string;
  /** installed vs validated: negative when behind. Undefined when either is unknown. */
  cmp?: number;
  /** The cargo to run, when the engine may install the pin itself. */
  cargo?: string;
  /** Why it may not, when it is behind. */
  manual?: string;
}

/** The command that installs the validated release. */
function installCommand(): string {
  return `cargo install ${LOCAL_BIN} --version ${FIRECRAWL_LOCAL_VERSION} --locked`;
}

/**
 * Where `cargo install` puts binaries: `$CARGO_INSTALL_ROOT/bin`, else
 * `$CARGO_HOME/bin`, else `~/.cargo/bin`. A binary anywhere else on PATH was
 * not put there by cargo — or will shadow whatever cargo installs — so an
 * install would change nothing the engine runs.
 */
function cargoBinDir(): string {
  const root = process.env.CARGO_INSTALL_ROOT?.trim() || process.env.CARGO_HOME?.trim() || join(homedir(), ".cargo");
  return resolve(root, "bin");
}

function updateFacts(deps: VersionDeps): LocalUpdateFacts {
  const validated = FIRECRAWL_LOCAL_VERSION;
  const found = firecrawlLocalInstalled(deps);
  if (!found) return { validated };
  const facts: LocalUpdateFacts = { validated, binary: found.path, ...(found.version ? { installed: found.version } : {}) };
  if (!found.version) return facts;
  const cmp = compareVersions(found.version, validated);
  if (cmp === undefined) return facts;
  facts.cmp = cmp;
  if (cmp >= 0) return facts;
  const bin = cargoBinDir();
  let real: string | undefined;
  try {
    real = realpathSync(found.path);
  } catch {
    /* a fake or vanished path: its own directory is all there is to compare */
  }
  if (resolve(dirname(found.path)) !== bin && (real === undefined || dirname(real) !== bin)) {
    facts.manual = `${found.path} was not installed by cargo (not in ${bin})`;
    return facts;
  }
  const cargo = (deps.which ?? defaultWhich)("cargo");
  if (!cargo) facts.manual = "cargo is not on PATH";
  else facts.cargo = cargo;
  return facts;
}

/** The last install attempt: which version, when, and — once it finished — whether it worked. */
interface UpdateAttempt {
  version: string;
  at: number;
  ok?: boolean;
}

function readUpdateAttempt(path: string): UpdateAttempt | undefined {
  try {
    const o = JSON.parse(readFileSync(path, "utf8")) as Partial<UpdateAttempt>;
    if (typeof o.version !== "string" || typeof o.at !== "number") return undefined;
    return { version: o.version, at: o.at, ...(typeof o.ok === "boolean" ? { ok: o.ok } : {}) };
  } catch {
    return undefined;
  }
}

function writeUpdateAttempt(path: string, attempt: UpdateAttempt): void {
  try {
    writeFileSync(path, `${JSON.stringify(attempt)}\n`, { mode: 0o600 });
  } catch {
    /* without it the next process may try again within the day; the claim still keeps two from running at once */
  }
}

/** An install another process claimed and is (still, plausibly) running. */
function updateRunning(path: string): boolean {
  return fileAgeMs(path) < UPDATE_STALE_MS;
}

/** Claim the install with an exclusive create; a claim past UPDATE_STALE_MS is a leftover and taken over, once. */
function claimUpdate(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    if (updateRunning(path)) return false;
    rmSync(path, { force: true });
  }
  return false;
}

// What the detached install runs: cargo, its output into the log it inherits,
// then the outcome recorded and the claim released — by itself, because the
// process that started it may be long gone (a CLI run exits in a second, cargo
// builds for minutes). CommonJS, read from argv, so it needs nothing but node.
const UPDATE_SCRIPT = `
const { spawnSync } = require("node:child_process");
const { rmSync, writeFileSync } = require("node:fs");
const [cargo, version, statePath, lockPath, timeoutMs] = process.argv.slice(1);
const at = Date.now();
const args = ["install", "firecrawl-local", "--version", version, "--locked"];
console.log("[" + new Date(at).toISOString() + "] " + cargo + " " + args.join(" "));
const r = spawnSync(cargo, args, { stdio: "inherit", timeout: Number(timeoutMs) });
const ok = !r.error && r.status === 0;
console.log("[" + new Date().toISOString() + "] " + (ok ? "installed firecrawl-local " + version : "failed: " + (r.error ? r.error.message : "exit " + r.status)));
try { writeFileSync(statePath, JSON.stringify({ version, at, ok }) + "\\n", { mode: 0o600 }); } catch {}
rmSync(lockPath, { force: true });
`;

/**
 * Install the pinned firecrawl-local in the background when the one on PATH is
 * older, cargo put it there, and cargo is on PATH: fire and forget, at most
 * one install at a time across processes (update.lock) and one attempt per
 * pinned version a day (update.json). Synchronous and quick — a stat, a file
 * read, a detached spawn — and never prints. The caller checks the setting.
 */
function updateLocalInBackground(deps: AutostartDeps): { started: boolean; why: string } {
  const facts = updateFacts(deps);
  if (facts.cmp === undefined || facts.cmp >= 0) return { started: false, why: "not behind the validated version" };
  if (!facts.cargo) return { started: false, why: facts.manual ?? "cargo is not on PATH" };
  const files = localFiles();
  const recent = (a: UpdateAttempt | undefined) => a?.version === facts.validated && Date.now() - a.at < UPDATE_RETRY_MS;
  if (recent(readUpdateAttempt(files.updateState))) return { started: false, why: `${facts.validated} was tried in the last 24 h` };
  try {
    mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  } catch {
    /* the claim below fails too */
  }
  if (!claimUpdate(files.updateLock)) return { started: false, why: "another install holds the claim" };
  // Read again under the claim: another process may have finished an attempt
  // between the read above and the claim.
  if (recent(readUpdateAttempt(files.updateState))) {
    rmSync(files.updateLock, { force: true });
    return { started: false, why: `${facts.validated} was tried in the last 24 h` };
  }
  const at = Date.now();
  writeUpdateAttempt(files.updateState, { version: facts.validated, at });
  const started = (deps.spawnDetached ?? defaultSpawnDetached)(
    process.execPath,
    ["-e", UPDATE_SCRIPT, facts.cargo, facts.validated, files.updateState, files.updateLock, String(UPDATE_TIMEOUT_MS)],
    { env: process.env, logPath: files.updateLog },
  );
  if (!started.pid) {
    writeUpdateAttempt(files.updateState, { version: facts.validated, at, ok: false });
    rmSync(files.updateLock, { force: true });
    return { started: false, why: `could not start cargo${started.error ? ` — ${started.error}` : ""}` };
  }
  return { started: true, why: `${installCommand()} (pid ${started.pid}), log ${files.updateLog}` };
}

/** What one upkeep of Firecrawl Local did. Never printed by the engine. */
export interface UpkeepResult {
  /** An install of the validated version was started in the background. */
  updating?: boolean;
  /** The server on the default base was stopped and started again from the newer binary. */
  restarted?: boolean;
  /** After a restart: whether the new server answers. */
  answered?: boolean;
  /** The pid of the server the restart started. */
  pid?: number;
  /** What was done or not, for the caller. */
  why?: string;
}

let upkeepAttempt: { at: number; result: Promise<UpkeepResult> } | undefined;

/**
 * Keep Firecrawl Local current: install the validated release in the
 * background when the binary is older, and restart a server this engine
 * started when it answers an older version than the binary now installed (see
 * "Keeping Firecrawl Local current" above). Called by `firecrawlReady` when a
 * page is about to use Firecrawl on the default base and it already answers.
 *
 * The restart is awaited — it is short: a SIGTERM, at most 5 s for the old
 * server to go, at most 3 s for the new one's /health — so the page that
 * triggered it uses the new server. Another process's request in flight
 * during the swap may fail; it falls back to the built-in reader as for any
 * Firecrawl failure. Memoised: one upkeep per 30 s window. Never throws,
 * never prints.
 */
export function keepFirecrawlLocalCurrent(deps: AutostartDeps = {}): Promise<UpkeepResult> {
  if (cacheMode().offline) return Promise.resolve({ why: "offline" });
  const setting = firecrawlAutoupdateSetting();
  if (!setting.enabled) return Promise.resolve({ why: `auto-update is off (${setting.why})` });
  if (upkeepAttempt && Date.now() - upkeepAttempt.at < UPKEEP_RETRY_MS) return upkeepAttempt.result;
  const result = (async (): Promise<UpkeepResult> => {
    const update = updateLocalInBackground(deps);
    const restart = await restartIfStale(deps);
    return { ...(update.started ? { updating: true } : {}), ...restart, why: [update.why, restart.why].filter(Boolean).join("; ") };
  })().catch((e): UpkeepResult => ({ why: (e as Error).message }));
  upkeepAttempt = { at: Date.now(), result };
  return result;
}

async function restartIfStale(deps: AutostartDeps): Promise<UpkeepResult> {
  const commandOf = deps.commandOf ?? defaultCommandOf;
  const live = liveLocal({ commandOf });
  if (!live) return {};
  const h = await (deps.health ?? defaultHealth)(`${LOCAL_BASE}/health`);
  const engine = h ? engineFromHealth(h.body) : undefined;
  if (engine?.kind !== "firecrawl-local" || !engine.version) return {};
  const installed = firecrawlLocalInstalled(deps)?.version;
  const cmp = installed ? compareVersions(engine.version, installed) : undefined;
  if (cmp === undefined || cmp >= 0) return {};

  // Ours (liveLocal checked its command line), and older than the binary:
  // stopped the way `down` stops it, and waited out briefly so the new one
  // can bind the port. One that will not go is left alone — no SIGKILL.
  const alive = deps.alive ?? defaultAlive;
  const pollMs = deps.pollMs ?? AUTOSTART_POLL_MS;
  const running = () => alive(live.pid) && commandOf(live.pid)?.includes(LOCAL_BIN) === true;
  (deps.kill ?? defaultKill)(live.pid);
  for (const end = Date.now() + LOCAL_STOP_WAIT_MS; running() && Date.now() < end; ) await new Promise((r) => setTimeout(r, pollMs));
  if (running()) return { why: `${LOCAL_BIN} ${engine.version} (pid ${live.pid}) did not stop within ${LOCAL_STOP_WAIT_MS / 1000} s — left running` };
  // Its pid file, only while it still names it: another process may already
  // have claimed the start.
  const files = localFiles();
  if (readPidFile(files.pid)?.pid === live.pid) rmSync(files.pid, { force: true });
  const started = await startLocalOnce(deps, { auto: live.auto });
  return {
    restarted: true,
    answered: started.answered,
    ...(started.pid ? { pid: started.pid } : {}),
    why: `restarted ${LOCAL_BIN} ${engine.version} → ${installed}${started.why ? ` — ${started.why}` : ""}`,
  };
}

/** Where Firecrawl Local stands against the version this engine was validated with. */
export interface FirecrawlLocalUpdateState {
  /** The release CI validated (FIRECRAWL_LOCAL_VERSION). */
  validated: string;
  /** The binary on PATH, when there is one. */
  binary?: string;
  /** Its version, when it says one. */
  installed?: string;
  /** The version answering on the Firecrawl port, as the caller read it from /health. */
  running?: string;
  /** Whether the server answering was started by this engine. */
  ours: boolean;
  /** Whether the engine keeps it current, and if not, which variable says so. */
  autoUpdate: { enabled: boolean; why?: string };
  /**
   * `current` (installed = validated), `ahead` (newer: left alone),
   * `update-available` (older; installed on the next page that needs Firecrawl,
   * or by hand — see `manual`), `updating` (an install runs now),
   * `update-failed` (today's attempt failed; tried again a day later),
   * `unknown` (no version could be read), `not-installed`.
   */
  state: "not-installed" | "unknown" | "current" | "ahead" | "update-available" | "updating" | "update-failed";
  /** The server answers an older version than the binary installed: a restart picks the new one up. */
  restartPending: boolean;
  /** Why the engine will not install the validated version itself, when it is behind. */
  manual?: string;
  /** The command that installs the validated version. */
  command: string;
  /** The background install's log. */
  log: string;
  /** The last install attempt of the validated version, if any. */
  lastAttempt?: UpdateAttempt;
  /** All of the above in one line, as doctor and `firecrawl status` print it. */
  summary: string;
}

/**
 * Installed vs running vs validated, for `doctor` and `firecrawl status` — and
 * for a consumer's own doctor, which shows the same line. Read-only and local:
 * the PATH, one `--version` (memoised), the update files under the cache dir.
 * No network — the running version is the caller's, read from the /health it
 * already asked; `ours` defaults to whether this engine's pid file names a
 * live firecrawl-local.
 */
export function firecrawlLocalUpdateState(
  opts: { running?: string; ours?: boolean } = {},
  deps: VersionDeps & Pick<AutostartDeps, "commandOf"> = {},
): FirecrawlLocalUpdateState {
  const facts = updateFacts(deps);
  const files = localFiles();
  const setting = firecrawlAutoupdateSetting();
  const autoUpdate = setting.enabled ? { enabled: true } : { enabled: false, why: setting.why };
  const ours = opts.ours ?? (opts.running !== undefined && liveLocal({ commandOf: deps.commandOf ?? defaultCommandOf }) !== undefined);
  const attempt = readUpdateAttempt(files.updateState);
  const lastAttempt = attempt?.version === facts.validated ? attempt : undefined;
  const cli = brand().cli;
  const command = installCommand();

  let state: FirecrawlLocalUpdateState["state"];
  if (!facts.binary) state = "not-installed";
  else if (facts.cmp === undefined) state = "unknown";
  else if (facts.cmp > 0) state = "ahead";
  else if (facts.cmp === 0) state = "current";
  else if (existsSync(files.updateLock) && updateRunning(files.updateLock)) state = "updating";
  else if (lastAttempt?.ok === false && Date.now() - lastAttempt.at < UPDATE_RETRY_MS) state = "update-failed";
  else state = "update-available";
  const restartCmp = opts.running && facts.installed ? compareVersions(opts.running, facts.installed) : undefined;
  const restartPending = restartCmp !== undefined && restartCmp < 0;

  const head = [
    opts.running ? `${opts.running} running` : "not running",
    facts.installed ? `${facts.installed} installed` : facts.binary ? "installed (version unknown)" : "not installed",
    `${facts.validated} validated`,
  ].join(", ");
  const byHand = `update: ${command}`;
  const tail: string[] = [];
  if (state === "not-installed") tail.push(`install: ${command}`);
  else if (state === "ahead") tail.push("newer than validated, left as is");
  else if (state === "updating") tail.push(`updating in background (log ${files.updateLog})`);
  else if (state === "update-failed") tail.push(`the update failed (log ${files.updateLog}), tried again a day after; ${byHand}`);
  else if (state === "update-available") {
    if (!autoUpdate.enabled) tail.push(`${byHand} (auto-update off: ${autoUpdate.why})`);
    else if (facts.manual) tail.push(`${byHand} (${facts.manual})`);
    // Tried within the day and still older — an install that ended without a
    // word, or one cargo put somewhere other than the binary on PATH. Not
    // tried again before the day is over, so the command is the way now.
    else if (lastAttempt && Date.now() - lastAttempt.at < UPDATE_RETRY_MS)
      tail.push(`${byHand} (last tried ${new Date(lastAttempt.at).toISOString()}, not again before a day has passed — log ${files.updateLog})`);
    else tail.push(`updates in background on next use (log ${files.updateLog})`);
  }
  if (restartPending) {
    tail.push(
      !ours
        ? `restart pending — not started by ${cli}: restart it where it was started`
        : autoUpdate.enabled
          ? "restart pending — on next use"
          : `restart pending — \`${cli} firecrawl down && ${cli} firecrawl up\``,
    );
  }
  return {
    validated: facts.validated,
    ...(facts.binary ? { binary: facts.binary } : {}),
    ...(facts.installed ? { installed: facts.installed } : {}),
    ...(opts.running ? { running: opts.running } : {}),
    ours,
    autoUpdate,
    state,
    restartPending,
    ...(facts.manual ? { manual: facts.manual } : {}),
    command,
    log: files.updateLog,
    ...(lastAttempt ? { lastAttempt } : {}),
    summary: `${LOCAL_BIN} ${head}${tail.length ? ` — ${tail.join("; ")}` : ""}`,
  };
}

/** `cmd` on PATH, by walking PATH: no subprocess, so it is cheap enough to ask per upkeep. */
function defaultWhich(cmd: string): string | undefined {
  const win = process.platform === "win32";
  const exts = win ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      try {
        if (!statSync(p).isFile()) continue;
        if (!win) accessSync(p, constants.X_OK);
        return p;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

function defaultMtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

async function defaultHealth(url: string): Promise<LocalProbe | undefined> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1_000);
  try {
    const key = env("FIRECRAWL_KEY");
    const res = await fetch(url, { signal: ctrl.signal, headers: key ? { authorization: `Bearer ${key}` } : {} });
    const body = (await res.text()).slice(0, 4096);
    return { status: res.status, contentType: res.headers.get("content-type"), body };
  } catch {
    return undefined;
  } finally {
    clearTimeout(t);
  }
}

function defaultAlive(pid: number): boolean {
  try {
    // Signal 0 checks, and sends nothing. Node reaps the children it spawned,
    // so one that exited is not mistaken for a zombie still holding its pid.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, and belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The last few lines of a log, for a start that failed. */
function logTail(path: string, lines = 5): string {
  try {
    return readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .slice(-lines)
      .map((l) => `  ${l}`)
      .join("\n");
  } catch {
    return "";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultSpawnDetached(cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; logPath: string }): { pid?: number; error?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(opts.logPath, "a", 0o600);
    // Detached and unreferenced: the server outlives this command, which is
    // the point of `up`. Its output goes to the log, not to a terminal it
    // would hold open.
    const child = spawn(cmd, args, { detached: true, stdio: ["ignore", fd, fd], env: opts.env, windowsHide: true });
    // A spawn that fails (ENOENT) says so in an event which, unheard, would
    // crash this process. The missing pid already reports it.
    child.on("error", () => {});
    child.unref();
    return child.pid ? { pid: child.pid } : { error: `${cmd} did not start` };
  } catch (e) {
    return { error: (e as Error).message };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The probe runs in a child node, because stackControl is synchronous — its
// callers, a downstream wrapper scoping an env override to the call among
// them, depend on that — and Node has no synchronous HTTP client. One GET
// every 250 ms until something answers or the wait is over, each bounded to
// 2 s. A configured bearer travels in the child's environment, not its argv,
// where any user on the machine could read it.
const PROBE_SCRIPT = `
const url = process.argv[1];
const end = Date.now() + Number(process.argv[2]);
const bearer = process.env.STACK_PROBE_BEARER;
(async () => {
  for (;;) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: bearer ? { authorization: "Bearer " + bearer } : {} });
      const body = (await res.text()).slice(0, 4096);
      process.stdout.write(JSON.stringify({ status: res.status, contentType: res.headers.get("content-type"), body }));
      return;
    } catch {
    } finally {
      clearTimeout(t);
    }
    if (Date.now() >= end) return;
    await new Promise((r) => setTimeout(r, 250));
  }
})();
`;

function defaultProbe(url: string, waitMs: number): LocalProbe | undefined {
  const key = env("FIRECRAWL_KEY");
  const res = spawnSync(process.execPath, ["-e", PROBE_SCRIPT, url, String(waitMs)], {
    encoding: "utf8",
    timeout: waitMs + 10_000,
    env: { ...process.env, ...(key ? { STACK_PROBE_BEARER: key } : {}) },
  });
  try {
    const out = JSON.parse(res.stdout || "null") as LocalProbe | null;
    return out && typeof out.status === "number" ? { status: out.status, contentType: out.contentType ?? null, body: String(out.body ?? "") } : undefined;
  } catch {
    return undefined;
  }
}

function defaultKill(pid: number): boolean {
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

function defaultCommandOf(pid: number): string | undefined {
  const r =
    process.platform === "win32"
      ? defaultRun("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeoutMs: 10_000, capture: true })
      : defaultRun("ps", ["-p", String(pid), "-o", "command="], { timeoutMs: 10_000, capture: true });
  const out = r.ok ? r.stdout.trim() : "";
  // tasklist answers "INFO: No tasks are running…" with a zero exit.
  return out && !/^INFO:/i.test(out) ? out : undefined;
}
