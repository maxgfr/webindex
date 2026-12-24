import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { brand, env, envInt, envName, MAX_TIMER_MS, userTmpDir } from "./brand.js";
import { cacheMode, offlineRefusal } from "./cache-mode.js";
import { have, sh, shAsync } from "./exec.js";
import type { ForgeKind } from "./forge.js";
import { hostForgeKind, normalizeForgeHost } from "./forge-host.js";
import { openPrivateTmpDir } from "./private-dir.js";
import { slugify } from "./text.js";
import { DOT_SEGMENT } from "./shared.js";

// Naming a repository, and getting a working tree for it.
//
// Two consumers had this file, under the same names, and they had DIVERGED:
// one parsed any URL scheme (ssh://, git://, userinfo, ports), the other stopped
// at https. Same function, same purpose, different answers — which is what a
// fork does when nobody is watching, and neither ratchet could see it because
// the engine did not export a `resolveRepo` for them to shadow.

export interface RepoRef {
  /** Exactly what the caller passed. */
  raw: string;
  /** `github.com`, `local` for a directory, `generic` for unrecognisable text. */
  host: string;
  /** Owner, keeping GitLab subgroups intact ("group/subgroup"). */
  owner?: string;
  repo?: string;
  cloneUrl?: string;
  webUrl?: string;
  isLocal: boolean;
  /** Stable, filesystem-safe identity — the on-disk cache key. */
  slug: string;
}

/**
 * Where clones live: `<PREFIX>_REPO_DIR`, then the brand's declared `repoDir`,
 * then `<tmpdir>/<name>-<uid>/repos`.
 *
 * The brand tier is what lets a consumer that already had a clone cache adopt
 * this module at all. Without it, adopting moves every checkout: the clones the
 * tool made yesterday are orphaned under the old path and re-fetched under the
 * new one, and the cache commands still reading the old path report an empty
 * cache that is not empty.
 */
export function repoCacheRoot(): string {
  return env("REPO_DIR") ?? brand().repoDir ?? userTmpDir("repos");
}

/**
 * The clone cache root, once it may be used. A named one (`REPO_DIR`, or a
 * consumer's `repoDir`) is taken as given. The default sits under the shared
 * temp dir, at a path any local user can predict and create first: it is made
 * private (0700, whatever the umask — a clone of a private repository was
 * readable by every user of the machine), and refused when it or the per-user
 * directory above it is a link, another user's, or writable by others — a
 * tree planted under a slug was returned as the repository, and git then ran
 * inside it.
 */
function openRepoCache(): string {
  const root = repoCacheRoot();
  if (env("REPO_DIR") !== undefined || brand().repoDir !== undefined || typeof process.getuid !== "function") return root;
  const { refused } = openPrivateTmpDir(root, true);
  if (refused) throw new Error(`the clone cache is not used: ${refused}. Remove it, or set ${envName("REPO_DIR")} to a directory only you can write.`);
  return root;
}

// Each capped at what a timer can hold: past it, "wait a very long time" fires
// after 1 ms and every clone dies as it starts.
const cloneTimeoutMs = () => envInt("GIT_CLONE_TIMEOUT_MS", 300_000, 1000, MAX_TIMER_MS);
const fetchTimeoutMs = () => envInt("GIT_FETCH_TIMEOUT_MS", 120_000, 1000, MAX_TIMER_MS);
// Unshallowing a large repository is a full history transfer, so it gets its own
// (much larger) ceiling rather than the per-fetch one.
const historyTimeoutMs = () => envInt("GIT_HISTORY_TIMEOUT_MS", 300_000, 1000, MAX_TIMER_MS);

/**
 * Parse any repository identifier into a `RepoRef`. Accepts a local directory,
 * `https://host/owner/repo(.git)`, `ssh://`/`git://` URLs, `git@host:owner/repo`,
 * `host/owner/repo`, and the bare `owner/repo` shorthand (which means GitHub).
 * A URL copied from a browser names its repository, not the page within it.
 * `opts.kind` says which forge a self-hosted host runs, where its name does not.
 * `opts.local: false` reads the string as a remote only, without asking the
 * filesystem whether it names a directory — for a caller (a server others can
 * reach) whose answer must not say what exists on the machine.
 *
 * An unrecognisable seed becomes a `generic` ref with NO synthesised clone URL.
 * That matters: minting `https://github.com/<free text>.git` would turn "some
 * words the user typed" into a plausible-looking URL that 404s later, far from
 * where the mistake was made.
 */
export function resolveRepo(raw: string, opts: { kind?: ForgeKind; local?: boolean } = {}): RepoRef {
  const trimmed = raw.trim();

  // A local directory wins, so a caller can point at a checkout they already
  // have and stay offline. Guarded on non-empty: `resolve("")` is the current
  // working directory, and an empty seed must not silently mean "here".
  if (trimmed && opts.local !== false) {
    const asPath = resolve(trimmed);
    if (existsSync(asPath) && statSync(asPath).isDirectory()) {
      return { raw: trimmed, host: "local", isLocal: true, slug: `local-${slugify(`${basename(asPath)}-${asPath}`)}` };
    }
  }

  // `file:///path` is a real git remote — `git clone file://…` works and is how
  // you clone locally without the in-place semantics above. It has no host, so
  // the URL pattern below cannot match it, and it is NOT `isLocal`: a bare path
  // means "use this tree", a file:// URL means "clone from this tree".
  const p = filePath(trimmed);
  if (p !== undefined) {
    return {
      raw: trimmed,
      host: "file",
      ...(basename(p) ? { repo: basename(p) } : {}),
      cloneUrl: trimmed,
      isLocal: false,
      slug: `file-${repoSlug(p)}`,
    };
  }

  const generic = (): RepoRef => ({ raw: trimmed, host: "generic", isLocal: false, slug: slugify(trimmed) || "seed" });

  // How the clone URL is rebuilt: an http(s) or ssh remote keeps its transport
  // (userinfo and port included — a private repository may be reachable no
  // other way), the scp form keeps its user, and anything else becomes https.
  let transport:
    | { kind: "scp"; user: string; absolute: boolean }
    | { kind: "url"; scheme: "http" | "https" | "ssh"; userinfo?: string; port?: string }
    | { kind: "https" };
  let host: string;
  let rest: string; // everything after the host, not yet normalised

  // `user@host:path` — git's scp-like syntax, for any user (not only `git`).
  const scp = /^([\w.-]+)@([^:/]+):(.+)$/.exec(trimmed);
  // Any URL scheme, case-insensitive: scheme, userinfo, host, port, path.
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/]+)@)?([^/:?#]+)(?::(\d+))?\/(.+)$/i.exec(trimmed);
  const hostPath = /^([a-z0-9.-]+\.[a-z]{2,})\/(.+)$/i.exec(trimmed);

  if (scp) {
    // An absolute path (`git@host:/srv/git/p.git`) is not the same path read
    // from the ssh user's home (`git@host:srv/git/p.git`): the "/" is kept.
    transport = { kind: "scp", user: scp[1]!, absolute: scp[3]!.startsWith("/") };
    host = scp[2]!;
    rest = scp[3]!;
  } else if (url) {
    const scheme = url[1]!.toLowerCase();
    transport = /^(?:https?|ssh|git\+ssh|ssh\+git)$/.test(scheme)
      ? { kind: "url", scheme: scheme.startsWith("http") ? (scheme as "http" | "https") : "ssh", userinfo: url[2], port: url[4] }
      : { kind: "https" };
    host = url[3]!;
    rest = url[5]!;
  } else if (hostPath) {
    transport = { kind: "https" };
    host = hostPath[1]!;
    rest = hostPath[2]!;
  } else if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) {
    transport = { kind: "https" };
    host = "github.com";
    rest = trimmed;
  } else {
    return generic();
  }

  // git reads a user or host that begins with "-" as an OPTION to ssh
  // (`-oProxyCommand=…`), which is command execution. git itself refuses a
  // host like that; a user is refused here, before a clone URL can carry it.
  const user = transport.kind === "scp" ? transport.user : transport.kind === "url" ? transport.userinfo : undefined;
  if (host.startsWith("-") || user?.startsWith("-")) return generic();

  host = normalizeForgeHost(host);
  // The site an http(s) remote names is its host AND its port: on another port
  // it is another service, with its own web pages, API and token. (An ssh port
  // is how git reaches the forge, not which forge it is: it stays in the clone URL.)
  const web = transport.kind === "url" && transport.scheme !== "ssh" ? transport.scheme : "https";
  const port = transport.kind === "url" && transport.scheme !== "ssh" ? transport.port : undefined;
  const site = port && port !== (web === "http" ? "80" : "443") ? `${host}:${port}` : host;
  const segments = repoSegments(host, rest, opts.kind ?? hostForgeKind(site));
  if (!segments) return generic();
  const path = segments.join("/");
  const repo = segments[segments.length - 1];
  const owner = segments.length > 1 ? segments.slice(0, -1).join("/") : undefined;

  const cloneUrl =
    transport.kind === "scp"
      ? `${transport.user}@${host}:${transport.absolute ? "/" : ""}${path}.git`
      : transport.kind === "url"
        ? `${transport.scheme}://${transport.userinfo ? `${transport.userinfo}@` : ""}${host}${transport.port ? `:${transport.port}` : ""}/${path}.git`
        : `https://${host}/${path}.git`;

  return {
    raw: trimmed,
    host: site,
    ...(owner ? { owner } : {}),
    ...(repo ? { repo } : {}),
    cloneUrl,
    webUrl: site === host ? `https://${host}/${path}` : `${web}://${site}/${path}`,
    isLocal: false,
    slug: repoSlug(`${site}/${path}`),
  };
}

/** The repository path of a `file:///path(.git)` remote, or undefined for anything else. */
function filePath(url: string): string | undefined {
  const file = /^file:\/\/(\/.*)$/.exec(url);
  return file ? trimRuns(file[1]!.replace(/\.git$/, ""), "/", false) : undefined;
}

// `s` without `ch` at either end. By hand: /^-+|-+$/g and /\/+$/ retry at every
// character of a run that does not end the string, so a prompt-supplied name
// with a long run of dashes or slashes took seconds (quadratic).
function trimRuns(s: string, ch: string, start = true): string {
  const code = ch.charCodeAt(0);
  let a = 0;
  let b = s.length;
  while (start && a < b && s.charCodeAt(a) === code) a++;
  while (b > a && s.charCodeAt(b - 1) === code) b--;
  return s.slice(a, b);
}

// A key as slugify spells it before cutting or hashing anything: every run of
// characters it does not keep becomes one "-".
const fold = (k: string): string => trimRuns(k.replace(/[^a-z0-9._-]+/g, "-"), "-");
const sha256Hex = (k: string): string => createHash("sha256").update(k).digest("hex");

/**
 * The cache key for a repository path — one directory per repository.
 *
 * `slugify` folds "/" and "-" into the same "-", strips a `.git`, and cuts or
 * hashes what it cannot render, so two repositories — one of them possibly a
 * squatter's — could get one slug, and the second was handed the first one's
 * checkout. So the slugs come in two spaces that cannot meet. A key slugify
 * renders exactly (nothing folded but "/", nothing cut, hashed or stripped)
 * keeps its readable slug, which never holds "--": such a key has no "-", and a
 * run of "/" folds to one. Every other key is a readable prefix, "--", and a
 * hash of its exact spelling. The 1.21.0 suffix was one "-" and eight hex
 * characters, which a readable path ending in those eight could spell exactly.
 */
function repoSlug(key: string): string {
  const k = key.toLowerCase();
  const folded = fold(k);
  if (/^[a-z0-9._/]+$/.test(k) && slugify(k) === folded) return folded;
  return `${folded.slice(0, 105).replace(/-+$/, "") || "repo"}--${sha256Hex(k).slice(0, 12)}`;
}

/**
 * The slugs earlier releases stored a clone of `ref` under, where they differ
 * from its own — so an existing checkout is found again rather than orphaned and
 * re-fetched: plain `slugify` before 1.21.0, then 1.21.0's eight-hex suffix.
 * One is adopted only when its origin says it is this repository.
 */
function legacySlugs(ref: RepoRef): string[] {
  const p = ref.cloneUrl ? filePath(ref.cloneUrl) : undefined;
  const key = ref.host === "file" ? p : ref.repo ? `${ref.host}/${[ref.owner, ref.repo].filter(Boolean).join("/")}` : undefined;
  if (key === undefined) return [];
  const k = key.toLowerCase();
  const before = slugify(k);
  const v121 = /^[a-z0-9._/]+$/.test(k) || before !== fold(k) ? before : `${slugify(k, { max: 111 })}-${sha256Hex(k).slice(0, 8)}`;
  const prefix = ref.host === "file" ? "file-" : "";
  // The port of an http(s) remote was once left out of its slug: a clone made then is found again.
  const portless = ref.host.includes(":") && ref.repo ? [repoSlug(`${ref.host.replace(/:\d+$/, "")}/${[ref.owner, ref.repo].filter(Boolean).join("/")}`)] : [];
  return [...new Set([...portless, before, v121])].map((s) => (portless.includes(s) ? s : `${prefix}${s}`)).filter((s) => s !== ref.slug);
}

// Hosts whose repositories are exactly `owner/repo`, where anything after that
// is a page INSIDE the repository — `/tree/main/src`, `/issues/12`, `/src/branch/x`.
const TWO_SEGMENT_HOSTS: ReadonlySet<string> = new Set(["bitbucket.org"]);

/**
 * The repository's own path segments out of whatever followed the host: no
 * query or fragment, no page within the repository, no `.git`. Undefined when a
 * segment is `.` or `..`, which no forge allows and which a URL parser would
 * resolve into a different endpoint altogether.
 */
function repoSegments(host: string, rest: string, kind: ForgeKind | undefined): string[] | undefined {
  let segments = rest
    .replace(/[?#].*$/s, "")
    .split("/")
    .filter(Boolean);
  if (segments.some((s) => DOT_SEGMENT.test(s))) return undefined;
  // GitLab ends a project path at `/-/` — subgroups nest, so a segment count
  // cannot tell where it stops, but the separator is reserved everywhere.
  const dash = segments.indexOf("-");
  if (dash >= 0) segments = segments.slice(0, dash);
  if (kind === "github" || kind === "gitea" || TWO_SEGMENT_HOSTS.has(host)) segments = segments.slice(0, 2);
  const last = segments.length - 1;
  if (last >= 0) segments[last] = segments[last]!.replace(/\.git$/i, "");
  return segments.filter(Boolean).length ? segments.filter(Boolean) : undefined;
}

/**
 * A working tree for `ref`, cloned if needed, returned as an absolute path.
 *
 * Shallow and blobless by default (`--depth 1 --filter=blob:none`): reading a
 * repository's current state does not need its history or every past version of
 * every file, and on a large project that is the difference between seconds and
 * minutes. `ensureHistoryDepth` deepens it when a caller genuinely needs history.
 *
 * Never throws for a reason the caller cannot act on — a missing `git` says so
 * rather than reporting a clone failure, and a refresh that could not reach the
 * remote says so rather than returning the old tree as if it were fresh.
 *
 * Each `branch` gets its own directory beside the default one: the cache is
 * keyed by what was cloned, so asking for `v2` never answers with `main`.
 */
export async function ensureClone(ref: RepoRef, opts: { refresh?: boolean; branch?: string } = {}): Promise<string> {
  if (ref.isLocal) return resolve(ref.raw);
  if (!ref.cloneUrl) throw new Error(`"${ref.raw}" does not name a repository that can be cloned`);
  if (!have("git")) throw new Error(`git is not installed or not on PATH — cannot clone ${shownUrl(ref.cloneUrl)}`);
  const branch = opts.branch?.trim() || undefined;
  // git reads an argument that begins with "-" as an option, and no ref name
  // may begin with one — so such a "branch" is refused before it reaches git.
  if (branch?.startsWith("-")) throw new Error(`"${branch}" is not a branch name`);

  // A RepoRef is a plain object any caller can build, and its slug becomes a
  // directory name under the cache root — one that is cloned into, and cleared
  // with rmSync when an interrupted clone is found there. It must be one name.
  if (!ref.slug || ref.slug === "." || ref.slug === ".." || /[/\\\0]/.test(ref.slug)) throw new Error(`"${ref.slug}" is not a repository slug`);

  const dir = join(openRepoCache(), branch ? `${ref.slug}@${branchSlug(branch)}` : ref.slug);
  // One clone per directory at a time, in this process: concurrent callers all
  // saw "not cloned yet", each ran `git clone` into the same directory, and the
  // losers deleted the winner's half-written tree before retrying.
  const pending = inflight.get(dir);
  if (pending && !opts.refresh) {
    // A plain caller wants the tree, fresh or not. Joining a refresh that could
    // not reach the remote, it still gets the cached tree that refresh left
    // unchanged — what it would have got a moment before, or after.
    return pending.catch((e: unknown) => {
      const tree = (e as { cachedTree?: unknown } | undefined)?.cachedTree;
      return typeof tree === "string" ? tree : Promise.reject(e);
    });
  }
  // A refresh must fetch after it was asked for: the call in flight may have
  // read the remote before the commit this caller wants, or not fetched at all.
  // So it runs once that call settles, never in place of it.
  const run = () => obtainClone(ref, dir, { refresh: opts.refresh, branch });
  const work = (pending ? pending.then(run, run) : run()).finally(() => {
    if (inflight.get(dir) === work) inflight.delete(dir);
  });
  inflight.set(dir, work);
  return work;
}

const inflight = new Map<string, Promise<string>>();

/** Whether git would leave this machine for `remote` while the run is offline: anything but a path, a file: URL or a loopback one. */
function offlineRemote(remote: string | undefined): boolean {
  if (!cacheMode().offline || !remote || isAbsolute(remote) || /^file:/i.test(remote)) return false;
  // git@host:path is no URL, and always another machine's unless it says so.
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) || offlineRefusal(remote) !== undefined;
}

// A branch name is case-sensitive and may hold "/", so its slug always carries
// a hash of the exact name: `Feature/x`, `feature/x` and `feature-x` are three.
function branchSlug(branch: string): string {
  return `${slugify(branch, { max: 40, fallback: "branch" })}-${createHash("sha256").update(branch).digest("hex").slice(0, 8)}`;
}

async function obtainClone(ref: RepoRef, dir: string, opts: { refresh?: boolean; branch?: string }): Promise<string> {
  let target = dir;
  if (!existsSync(join(dir, ".git")) && !opts.branch) {
    // A clone made under a slug this repository had before is still this
    // repository's — when its origin says so. One whose origin names another
    // repository is exactly the collision the new slug exists to end.
    for (const old of legacySlugs(ref)) {
      const legacy = join(repoCacheRoot(), old);
      const origin = existsSync(join(legacy, ".git")) ? originUrl(legacy) : undefined;
      if (origin && resolveRepo(origin).slug === ref.slug) {
        target = legacy;
        break;
      }
    }
  }
  if (existsSync(join(target, ".git"))) {
    if (opts.refresh) return refreshClone(ref, target, opts.branch);
    remember(target, splitLogin(ref.cloneUrl!));
    return target;
  }
  return freshClone(ref, dir, opts.branch);
}

/**
 * A clone URL as it may be shown. Its userinfo is kept for git — a private
 * repository may be reachable no other way — and is a credential
 * (`https://user:token@host/…`): an error travels into tool output and logs.
 */
function shownUrl(cloneUrl: string | undefined): string {
  return (cloneUrl ?? "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
}

/** The user name and password an http(s) clone URL may hold. No password is not an empty one. */
interface Login {
  user: string;
  password?: string;
}

/** A remote as git is given it, and the login that was in its address. */
interface Remote {
  url: string;
  login?: Login;
}

/**
 * An http(s) clone URL without the login in it. In git's arguments that login
 * was on show in the process list for as long as the clone ran, and git wrote
 * it to the clone's `.git/config`. ssh and every other transport stay as they are:
 * what stands before their "@" is a user, not a secret.
 */
function splitLogin(remote: string): Remote {
  const m = /^(https?:\/\/)([^/?#]*)@(.*)$/is.exec(remote);
  if (!m) return { url: remote };
  const url = `${m[1]}${m[3]}`;
  const colon = m[2]!.indexOf(":");
  const decoded = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const user = decoded(colon < 0 ? m[2]! : m[2]!.slice(0, colon));
  const password = colon < 0 ? undefined : decoded(m[2]!.slice(colon + 1));
  // git's own rule: one line each, in what it asks a helper for.
  if (/[\r\n\0]/.test(`${user}${password ?? ""}`)) throw new Error(`the login in the address of ${shownUrl(remote)} holds a line break, which git refuses`);
  if (!user && !password) return { url };
  return { url, login: { user, ...(password !== undefined ? { password } : {}) } };
}

// A credential helper that answers from its environment. It writes nothing and
// remembers nothing, whatever git asks it to store.
const LOGIN_HELPER = `!f() { if test "$1" = get; then printf 'username=%s\\npassword=%s\\n' "$GIT_REMOTE_LOGIN_USER" "$GIT_REMOTE_LOGIN_PASSWORD"; fi; }; f`;

const siteOf = (url: string): string => /^https?:\/\/[^/?#]+/i.exec(url)?.[0].toLowerCase() ?? "";

/**
 * The environment that gives git a login for `remote`'s own site and no other,
 * redirects included. The user's credential helpers are set aside for that
 * site, as an address holding a password did: they are not asked, and are not
 * handed it to keep. A user name alone is only a hint for them, as it was.
 * Needs git 2.31, the first to read settings from GIT_CONFIG_COUNT.
 */
function loginEnv({ url, login }: Remote): NodeJS.ProcessEnv {
  if (!login) return {};
  const settings: [string, string][] =
    login.password === undefined
      ? [[`credential.${siteOf(url)}.username`, login.user]]
      : [
          [`credential.${siteOf(url)}.helper`, ""],
          [`credential.${siteOf(url)}.helper`, LOGIN_HELPER],
        ];
  const from = Number(process.env.GIT_CONFIG_COUNT) || 0;
  return {
    ...(login.password === undefined ? {} : { GIT_REMOTE_LOGIN_USER: login.user, GIT_REMOTE_LOGIN_PASSWORD: login.password }),
    GIT_CONFIG_COUNT: String(from + settings.length),
    ...Object.fromEntries(
      settings.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${from + i}`, k],
        [`GIT_CONFIG_VALUE_${from + i}`, v],
      ]),
    ),
  };
}

// The login each clone was asked for with, for as long as this process runs:
// deepening its history fetches again, and nothing on disk holds it.
const logins = new Map<string, Remote>();
function remember(dir: string, remote: Remote): void {
  if (remote.login) logins.set(dir, remote);
}

/** Whether `dir` is a clone ensureClone keeps, and not a repository somebody works in. */
function isOurClone(dir: string): boolean {
  try {
    return dirname(realpathSync(dir)) === realpathSync(repoCacheRoot());
  } catch {
    return false;
  }
}

/**
 * The environment for a fetch in the clone at `dir`, one of ours (isOurClone). An earlier version left the
 * login in the clone's own `origin`: it is taken out of there, and used this once
 * when the caller brings none. A login goes to the site it was given for only.
 */
async function originEnv(dir: string, asked?: Remote): Promise<NodeJS.ProcessEnv> {
  const read = await shAsync("git", ["-C", dir, "config", "--get", "remote.origin.url"], { timeoutMs: 10_000 });
  const origin = splitLogin(read.stdout.trim());
  if (origin.login) await shAsync("git", ["-C", dir, "config", "remote.origin.url", origin.url], { timeoutMs: 10_000 });
  const use = [asked, origin, logins.get(dir)].find((r) => r?.login && siteOf(r.url) === siteOf(origin.url));
  if (!use) return remoteEnv();
  remember(dir, use);
  return { ...remoteEnv(), ...loginEnv(use) };
}

/** What git said about a failed command, with the clone URL's credential taken out of it too. */
function gitSaid(ref: RepoRef, r: { stderr: string; status: number | null }): string {
  const said = r.stderr.trim() || `exit ${r.status}`;
  const shown = (ref.cloneUrl ? said.split(ref.cloneUrl).join(shownUrl(ref.cloneUrl)) : said).replace(/(https?:\/\/)[^\s/?#]*@/gi, "$1");
  return askedToSignIn(r) ? `repository not found, or private and git has no credentials for it (git said: ${shown})` : shown;
}

/**
 * A forge answers a repository that does not exist exactly as it answers a
 * private one: sign in. git then asks for a username, which nobody can type
 * here, and reports the failed prompt ("could not read Username…") — true, and
 * no help to a reader whose repository name has a typo.
 */
function askedToSignIn(r: { stderr: string }): boolean {
  return /could not read (?:Username|Password) for|terminal prompts disabled|Authentication failed for/i.test(r.stderr);
}

/**
 * git's environment for a command that reaches a remote. It never opens a
 * prompt: git asks on the terminal itself rather than on stdin, so a typo in a
 * repository's name held the whole clone timeout wherever there was one.
 * `GIT_TERMINAL_PROMPT=1` in the environment brings the prompt back. The
 * messages are asked for in English: they are read here, and shown in English.
 */
const remoteEnv = (): NodeJS.ProcessEnv => ({ GIT_TERMINAL_PROMPT: "0", ...process.env, LC_ALL: "C" });

/** In a clone's `.git`: its commit, then the tracked files git called modified, when it was last checked out here. */
const CHECKED_OUT = "checked-out";

/** What git answers. One that fails, or takes too long, is an error and not an empty answer. */
async function gitOut(dir: string, ...args: string[]): Promise<string> {
  const r = await shAsync("git", ["-C", dir, ...args], { timeoutMs: fetchTimeoutMs(), env: remoteEnv() });
  if (!r.ok) throw new Error(r.stderr.trim() || `exit ${r.status}`);
  return r.stdout;
}

/** Files can read as modified in a clone nobody touched: two names that differ in case only, line endings git would normalise. */
const modifiedFiles = async (dir: string) =>
  (await gitOut(dir, "status", "--porcelain", "--untracked-files=no", "--no-renames", "--ignore-submodules=all")).trim();

/** The commit checked out, "" on a branch that has none yet: git says 1 for that, and more when it fails. */
async function checkedOut(dir: string): Promise<string> {
  const r = await shAsync("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"], { timeoutMs: fetchTimeoutMs() });
  if (!r.ok && !(r.status === 1 && !r.stderr.trim())) throw new Error(r.stderr.trim() || `exit ${r.status}`);
  return r.stdout.trim();
}

async function recordCheckout(dir: string): Promise<void> {
  const [head, modified] = await Promise.all([checkedOut(dir), modifiedFiles(dir)].map((p) => p.catch(() => "")));
  writeFileSync(join(dir, ".git", CHECKED_OUT), `${head}\n${modified}`);
}

/**
 * Whether `git reset --hard` would lose work in the clone at `dir`. The cache
 * root can be a folder of the user's, where a checkout they work in has the name
 * a clone would get. One this module made holds the record of its checkout; any
 * other (theirs, or a clone of an earlier version) has to be spotless. Throws
 * when git cannot say.
 */
async function holdsWork(dir: string): Promise<boolean> {
  const git = join(dir, ".git");
  const recorded = existsSync(join(git, CHECKED_OUT)) ? readFileSync(join(git, CHECKED_OUT), "utf8") : undefined;
  const at = recorded?.indexOf("\n") ?? -1;
  if ((await modifiedFiles(dir)) !== (recorded?.slice(at + 1) ?? "")) return true;
  if (recorded === undefined && (await gitOut(dir, "for-each-ref", "--format=x", "refs/heads")).trim().length > 1) return true;
  const head = await checkedOut(dir);
  if (!head || (recorded !== undefined && head === recorded.slice(0, at))) return false;
  // A refresh moves the clone to FETCH_HEAD and leaves the remote's branch where
  // it was; the clone of a tag has no such branch, only the log of the clone. A
  // later fetch replaces FETCH_HEAD, and one that fails empties it: the log
  // still names the commits that came from the remote.
  const log = existsSync(join(git, "logs", "HEAD")) ? readFileSync(join(git, "logs", "HEAD"), "utf8") : "";
  const fetched = [...log.matchAll(/^\S+ (\S+) .*\t(?:clone:|reset: moving to FETCH_HEAD$)/gm)].map((m) => m[1]!);
  const known = ["--remotes", ...(existsSync(join(git, "FETCH_HEAD")) ? ["FETCH_HEAD"] : []), ...new Set(fetched)];
  return !!(await gitOut(dir, "rev-list", "--max-count=1", "--ignore-missing", head, "--not", ...known, "--")).trim();
}

/**
 * Whether `git reset --hard FETCH_HEAD` would replace something git does not
 * track in the clone at `dir`: a file where the commit adds one, a folder there,
 * a file where it needs a folder, or a repository around it. Throws when git
 * cannot say.
 */
async function coversUntracked(dir: string): Promise<boolean> {
  const added = (await gitOut(dir, "diff", "--cached", "--no-renames", "--ignore-submodules=all", "--diff-filter=D", "--name-only", "-z", "FETCH_HEAD")).split(
    "\0",
  );
  const kinds = new Map<string, "folder" | "repository" | "file" | undefined>();
  const kindOf = (path: string) => {
    if (!kinds.has(path)) {
      const st = lstatSync(join(dir, path), { throwIfNoEntry: false });
      kinds.set(path, !st ? undefined : !st.isDirectory() ? "file" : existsSync(join(dir, path, ".git")) ? "repository" : "folder");
    }
    return kinds.get(path);
  };
  const inTheWay = new Set<string>();
  for (const path of added) {
    for (let end = path.indexOf("/"); path; end = path.indexOf("/", end + 1)) {
      const part = end === -1 ? path : path.slice(0, end);
      const kind = kindOf(part);
      if (kind === "repository") return true;
      if (kind === "file" || (kind === "folder" && end === -1)) inTheWay.add(part);
      if (kind !== "folder" || end === -1) break;
    }
  }
  // Tracked ones are there too: a file that becomes a folder, or, where names
  // that differ in case are one file, the other of the two.
  const paths = [...inTheWay];
  for (let i = 0; i < paths.length; i += 200) {
    if (await gitOut(dir, "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...paths.slice(i, i + 200))) return true;
  }
  return false;
}

/** Refuses the refresh of `dir` when `look` finds work in it, and when it cannot tell. */
async function refuseIf(look: (dir: string) => Promise<boolean>, ref: RepoRef, dir: string): Promise<void> {
  let why: string | undefined;
  try {
    if (await look(dir))
      why = `${dir} holds edits, files, commits or branches that this tool did not make, and a refresh would discard them (it is unchanged). Push or move them, or set`;
  } catch (e) {
    why = `git could not tell whether ${dir} holds work that a refresh would discard: ${(e as Error).message} (it is unchanged). Try again, remove it if it is a broken clone, or set`;
  }
  if (why === undefined) return;
  throw Object.assign(new Error(`refresh refused for ${shownUrl(ref.cloneUrl)}: ${why} ${envName("REPO_DIR")} to another directory.`), { cachedTree: dir });
}

async function refreshClone(ref: RepoRef, dir: string, branch: string | undefined): Promise<string> {
  if (offlineRemote(ref.cloneUrl)) {
    throw Object.assign(new Error(`offline: ${shownUrl(ref.cloneUrl)} was not refreshed (the cached tree at ${dir} is unchanged)`), { cachedTree: dir });
  }
  await refuseIf(holdsWork, ref, dir);
  // Whatever it was deepened to, the history verdict is about to be stale.
  deepened.delete(dir);
  // `--depth 1` only on a clone that is still shallow: on one ensureHistoryDepth
  // unshallowed, it cut the history back to a single commit while the verdict
  // above still said the full history was there.
  const probe = await shAsync("git", ["-C", dir, "rev-parse", "--is-shallow-repository"], { timeoutMs: 10_000 });
  const shallow = probe.stdout.trim() !== "false";
  // A partial clone fetches again to check a commit out, so both get the login.
  const gitEnv = await originEnv(dir, splitLogin(ref.cloneUrl!));
  // The ref is named rather than left to the configured refspec, so FETCH_HEAD
  // is unambiguously the one this directory holds: its branch, or the remote's HEAD.
  const fetched = await shAsync("git", ["-C", dir, "fetch", "--quiet", ...(shallow ? ["--depth", "1"] : []), "origin", branch ?? "HEAD"], {
    timeoutMs: fetchTimeoutMs(),
    env: gitEnv,
  });
  if (!fetched.ok) {
    // `cachedTree` is for a caller that joined this refresh without asking for one.
    throw Object.assign(new Error(`refresh failed for ${shownUrl(ref.cloneUrl)}: ${gitSaid(ref, fetched)} (the cached tree at ${dir} is unchanged)`), {
      cachedTree: dir,
    });
  }
  await refuseIf(coversUntracked, ref, dir);
  const reset = await shAsync("git", ["-C", dir, "reset", "--quiet", "--hard", "FETCH_HEAD"], { timeoutMs: fetchTimeoutMs(), env: gitEnv });
  if (!reset.ok) throw new Error(`refresh of ${dir} fetched ${shownUrl(ref.cloneUrl)} but could not check it out: ${gitSaid(ref, reset)}`);
  if (existsSync(join(dir, ".git", CHECKED_OUT))) await recordCheckout(dir);
  return dir;
}

// A crashed clone leaves its staging directory behind. One this old is nobody's
// clone in progress.
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

// Removing a staging tree is cleanup: failing at it must not replace the error
// the caller needs (the clone's own) with one about housekeeping.
function discard(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* left for sweepStaging */
  }
}

function sweepStaging(staging: string): void {
  try {
    for (const name of readdirSync(staging)) {
      const at = join(staging, name);
      if (Date.now() - statSync(at).mtimeMs > STALE_STAGING_MS) rmSync(at, { recursive: true, force: true });
    }
  } catch {
    /* housekeeping only: a sweep that fails costs disk, not the clone */
  }
}

/**
 * Make room for a clone where a directory with no `.git` stands: what an
 * interrupted clone of an older version left — never one in progress, which
 * lives in staging — or a clone that lost its `.git`. Nothing tells the files
 * git wrote there from those someone kept beside them, so it is renamed, to a
 * name that says so and sorts next to the clone, rather than deleted.
 */
function setAside(dir: string): void {
  if (!existsSync(dir) || existsSync(join(dir, ".git"))) return;
  if (readdirSync(dir).length === 0) rmdirSync(dir);
  else renameSync(dir, `${dir}.not-a-clone-${randomBytes(4).toString("hex")}`);
}

async function freshClone(ref: RepoRef, dir: string, branch: string | undefined): Promise<string> {
  if (offlineRemote(ref.cloneUrl)) throw new Error(`offline: ${shownUrl(ref.cloneUrl)} is not in the clone cache, and was not cloned`);
  // Cloned into a staging directory and renamed into place, so `dir` only ever
  // appears complete. That is what makes a second PROCESS safe too: it either
  // sees no clone yet, or a whole one — never a tree still being written.
  const staging = join(repoCacheRoot(), ".partial");
  mkdirSync(staging, { recursive: true });
  sweepStaging(staging);
  const remote = splitLogin(ref.cloneUrl!);
  const gitEnv = { ...remoteEnv(), ...loginEnv(remote) };
  const attempt = async (filter: boolean) => {
    const tmp = join(staging, `${basename(dir)}-${process.pid}-${randomBytes(4).toString("hex")}`);
    const args = ["clone", "--depth", "1", ...(filter ? ["--filter=blob:none"] : []), ...(branch ? ["--branch", branch] : []), "--", remote.url, tmp];
    const r = await shAsync("git", args, { timeoutMs: cloneTimeoutMs(), env: gitEnv });
    if (!r.ok) discard(tmp);
    return { r, tmp };
  };

  let done = await attempt(true);
  if (!done.r.ok) {
    const first = done.r;
    // Asking again without the filter gets the same answer.
    if (askedToSignIn(first) || /^fatal: repository '.*' not found$/m.test(first.stderr))
      throw new Error(`git clone failed for ${shownUrl(ref.cloneUrl)}: ${gitSaid(ref, first)}`);
    // Neither does a clone that ran out of time: it only waits as long again.
    if (first.status === 124)
      throw new Error(`git clone of ${shownUrl(ref.cloneUrl)} did not finish in ${cloneTimeoutMs() / 1000} s (raise ${envName("GIT_CLONE_TIMEOUT_MS")})`);
    // Some servers reject partial-clone filters outright. Retry without.
    done = await attempt(false);
    if (!done.r.ok) {
      // Both attempts can fail differently. Report each, labelled, instead of
      // whichever stderr happened to be non-empty.
      throw new Error(
        [
          `git clone failed for ${shownUrl(ref.cloneUrl)}`,
          `  attempt 1 (--filter=blob:none): ${gitSaid(ref, first)}`,
          `  attempt 2 (no filter):          ${gitSaid(ref, done.r)}`,
        ].join("\n"),
      );
    }
  }
  if (!existsSync(done.tmp) || readdirSync(done.tmp).length === 0) throw new Error(`clone produced an empty tree for ${shownUrl(ref.cloneUrl)}`);

  await recordCheckout(done.tmp);
  try {
    setAside(dir);
    renameSync(done.tmp, dir);
  } catch (e) {
    discard(done.tmp);
    // Another process finished the same clone first: theirs is as good as ours.
    if (!existsSync(join(dir, ".git"))) throw new Error(`could not move the clone of ${shownUrl(ref.cloneUrl)} into ${dir}: ${(e as Error).message}`);
  }
  remember(dir, remote);
  return dir;
}

// One verdict per working tree, per process: the probe and the fetch behind it
// are expensive, and a `drill` that asks three times must not re-run them. A
// FAILED deepen is not kept: it is usually the network, not the clone, and a
// long-lived server would otherwise refuse history for the rest of its life
// after one bad minute.
const deepened = new Map<string, { ok: boolean; note?: string }>();

/** Test seam: forget which working trees were deepened. */
export function resetHistoryDepthCache(): void {
  deepened.clear();
}

/**
 * Make a clone usable for history-walking commands (`git log -S/-G`, blame).
 *
 * There are TWO things to undo, and missing either one leaves the caller with a
 * repository that answers slowly and wrongly:
 *
 *   --depth 1          no history to walk
 *   --filter=blob:none no blob CONTENT to diff
 *
 * `ensureClone` above sets both. An earlier version of this function only looked
 * for `.git/shallow` and only passed `--unshallow`, which produced the worst
 * case of all: a full commit graph over a blobless object database, where every
 * pickaxe comparison triggers a per-blob promisor fetch over the network. So the
 * filter is cleared and `--refetch` re-pulls the objects in one transfer.
 *
 * Shallowness is read from `git rev-parse --is-shallow-repository` rather than
 * from the presence of `.git/shallow`, which is git's private bookkeeping and not
 * a contract.
 *
 * Returns a note rather than throwing when it cannot: a shallow clone still
 * answers every question about the CURRENT state, so failing the whole call
 * because history is unavailable would refuse the answers that are available.
 */
export async function ensureHistoryDepth(dir: string, opts: { deepen?: number } = {}): Promise<{ ok: boolean; note?: string }> {
  const cached = deepened.get(dir);
  if (cached) return cached;
  const out = await computeHistoryDepth(dir, opts);
  if (out.ok) deepened.set(dir, out);
  return out;
}

async function computeHistoryDepth(dir: string, opts: { deepen?: number }): Promise<{ ok: boolean; note?: string }> {
  if (!have("git")) return { ok: false, note: "git is not installed — no commit history available." };
  const probe = await shAsync("git", ["-C", dir, "rev-parse", "--is-shallow-repository"], { timeoutMs: 10_000 });
  if (!probe.ok) return { ok: false, note: "Not a git working tree — no commit history available." };
  // `git config <key>` exits 1 when the key is simply absent. That is "no filter
  // configured", not a failure, which is why this reads `ok` rather than status.
  const filter = await shAsync("git", ["-C", dir, "config", "remote.origin.partialclonefilter"], { timeoutMs: 10_000 });
  const shallow = probe.stdout.trim() === "true";
  const partial = filter.ok && filter.stdout.trim() !== "";
  if (!shallow && !partial) return { ok: true };
  if (offlineRemote(originUrl(dir)))
    return { ok: false, note: "The full history was not fetched: offline. What this clone holds is limited to its latest commits." };

  // The filter is lifted for this one command, and taken out of the clone only
  // once the blobs are there. Cleared first, a fetch that then failed left a
  // clone with no blobs and nothing saying so: the next call found no filter to
  // undo, and vouched for the full history of a blobless object database.
  const unfiltered = partial ? ["-c", "remote.origin.partialclonefilter="] : [];
  // Somebody's own repository keeps its settings: git reads the login there by itself.
  const gitEnv = isOurClone(dir) ? await originEnv(dir) : remoteEnv();
  const full = await shAsync(
    "git",
    ["-C", dir, ...unfiltered, "fetch", "--quiet", ...(partial ? ["--refetch"] : []), ...(shallow ? ["--unshallow"] : []), "origin"],
    { timeoutMs: historyTimeoutMs(), env: gitEnv },
  );
  if (full.ok) {
    if (partial) await shAsync("git", ["-C", dir, "config", "remote.origin.partialclonefilter", ""], { timeoutMs: 10_000 });
    return { ok: true };
  }

  // A partial refetch has no cheaper fallback — there is no "half the blobs"
  // option — so only the purely-shallow case is worth a second, bounded attempt.
  if (shallow && !partial) {
    const deepen = await shAsync("git", ["-C", dir, "fetch", "--quiet", `--deepen=${opts.deepen ?? 500}`, "origin"], {
      timeoutMs: fetchTimeoutMs(),
      env: gitEnv,
    });
    return deepen.ok
      ? { ok: true, note: `History deepened to ~${opts.deepen ?? 500} commits (full unshallow failed); older changes may be missing.` }
      : { ok: false, note: "Shallow clone could not be deepened (offline?); history is limited to the latest commit." };
  }
  return { ok: false, note: "Could not fetch full history (offline, or the repo is too large); history results may be incomplete." };
}

/** The commit a working tree is on, or undefined when it is not a repo. */
export function headCommit(dir: string): string | undefined {
  const r = sh("git", ["-C", dir, "rev-parse", "HEAD"], { timeoutMs: 10_000 });
  return r.ok ? r.stdout.trim() || undefined : undefined;
}

/** Its `origin` remote, or undefined when it has none. */
export function originUrl(dir: string): string | undefined {
  const r = sh("git", ["-C", dir, "remote", "get-url", "origin"], { timeoutMs: 10_000 });
  return r.ok ? r.stdout.trim() || undefined : undefined;
}

// git's default abbreviation is 7 characters. Below that, a shared prefix is a
// coincidence rather than an identity, so a 1-character "SHA" must not match
// every commit in the repository.
const MIN_ABBREV = 7;

/**
 * Two commits are the same, tolerating one being absent — and tolerating either
 * being an ABBREVIATION of the other.
 *
 * The abbreviation half is load-bearing, not politeness. A stored artifact
 * records the commit it was built against, and git abbreviates a SHA almost
 * everywhere it prints one, so strict equality answers "different" to a full SHA
 * compared against its own 7-character prefix. Downstream, that means every
 * stored citation silently stops being re-validated against the working tree —
 * a check that reports success while checking nothing.
 */
export function sameCommit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_ABBREV && long.startsWith(short);
}
