import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isNoWrite, writeArtifact, writeFileAtomic } from "../no-write.js";
import { withRunLock } from "../run-lock.js";
import { alignFrames, framesMarkdown, type FrameKind, type VideoFrame } from "./align.js";
import { DHASH_SAME, dhashStream, hamming } from "./dhash.js";
import { videoDeps, type VideoDeps } from "./ladder.js";
import { formatStamp } from "./markdown.js";
import { readVideoRun } from "./run.js";
import { videoSource } from "./url.js";
import { downloadMedia, withTempDir } from "./ytdlp.js";

// What is on screen: frames at every scene change and every chapter start,
// near-duplicates dropped, capped, and paired with what was said around them.
//
// The video itself is downloaded at 720p at most into a temp directory and
// removed whatever happens; only the chosen JPEGs stay, in `<run>/frames/`,
// with FRAMES.md and frames.json beside them.

/** How many frames each effort keeps at most. */
export const FRAME_EFFORT = { low: 20, med: 50, high: 100 } as const;
export type FrameEffort = keyof typeof FRAME_EFFORT;

const SCENE_THRESHOLD = 0.3;
// 720p at most. yt-dlp already leaves out formats it knows to be under DRM;
// one it only discovers when downloading (Vimeo's) is reported as such.
export const VIDEO_FORMAT = "bv*[height<=720]/b[height<=720]/bv*/b";
const FRAMES_TIMEOUT_MS = 30 * 60_000;
// A video with (almost) no scene change and no chapters — a talking head, a
// slide deck with fades — still gets this many frames, evenly spaced.
const MIN_FRAMES = 3;
const INTERVAL_FRAMES = 10;

// Full-range YUV is what the MJPEG encoder takes; a tv-range source (most of
// YouTube) otherwise fails with "Error while opening encoder".
const JPEG_FILTER = "scale='min(1280,iw)':-2:out_range=full,format=yuvj420p";

/** The `pts_time` of each frame `showinfo` logged, in output order. */
export function parseShowinfo(stderr: string): number[] {
  const out: number[] = [];
  for (const m of stderr.matchAll(/\bn:\s*(\d+)\s+pts:\s*-?\d+\s+pts_time:(-?[\d.]+)/g)) out[Number(m[1])] = Number(m[2]);
  return out.filter((t) => Number.isFinite(t));
}

/**
 * At most `max` frames, keeping the most widely spaced: the frame closest to
 * the one before it goes first, and a chapter frame only once nothing else is
 * left to drop. Sorted by time.
 */
export function capFrames<T extends { time: number; kind: FrameKind }>(frames: T[], max: number): T[] {
  const kept = [...frames].sort((a, b) => a.time - b.time);
  const limit = Math.max(1, max);
  while (kept.length > limit) {
    const spareChapters = kept.some((f) => f.kind !== "chapter");
    let worst = kept.length - 1;
    let gap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < kept.length; i++) {
      if (spareChapters && kept[i]!.kind === "chapter") continue;
      // How close a frame is to its neighbour: the one before it, or for the first, the one after.
      const g = i ? kept[i]!.time - kept[i - 1]!.time : kept[1]!.time - kept[0]!.time;
      if (g < gap) {
        gap = g;
        worst = i;
      }
    }
    kept.splice(worst, 1);
  }
  return kept;
}

export type FramesResult =
  | { ok: true; dir: string; markdown: string; frames: VideoFrame[]; candidates: number; duplicates: number; effort: FrameEffort; note: string }
  | { ok: false; reason: string };

interface Candidate {
  path: string;
  time: number;
  kind: FrameKind;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const fileStamp = (t: number) => formatStamp(t).replace(/:/g, "-");
/** The names this module gives a frame, and no other: see `placed` below. */
const FRAME_FILE = /^frames\/\d{4,}_(?:\d+-)?\d{2}-\d{2}\.jpg$/;

const lstat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** The frames an earlier extraction wrote: those its frames.json lists, under a name of ours, that are still files. */
function earlierFrames(runDir: string): string[] {
  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(join(runDir, "frames.json"), "utf8"));
  } catch {
    return [];
  }
  const files = (Array.isArray(listed) ? listed : []).map((f) => (f as { file?: unknown } | null)?.file);
  return [...new Set(files)].filter((f): f is string => typeof f === "string" && FRAME_FILE.test(f) && lstat(join(runDir, f))?.isFile() === true);
}

/** Why frames cannot be put in `runDir`, when they cannot: what a link leads to is not this run's to write in. */
function framesRefused(runDir: string): string | undefined {
  const path = join(runDir, "frames");
  const at = lstat(path);
  return at && !at.isDirectory() ? `${path} is ${at.isSymbolicLink() ? "a link" : "not a directory"}: move it away first` : undefined;
}

/**
 * Put a new set of frames in place of the one an earlier extraction wrote,
 * then `describe` it (frames.json, FRAMES.md). `frames/` is a folder a reader
 * opens and keeps things in: only the files the earlier set lists go, and they
 * are set aside until everything is written, so a failure gives back the
 * folder and its two files as they were. Throws what went wrong.
 */
function replaceFrames(runDir: string, staged: string, files: string[], describe: () => void): void {
  const framesDir = join(runDir, "frames");
  const refused = framesRefused(runDir);
  if (refused) throw new Error(refused);
  const existed = existsSync(framesDir);
  const earlier = earlierFrames(runDir);
  const taken = files.find((f) => lstat(join(runDir, f)) && !earlier.includes(f));
  if (taken) throw new Error(`${join(runDir, taken)} is already there, and no extraction listed it: move it away first`);
  const described = ["frames.json", "FRAMES.md"].map((name) => {
    const path = join(runDir, name);
    const was = lstat(path);
    return { path, there: was !== undefined, content: was?.isFile() ? readFileSync(path) : undefined };
  });

  const own = `${framesDir}.${process.pid}.${randomUUID()}`;
  const incoming = `${own}.new`;
  const aside = `${own}.old`;
  const placed: string[] = [];
  const moved: string[] = [];
  let keepAside = false;
  try {
    // The slow part first: from here on, only renames separate the two sets.
    mkdirSync(incoming);
    for (const f of files) copyFileSync(join(staged, basename(f)), join(incoming, basename(f)), constants.COPYFILE_EXCL);
    mkdirSync(aside);
    mkdirSync(framesDir, { recursive: true });
    for (const f of earlier) {
      renameSync(join(runDir, f), join(aside, basename(f)));
      moved.push(f);
    }
    for (const f of files) {
      renameSync(join(incoming, basename(f)), join(runDir, f));
      placed.push(f);
    }
    describe();
  } catch (e) {
    keepAside = true;
    try {
      for (const f of placed) rmSync(join(runDir, f), { force: true });
      for (const f of moved) renameSync(join(aside, basename(f)), join(runDir, f));
      for (const d of described) {
        if (d.content !== undefined) writeFileAtomic(d.path, d.content);
        else if (!d.there) rmSync(d.path, { force: true });
      }
      if (!existed) rmSync(framesDir, { recursive: true, force: true });
      keepAside = false;
    } catch {
      throw new Error(`${(e as Error).message}; the earlier frames are in ${aside}`);
    }
    throw e;
  } finally {
    rmSync(incoming, { recursive: true, force: true });
    if (!keepAside) rmSync(aside, { recursive: true, force: true });
  }
}

/**
 * Extract the frames of a video already fetched into `runDir` (see
 * fetchVideoRun, fetchLocalRun). Never throws: a missing tool or a failed
 * download is a reason. With `file`, the video is that file on disk and
 * nothing is downloaded.
 */
export async function extractFrames(
  runDir: string,
  opts: {
    effort?: FrameEffort;
    deps?: Partial<VideoDeps>;
    signal?: AbortSignal;
    /**
     * The video's URL, as the caller approved it; else the page the run was
     * read from. Needed for a run read from a signed address, which keeps no
     * copy of the signature.
     */
    url?: string;
    /** Only the known video hosts, and never yt-dlp's catch-all extractor (an MCP policy). */
    knownHostsOnly?: boolean;
    /**
     * The video as a file on this machine (see fetchLocalRun): read where it
     * is, never downloaded, and `url` and `knownHostsOnly` are moot.
     */
    file?: string;
  } = {},
): Promise<FramesResult> {
  // JPEGs are binary files, and the no-write gate collects text: there is
  // nothing honest to print instead of them. Said first, since under it no
  // run was written for the check below to find either.
  if (isNoWrite()) return { ok: false, reason: "frames are image files, and nothing may be written (NO_WRITE)" };
  const run = readVideoRun(runDir);
  if (!run) return { ok: false, reason: `no video run in ${runDir} — fetch the video first` };
  const deps = videoDeps(opts.deps);
  if (!deps.have("ffmpeg")) return { ok: false, reason: "frames need ffmpeg" };
  const refused = framesRefused(runDir);
  if (refused) return { ok: false, reason: `cannot write the frames in ${runDir}: ${refused}` };
  const effort = opts.effort ?? "med";
  const { meta, segments } = run;
  // Absolute, so ffmpeg can never read the path as an option or a protocol.
  const local = opts.file === undefined ? undefined : resolve(opts.file);
  if (local !== undefined && !existsSync(local)) return { ok: false, reason: `no video file at ${local}` };
  // The page to download from: the caller's own URL when it has one — a
  // meta.json on disk is not something to trust with a download — else the
  // page the run was read from, under the same rules as any other URL.
  const source = local === undefined ? videoSource(opts.url ?? meta.webpageUrl, { anySite: !opts.knownHostsOnly }) : undefined;
  if (local === undefined && opts.url === undefined && meta.signed) return { ok: false, reason: "the run was read from a signed link: pass the URL again" };
  if (local === undefined && !source) return { ok: false, reason: `the run in ${runDir} names no page this may download the video from` };
  const duration = meta.duration ?? 0;

  const download = async (tmp: string): Promise<{ input: string } | { error: string }> => {
    if (local !== undefined) return { input: local };
    const dl = await downloadMedia(["-f", VIDEO_FORMAT, "--no-playlist"], tmp, "video", {
      run: deps.run,
      url: source!.url,
      knownOnly: opts.knownHostsOnly,
      timeoutMs: FRAMES_TIMEOUT_MS,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) return { error: "cancelled" };
    if ("error" in dl) return { error: `the video download failed: ${dl.error}` };
    return { input: join(tmp, dl.file) };
  };

  const extract = async (tmp: string): Promise<FramesResult> => {
    const got = await download(tmp);
    if ("error" in got) return { ok: false, reason: got.error };
    const { input } = got;
    const ffmpeg = (args: string[]) => deps.run("ffmpeg", ["-nostdin", "-hide_banner", ...args], { timeoutMs: FRAMES_TIMEOUT_MS, signal: opts.signal });

    // 1. Scene changes, their timestamps read back from showinfo.
    const sceneDir = join(tmp, "scene");
    mkdirSync(sceneDir);
    // -fps_mode replaced -vsync in ffmpeg 5.1; ffmpeg 4 (still what some LTS
    // distributions ship) refuses it before reading any input, so that one
    // refusal is retried with the old spelling.
    //
    // A file on disk is the source as recorded, not a 720p download: scene
    // detection on every frame of a two-hour AV1 file keeps every core busy
    // for half an hour. Its keyframes alone (one every few seconds) find the
    // same cuts in seconds, and keep their timestamps.
    const sceneArgs = (sync: string[]) => [
      ...(local !== undefined ? ["-skip_frame", "nokey"] : []),
      "-i",
      input,
      "-vf",
      `select='gt(scene,${SCENE_THRESHOLD})',showinfo,${JPEG_FILTER}`,
      ...sync,
      "-q:v",
      "3",
      join(sceneDir, "%04d.jpg"),
    ];
    let scenes = await ffmpeg(sceneArgs(["-fps_mode", "vfr"]));
    if (!scenes.ok && /Unrecognized option 'fps_mode'/.test(scenes.stderr) && !opts.signal?.aborted) scenes = await ffmpeg(sceneArgs(["-vsync", "vfr"]));
    if (opts.signal?.aborted) return { ok: false, reason: "cancelled" };
    const lastLine = (stderr: string) => stderr.trim().split("\n").pop();
    const times = parseShowinfo(scenes.stderr);
    const sceneFiles = readdirSync(sceneDir).sort();
    const candidates: Candidate[] = sceneFiles.slice(0, times.length).map((f, i) => ({ path: join(sceneDir, f), time: times[i]!, kind: "scene" }));

    // 2. One frame just after each chapter starts, and evenly spaced ones for a video with too few of either.
    const single = async (time: number, kind: FrameKind) => {
      const path = join(tmp, `${kind}-${candidates.length}.jpg`);
      await ffmpeg(["-loglevel", "error", "-ss", time.toFixed(2), "-i", input, "-frames:v", "1", "-vf", JPEG_FILTER, "-q:v", "3", "-y", path]);
      if (existsSync(path)) candidates.push({ path, time, kind });
    };
    const last = duration > 1 ? duration - 0.5 : Number.POSITIVE_INFINITY;
    for (const c of meta.chapters ?? []) await single(Math.min(c.start + 1, last), "chapter");
    if (candidates.length < MIN_FRAMES && duration > 0) {
      const n = Math.min(FRAME_EFFORT[effort], INTERVAL_FRAMES);
      for (let i = 0; i < n; i++) await single((duration * (i + 0.5)) / n, "interval");
    }
    if (opts.signal?.aborted) return { ok: false, reason: "cancelled" };
    if (!candidates.length) return { ok: false, reason: `ffmpeg took no frame from the video${scenes.ok ? "" : ` (${lastLine(scenes.stderr)})`}` };
    candidates.sort((a, b) => a.time - b.time);

    // 3. Near-duplicates out: one ffmpeg pass shrinks every candidate to 9×8 grey.
    const candDir = join(tmp, "cand");
    mkdirSync(candDir);
    candidates.forEach((c, i) => copyFileSync(c.path, join(candDir, `${String(i + 1).padStart(4, "0")}.jpg`)));
    const raw = join(tmp, "hash.raw");
    await ffmpeg(["-loglevel", "error", "-i", join(candDir, "%04d.jpg"), "-vf", "scale=9:8,format=gray", "-f", "rawvideo", "-y", raw]);
    const hashes = existsSync(raw) ? dhashStream(readFileSync(raw)) : [];
    const kept: (Candidate & { hash?: bigint })[] = [];
    for (const [i, c] of candidates.entries()) {
      const hash = hashes.length === candidates.length ? hashes[i] : undefined;
      if (hash !== undefined && kept.some((k) => k.hash !== undefined && hamming(k.hash, hash) <= DHASH_SAME)) continue;
      kept.push({ ...c, ...(hash !== undefined ? { hash } : {}) });
    }

    // 4. Capped, renamed by time, written beside the transcript. The new set is
    // laid out in the temp directory and swapped in at the end (replaceFrames),
    // so a failure never leaves FRAMES.md pointing at a half-replaced set.
    const chosen = capFrames(kept, FRAME_EFFORT[effort]);
    const staged = join(tmp, "frames");
    mkdirSync(staged);
    const placed = chosen.map((c, i) => {
      const file = `frames/${String(i + 1).padStart(4, "0")}_${fileStamp(c.time)}.jpg`;
      copyFileSync(c.path, join(tmp, file));
      return { file, time: c.time, kind: c.kind };
    });
    const frames = alignFrames(placed, segments, meta.chapters ?? []);
    const dropped = candidates.length - kept.length;
    // A failed scene pass still leaves chapter and evenly spaced frames: the
    // note says so, or the set would pass for everything that changed on screen.
    const sceneNote = scenes.ok ? "" : `; scene detection failed (${lastLine(scenes.stderr)})`;
    const note = `${plural(frames.length, "frame")} (effort ${effort}: at most ${FRAME_EFFORT[effort]}) from ${plural(candidates.length, "candidate")} — scene changes above ${SCENE_THRESHOLD}, one per chapter start, ${plural(dropped, "near-duplicate")} dropped${sceneNote}`;
    const framesDir = join(runDir, "frames");
    const markdown = join(runDir, "FRAMES.md");
    try {
      replaceFrames(
        runDir,
        staged,
        placed.map((p) => p.file),
        () => {
          writeArtifact(join(runDir, "frames.json"), `${JSON.stringify(frames, null, 2)}\n`);
          writeArtifact(markdown, framesMarkdown(meta, frames, note));
        },
      );
      return { ok: true, dir: framesDir, markdown, frames, candidates: candidates.length, duplicates: dropped, effort, note };
    } catch (e) {
      return { ok: false, reason: `cannot write the frames in ${runDir}: ${(e as Error).message}` };
    }
  };

  // One extraction per run at a time (an MCP server can have two in flight):
  // two at once would download the same video twice and swap their sets in
  // over each other's; the second now waits and swaps its set in after the first.
  return withRunLock(`frames:${resolve(runDir)}`, () => withTempDir("frames", extract));
}
