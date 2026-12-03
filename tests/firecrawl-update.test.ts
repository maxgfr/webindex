import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { cacheDir } from "../src/cache.js";
import { FIRECRAWL_DEFAULT_BASE, firecrawlReady, resetFirecrawlProbeCache } from "../src/firecrawl.js";
import {
  FIRECRAWL_IMAGE_DIGEST,
  FIRECRAWL_IMAGE_TAG,
  FIRECRAWL_LOCAL_VERSION,
  FIRECRAWL_PLAYWRIGHT_DIGEST,
  FIRECRAWL_POSTGRES_DIGEST,
} from "../src/firecrawl-pins.js";
import {
  type AutostartDeps,
  autostartFirecrawlLocal,
  compareVersions,
  firecrawlAutoupdateSetting,
  firecrawlLocalInstalled,
  firecrawlLocalUpdateState,
  keepFirecrawlLocalCurrent,
  type LocalProbe,
  resetFirecrawlAutostart,
  type StackRun,
  stackControl,
} from "../src/stack.js";
import { installFetchMock } from "./fetchmock.js";

// Keeping Firecrawl Local at the version CI validated: the background install,
// the restart of a server this engine started, and what doctor reads. Every
// host effect is faked — PATH, mtimes, `--version`, the detached spawn, the
// process table, /health — so no case runs cargo or any real binary. The
// versions are relative to the pin, so a pin bump changes nothing here.

const PIN = FIRECRAWL_LOCAL_VERSION;
const OLDER = "0.0.0";
const NEWER = "999.0.0";
const CARGO_HOME = "/fake/cargo";
const BIN = `${CARGO_HOME}/bin/firecrawl-local`;
const CARGO = `${CARGO_HOME}/bin/cargo`;

const dir = () => join(cacheDir(), "firecrawl-local");
const pidFile = () => join(dir(), "serve.pid");
const lockFile = () => join(dir(), "update.lock");
const stateFile = () => join(dir(), "update.json");
const health = (version: string): LocalProbe => ({
  status: 200,
  contentType: "application/json",
  body: JSON.stringify({ status: "ok", engine: "firecrawl-local", version }),
});

function clean(): void {
  for (const f of [pidFile(), lockFile(), stateFile()]) rmSync(f, { force: true });
}

beforeEach(() => {
  resetFirecrawlAutostart();
  clean();
  // tests/setup.ts turns both off and pins the Docker stack; these cases mean them on.
  delete process.env[envName("FIRECRAWL_AUTOSTART")];
  delete process.env[envName("FIRECRAWL_AUTOUPDATE")];
  process.env[envName("FIRECRAWL_ENGINE")] = "auto";
  vi.stubEnv("CARGO_HOME", CARGO_HOME);
  vi.stubEnv("CARGO_INSTALL_ROOT", "");
});
afterEach(() => {
  resetFirecrawlAutostart();
  clean();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/**
 * A fake machine. `installed`: what `firecrawl-local --version` says (changing
 * it bumps the mtime, as cargo replacing the binary does). `running`: what
 * answers /health, if anything. `ours`: the pid file names the running server.
 */
function machine(
  over: { installed?: string; bin?: string; cargo?: boolean; running?: string; ours?: "auto" | "up"; stops?: boolean; versionRuns?: { n: number } } = {},
) {
  const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; logPath: string }[] = [];
  const killed: number[] = [];
  const procs: Record<number, string> = {};
  const m = { installed: over.installed ?? PIN, running: over.running, mtime: 1 };
  const bin = over.bin ?? BIN;
  if (over.ours) {
    procs[900] = `${bin} serve --port 3002`;
    mkdirSync(dir(), { recursive: true });
    writeFileSync(pidFile(), over.ours === "auto" ? "900\nauto\n" : "900\n");
  }
  let nextPid = 4242;
  const deps: AutostartDeps = {
    has: () => true,
    which: (cmd) => (cmd === "firecrawl-local" ? bin : cmd === "cargo" && over.cargo !== false ? CARGO : undefined),
    mtimeOf: () => m.mtime,
    run: (cmd, args): StackRun => {
      if (over.versionRuns) over.versionRuns.n++;
      expect([cmd, ...args]).toEqual([bin, "--version"]);
      return { ok: true, stdout: `firecrawl-local ${m.installed}\n`, stderr: "" };
    },
    spawnDetached: (cmd, args, opts) => {
      spawned.push({ cmd, args, ...opts });
      const pid = nextPid++;
      if (cmd === "firecrawl-local") {
        procs[pid] = "firecrawl-local serve --port 3002";
        m.running = m.installed;
      }
      return { pid };
    },
    commandOf: (pid) => procs[pid],
    alive: (pid) => procs[pid] !== undefined,
    kill: (pid) => {
      killed.push(pid);
      if (over.stops !== false) {
        delete procs[pid];
        m.running = undefined;
      }
      return true;
    },
    health: async () => (m.running ? health(m.running) : undefined),
    waitMs: 200,
    pollMs: 5,
  };
  const installs = () => spawned.filter((s) => s.cmd === process.execPath);
  const serves = () => spawned.filter((s) => s.cmd === "firecrawl-local");
  return { deps, spawned, installs, serves, killed, procs, m };
}

describe("compareVersions", () => {
  it.each([
    ["0.1.1", "0.1.1", 0],
    ["0.1.0", "0.1.1", -1],
    ["0.2.0", "0.1.9", 1],
    ["0.10.0", "0.9.0", 1],
    ["1.0.0", "0.99.99", 1],
    ["firecrawl-local 0.1.1", "0.1.1", 0],
    ["v0.1.2", "0.1.1", 1],
    ["0.2.0-rc.1", "0.2.0", -1],
    ["0.2.0", "0.2.0-rc.1", 1],
    ["0.2.0-rc.1", "0.2.0-rc.2", 0],
    ["0.2.0-rc.1", "0.1.9", 1],
    ["0.1.1+build.5", "0.1.1", 0],
  ])("%s vs %s → %i", (a, b, want) => {
    expect(compareVersions(a, b)).toBe(want);
  });

  it("has no answer without an x.y.z", () => {
    expect(compareVersions("", "0.1.1")).toBeUndefined();
    expect(compareVersions("0.1", "0.1.1")).toBeUndefined();
    expect(compareVersions("0.1.1", "latest")).toBeUndefined();
  });
});

describe("firecrawlLocalInstalled", () => {
  it("reads --version once, and again only when the binary's mtime changes", () => {
    const runs = { n: 0 };
    const h = machine({ installed: OLDER, versionRuns: runs });
    expect(firecrawlLocalInstalled(h.deps)).toEqual({ path: BIN, version: OLDER });
    expect(firecrawlLocalInstalled(h.deps)).toEqual({ path: BIN, version: OLDER });
    expect(runs.n).toBe(1);
    // cargo replaced it.
    h.m.installed = PIN;
    h.m.mtime = 2;
    expect(firecrawlLocalInstalled(h.deps)).toEqual({ path: BIN, version: PIN });
    expect(runs.n).toBe(2);
  });

  it("is undefined off PATH, and has no version when --version says none", () => {
    expect(firecrawlLocalInstalled({ which: () => undefined })).toBeUndefined();
    const silent = firecrawlLocalInstalled({ which: () => BIN, mtimeOf: () => 1, run: () => ({ ok: false, stdout: "", stderr: "boom" }) });
    expect(silent).toEqual({ path: BIN });
  });
});

describe("firecrawlAutoupdateSetting", () => {
  it("is on by default, and off by its own variable or whatever turns the auto-start off", () => {
    expect(firecrawlAutoupdateSetting()).toEqual({ enabled: true });
    for (const v of ["0", "off", "false", "no"]) {
      process.env[envName("FIRECRAWL_AUTOUPDATE")] = v;
      expect(firecrawlAutoupdateSetting()).toEqual({ enabled: false, why: `${envName("FIRECRAWL_AUTOUPDATE")}=${v}` });
    }
    delete process.env[envName("FIRECRAWL_AUTOUPDATE")];
    process.env[envName("FIRECRAWL_AUTOSTART")] = "0";
    expect(firecrawlAutoupdateSetting()).toEqual({ enabled: false, why: `${envName("FIRECRAWL_AUTOSTART")}=0` });
    delete process.env[envName("FIRECRAWL_AUTOSTART")];
    process.env[envName("FIRECRAWL_ENGINE")] = "docker";
    expect(firecrawlAutoupdateSetting()).toEqual({ enabled: false, why: `${envName("FIRECRAWL_ENGINE")}=docker` });
  });
});

describe("the background install", () => {
  it("installs the pinned version, detached, when an older cargo-installed binary is on PATH — and the start goes on meanwhile", async () => {
    const h = machine({ installed: OLDER });
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r).toEqual({ answered: true, pid: 4243 });
    // The server started is the binary there now.
    expect(h.serves()).toHaveLength(1);
    expect(h.installs()).toHaveLength(1);
    const install = h.installs()[0]!;
    expect(install.args[0]).toBe("-e");
    expect(install.args.slice(2)).toEqual([CARGO, PIN, stateFile(), lockFile(), String(25 * 60 * 1000)]);
    expect(install.args[1]).toContain('["install", "firecrawl-local", "--version", version, "--locked"]');
    expect(install.logPath).toBe(join(dir(), "update.log"));
    expect(install.env).toBe(process.env);
    // Claimed, and recorded as tried.
    expect(existsSync(lockFile())).toBe(true);
    const attempt = JSON.parse(readFileSync(stateFile(), "utf8"));
    expect(attempt.version).toBe(PIN);
    expect(attempt.ok).toBeUndefined();
    // Doctor's view while it runs.
    const state = firecrawlLocalUpdateState({ running: OLDER, ours: true }, h.deps);
    expect(state.state).toBe("updating");
    expect(state.summary).toBe(
      `firecrawl-local ${OLDER} running, ${OLDER} installed, ${PIN} validated — updating in background (log ${join(dir(), "update.log")})`,
    );
  });

  it("tries a pinned version at most once a day, a failed attempt included, and one install at a time", async () => {
    const h = machine({ installed: OLDER, running: OLDER });
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toHaveLength(1);
    // Another process, the claim still held: nothing.
    resetFirecrawlAutostart();
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toHaveLength(1);
    // It finished and failed: the claim is gone, the day is not over.
    rmSync(lockFile());
    writeFileSync(stateFile(), JSON.stringify({ version: PIN, at: Date.now(), ok: false }));
    resetFirecrawlAutostart();
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toHaveLength(1);
    expect(firecrawlLocalUpdateState({ running: OLDER }, h.deps).state).toBe("update-failed");
    // A day later it is tried again.
    const t = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(t + 24 * 60 * 60 * 1000 + 1);
    resetFirecrawlAutostart();
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toHaveLength(2);
  });

  it("takes over a claim left by a crash, after 30 minutes", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(lockFile(), "");
    const h = machine({ installed: OLDER, running: OLDER });
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toEqual([]);
    const old = (Date.now() - 31 * 60 * 1000) / 1000;
    utimesSync(lockFile(), old, old);
    resetFirecrawlAutostart();
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toHaveLength(1);
  });

  it("never touches a binary cargo did not install, nor installs without cargo — and says what to run", async () => {
    const brew = machine({ installed: OLDER, bin: "/opt/homebrew/bin/firecrawl-local" });
    await autostartFirecrawlLocal(brew.deps);
    expect(brew.installs()).toEqual([]);
    expect(brew.serves()).toHaveLength(1);
    const s = firecrawlLocalUpdateState({}, brew.deps);
    expect(s.state).toBe("update-available");
    expect(s.manual).toContain("was not installed by cargo");
    expect(s.summary).toContain(
      `update: cargo install firecrawl-local --version ${PIN} --locked (/opt/homebrew/bin/firecrawl-local was not installed by cargo`,
    );

    resetFirecrawlAutostart();
    clean();
    const noCargo = machine({ installed: OLDER, cargo: false });
    await autostartFirecrawlLocal(noCargo.deps);
    expect(noCargo.installs()).toEqual([]);
    expect(firecrawlLocalUpdateState({}, noCargo.deps).summary).toContain("(cargo is not on PATH)");
  });

  it("follows CARGO_INSTALL_ROOT, which is where cargo would put it", async () => {
    vi.stubEnv("CARGO_INSTALL_ROOT", "/elsewhere");
    const h = machine({ installed: OLDER });
    await autostartFirecrawlLocal(h.deps);
    expect(h.installs()).toEqual([]);
  });

  it.each([
    ["the pinned version", PIN, "current"],
    ["a newer one", NEWER, "ahead"],
  ])("installs nothing over %s", async (_label, installed, state) => {
    const h = machine({ installed });
    await autostartFirecrawlLocal(h.deps);
    expect(h.installs()).toEqual([]);
    expect(existsSync(stateFile())).toBe(false);
    expect(firecrawlLocalUpdateState({}, h.deps).state).toBe(state);
  });

  it("installs nothing with auto-update off, and doctor gives the command instead", async () => {
    process.env[envName("FIRECRAWL_AUTOUPDATE")] = "0";
    const h = machine({ installed: OLDER });
    expect(await autostartFirecrawlLocal(h.deps)).toEqual({ answered: true, pid: 4242 });
    expect(h.installs()).toEqual([]);
    expect(await keepFirecrawlLocalCurrent(h.deps)).toEqual({ why: `auto-update is off (${envName("FIRECRAWL_AUTOUPDATE")}=0)` });
    expect(firecrawlLocalUpdateState({}, h.deps).summary).toBe(
      `firecrawl-local not running, ${OLDER} installed, ${PIN} validated — update: cargo install firecrawl-local --version ${PIN} --locked (auto-update off: ${envName("FIRECRAWL_AUTOUPDATE")}=0)`,
    );
  });

  it.skipIf(process.platform === "win32")("runs cargo detached, then records the outcome and releases the claim by itself", async () => {
    // The install script itself, against a fake cargo: the process that
    // started it may be gone by the time cargo is done.
    const tmp = mkdtempSync(join(tmpdir(), "webindex-fake-cargo-"));
    try {
      const cargo = join(tmp, "cargo");
      writeFileSync(cargo, '#!/bin/sh\necho "fake cargo $*"\nexit 0\n');
      chmodSync(cargo, 0o755);
      const h = machine({ installed: OLDER, running: OLDER });
      h.deps.which = (cmd) => (cmd === "cargo" ? cargo : BIN);
      await keepFirecrawlLocalCurrent(h.deps);
      const install = h.installs()[0]!;
      const r = spawnSync(process.execPath, install.args, { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`fake cargo install firecrawl-local --version ${PIN} --locked`);
      expect(r.stdout).toContain(`installed firecrawl-local ${PIN}`);
      expect(JSON.parse(readFileSync(stateFile(), "utf8"))).toMatchObject({ version: PIN, ok: true });
      expect(existsSync(lockFile())).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("the restart", () => {
  it("restarts a server it started on first use when the installed binary is newer, keeping it marked as such", async () => {
    const h = machine({ installed: PIN, running: OLDER, ours: "auto" });
    const r = await keepFirecrawlLocalCurrent(h.deps);
    expect(h.killed).toEqual([900]);
    expect(h.serves()).toHaveLength(1);
    expect(r).toMatchObject({ restarted: true, answered: true, pid: 4242 });
    expect(r.why).toContain(`restarted firecrawl-local ${OLDER} → ${PIN}`);
    expect(readFileSync(pidFile(), "utf8")).toBe("4242\nauto\n");
    expect(h.m.running).toBe(PIN);
  });

  it("keeps a server `firecrawl up` started marked as not started on first use", async () => {
    const h = machine({ installed: PIN, running: OLDER, ours: "up" });
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.killed).toEqual([900]);
    expect(readFileSync(pidFile(), "utf8")).toBe("4242\n");
  });

  it("never touches a server it did not start, and doctor says a restart is pending", async () => {
    const h = machine({ installed: PIN, running: OLDER });
    expect(await keepFirecrawlLocalCurrent(h.deps)).toEqual({ why: "not behind the validated version" });
    expect(h.killed).toEqual([]);
    expect(h.spawned).toEqual([]);
    const s = firecrawlLocalUpdateState({ running: OLDER, ours: false }, h.deps);
    expect(s.restartPending).toBe(true);
    expect(s.summary).toBe(
      `firecrawl-local ${OLDER} running, ${PIN} installed, ${PIN} validated — restart pending — not started by webindex-tests: restart it where it was started`,
    );
  });

  it("leaves a server alone when it is as new as the binary, or newer", async () => {
    for (const running of [PIN, NEWER]) {
      resetFirecrawlAutostart();
      clean();
      const h = machine({ installed: PIN, running, ours: "auto" });
      await keepFirecrawlLocalCurrent(h.deps);
      expect(h.killed).toEqual([]);
      expect(h.spawned).toEqual([]);
      expect(firecrawlLocalUpdateState({ running, ours: true }, h.deps).summary).toBe(`firecrawl-local ${running} running, ${PIN} installed, ${PIN} validated`);
    }
  });

  it("does not start a second server when the old one will not stop, and never escalates", async () => {
    const h = machine({ installed: PIN, running: OLDER, ours: "auto", stops: false });
    const r = await keepFirecrawlLocalCurrent(h.deps);
    expect(h.killed).toEqual([900]);
    expect(h.serves()).toEqual([]);
    expect(r.restarted).toBeUndefined();
    expect(r.why).toContain("did not stop");
    expect(readFileSync(pidFile(), "utf8")).toBe("900\nauto\n");
  }, 10_000);

  it("checks once per 30 s window", async () => {
    const h = machine({ installed: PIN, running: PIN, ours: "auto" });
    const health = vi.fn(h.deps.health!);
    h.deps.health = health;
    await keepFirecrawlLocalCurrent(h.deps);
    await keepFirecrawlLocalCurrent(h.deps);
    expect(health).toHaveBeenCalledTimes(1);
    const t = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(t + 31_000);
    await keepFirecrawlLocalCurrent(h.deps);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it("is off with the auto-start", async () => {
    process.env[envName("FIRECRAWL_AUTOSTART")] = "0";
    const h = machine({ installed: PIN, running: OLDER, ours: "auto" });
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.killed).toEqual([]);
    const s = firecrawlLocalUpdateState({ running: OLDER, ours: true }, h.deps);
    expect(s.summary).toContain("restart pending — `webindex-tests firecrawl down && webindex-tests firecrawl up`");
  });
});

describe("firecrawlReady keeps the answering Local current", () => {
  beforeEach(() => {
    resetFirecrawlProbeCache();
    delete process.env[envName("FIRECRAWL")];
    installFetchMock((url) =>
      url.startsWith(FIRECRAWL_DEFAULT_BASE) ? { status: 404, body: '{"success":false}', contentType: "application/json" } : undefined,
    );
  });
  afterEach(() => resetFirecrawlProbeCache());

  it("asks for the upkeep on the default base only, and not for a read that starts nothing", async () => {
    const upkeep = vi.fn(async () => ({}));
    const start = vi.fn(async () => ({ answered: false }));
    expect(await firecrawlReady(FIRECRAWL_DEFAULT_BASE, {}, start, upkeep)).toBe(true);
    expect(upkeep).toHaveBeenCalledTimes(1);
    expect(await firecrawlReady(FIRECRAWL_DEFAULT_BASE, { autostart: false }, start, upkeep)).toBe(true);
    expect(await firecrawlReady(FIRECRAWL_DEFAULT_BASE, { firecrawl: FIRECRAWL_DEFAULT_BASE }, start, upkeep)).toBe(true);
    expect(upkeep).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("treats a restart that did not answer as Firecrawl gone, for this page", async () => {
    const upkeep = vi.fn(async () => ({ restarted: true, answered: false }));
    expect(await firecrawlReady(FIRECRAWL_DEFAULT_BASE, {}, async () => ({ answered: false }), upkeep)).toBe(false);
  });
});

describe("the update files", () => {
  it("live beside the pid file, under the cache dir", () => {
    const s = firecrawlLocalUpdateState({}, { which: () => undefined });
    expect(s.log).toBe(join(cacheDir(), "firecrawl-local", "update.log"));
    expect(dirname(s.log)).toBe(dir());
    expect(s).toMatchObject({ state: "not-installed", validated: PIN, restartPending: false, ours: false });
    expect(s.summary).toBe(`firecrawl-local not running, not installed, ${PIN} validated — install: cargo install firecrawl-local --version ${PIN} --locked`);
  });
});

describe("an install that left the binary older", () => {
  it("is not retried within the day, and doctor gives the command instead of promising one", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(stateFile(), JSON.stringify({ version: PIN, at: Date.now(), ok: true }));
    const h = machine({ installed: OLDER, running: OLDER });
    await keepFirecrawlLocalCurrent(h.deps);
    expect(h.installs()).toEqual([]);
    const s = firecrawlLocalUpdateState({ running: OLDER }, h.deps);
    expect(s.state).toBe("update-available");
    expect(s.summary).toContain(`update: cargo install firecrawl-local --version ${PIN} --locked (last tried `);
  });
});

describe("`firecrawl status`", () => {
  it("adds the running, installed and validated versions once a binary is on PATH", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const h = machine({ installed: PIN, running: OLDER, ours: "auto" });
    const r = stackControl("firecrawl", "status", {
      has: () => true,
      probe: () => health(OLDER),
      commandOf: h.deps.commandOf,
      which: h.deps.which,
      mtimeOf: h.deps.mtimeOf,
      run: h.deps.run,
    });
    expect(r.code).toBe(0);
    expect(r.message).toContain(`\n  versions: firecrawl-local ${OLDER} running, ${PIN} installed, ${PIN} validated — restart pending — on next use`);
  });
});

// scripts/firecrawl-update.mjs rewrites src/firecrawl-pins.ts in CI: the file
// must stay one it reads back exactly, and the pure parts of the resolution
// must pick what a human would.
describe("scripts/firecrawl-update.mjs", () => {
  const root = join(import.meta.dirname, "..");
  const load = async () => (await import(pathToFileURL(join(root, "scripts", "firecrawl-update.mjs")).href)) as any;
  const text = () => readFileSync(join(root, "src", "firecrawl-pins.ts"), "utf8");

  it("reads the pins the engine exports, and rewrites only their values", async () => {
    const script = await load();
    const pins = script.readPins(text());
    expect(pins).toEqual({
      imageTag: FIRECRAWL_IMAGE_TAG,
      imageDigest: FIRECRAWL_IMAGE_DIGEST,
      playwrightDigest: FIRECRAWL_PLAYWRIGHT_DIGEST,
      postgresDigest: FIRECRAWL_POSTGRES_DIGEST,
      local: PIN,
    });
    const next = {
      imageTag: "99.1.2",
      imageDigest: `sha256:${"a".repeat(64)}`,
      playwrightDigest: `sha256:${"b".repeat(64)}`,
      postgresDigest: `sha256:${"c".repeat(64)}`,
      local: "9.9.9",
    };
    const out = script.renderPins(text(), next);
    expect(script.readPins(out)).toEqual(next);
    const before = text().split("\n");
    expect(out.split("\n").filter((line: string, i: number) => line !== before[i])).toHaveLength(5);
    // Never a half-resolved pin.
    expect(() => script.renderPins(text(), { ...next, imageDigest: "sha256:nope" })).toThrow(/FIRECRAWL_IMAGE_DIGEST/);
    expect(() => script.renderPins(text(), { ...next, local: undefined })).toThrow(/FIRECRAWL_LOCAL_VERSION/);
    expect(() => script.readPins(text().replace("FIRECRAWL_LOCAL_VERSION", "FIRECRAWL_LOCAL"))).toThrow(/FIRECRAWL_LOCAL_VERSION/);
  });

  it("picks the highest stable tag, follows the registry's next link, and titles the PR by what changed", async () => {
    const script = await load();
    expect(script.highestStable(["latest", "2.10.1-production", "2.9.0", "2.10.12", "2.10.2", "v3.0.0", "sha-abc", "2"])).toBe("2.10.12");
    expect(script.highestStable(["latest"])).toBeUndefined();
    expect(script.nextLink('</v2/firecrawl/firecrawl/tags/list?last=x&n=1000>; rel="next"', "https://ghcr.io")).toBe(
      "https://ghcr.io/v2/firecrawl/firecrawl/tags/list?last=x&n=1000",
    );
    expect(script.nextLink(null, "https://ghcr.io")).toBeUndefined();

    const current = script.readPins(text());
    expect(script.describe(current, current)).toEqual({ changed: false, parts: [], title: "", body: "" });
    const both = script.describe(current, { ...current, local: "9.9.9", imageTag: "99.0.0", imageDigest: `sha256:${"d".repeat(64)}` });
    expect(both.parts).toEqual(["local", "docker"]);
    expect(both.title).toBe("fix(firecrawl): update Firecrawl Local to 9.9.9 / update Firecrawl image to 99.0.0");
    expect(both.body).toContain(`| [${PIN}](https://crates.io/crates/firecrawl-local/${PIN}) | [9.9.9](https://crates.io/crates/firecrawl-local/9.9.9) |`);
    const sidecar = script.describe(current, { ...current, playwrightDigest: `sha256:${"e".repeat(64)}` });
    expect(sidecar).toMatchObject({ parts: ["docker"], title: "fix(firecrawl): refresh the Firecrawl image digests" });
  });
});
