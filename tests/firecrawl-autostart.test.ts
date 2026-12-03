import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { cacheDir } from "../src/cache.js";
import {
  type AutostartDeps,
  autostartFirecrawlLocal,
  firecrawlAutostartSetting,
  firecrawlAutostartState,
  firecrawlLocalAutoStarted,
  firecrawlLocalPid,
  type LocalProbe,
  resetFirecrawlAutostart,
  stackControl,
} from "../src/stack.js";

// Starting Firecrawl Local on first use. Every host effect is faked — the
// PATH lookup, the detached spawn, /health, the process table — so what is
// asserted is when a server is started, what is started, what is recorded, and
// that a lost race or a failure is never paid for twice in a burst.

const LOCAL = JSON.stringify({ status: "ok", engine: "firecrawl-local", version: "0.1.1" });
const json = (body: string): LocalProbe => ({ status: 200, contentType: "application/json", body });
const pidFile = () => join(cacheDir(), "firecrawl-local", "serve.pid");

beforeEach(() => {
  resetFirecrawlAutostart();
  rmSync(pidFile(), { force: true });
  // tests/setup.ts turns it off and pins the Docker stack; these cases mean it on.
  delete process.env[envName("FIRECRAWL_AUTOSTART")];
  process.env[envName("FIRECRAWL_ENGINE")] = "auto";
});
afterEach(() => {
  resetFirecrawlAutostart();
  rmSync(pidFile(), { force: true });
  vi.restoreAllMocks();
});

/**
 * A fake host. `serves`: who answers /health — nobody, the server once it is
 * spawned (`spawned`), or somebody else from the start or once ours exited.
 * `exits`: the spawned server dies at once (it lost the port).
 */
function host(over: { onPath?: boolean; serves?: "nobody" | "spawned" | "already" | "winner"; exits?: boolean; procs?: Record<number, string> } = {}) {
  const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; logPath: string }[] = [];
  const which: string[] = [];
  const procs: Record<number, string> = { ...over.procs };
  let health = 0;
  const serves = over.serves ?? "spawned";
  const deps: AutostartDeps = {
    has: (cmd) => {
      which.push(cmd);
      return over.onPath !== false;
    },
    spawnDetached: (cmd, args, opts) => {
      spawned.push({ cmd, args, ...opts });
      if (!over.exits) procs[4242] = "firecrawl-local serve --port 3002";
      return { pid: 4242 };
    },
    commandOf: (pid) => procs[pid],
    alive: (pid) => procs[pid] !== undefined,
    health: async () => {
      health++;
      if (serves === "already") return json(LOCAL);
      if (serves === "spawned" && procs[4242]) return json(LOCAL);
      if (serves === "winner" && spawned.length) return json(LOCAL);
      return undefined;
    },
    waitMs: 200,
    pollMs: 5,
  };
  return { deps, spawned, which, procs, healthCalls: () => health };
}

describe("autostartFirecrawlLocal", () => {
  it("starts the same server `firecrawl up` starts, records it as started on first use, and waits for /health", async () => {
    const h = host();
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r).toEqual({ answered: true, pid: 4242 });
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0]).toMatchObject({ cmd: "firecrawl-local", args: ["serve", "--port", "3002"] });
    expect(h.spawned[0]!.env.FIRECRAWL_CLOUD).toBe("off");
    expect(h.spawned[0]!.logPath).toBe(join(cacheDir(), "firecrawl-local", "serve.log"));
    expect(readFileSync(pidFile(), "utf8")).toBe("4242\nauto\n");
    // The shared pid file: `firecrawl down|status` and doctor see it as theirs.
    expect(firecrawlLocalPid({ commandOf: h.deps.commandOf })).toBe(4242);
    expect(firecrawlLocalAutoStarted({ commandOf: h.deps.commandOf })).toBe(true);
    const status = stackControl("firecrawl", "status", { has: () => true, probe: () => json(LOCAL), commandOf: h.deps.commandOf, which: () => undefined });
    expect(status.message).toContain("started by webindex-tests on first use (pid 4242), cloud off");
  });

  it("starts nothing when the binary is not on PATH, and asks once per window", async () => {
    const h = host({ onPath: false });
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r.answered).toBe(false);
    expect(r.why).toContain("not on PATH");
    expect(h.spawned).toEqual([]);
    // Memoised, failure included: the burst that follows pays nothing.
    const again = await autostartFirecrawlLocal(h.deps);
    expect(again).toEqual(r);
    expect(h.which).toEqual(["firecrawl-local"]);
    // A window later it is tried again.
    const t = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(t + 31_000);
    await autostartFirecrawlLocal(h.deps);
    expect(h.which).toEqual(["firecrawl-local", "firecrawl-local"]);
  });

  it("memoises a start that failed, so a burst of pages starts at most one server", async () => {
    const h = host({ serves: "nobody", exits: true });
    const [a, b] = await Promise.all([autostartFirecrawlLocal(h.deps), autostartFirecrawlLocal(h.deps)]);
    expect(a.answered).toBe(false);
    expect(a.why).toContain("exited at once");
    expect(a.why).toContain("serve.log");
    expect(b).toEqual(a);
    await autostartFirecrawlLocal(h.deps);
    expect(h.spawned).toHaveLength(1);
    // Its claim released: the next attempt is not told a start is under way.
    expect(existsSync(pidFile())).toBe(false);
  });

  it.each([
    ["FIRECRAWL_AUTOSTART", "0"],
    ["FIRECRAWL_AUTOSTART", "off"],
    ["FIRECRAWL_AUTOSTART", "false"],
    ["FIRECRAWL_ENGINE", "docker"],
  ])("is off with %s=%s", async (name, value) => {
    process.env[envName(name)] = value;
    const h = host();
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r.answered).toBe(false);
    expect(r.why).toContain(`${envName(name)}=${value}`);
    expect(h.spawned).toEqual([]);
    expect(h.which).toEqual([]);
    expect(firecrawlAutostartSetting().enabled).toBe(false);
  });

  it("is on by default, with the engine on auto or local", () => {
    expect(firecrawlAutostartSetting()).toEqual({ enabled: true });
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    process.env[envName("FIRECRAWL_AUTOSTART")] = "1";
    expect(firecrawlAutostartSetting()).toEqual({ enabled: true });
    expect(firecrawlAutostartState({ has: () => false })).toEqual({ enabled: true, binary: false });
    process.env[envName("FIRECRAWL_AUTOSTART")] = "no";
    expect(firecrawlAutostartState({ has: () => true })).toEqual({ enabled: false, why: `${envName("FIRECRAWL_AUTOSTART")}=no`, binary: true });
  });

  it("starts nothing when something already answers on the port", async () => {
    const h = host({ serves: "already" });
    expect(await autostartFirecrawlLocal(h.deps)).toEqual({ answered: true });
    expect(h.spawned).toEqual([]);
    expect(existsSync(pidFile())).toBe(false);
  });

  it("loses a port race quietly: its server exits, the claim is released, and the winner is used", async () => {
    // Another process (`firecrawl up` in another shell) bound :3002 first.
    const h = host({ serves: "winner", exits: true });
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r).toEqual({ answered: true });
    expect(h.spawned).toHaveLength(1);
    expect(existsSync(pidFile())).toBe(false);
  });

  it("waits for a start another process has claimed rather than starting a second server", async () => {
    // A server this engine started is running but not answering yet.
    mkdirSync(dirname(pidFile()), { recursive: true });
    writeFileSync(pidFile(), "777\nauto\n");
    let calls = 0;
    const h = host({ serves: "nobody", procs: { 777: "firecrawl-local serve --port 3002" } });
    h.deps.health = async () => (++calls > 2 ? json(LOCAL) : undefined);
    expect(await autostartFirecrawlLocal(h.deps)).toEqual({ answered: true });
    expect(h.spawned).toEqual([]);
    expect(readFileSync(pidFile(), "utf8")).toBe("777\nauto\n");

    // An empty claim, fresh: another process between claiming and writing its pid.
    resetFirecrawlAutostart();
    writeFileSync(pidFile(), "");
    const fresh = host({ serves: "nobody" });
    const r = await autostartFirecrawlLocal(fresh.deps);
    expect(r.answered).toBe(false);
    expect(r.why).toContain("starting elsewhere");
    expect(fresh.spawned).toEqual([]);
  });

  it("reclaims a pid file whose process is gone", async () => {
    mkdirSync(dirname(pidFile()), { recursive: true });
    writeFileSync(pidFile(), "778\n");
    const h = host({ procs: { 778: "/usr/bin/vim" } });
    expect(await autostartFirecrawlLocal(h.deps)).toEqual({ answered: true, pid: 4242 });
    expect(readFileSync(pidFile(), "utf8")).toBe("4242\nauto\n");
  });

  it("leaves a server that is slow to answer running and recorded, and never signals anything", async () => {
    const h = host({ serves: "nobody" });
    const r = await autostartFirecrawlLocal(h.deps);
    expect(r.answered).toBe(false);
    expect(r.pid).toBe(4242);
    expect(r.why).toContain("left running");
    expect(h.procs[4242]).toBeDefined();
    expect(readFileSync(pidFile(), "utf8")).toBe("4242\nauto\n");
  });

  it("is overwritten by `firecrawl up`, which records no auto-start", () => {
    process.env[envName("FIRECRAWL_ENGINE")] = "local";
    const procs: Record<number, string> = {};
    const r = stackControl("firecrawl", "up", {
      has: () => true,
      spawnDetached: () => {
        procs[4243] = "firecrawl-local serve --port 3002";
        return { pid: 4243 };
      },
      probe: (_url, waitMs) => (waitMs > 0 ? json(LOCAL) : undefined),
      commandOf: (pid) => procs[pid],
    });
    expect(r.code).toBe(0);
    expect(r.message).toContain("--firecrawl off opts out of both");
    expect(r.message).toContain(`${envName("FIRECRAWL_AUTOSTART")}=0`);
    expect(r.message).not.toMatch(/webindex-tests crawl/);
    expect(firecrawlLocalAutoStarted({ commandOf: (pid) => procs[pid] })).toBe(false);
  });
});
