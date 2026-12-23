import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isNoWrite } from "../no-write.js";

// A run is a folder of files that only mean something together: a transcript,
// its segments and its metadata; frames, and the two files that describe them.
// Written one by one, a process killed between two of them, or two processes at
// once, left the segments of one reading under the metadata of another, and an
// answer cited words nobody said.
//
// So nothing is ever changed inside a run. The next generation of the folder is
// built whole beside it, whatever else the folder holds linked into it, and
// takes its place by a rename. Every place this happens in is `.replaced/<run>/`,
// next to the run: `new-…` while it is built, `old` for the generation it
// replaces. Renaming one folder over another is two steps; between them the run
// is the one in `old`, and that is where a reader finds it.
const PLACE = ".replaced";

const lstat = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

/** Where a run is, and where it is replaced. A link that stands for one is followed: what it leads to is replaced. */
function placeOf(dir: string): { at: string; place: string; old: string } {
  let at = resolve(dir);
  try {
    at = realpathSync(at);
  } catch {
    // Not there: for a moment, or at all.
  }
  const place = join(dirname(at), PLACE, basename(at));
  return { at, place, old: join(place, "old") };
}

/** Which folder stands at `dir`, or undefined when none that can be looked into does. */
const identity = (dir: string): bigint | undefined => {
  try {
    const s = statSync(dir, { bigint: true });
    return s.isDirectory() ? s.ino : undefined;
  } catch {
    return undefined;
  }
};

/** What `read` gets from the run in `dir`, every file of it from one generation, whoever is replacing it meanwhile. */
export function readWhole<T>(dir: string, read: (dir: string) => T | undefined): T | undefined {
  const { at, old } = placeOf(dir);
  for (let tries = 0; tries < 5; tries++) {
    const from = [at, old].find((d) => identity(d) !== undefined);
    // Asked one after the other, a run that takes its place in between is seen in neither.
    if (!from && tries) return undefined;
    if (!from) continue;
    const before = identity(from);
    const got = read(from);
    if (before !== undefined && identity(from) === before) return got;
  }
  return undefined;
}

/** The names under `root` whose folder is set aside: a process died between the two renames of a replacement. */
export function setAside(root: string): string[] {
  try {
    return readdirSync(join(root, PLACE)).filter((name) => !existsSync(join(root, name)) && identity(join(root, PLACE, name, "old")) !== undefined);
  } catch {
    return [];
  }
}

const ABANDONED_AFTER_MS = 60_000;

/** Whether whoever wrote this lock is gone: its process is, or it is far older than any replacement takes. */
function abandoned(lock: string): boolean {
  try {
    if (Date.now() - statSync(lock).mtimeMs > ABANDONED_AFTER_MS) return true;
    process.kill(Number(readFileSync(lock, "utf8")), 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Do `work` while no other process replaces the same run. Within this one,
 * `work` does not yield, so nothing else can either. Two that both take over an
 * abandoned lock at the same instant can still meet: every step being a rename
 * of a whole folder, one of them then fails and says so.
 */
async function alone<T>(place: string, work: () => T): Promise<T> {
  const lock = join(place, "lock");
  for (let missed = 0; ; ) {
    try {
      mkdirSync(place, { recursive: true });
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (e) {
      // Somebody holds it, or was done and took the empty folder away under this
      // one's feet: tried again. Nobody there time after time is another matter.
      missed = existsSync(lock) ? 0 : missed + 1;
      if (missed > 40 || !["EEXIST", "ENOENT", "EINVAL", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
    if (abandoned(lock)) rmSync(lock, { force: true });
    else await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
    try {
      rmdirSync(place);
      rmdirSync(dirname(place));
    } catch {
      // In use, or holding what could not be removed.
    }
  }
}

/** Let every folder under `dir` be emptied. */
function unlock(dir: string): void {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(join(dir, e.name));
}

/** Remove a generation nobody reads any more. Never throws: at worst it is left in `.replaced`, for the next time. */
function discard(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    try {
      // A subfolder its owner made read-only. Its folders are this generation's own, and its files have another name in the next.
      unlock(dir);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Tried.
    }
  }
}

/** What a process that died in the middle left, settled: the run it had set aside is put back, and what it was building goes. */
function settle(at: string, place: string, old: string): void {
  if (!existsSync(at) && identity(old) !== undefined) renameSync(old, at);
  for (const name of readdirSync(place)) if (name !== "lock") discard(join(place, name));
}

/** Give `to` every entry of `from` it has no file of its own for, but those in `without` (paths within the run). */
function carry(from: string, to: string, without: ReadonlySet<string>, within = ""): void {
  for (const name of readdirSync(from)) {
    if (without.has(within + name)) continue;
    const [source, target] = [join(from, name), join(to, name)];
    const entry = lstat(source);
    const there = lstat(target);
    if (!entry) continue;
    if (there && there.isDirectory() !== entry.isDirectory())
      throw new Error(`${within}${name} is ${entry.isDirectory() ? "" : "not "}a directory: move it away first`);
    if (entry.isDirectory()) {
      if (!there) mkdirSync(target);
      carry(source, target, without, `${within}${name}/`);
      if (!there) chmodSync(target, entry.mode & 0o7777);
    } else if (!there) link(source, target, entry);
  }
}

/** The same file under a second name; a copy of it where the disk has no links. */
function link(source: string, target: string, entry: Stats): void {
  if (entry.isSymbolicLink()) {
    symlinkSync(readlinkSync(source), target);
    return;
  }
  try {
    linkSync(source, target);
  } catch (e) {
    if (!entry.isFile()) throw e;
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
}

/**
 * Replace the run in `dir`, whole. `make` writes the files that change in
 * `next`, given the run as it is `now` (none the first time), and returns the
 * paths of those that go; everything else the folder holds is kept. When it
 * throws, or the process dies wherever it is, the run is the one there was.
 */
export async function replaceRun(dir: string, make: (next: string, now: string | undefined) => readonly string[]): Promise<void> {
  const { at, place, old } = placeOf(dir);
  await alone(place, () => {
    settle(at, place, old);
    const next = join(place, `new-${randomUUID()}`);
    try {
      mkdirSync(next);
      const now = existsSync(at) ? at : undefined;
      const without = new Set(make(next, now));
      if (!now) return renameSync(next, at);
      carry(now, next, without);
      chmodSync(next, statSync(now).mode & 0o7777);
      renameSync(now, old);
      try {
        renameSync(next, at);
      } catch (e) {
        renameSync(old, at);
        throw e;
      }
      try {
        // What somebody put in the folder in the meantime.
        carry(old, at, without);
      } catch {
        // The run is in place, and whole.
      }
      // Out of its name first: half removed, it is no run to go back to.
      const gone = join(place, "gone");
      renameSync(old, gone);
      discard(gone);
    } finally {
      discard(next);
    }
  });
}

/** Put back the run a process that died had set aside, before anybody is given a path in it. */
export async function restoreRun(dir: string): Promise<void> {
  const { at, place, old } = placeOf(dir);
  if (existsSync(at) || !existsSync(old) || isNoWrite()) return;
  await alone(place, () => settle(at, place, old));
}
