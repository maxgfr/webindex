import { chmodSync, existsSync, lchownSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMPOSE_YAML,
  FIRECRAWL_ENV,
  SEARXNG_SETTINGS_YAML,
  SERVICE_PROFILES,
  STACK_SERVICES,
  type LocalProbe,
  type StackDeps,
  type StackRun,
  ensureComposeMaterialized,
  embedModel,
  firecrawlLocalPid,
  firecrawlStackEngine,
  renderAsset,
  stackControl,
} from "../src/stack.js";
import { configure, envName } from "../src/brand.js";
import { cacheDir } from "../src/cache.js";
import {
  FIRECRAWL_IMAGE_DIGEST,
  FIRECRAWL_IMAGE_TAG,
  FIRECRAWL_LOCAL_VERSION,
  FIRECRAWL_PLAYWRIGHT_DIGEST,
  FIRECRAWL_POSTGRES_DIGEST,
} from "../src/firecrawl-pins.js";

// The stack is EMBEDDED so the commands work from any install rather than only
// from a checkout with docker-compose.yml beside the source. These pin that it
// really is self-contained and really lands on disk.

describe("the embedded assets", () => {
  it("carries a compose file with every service the profiles reference", () => {
    for (const svc of ["searxng", "firecrawl", "qdrant", "ollama"]) {
      expect(COMPOSE_YAML, svc).toContain(`  ${svc}:`);
    }
    // One fixed project name is what lets several tools share one set of
    // containers instead of colliding on the same host ports.
    expect(COMPOSE_YAML).toMatch(/^name: \w+/m);
  });

  // Qdrant, Ollama and Firecrawl have no authentication: published on every
  // interface, they were open to the whole local network.
  it("publishes every port on loopback only", () => {
    const published = [...COMPOSE_YAML.matchAll(/^\s+- "([^"]+)"$/gm)].map((m) => m[1]!).filter((p) => /:\d+$/.test(p));
    expect(published.sort()).toEqual(["127.0.0.1:11434:11434", "127.0.0.1:3002:3002", "127.0.0.1:6333:6333", "127.0.0.1:8888:8080"]);
  });

  it("keeps Firecrawl out of the `all` profile", () => {
    // Five containers and ~3 GB of images. Leaking it into `all` would make the
    // cheap "start the local stack" command drag the whole extractor in.
    const block = COMPOSE_YAML.slice(COMPOSE_YAML.indexOf("\n  firecrawl:"));
    expect(block).toContain('profiles: ["extract"]');
    expect(block).not.toContain('"all"');
    // …while the cheap three keep theirs.
    expect(COMPOSE_YAML).toContain('profiles: ["semantic", "all"]');
    expect(COMPOSE_YAML).toContain('profiles: ["search", "all"]');
  });

  it("enables SearXNG's JSON output, which is the whole reason a local one ships", () => {
    // Most public instances disable it, and without it the search backend
    // cannot read a result page at all.
    expect(SEARXNG_SETTINGS_YAML).toContain("json");
  });

  // SearXNG's entrypoint runs as root and chowns its config mount to its own
  // uid unless told not to. On Linux that chowned the host directory the stack
  // is verified from: every later up, status and down refused to run, and the
  // directory could not even be removed by its owner.
  it("mounts SearXNG's settings read-only, and keeps its entrypoint from chowning them", () => {
    const start = COMPOSE_YAML.indexOf("\n  searxng:");
    const block = COMPOSE_YAML.slice(start, COMPOSE_YAML.indexOf("\n\n", start + 1));
    expect(block).toContain("- ./docker/searxng:/etc/searxng:ro");
    expect(block).toContain("- FORCE_OWNERSHIP=false");
    expect(block).not.toMatch(/\/etc\/searxng:rw/);
  });

  it("keeps Firecrawl keyless", () => {
    expect(FIRECRAWL_ENV).toMatch(/USE_DB_AUTHENTICATION\s*=\s*false/);
  });

  it("names no particular consuming tool", () => {
    // The stack is shared infrastructure; naming one tool in the file every
    // other tool also writes out is how the copies drift. "webindex" counts:
    // a vendored copy writing it out would be telling the reader to run a
    // binary they do not have.
    const assets: [string, string][] = [
      ["compose", COMPOSE_YAML],
      ["searxng", SEARXNG_SETTINGS_YAML],
      ["firecrawl", FIRECRAWL_ENV],
    ];
    for (const [label, text] of assets) {
      expect(text.toLowerCase(), label).not.toMatch(/ultrasearch|ultradoc|maxgfr\/construct|webindex/);
    }
  });

  // The three Firecrawl images come from src/firecrawl-pins.ts, which CI
  // rewrites: asserted against the pins, not against today's values, so an
  // update PR passes this without touching it.
  it("runs the pinned Firecrawl images, each by digest", () => {
    const rendered = renderAsset(COMPOSE_YAML);
    const images = [...rendered.matchAll(/^ {4}image: (ghcr\.io\/firecrawl\/.+)$/gm)].map((m) => m[1]);
    expect(images).toEqual([
      `ghcr.io/firecrawl/firecrawl:${FIRECRAWL_IMAGE_TAG}@${FIRECRAWL_IMAGE_DIGEST}`,
      `ghcr.io/firecrawl/playwright-service:latest@${FIRECRAWL_PLAYWRIGHT_DIGEST}`,
      `ghcr.io/firecrawl/nuq-postgres:latest@${FIRECRAWL_POSTGRES_DIGEST}`,
    ]);
    expect(FIRECRAWL_IMAGE_TAG).toMatch(/^\d+\.\d+\.\d+$/);
    for (const d of [FIRECRAWL_IMAGE_DIGEST, FIRECRAWL_PLAYWRIGHT_DIGEST, FIRECRAWL_POSTGRES_DIGEST]) expect(d).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(FIRECRAWL_LOCAL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // Interpolated, not left as a placeholder.
    expect(rendered).not.toContain("${");
    expect(rendered).not.toContain("undefined");
  });

  it("addresses the reader in the consumer's own command", () => {
    const rendered = renderAsset(COMPOSE_YAML);
    expect(rendered).toContain("webindex-tests semantic up"); // the test brand
    expect(rendered).not.toContain("{{CLI}}"); // no placeholder survives
  });
});

describe("materialisation", () => {
  it("writes the compose file and both assets, and is idempotent", () => {
    const first = ensureComposeMaterialized();
    expect(readFileSync(first, "utf8")).toBe(renderAsset(COMPOSE_YAML));
    expect(readFileSync(join(dirname(first), "docker", "searxng", "settings.yml"), "utf8")).toBe(renderAsset(SEARXNG_SETTINGS_YAML));
    expect(readFileSync(join(dirname(first), "docker", "firecrawl", "firecrawl.env"), "utf8")).toBe(renderAsset(FIRECRAWL_ENV));
    expect(ensureComposeMaterialized()).toBe(first);
  });

  it("lands under the configured brand's cache dir, not a shared one", () => {
    expect(ensureComposeMaterialized()).toContain("webindex-tests");
  });

  it("sits beside the fetch cache by default, per user, where the fetch cache does", () => {
    // The fetch cache moved to <tmp>/<brand>-<uid>/ because one fixed name in
    // the shared temp dir is a directory any other user can create first. The
    // compose file stayed at <tmp>/<brand>/ while this comment claimed the two
    // resolved alike — and a compose file someone else wrote is one `docker
    // compose up` runs with the caller's Docker rights.
    delete process.env[envName("CACHE_DIR")];
    configure({ name: "webindex-tests", envPrefix: "WEBINDEX_TEST", cli: "webindex-tests" });
    const path = ensureComposeMaterialized();
    try {
      expect(path).toBe(join(cacheDir(), "compose", "docker-compose.yml"));
      if (typeof process.getuid === "function") expect(path).toContain(`webindex-tests-${process.getuid()}`);
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  });

  it("follows <PREFIX>_CACHE_DIR, like every other durable thing", () => {
    // Without this, redirecting the cache moved the fetch cache and left the
    // compose file behind in the temp dir — surprising, and on a machine that
    // sweeps /tmp it is a running stack you can no longer control from state.
    const dir = mkdtempSync(join(tmpdir(), "wi-cacheenv-"));
    process.env[envName("CACHE_DIR")] = dir;
    try {
      expect(ensureComposeMaterialized()).toBe(join(dir, "compose", "docker-compose.yml"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stackControl", () => {
  // A recording fake docker. Every case asserts on the argv it would have run,
  // so the whole orchestration is pinned without a daemon anywhere near it.
  function fake(over: { fails?: string; missingDocker?: boolean; ps?: string; timedOut?: boolean } = {}) {
    const calls: string[][] = [];
    const run: NonNullable<StackDeps["run"]> = (cmd, args): StackRun => {
      calls.push([cmd, ...args]);
      const verb = args.find((a) => ["pull", "up", "down", "ps", "exec", "info"].includes(a)) ?? "";
      const ok = over.fails !== verb;
      return {
        ok,
        stdout: verb === "ps" ? (over.ps ?? "") : "",
        stderr: ok ? "" : `${verb} exploded`,
        ...(!ok && over.timedOut ? { timedOut: true } : {}),
      };
    };
    return { calls, deps: { run, has: () => !over.missingDocker } as StackDeps };
  }
  const argvOf = (calls: string[][], verb: string) => calls.find((c) => c.includes(verb));

  it("knows which profiles each service needs", () => {
    // Firecrawl delegates its keyless /search to SearXNG, so starting it alone
    // would give an extractor that cannot discover anything.
    expect(SERVICE_PROFILES.firecrawl).toContain("search");
    expect(STACK_SERVICES).toEqual(expect.arrayContaining(["searxng", "firecrawl", "semantic", "all"]));
  });

  it("refuses an unknown service or action instead of shelling out", () => {
    const a = fake();
    expect(stackControl("not-a-service", "status", a.deps).code).toBe(1);
    const b = fake();
    expect(stackControl("searxng", "restart", b.deps).code).toBe(1);
    expect(b.deps.run).toBeDefined();
    expect(a.calls).toEqual([]);
    expect(b.calls).toEqual([]);
  });

  it("says docker is missing without pretending that is a crash", () => {
    const { calls, deps } = fake({ missingDocker: true });
    const r = stackControl("searxng", "up", deps);
    expect(r.code).toBe(1);
    expect(r.message).toContain("docker not found");
    expect(r.message).toContain("degrades to a note");
    expect(calls).toEqual([]);
  });

  it("pulls before it starts, so a cold first run is not a failed start", () => {
    // `up` runs on a 5-minute budget. Let it do a multi-gigabyte download and a
    // slow network looks exactly like a broken stack.
    const { calls, deps } = fake();
    expect(stackControl("searxng", "up", deps).code).toBe(0);
    const compose = calls.filter((c) => c.includes("compose"));
    expect(compose.map((c) => c.find((a) => ["pull", "up"].includes(a)))).toEqual(["pull", "up"]);
  });

  it("waits for the healthchecks rather than reporting a container that merely started", () => {
    const { calls, deps } = fake();
    stackControl("searxng", "up", deps);
    expect(argvOf(calls, "up")).toEqual(expect.arrayContaining(["-d", "--wait"]));
  });

  it("blames the pull budget by name when the pull times out", () => {
    const { calls, deps } = fake({ fails: "pull", timedOut: true });
    const r = stackControl("firecrawl", "up", deps);
    expect(r.code).toBe(1);
    expect(r.message).toContain(envName("DOCKER_PULL_TIMEOUT_MS"));
    expect(argvOf(calls, "up")).toBeUndefined(); // never attempted
  });

  it("does not blame the budget for a pull that failed on its own", () => {
    // An unknown image or a registry that refused is not fixed by waiting
    // longer, and telling the user to raise a timeout sends them the wrong way.
    const { deps } = fake({ fails: "pull" });
    const r = stackControl("searxng", "up", deps);
    expect(r.code).toBe(1);
    expect(r.message).toMatch(/pulling the images failed/);
    expect(r.message).not.toContain(envName("DOCKER_PULL_TIMEOUT_MS"));
  });

  it("honours the consumer's own pull budget", () => {
    process.env[envName("DOCKER_PULL_TIMEOUT_MS")] = "1234";
    const { deps } = fake({ fails: "pull", timedOut: true });
    expect(stackControl("searxng", "up", deps).message).toContain("1234ms");
  });

  it("says the Docker daemon is not answering, whatever the action, before trying any of it", () => {
    // The client on PATH with no daemon behind it is the common state of a
    // laptop where Docker Desktop is not running. `status` used to exit 0 on
    // it, and `up` blamed the image-pull budget for a pull that never started.
    for (const action of ["up", "down", "status"]) {
      const { calls, deps } = fake({ fails: "info" });
      const r = stackControl("searxng", action, deps);
      expect(r.code, action).toBe(1);
      expect(r.message, action).toMatch(/daemon is not answering/);
      expect(r.message, action).not.toContain(envName("DOCKER_PULL_TIMEOUT_MS"));
      expect(
        calls.filter((c) => c.includes("compose")),
        action,
      ).toEqual([]);
    }
  });

  it("names the missing Compose plugin instead of docker's flag error, whatever the action", () => {
    // Without the plugin, `docker compose -f x ps` is parsed by docker itself:
    // "unknown shorthand flag: 'f' in -f", exit 125.
    for (const action of ["up", "down", "status"]) {
      const calls: string[][] = [];
      const run: NonNullable<StackDeps["run"]> = (cmd, args) => {
        calls.push([cmd, ...args]);
        return args[0] === "compose" ? { ok: false, stdout: "", stderr: "unknown shorthand flag: 'f' in -f" } : { ok: true, stdout: "29.0.0", stderr: "" };
      };
      const r = stackControl("semantic", action, { run, has: () => true });
      expect(r.code, action).toBe(1);
      expect(r.message, action).toMatch(/Compose plugin is not installed/);
      expect(r.message, action).not.toContain("shorthand flag");
      expect(
        calls.some((c) => c.includes("up")),
        action,
      ).toBe(false);
    }
  });

  it("fails a status that could not be read, rather than reporting it as data", () => {
    const { deps } = fake({ fails: "ps" });
    const r = stackControl("searxng", "status", deps);
    expect(r.code).toBe(1);
    expect(r.message).toMatch(/status failed/);
  });

  it("pulls the embedding model once the semantic containers answer", () => {
    const { calls, deps } = fake();
    const r = stackControl("semantic", "up", deps);
    expect(argvOf(calls, "exec")).toEqual(expect.arrayContaining(["ollama", "pull", embedModel()]));
    expect(r.message).toContain(`${embedModel()} ready`);
  });

  it("treats a failed model pull as advice, not a failed up", () => {
    // The containers ARE up. One model is not there yet, and the user can fix
    // that in one command — exiting non-zero would say the stack is broken.
    const { deps } = fake({ fails: "exec" });
    const r = stackControl("semantic", "up", deps);
    expect(r.code).toBe(0);
    expect(r.message).toContain("pull it yourself");
  });

  // Live: a desktop Ollama on 127.0.0.1:11434 made `stack up` end in docker's
  // "ports are not available" and a bare "up failed." — with every port now
  // on loopback, that conflict is the likeliest failure there is.
  it("names the ports a failed up publishes, and the variable that uses what already holds one", () => {
    const semantic = stackControl("semantic", "up", fake({ fails: "up" }).deps);
    expect(semantic.code).toBe(1);
    expect(semantic.message).toContain(`:6333 (Qdrant, ${envName("QDRANT")})`);
    expect(semantic.message).toContain(`:11434 (Ollama, ${envName("OLLAMA")})`);
    expect(semantic.message).not.toContain(":8888");
    const searxng = stackControl("searxng", "up", fake({ fails: "up" }).deps);
    expect(searxng.message).toContain(`:8888 (SearXNG, ${envName("SEARXNG")})`);
    // A timeout is not a port conflict.
    expect(stackControl("searxng", "up", fake({ fails: "up", timedOut: true }).deps).message).not.toContain(":8888 (");
  });

  it("lets the consumer choose the embedding model", () => {
    process.env[envName("EMBED_MODEL")] = "mxbai-embed-large";
    const { calls, deps } = fake();
    stackControl("semantic", "up", deps);
    expect(argvOf(calls, "exec")).toContain("mxbai-embed-large");
  });

  it("reports status as data on a zero exit, even when nothing runs", () => {
    // `status` answers a question. "Nothing is running" is an answer.
    const { deps } = fake({ ps: "" });
    const r = stackControl("searxng", "status", deps);
    expect(r.code).toBe(0);
    expect(r.message).toContain("no services running");

    const withRows = fake({ ps: "NAME   STATUS\nskills-searxng  Up 2 minutes\n" });
    expect(stackControl("searxng", "status", withRows.deps).message).toContain("skills-searxng");
  });

  it("captures the output it reports and streams the output it does not", () => {
    // pull/up produce progress nobody reads back, and a 20-minute silence is
    // indistinguishable from a hang — so those inherit the terminal.
    const seen: { verb: string; capture?: boolean }[] = [];
    const deps: StackDeps = {
      has: () => true,
      run: (_cmd, args, opts) => {
        seen.push({ verb: args.find((a) => ["pull", "up", "down", "ps"].includes(a)) ?? "?", capture: opts.capture });
        return { ok: true, stdout: "", stderr: "" };
      },
    };
    stackControl("searxng", "up", deps);
    stackControl("searxng", "status", deps);
    stackControl("searxng", "down", deps);
    // Each action first asks the daemon whether it is there — captured, since
    // its answer is read.
    expect(seen.filter((s) => s.verb !== "?")).toEqual([
      { verb: "pull", capture: undefined },
      { verb: "up", capture: undefined },
      { verb: "ps", capture: true },
      { verb: "down", capture: true },
    ]);
    expect(seen.filter((s) => s.verb === "?").every((s) => s.capture)).toBe(true);
  });

  it("folds several services into ONE compose call", () => {
    // Two calls against the same project make the second recreate what the
    // first started, so a command meaning "semantic AND discovery" has to
    // resolve to a single invocation with both profiles.
    const { calls, deps } = fake();
    const r = stackControl(["semantic", "searxng"], "up", deps);
    expect(r.code).toBe(0);
    const ups = calls.filter((c) => c.includes("up"));
    expect(ups).toHaveLength(1);
    expect(ups[0]).toEqual(expect.arrayContaining(["--profile", "semantic", "--profile", "search"]));
    // Both summaries, and semantic's model pull, survive the fold.
    expect(r.message).toContain("Qdrant");
    expect(r.message).toContain("SearXNG");
    expect(r.message).toContain(`${embedModel()} ready`);
  });

  it("names the unknown member of a combination, not the whole list", () => {
    const { deps } = fake();
    expect(stackControl(["semantic", "nope"], "up", deps).message).toContain('"nope"');
  });

  it("drives the embedded file, never a checkout's", () => {
    const { calls, deps } = fake();
    stackControl("searxng", "status", deps);
    expect(argvOf(calls, "ps")).toEqual(expect.arrayContaining(["-f", ensureComposeMaterialized()]));
  });

  describe("a compose file it cannot vouch for", () => {
    // `docker compose -f <file>` runs whatever that file says with the caller's
    // Docker rights, which are root's. The file is written into a directory
    // whose name anyone can predict, and a write that failed was swallowed —
    // so a file planted there first was the one docker ran.
    const withCacheDir = (fn: (dir: string) => void) => {
      const dir = mkdtempSync(join(tmpdir(), "wi-stack-trust-"));
      process.env[envName("CACHE_DIR")] = dir;
      try {
        fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("refuses one it could not write", () => {
      withCacheDir((dir) => {
        // A directory where the file should be: the write fails, as it does
        // on a file another user owns.
        mkdirSync(join(dir, "compose", "docker-compose.yml"), { recursive: true });
        const { calls, deps } = fake();
        const r = stackControl("searxng", "up", deps);
        expect(r.code).toBe(1);
        expect(r.message).toMatch(/refusing to run docker/);
        expect(r.message).toContain(envName("CACHE_DIR"));
        expect(calls.filter((c) => c.includes("compose"))).toEqual([]);
      });
    });

    it("refuses one reached through a symbolic link", () => {
      withCacheDir((dir) => {
        // Whoever owns the link's target can change the file after it was
        // checked and before docker reads it.
        const elsewhere = mkdtempSync(join(tmpdir(), "wi-stack-elsewhere-"));
        try {
          symlinkSync(elsewhere, join(dir, "compose"));
          const { calls, deps } = fake();
          const r = stackControl("searxng", "status", deps);
          expect(r.code).toBe(1);
          expect(r.message).toMatch(/refusing to run docker.*symbolic link/);
          expect(calls.filter((c) => c.includes("compose"))).toEqual([]);
        } finally {
          rmSync(elsewhere, { recursive: true, force: true });
        }
      });
    });

    it("refuses one in a directory anyone may write", () => {
      withCacheDir((dir) => {
        // Owned by the caller, but anyone can swap the file inside it.
        const { deps } = fake();
        ensureComposeMaterialized();
        chmodSync(join(dir, "compose", "docker"), 0o777);
        const r = stackControl("searxng", "status", deps);
        expect(r.code).toBe(1);
        expect(r.message).toMatch(/refusing to run docker.*writable by anyone/);
      });
    });

    // What an earlier SearXNG container did to the settings directory on
    // Linux: chowned to uid 977, mode 0700 — this user can neither read it back
    // nor rewrite it. Simulated with a mode the owner cannot read (root reads
    // through any mode, hence the skip).
    it.skipIf(process.getuid?.() === 0)("says how out of a settings directory SearXNG took over", () => {
      withCacheDir((dir) => {
        ensureComposeMaterialized();
        const searxng = join(dir, "compose", "docker", "searxng");
        chmodSync(searxng, 0o000);
        try {
          const { calls, deps } = fake();
          const r = stackControl("firecrawl", "down", deps);
          expect(r.code).toBe(1);
          expect(r.message).toMatch(/refusing to run docker/);
          expect(r.message).toContain(`SearXNG container started by an earlier version took ${searxng} over`);
          expect(r.message).toMatch(/remove that directory/);
          expect(calls.filter((c) => c.includes("compose"))).toEqual([]);
        } finally {
          chmodSync(searxng, 0o700);
        }
      });
    });

    it("gives no SearXNG hint for a file that is not SearXNG's", () => {
      withCacheDir((dir) => {
        mkdirSync(join(dir, "compose", "docker-compose.yml"), { recursive: true });
        expect(stackControl("searxng", "up", fake().deps).message).not.toContain("SearXNG container");
      });
    });

    it("still runs against the one it wrote itself", () => {
      withCacheDir(() => {
        const { calls, deps } = fake();
        expect(stackControl("searxng", "status", deps).code).toBe(0);
        expect(argvOf(calls, "ps")).toBeDefined();
      });
    });

    it("reads a cache dir given with a trailing slash as the same directory", () => {
      // The walk up from each file stopped only at the root's exact spelling,
      // so "/x/cache/" walked on past it to / — which belongs to root.
      withCacheDir((dir) => {
        // A parent the check has no business with, and would refuse.
        chmodSync(dir, 0o777);
        mkdirSync(join(dir, "cache"));
        process.env[envName("CACHE_DIR")] = `${join(dir, "cache")}/`;
        const { deps } = fake();
        expect(stackControl("searxng", "status", deps).message).not.toMatch(/refusing/);
      });
    });

    it("holds the default location's per-user directory to the same rule", () => {
      // <tmp>/<brand>-<uid> is a name anyone can predict and create first, and
      // whoever owns it can swap the whole cache directory inside it.
      if (typeof process.getuid !== "function") return;
      const tmp = mkdtempSync(join(tmpdir(), "wi-stack-tmp-"));
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = tmp;
      delete process.env[envName("CACHE_DIR")];
      configure({ name: "webindex-tests", envPrefix: "WEBINDEX_TEST", cli: "webindex-tests" });
      try {
        const perUser = join(tmp, `webindex-tests-${process.getuid()}`);
        mkdirSync(perUser);
        chmodSync(perUser, 0o777);
        expect(stackControl("searxng", "status", fake().deps).message).toMatch(/refusing to run docker.*writable by anyone/);
        chmodSync(perUser, 0o700);
        expect(stackControl("searxng", "status", fake().deps).code).toBe(0);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("refuses a default per-user directory that is a symbolic link", () => {
      // Nobody chose <tmp>/<brand>-<uid>, so nobody vouched for a link there:
      // another user can plant it pointing at a directory the caller owns —
      // every check below it then passes — and, owning the link in a sticky
      // /tmp, re-point it between the check and docker reading the file.
      if (typeof process.getuid !== "function") return;
      const tmp = mkdtempSync(join(tmpdir(), "wi-stack-tmp-"));
      const mine = mkdtempSync(join(tmpdir(), "wi-stack-mine-"));
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = tmp;
      delete process.env[envName("CACHE_DIR")];
      configure({ name: "webindex-tests", envPrefix: "WEBINDEX_TEST", cli: "webindex-tests" });
      try {
        const perUser = join(tmp, `webindex-tests-${process.getuid()}`);
        symlinkSync(mine, perUser);
        // As root the link can belong to someone else, as the attacker's would.
        if (process.getuid() === 0) lchownSync(perUser, 4242, 4242);
        const { calls, deps } = fake();
        const r = stackControl("searxng", "status", deps);
        expect(r.code).toBe(1);
        expect(r.message).toMatch(/refusing to run docker.*symbolic link/);
        expect(calls.filter((c) => c.includes("compose"))).toEqual([]);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
        rmSync(tmp, { recursive: true, force: true });
        rmSync(mine, { recursive: true, force: true });
      }
    });

    it("still follows a cache dir the caller named through a symbolic link", () => {
      // `<PREFIX>_CACHE_DIR=~/.cache/x` where x is a link the caller made is a
      // choice, and the walk ends at it.
      withCacheDir((dir) => {
        mkdirSync(join(dir, "real"));
        symlinkSync(join(dir, "real"), join(dir, "link"));
        process.env[envName("CACHE_DIR")] = join(dir, "link");
        const { calls, deps } = fake();
        expect(stackControl("searxng", "status", deps).code).toBe(0);
        expect(argvOf(calls, "ps")).toBeDefined();
      });
    });
  });

  it("names the consumer's command, not the engine's", () => {
    const { deps } = fake({ missingDocker: true });
    expect(stackControl("searxng", "up", deps).message.startsWith("webindex-tests searxng:")).toBe(true);
  });
});

// `firecrawl up|down|status` drives Firecrawl Local — one binary, no Docker —
// when it is installed or chosen. Every host effect is faked: the spawn, the
// HTTP probe of :3002, the signal and the process table.
describe("stackControl with Firecrawl Local", () => {
  const LOCAL = JSON.stringify({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });
  const pidFile = () => join(cacheDir(), "firecrawl-local", "serve.pid");

  function local(
    over: {
      onPath?: boolean;
      /** What /health answers before a start (one attempt), and after (the wait). */
      before?: LocalProbe;
      after?: LocalProbe;
      root?: LocalProbe;
      /** pid → command line of the running processes. */
      procs?: Record<number, string>;
    } = {},
  ) {
    const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; logPath: string }[] = [];
    const killed: number[] = [];
    const probes: { url: string; waitMs: number }[] = [];
    const docker: string[][] = [];
    const procs: Record<number, string> = { ...over.procs };
    const deps: StackDeps = {
      has: (cmd) => (cmd === "firecrawl-local" ? over.onPath !== false : true),
      run: (cmd, args) => {
        docker.push([cmd, ...args]);
        return { ok: true, stdout: "", stderr: "" };
      },
      spawnDetached: (cmd, args, opts) => {
        spawned.push({ cmd, args, ...opts });
        procs[4242] = "firecrawl-local serve --port 3002";
        return { pid: 4242 };
      },
      probe: (url, waitMs) => {
        probes.push({ url, waitMs });
        if (url.endsWith("/")) return over.root;
        return waitMs > 0 ? over.after : over.before;
      },
      kill: (pid) => {
        killed.push(pid);
        delete procs[pid];
        return true;
      },
      commandOf: (pid) => procs[pid],
      // No binary on PATH unless a case says so: `status` would otherwise run
      // the developer's own firecrawl-local for its version.
      which: () => undefined,
    };
    return { deps, spawned, killed, probes, docker };
  }
  const json = (body: string): LocalProbe => ({ status: 200, contentType: "application/json", body });

  it("picks Firecrawl Local in auto when it is on PATH, and Docker when it is not", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "auto";
    expect(firecrawlStackEngine(local().deps)).toBe("local");
    expect(firecrawlStackEngine(local({ onPath: false }).deps)).toBe("docker");
    const viaDocker = local({ onPath: false });
    stackControl("firecrawl", "status", viaDocker.deps);
    expect(viaDocker.docker.some((c) => c.includes("ps"))).toBe(true);
    process.env[envName("FIRECRAWL_ENGINE")] = "podman";
    const bad = stackControl("firecrawl", "up", local().deps);
    expect(bad.code).toBe(1);
    expect(bad.message).toContain(`${envName("FIRECRAWL_ENGINE")}=podman is not one of auto, local, docker`);
  });

  it("starts it detached with the cloud off, keeps its pid, and waits for /health", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const f = local({ after: json(LOCAL) });
    const r = stackControl("firecrawl", "up", f.deps);
    expect(r.code).toBe(0);
    expect(f.spawned).toHaveLength(1);
    expect(f.spawned[0]).toMatchObject({ cmd: "firecrawl-local", args: ["serve", "--port", "3002"] });
    expect(f.spawned[0]!.env.FIRECRAWL_CLOUD).toBe("off");
    expect(f.spawned[0]!.logPath).toBe(join(cacheDir(), "firecrawl-local", "serve.log"));
    expect(readFileSync(pidFile(), "utf8").trim()).toBe("4242");
    expect(f.probes.find((p) => p.waitMs > 0)?.url).toBe("http://127.0.0.1:3002/health");
    expect(r.message).toContain("firecrawl-local 0.1.1 is up (:3002, pid 4242)");
    expect(r.message).toContain("cloud:   off");
    // No Docker anywhere near it.
    expect(f.docker).toEqual([]);
    rmSync(pidFile(), { force: true });
  });

  it("stops a start that never answered, and points at its log", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const f = local({ after: undefined });
    const r = stackControl("firecrawl", "up", f.deps);
    expect(r.code).toBe(1);
    expect(f.killed).toEqual([4242]);
    expect(existsSync(pidFile())).toBe(false);
    expect(r.message).toContain("serve.log");
  });

  it("says it is not installed rather than falling back to something else", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const f = local({ onPath: false });
    const r = stackControl("firecrawl", "up", f.deps);
    expect(r.code).toBe(1);
    expect(r.message).toContain("cargo install firecrawl-local");
    expect(r.message).toContain(`${envName("FIRECRAWL_ENGINE")}=docker`);
    expect(f.spawned).toEqual([]);
  });

  it("does not start a second one, and names the other engine when it holds the port", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const running = local({ before: json(LOCAL) });
    const again = stackControl("firecrawl", "up", running.deps);
    expect(again.code).toBe(0);
    expect(again.message).toContain("already up");
    expect(again.message).toContain("not started by webindex-tests");
    expect(running.spawned).toEqual([]);

    const docker = local({
      before: { status: 404, body: "Cannot GET /health", contentType: "text/html" },
      root: { status: 200, body: "SCRAPERS-JS: Hello, world!", contentType: "text/plain" },
    });
    const held = stackControl("firecrawl", "up", docker.deps);
    expect(held.code).toBe(1);
    expect(held.message).toContain("held by the self-hosted Firecrawl (Docker)");
    expect(held.message).toContain(`${envName("FIRECRAWL_ENGINE")}=docker webindex-tests firecrawl down`);
    expect(docker.spawned).toEqual([]);

    const app = local({
      before: { status: 200, body: "<html>vite</html>", contentType: "text/html" },
      root: { status: 200, body: "<html>vite</html>", contentType: "text/html" },
    });
    expect(stackControl("firecrawl", "up", app.deps).message).toContain("held by another program, not Firecrawl");
  });

  it("stops only the process it started, and only while that is still firecrawl-local", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    mkdirSync(dirname(pidFile()), { recursive: true });
    writeFileSync(pidFile(), "777\n");
    const ours = local({ procs: { 777: "/usr/local/bin/firecrawl-local serve --port 3002" } });
    const r = stackControl("firecrawl", "down", ours.deps);
    expect(r).toEqual({ message: "webindex-tests firecrawl: stopped firecrawl-local (pid 777).", code: 0 });
    expect(ours.killed).toEqual([777]);
    expect(existsSync(pidFile())).toBe(false);

    // The pid now belongs to another program: never signalled, file dropped.
    writeFileSync(pidFile(), "778\n");
    const reused = local({ procs: { 778: "/usr/bin/vim" } });
    expect(stackControl("firecrawl", "down", reused.deps).message).toContain("not running");
    expect(reused.killed).toEqual([]);
    expect(existsSync(pidFile())).toBe(false);

    // One somebody else started is theirs to stop.
    const theirs = local({ before: json(LOCAL) });
    const t = stackControl("firecrawl", "down", theirs.deps);
    expect(t.code).toBe(1);
    expect(t.message).toContain("was not started by webindex-tests");
    expect(theirs.killed).toEqual([]);
  });

  it("reports what answers on the port, and whether its cloud is known to be off", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    expect(stackControl("firecrawl", "status", local().deps)).toEqual({ message: "webindex-tests firecrawl: firecrawl-local is not running.", code: 0 });
    mkdirSync(dirname(pidFile()), { recursive: true });
    writeFileSync(pidFile(), "900\n");
    const ours = local({ before: json(LOCAL), procs: { 900: "firecrawl-local serve --port 3002" } });
    expect(firecrawlLocalPid(ours.deps)).toBe(900);
    const s = stackControl("firecrawl", "status", ours.deps);
    expect(s.code).toBe(0);
    expect(s.message).toContain("firecrawl-local 0.1.1 answering at http://127.0.0.1:3002 — started by webindex-tests (pid 900), cloud off");
    // A Local this engine started is still the one `down` must reach, even
    // with the binary gone from PATH.
    process.env[envName("FIRECRAWL_ENGINE")] = "auto";
    expect(firecrawlStackEngine(local({ onPath: false, procs: { 900: "firecrawl-local serve" } }).deps)).toBe("local");
    rmSync(pidFile(), { force: true });
  });

  it("leaves `stack` and combinations on Docker", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const f = local({ after: json(LOCAL) });
    expect(stackControl("all", "status", f.deps).code).toBe(0);
    expect(f.spawned).toEqual([]);
    expect(f.probes).toEqual([]);
    expect(f.docker.some((c) => c.includes("ps"))).toBe(true);
  });
});
