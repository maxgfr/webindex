import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isNoWrite } from "../no-write.js";

// The files of a run only mean something together: a transcript, its segments
// and its metadata; pictures, and the two files that describe them. Written one
// by one, a process killed between two of them, or two processes at once, left
// the segments of one reading under the metadata of another, and an answer
// cited words nobody said.
//
// So what is new is written whole in a folder of its own inside the run, which
// one rename then calls `.next`. From that instant the run is the new one: a
// file is looked for in `.next` first. Its files are then moved to their places,
// by this process or by the next one that opens the run, and `.next` goes.
//
// Nothing is locked, for nothing needs to be: the rename fails while another
// `.next` stands, each move can be made by anybody, twice, or finished later,
// and no step touches a file the engine did not write. The folder of the run,
// and what its owner keeps in it, never move.
const NEXT = ".next";
/** The frames.json the pictures of `.next` replace, kept until those it lists are gone. */
const BEFORE = ".before.json";
const INDEX = "frames.json";

/**
 * What a run is made of, and all that ever moves out of a `.next`. A folder of
 * that name may be somebody else's: the build of a Next.js application, whose
 * package.json took the place of the application's own.
 */
const PARTS: ReadonlySet<string> = new Set(["TRANSCRIPT.md", "segments.json", "meta.json", "FRAMES.md", INDEX, "frames"]);
/** The folder a run is written in before it is `.next` (see replaceRun). */
const BEGUN = /^\.next-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

/** A file of a run by its name, or undefined when there is none. */
export type RunFile = (name: string) => string | undefined;

const lstat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";

function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The names this engine gives a frame, and no other (see extractFrames). */
const FRAME_FILE = /^frames\/\d{4,}_(?:\d+-)?\d{2}-\d{2}\.jpg$/;

/** The pictures the index at `path` lists, under a name of ours. */
export function listedFrames(path: string): string[] {
  let listed: unknown;
  try {
    listed = JSON.parse(textOf(path) ?? "");
  } catch {
    return [];
  }
  const files = (Array.isArray(listed) ? listed : []).map((f) => (f as { file?: unknown } | null)?.file);
  return [...new Set(files)].filter((f): f is string => typeof f === "string" && FRAME_FILE.test(f));
}

/** What a folder holds, in the order it is moved: subfolders first, so that an index never lists what is not there yet, and meta.json last. */
function entriesOf(dir: string) {
  const rank = (e: { name: string; isDirectory(): boolean }) => (e.isDirectory() ? 0 : e.name === "meta.json" ? 2 : 1);
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => rank(a) - rank(b));
  } catch (e) {
    if (codeOf(e) === "ENOENT") return [];
    throw e;
  }
}

function moveAll(from: string, to: string, isOurs: (name: string) => boolean = () => true): void {
  for (const e of entriesOf(from)) {
    const [source, target] = [join(from, e.name), join(to, e.name)];
    if (!isOurs(e.name)) continue;
    if (e.isDirectory()) {
      mkdirSync(target, { recursive: true });
      moveAll(source, target);
      removeEmpty(source);
    } else move(source, target);
  }
}

function move(source: string, target: string): void {
  for (let tries = 0; ; tries++) {
    try {
      renameSync(source, target);
      return;
    } catch (e) {
      // Another process moved it meanwhile, and may have put its own there since.
      if (!lstat(source)) return;
      if (tries > 20) throw e;
    }
  }
}

function removeEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Gone, or not empty: another process put its own `.next` there.
  }
}

/** Put the files of a `.next` in their places, whoever wrote it. */
function settle(dir: string): void {
  const next = join(dir, NEXT);
  if (!existsSync(next)) return;
  const [index, before] = [join(dir, INDEX), join(next, BEFORE)];
  if (existsSync(join(next, INDEX)) && existsSync(index) && !existsSync(before)) {
    try {
      linkSync(index, before);
    } catch (e) {
      // Kept by another process meanwhile; or a disk that has no links.
      if (codeOf(e) !== "EEXIST" && !existsSync(before)) copyFileSync(index, before, constants.COPYFILE_EXCL);
    }
  }
  moveAll(next, dir, (name) => PARTS.has(name));
  for (const f of listedFrames(before)) if (!listedFrames(index).includes(f) && lstat(join(dir, f))?.isFile()) rmSync(join(dir, f), { force: true });
  rmSync(before, { force: true });
  removeEmpty(next);
}

/** Which generation stands in `dir`: what changes whenever a transcript is replaced. */
function generation(dir: string): string {
  const stamp = (name: string) => {
    try {
      const s = statSync(join(dir, name), { bigint: true });
      return `${s.ino}@${s.mtimeNs}`;
    } catch {
      return "";
    }
  };
  return `${stamp(NEXT)} ${stamp("meta.json")}`;
}

/** What `read` makes of the run in `dir`, every file it asks for being of one generation, whoever replaces it meanwhile. */
export function readWhole<T>(dir: string, read: (file: RunFile) => T | undefined): T | undefined {
  for (let tries = 0; tries < 50; tries++) {
    try {
      if (!isNoWrite()) settle(dir);
    } catch {
      // Not ours to write in: read where it is.
    }
    const before = generation(dir);
    const got = read((name) => textOf(join(dir, NEXT, name)) ?? textOf(join(dir, name)));
    if (generation(dir) === before) return got;
  }
  return undefined;
}

/** Why `next` cannot take its place in `dir`: something else than a file is where one of its files goes. */
function refuse(next: string, dir: string, within = ""): void {
  for (const e of entriesOf(next)) {
    const there = lstat(join(dir, e.name));
    if (there && there.isDirectory() !== e.isDirectory())
      throw new Error(`${within}${e.name} is ${there.isDirectory() ? "a directory" : "not a directory"}: move it away first`);
    if (e.isDirectory()) refuse(join(next, e.name), join(dir, e.name), `${within}${e.name}/`);
  }
}

// Longer than any run takes to write: past it, whoever wrote was killed.
const ABANDONED_AFTER_MS = 10 * 60_000;

/** Remove what processes that died had begun to write. Out of its name first: one that was only asleep then finds nothing left to put in place. */
function sweep(dir: string): void {
  for (const e of entriesOf(dir)) {
    if (!BEGUN.test(e.name) || Date.now() - (lstat(join(dir, e.name))?.mtimeMs ?? Date.now()) < ABANDONED_AFTER_MS) continue;
    const gone = join(dir, `${NEXT}-${randomUUID()}`);
    try {
      renameSync(join(dir, e.name), gone);
      rmSync(gone, { recursive: true, force: true });
    } catch {
      // For the next time.
    }
  }
}

/**
 * Replace files of the run in `dir`, whole: `make` writes the new ones in
 * `next`, and those they take the place of go. When it throws, or the process
 * dies wherever it is, the run is the one there was or the new one.
 */
export function replaceRun(dir: string, make: (next: string) => void): void {
  mkdirSync(dir, { recursive: true });
  const next = join(dir, `${NEXT}-${randomUUID()}`);
  try {
    sweep(dir);
    settle(dir);
    mkdirSync(next);
    make(next);
    refuse(next, dir);
    for (let tries = 0; ; tries++) {
      try {
        renameSync(next, join(dir, NEXT));
        break;
      } catch (e) {
        // Another process has just put its own there: that one first.
        if (tries > 50 || !existsSync(next)) throw e;
        settle(dir);
      }
    }
    settle(dir);
  } catch (e) {
    if (codeOf(e) === "ENOENT" && !existsSync(next) && !existsSync(join(dir, NEXT)))
      throw new Error("another process took this one for dead and removed what it was writing: the run is as that one left it, try again");
    throw e;
  } finally {
    rmSync(next, { recursive: true, force: true });
    removeEmpty(dir);
  }
}
