import { spawn, spawnSync } from "node:child_process";
import { envInt, MAX_TIMER_MS } from "./brand.js";
import { killTree } from "./process-tree.js";

// Running a local command and reading what it said.
//
// `pdf/exec.ts` already had one of these, but only the shape the extraction
// ladders need: bytes on stdin, stdout back, no argument-level result. Every
// consumer then grew its own `sh` / `have` pair for git, `gh` and the rest —
// with slightly different timeout handling and slightly different ideas about
// what "the command is missing" means.
//
// That distinction is the reason this exists rather than being inlined. "git
// exited 128" and "there is no git on this machine" want completely different
// messages, and a caller that cannot tell them apart tells a user to check their
// network when they need to install something.

export interface ShResult {
  ok: boolean;
  status: number;
  stdout: string;
  stderr: string;
  /** The executable itself was not found — not a failure OF the command. */
  missing?: boolean;
}

const STDOUT_CAP = 24 * 1024 * 1024;
/** `sh` says ENOBUFS here, and in the same case: half an output is a failure, never a short success. */
const TOO_LONG = `the command printed more than ${STDOUT_CAP / 1024 / 1024} MB and was stopped`;

/**
 * How long a command may run before it is killed, when the caller names no
 * timeout. `<PREFIX>_SH_TIMEOUT_MS` overrides.
 *
 * A tunable rather than a constant because the right ceiling is the consumer's:
 * a tool whose longest command is `git rev-parse` and one that shells out to a
 * clone of a large monorepo do not want the same number, and hardcoding 60s here
 * was one of the reasons two consumers kept their own `sh`.
 */
const defaultTimeoutMs = () => envInt("SH_TIMEOUT_MS", 60_000, 1000, MAX_TIMER_MS);

function toResult(status: number | null, stdout: string, stderr: string, err?: NodeJS.ErrnoException): ShResult {
  const missing = err?.code === "ENOENT";
  return {
    ok: !missing && status === 0,
    status: status ?? (missing ? 127 : 1),
    stdout,
    stderr: stderr || (err ? err.message : ""),
    ...(missing ? { missing: true } : {}),
  };
}

/**
 * Is this executable on PATH? Cheap, memoised per process.
 *
 * A zero exit is not quite enough: some shells' `which` answers 0 while printing
 * nothing for a shell builtin or an alias, which is not something `spawn` can
 * run. Requiring a path on stdout is what both consumers already did, and it is
 * the stricter, more honest test.
 */
const havePresence = new Map<string, boolean>();
export function have(cmd: string): boolean {
  let hit = havePresence.get(cmd);
  if (hit === undefined) {
    const probe = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8" });
    hit = probe.status === 0 && (probe.stdout ?? "").trim().length > 0;
    havePresence.set(cmd, hit);
  }
  return hit;
}

/** Test seam: forget which executables were found. */
export function resetHaveCache(): void {
  havePresence.clear();
}

/** Run a command synchronously. Never throws — a missing binary is a result. */
export function sh(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): ShResult {
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync(cmd, args, {
      cwd: opts.cwd,
      input: opts.input,
      timeout: opts.timeoutMs ?? defaultTimeoutMs(),
      encoding: "utf8",
      maxBuffer: STDOUT_CAP,
      env: opts.env ?? process.env,
    });
  } catch (e) {
    // spawn validates argv before it runs anything: a NUL byte (which an MCP
    // argument can carry into a ref name) throws here rather than failing.
    return { ok: false, status: 1, stdout: "", stderr: (e as Error).message };
  }
  return toResult(r.status, String(r.stdout ?? ""), String(r.stderr ?? ""), r.error as NodeJS.ErrnoException | undefined);
}

/**
 * Run a command without blocking the event loop.
 *
 * Preferred wherever several commands could overlap — a synchronous `git clone`
 * freezes everything else in the process for the whole transfer, which is the
 * difference between three clones taking as long as the slowest and taking as
 * long as all of them put together. SIGKILL on timeout — to the command and
 * everything it started — and never an orphan.
 */
export function shAsync(
  cmd: string,
  args: string[],
  opts: { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<ShResult> {
  // Capped, because the timer below would read a longer ceiling as 1 ms and
  // kill the command the moment it started.
  const timeoutMs = Math.min(opts.timeoutMs ?? defaultTimeoutMs(), MAX_TIMER_MS);
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, status: 130, stdout: "", stderr: "aborted" });
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const done = (r: ShResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    } catch (e) {
      // A NUL in argv throws synchronously; it is a failed command, not a crash.
      done({ ok: false, status: 1, stdout: "", stderr: (e as Error).message });
      return;
    }
    if (opts.input !== undefined) {
      // A command that ends without reading its input closes the pipe: its
      // exit status is the answer, not the EPIPE.
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
    let stdout = "";
    let stderr = "";
    // Decoded by a stream decoder, which holds a character split across two
    // chunks until it is whole; `String(chunk)` turned each half into U+FFFD.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length + d.length <= STDOUT_CAP) {
        stdout += d;
        return;
      }
      killTree(child);
      done({ ok: false, status: 1, stdout, stderr: TOO_LONG });
    });
    // Drained even when nobody reads it: a full stderr pipe blocks the child.
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < STDOUT_CAP) stderr += d;
    });
    timer = setTimeout(() => {
      killTree(child);
      done({ ok: false, status: 124, stdout, stderr: stderr || `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    // Cancelled by the caller (an MCP client that gave up): the command and
    // everything it started go, exactly as on a timeout.
    if (opts.signal) {
      onAbort = () => {
        killTree(child);
        done({ ok: false, status: 130, stdout, stderr: "aborted" });
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (e) => done(toResult(null, stdout, stderr, e as NodeJS.ErrnoException)));
    child.on("close", (code) => done(toResult(code, stdout, stderr)));
  });
}
