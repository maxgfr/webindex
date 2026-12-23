// The login a clone URL holds: git gets it, and nobody who reads the process
// list or the clone's own files does. Against a real git server on loopback,
// with a git on PATH that writes down what it was started with.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { resetHaveCache, sh, shAsync } from "../src/exec.js";
import { ensureClone, ensureHistoryDepth, resetHistoryDepthCache, resolveRepo } from "../src/repo.js";

const USER = "ci-reader";
const PASSWORD = "p@ss:w/rd $HOME'\"`%";
const LOGIN = `${USER}:${encodeURIComponent(PASSWORD)}`;
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;

describe.skipIf(process.platform === "win32")("a login in the address of a repository", () => {
  let root: string;
  let origin: string;
  let started: string;
  let servers: Server[];

  const listen = async (server: Server): Promise<string> => {
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return `127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  /** A git server over HTTP (git's own CGI program) that lets USER in. */
  const forge = (seen: (string | undefined)[] = []): Promise<string> => {
    const backend = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
    return listen(
      createServer((req, res) => {
        seen.push(req.headers.authorization);
        if (req.headers.authorization !== BASIC) {
          res.writeHead(401, { "WWW-Authenticate": 'Basic realm="forge"' }).end();
          return;
        }
        const at = new URL(req.url!, "http://forge.test");
        const cgi = spawn(backend, {
          env: {
            ...process.env,
            GIT_PROJECT_ROOT: root,
            GIT_HTTP_EXPORT_ALL: "1",
            PATH_INFO: at.pathname,
            QUERY_STRING: at.search.slice(1),
            REQUEST_METHOD: req.method,
            CONTENT_TYPE: req.headers["content-type"] ?? "",
            HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
            GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
          },
        });
        const out: Buffer[] = [];
        cgi.stdout.on("data", (d: Buffer) => out.push(d));
        cgi.on("close", () => {
          const all = Buffer.concat(out);
          const end = all.indexOf("\r\n\r\n");
          const headers = all
            .subarray(0, end)
            .toString("latin1")
            .split("\r\n")
            .map((l) => l.split(/:\s*/, 2) as [string, string]);
          const status = Number(headers.find(([k]) => k === "Status")?.[1]?.slice(0, 3) ?? 200);
          res.writeHead(status, Object.fromEntries(headers.filter(([k]) => k !== "Status"))).end(all.subarray(end + 4));
        });
        req.pipe(cgi.stdin);
      }),
    );
  };
  const commit = (text: string) => {
    writeFileSync(join(origin, "README.md"), text);
    for (const args of [
      ["add", "-A"],
      ["commit", "-q", "-m", text],
    ])
      expect(sh("git", ["-C", origin, ...args]).ok).toBe(true);
  };
  /** Every file git keeps of a clone, in one string. */
  const kept = (dir: string): string =>
    (readdirSync(join(dir, ".git"), { recursive: true }) as string[])
      .map((f) => join(dir, ".git", f))
      .filter((f) => statSync(f).isFile())
      .map((f) => readFileSync(f, "latin1"))
      .join("\n");
  const secret = (text: string): string[] => [PASSWORD, encodeURIComponent(PASSWORD), BASIC.slice(6)].filter((s) => text.includes(s));

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "wi-login-")));
    servers = [];
    // A home of its own: no credential store of this machine is within reach.
    for (const dir of ["home", "bin", "clones", "acme/private.git"]) mkdirSync(join(root, dir), { recursive: true });
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    started = join(root, "started.log");
    writeFileSync(started, "");
    writeFileSync(join(root, "bin", "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${started}'\nexec '${git}' "$@"\n`);
    chmodSync(join(root, "bin", "git"), 0o755);
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "home"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "home", "gitconfig"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_ASKPASS", "");
    vi.stubEnv("SSH_ASKPASS", "");
    vi.stubEnv(envName("REPO_DIR"), join(root, "clones"));
    // What the user's own helper is asked, or handed to keep.
    writeFileSync(
      join(root, "home", "gitconfig"),
      `[user]\n\tname = T\n\temail = t@t.test\n[credential]\n\thelper = "!f() { echo \\"$1\\" >> '${join(root, "helper.log")}'; }; f"\n`,
    );
    origin = join(root, "acme/private.git");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["config", "uploadpack.allowFilter", "true"],
    ])
      expect(sh("git", ["-C", origin, ...args]).ok).toBe(true);
    commit("first");
    commit("second");
    vi.stubEnv("PATH", `${join(root, "bin")}${delimiter}${process.env.PATH}`);
    resetHaveCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    resetHaveCache();
    resetHistoryDepthCache();
    await Promise.all(servers.map((s) => new Promise((done) => s.close(done))));
    rmSync(root, { recursive: true, force: true });
  });

  it("clones, refreshes and deepens with it, and leaves it in no argument and no file", async () => {
    const host = await forge();
    const ref = resolveRepo(`http://${LOGIN}@${host}/acme/private`);
    const dir = await ensureClone(ref);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("second");
    commit("third");
    expect(await ensureClone(ref, { refresh: true })).toBe(dir);
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("third");
    expect(await ensureHistoryDepth(dir)).toEqual({ ok: true });
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("3");

    const argv = readFileSync(started, "utf8");
    expect(argv).toContain(`-- http://${host}/acme/private.git `);
    expect(argv).toMatch(/ fetch /);
    expect(secret(argv)).toEqual([]);
    expect(secret(kept(dir))).toEqual([]);
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toContain(`url = http://${host}/acme/private.git\n`);
    // Nor was the user's own helper asked, or given it to keep.
    expect(existsSync(join(root, "helper.log"))).toBe(false);
  });

  it("takes it out of a clone an earlier version made, and still refreshes that one", async () => {
    const host = await forge();
    const dir = await ensureClone(resolveRepo(`http://${LOGIN}@${host}/acme/private`));
    const config = join(dir, ".git", "config");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(/url = .*/, () => `url = "http://${LOGIN}@${host}/acme/private.git"`),
    );
    expect(secret(kept(dir))).not.toEqual([]);
    writeFileSync(started, "");
    commit("third");
    // Asked for by its plain address: what the clone held is all there is.
    await ensureClone(resolveRepo(`http://${host}/acme/private`), { refresh: true });
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("third");
    expect(secret(kept(dir))).toEqual([]);
    expect(secret(readFileSync(started, "utf8"))).toEqual([]);
  });

  it("leaves the settings of a repository that is not one of its clones as they are", async () => {
    const host = await forge();
    const dir = join(root, "work");
    expect((await shAsync("git", ["clone", "-q", "--depth", "1", `http://${LOGIN}@${host}/acme/private.git`, dir])).ok).toBe(true);
    const config = readFileSync(join(dir, ".git", "config"), "utf8");
    expect(config).toContain(`url = http://${LOGIN}@${host}/acme/private.git\n`);
    // The fetch fails, then succeeds with the login git finds there by itself.
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "none");
    expect(await ensureHistoryDepth(dir)).toMatchObject({ ok: false });
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(config);
    vi.stubEnv("GIT_ALLOW_PROTOCOL", "http");
    expect(await ensureHistoryDepth(dir)).toEqual({ ok: true });
    expect(sh("git", ["-C", dir, "rev-list", "--count", "HEAD"]).stdout.trim()).toBe("2");
    expect(readFileSync(join(dir, ".git", "config"), "utf8")).toBe(config);
  });

  it("is given to its own site only, a redirect's target not included", async () => {
    const seen: (string | undefined)[] = [];
    const other = await forge(seen);
    const host = await listen(createServer((req, res) => void res.writeHead(302, { location: `http://${other}${req.url}` }).end()));
    const err = await ensureClone(resolveRepo(`http://${LOGIN}@${host}/acme/private`)).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("git has no credentials for it");
    expect(secret(err!.message)).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter(Boolean)).toEqual([]);
  });

  it("changes nothing for an ssh address, a public one, or a user name alone", async () => {
    vi.stubEnv("GIT_SSH_COMMAND", "false");
    await expect(ensureClone(resolveRepo("ssh://git@forge.test:2222/acme/private"))).rejects.toThrow(/git clone failed/);
    await expect(ensureClone(resolveRepo("git@forge.test:acme/private"))).rejects.toThrow(/git clone failed/);
    const host = await forge();
    await expect(ensureClone(resolveRepo(`http://${host}/acme/private`))).rejects.toThrow(/git has no credentials for it/);
    const argv = readFileSync(started, "utf8");
    for (const url of ["ssh://git@forge.test:2222/acme/private.git", "git@forge.test:acme/private.git", `http://${host}/acme/private.git`])
      expect(argv).toContain(`-- ${url} `);
    // A name with no password is a question for the user's helper, as before.
    rmSync(join(root, "helper.log"), { force: true });
    writeFileSync(
      join(root, "home", "gitconfig"),
      `[credential]\n\thelper = "!f() { cat >> '${join(root, "helper.log")}'; echo password='${PASSWORD.replace(/'/g, "'\\''").replace(/(["\\])/g, "\\$1")}'; }; f"\n`,
    );
    await ensureClone(resolveRepo(`http://${USER}@${host}/acme/private`));
    expect(readFileSync(join(root, "helper.log"), "utf8")).toContain(`username=${USER}`);
  });
});
