import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { envInt, envName } from "../brand.js";
import { isNoWrite } from "../no-write.js";
import { framesMarkdown } from "./align.js";
import { extractFrames, type FrameEffort, framesRefused, type FramesResult } from "./frames.js";
import { listedFrames } from "./generation.js";
import { assessTranscript, enabledTranscribers, everyRungOff, videoDeps, type VideoDeps, type VideoTranscript } from "./ladder.js";
import { transcriptMarkdown } from "./markdown.js";
import { readKept, readVideoRun, servesLang, type VideoRunMeta, type VideoRunResult, withOlderRun, writeRun } from "./run.js";
import { mergeSegments, parseVtt, type VideoSegment } from "./vtt.js";
import { DEFAULT_TIMEOUT_MS, PYAV_PIN, whisperEnv, whisperLanguage, whisperModel, whisperOff, whisperSegments } from "./whisper.js";
import { type VideoChapter, type VideoMeta, type VideoRunner, withTempDir } from "./ytdlp.js";

// A video already on disk: a recording, a download, a screen capture.
//
// yt-dlp only reads pages, so a file takes its own short path: ffprobe for
// the duration and chapters, a subtitle file next to it when there is one,
// else ffmpeg + local whisper. The run it writes is a URL's run (TRANSCRIPT.md,
// segments.json, meta.json — see run.ts), so search, frames and citation
// checks work on it unchanged. Nothing leaves the machine.
//
// Deliberately NOT reached from fetchVideoRun: that one takes URLs from
// whoever calls it (an MCP client included), and a URL reader that also opens
// any path it is handed reads the user's files for them. A caller that means
// to read a file says so by calling fetchLocalRun.

/** A path that names a file on this machine, not a URL. */
export function isLocalVideo(target: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return false;
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/**
 * The run key and title a file is read under. yt-dlp's default name ends in
 * ` [<id>]`: a YouTube id there keys the run as the URL would, and its links
 * open the video at the stamp. Any other file gets `local-<slug>-<hash>`, the
 * hash of its absolute path, so two `talk.mp4` in two folders stay two runs.
 */
export function localIdentity(path: string): { key: string; title: string; youtubeId?: string } {
  const stem = basename(path, extname(path));
  const m = /^(.*?)\s*\[([A-Za-z0-9_-]{11})\]$/.exec(stem);
  if (m) return { key: m[2]!, title: m[1]!.trim() || m[2]!, youtubeId: m[2]! };
  const slug =
    stem
      .normalize("NFKD")
      .replace(/[^\w-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 80) || "video";
  const hash = createHash("sha256").update(resolve(path)).digest("hex").slice(0, 8);
  return { key: `local-${slug}-${hash}`, title: stem };
}

const lastLine = (stderr: string) => stderr.trim().split("\n").pop() ?? "";

async function ffprobe(
  path: string,
  run: VideoRunner,
  signal?: AbortSignal,
): Promise<{ duration?: number; chapters: VideoChapter[]; title?: string } | { error: string }> {
  const r = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_chapters", "--", path], { timeoutMs: 60_000, signal });
  if (r.missing) return { error: "a local file needs ffmpeg (ffprobe)" };
  if (!r.ok) return { error: `ffprobe cannot read ${path}: ${lastLine(r.stderr)}` };
  try {
    const j = JSON.parse(r.stdout) as {
      format?: { duration?: string; tags?: Record<string, string> };
      chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
    };
    const duration = Number(j.format?.duration);
    const chapters = (j.chapters ?? []).map((c, i) => ({
      start: Number(c.start_time) || 0,
      end: Number(c.end_time) || 0,
      title: c.tags?.title?.trim() || `Chapter ${i + 1}`,
    }));
    const tags = j.format?.tags ?? {};
    return { duration: Number.isFinite(duration) ? duration : undefined, chapters, title: tags.title ?? tags.TITLE };
  } catch {
    return { error: "ffprobe returned unreadable metadata" };
  }
}

const base = (tag: string) => tag.toLowerCase().split(/[-_]/)[0];

// What may stand between a video's name and `.vtt`: one language tag, as yt-dlp
// and players write it (`en`, `pt-BR`, `zh-Hans`, `en-orig`), then what kind of
// track it is. Anything else — `part2`, `en.part2` — is the name of another video.
const SUBTITLE_TAG = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*(?:\.(?:forced|sdh|cc))?$/i;
const VIDEO_FILE = /\.(?:mp4|m4v|mkv|webm|mov|avi|wmv|flv|ts|mts|m2ts|mpe?g|ogv|3gp|mp3|m4a|ogg|opus|wav|flac|aac)$/i;

/**
 * `<stem>.<lang>.vtt` (or `.srt`, or a bare `<stem>.vtt`) next to the file, as
 * yt-dlp's --write-subs leaves it: the track in `lang` when one is asked, else
 * the first. WebVTT before SRT, then by name, so the pick does not depend on
 * the file system's order. A file whose name starts with that of another, longer
 * named video of the folder is that one's: `talk.en.vtt` beside `talk.en.mp4`.
 */
function sidecarSubtitle(path: string, lang?: string): { file: string; track?: string } | undefined {
  const stem = basename(path, extname(path));
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch {
    return undefined;
  }
  const longer = names.filter((n) => n.startsWith(`${stem}.`) && VIDEO_FILE.test(n)).map((n) => basename(n, extname(n)));
  const own = (sub: string) => {
    if (!sub.startsWith(`${stem}.`) || !/\.(?:vtt|srt)$/i.test(sub)) return false;
    const tag = sub.slice(stem.length + 1, -4);
    return (tag === "" || SUBTITLE_TAG.test(tag)) && !longer.some((v) => v !== stem && sub.startsWith(`${v}.`));
  };
  const subs = names
    .filter(own)
    .sort((a, b) => Number(a.toLowerCase().endsWith(".srt")) - Number(b.toLowerCase().endsWith(".srt")) || (a < b ? -1 : a > b ? 1 : 0))
    .map((n) => ({ file: join(dirname(path), n), track: n.slice(stem.length + 1, -4) || undefined }));
  if (!lang) return subs[0];
  // A bare `<stem>.vtt` says nothing of its language: it answers no request for one.
  return subs.find((s) => s.track !== undefined && base(s.track) === base(lang));
}

/**
 * Whisper on the file itself. Nothing to download, so the ceiling scales with
 * the video: `<PREFIX>_WHISPER_TIMEOUT_MS` when set, else the video's own
 * length (at least the URL path's 30 min) — a two-hour file is not cut off
 * half-way. Batched inference: a long file is the usual case, and it runs
 * several times faster. Not counted against `<PREFIX>_WHISPER_MAX`: that
 * budget stops a playlist from transcribing for an afternoon, and a file is
 * read only when a caller names it. A budget of 0 is not a count but the
 * switch, and fetchLocalRun asks it first.
 */
async function whisperFile(
  path: string,
  duration: number | undefined,
  lang: string | undefined,
  run: VideoRunner,
  signal?: AbortSignal,
): Promise<{ segments: VideoSegment[] } | { failed: string }> {
  const budget = envInt("WHISPER_TIMEOUT_MS", Math.max(DEFAULT_TIMEOUT_MS, (duration ?? 0) * 1000), 1000);
  const deadline = Date.now() + budget;
  const left = () => Math.max(1000, deadline - Date.now());
  const timedOut = { failed: `whisper: timed out after ${Math.round(budget / 60_000)} min (${envName("WHISPER_TIMEOUT_MS")})` };
  return withTempDir("local", async (dir) => {
    const wav = join(dir, "speech.wav");
    const ff = await run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", path, "-vn", "-ar", "16000", "-ac", "1", wav], {
      timeoutMs: left(),
      signal,
    });
    if (ff.missing) return { failed: "whisper needs ffmpeg" };
    if (signal?.aborted) return { failed: "whisper: cancelled" };
    if (ff.status === 124) return timedOut;
    if (!ff.ok || !existsSync(wav)) return { failed: `whisper: ffmpeg could not extract the audio (${lastLine(ff.stderr)})` };
    const args = [
      "--with",
      PYAV_PIN,
      "whisper-ctranslate2",
      wav,
      "--model",
      whisperModel(),
      "--output_format",
      "json",
      "--output_dir",
      dir,
      "--batched",
      "True",
    ];
    const language = whisperLanguage(lang);
    if (language) args.push("--language", language);
    const w = await run("uvx", args, { timeoutMs: left(), cwd: dir, signal, env: whisperEnv() });
    if (w.missing) return { failed: "whisper needs uvx (https://docs.astral.sh/uv/)" };
    if (signal?.aborted) return { failed: "whisper: cancelled" };
    if (w.status === 124) return timedOut;
    const out = join(dir, "speech.json");
    if (!w.ok || !existsSync(out)) return { failed: `whisper: ${lastLine(w.stderr) || "failed"}` };
    return { segments: whisperSegments(readFileSync(out, "utf8")) };
  });
}

/**
 * The frames kept in `dir` show the video there was when they were taken: once
 * `meta.file` holds another one, put an empty set in their place (replaceRun
 * then removes the pictures the earlier one lists). Another video is one of
 * another length, or a file written since the frames were.
 */
function dropOutdatedFrames(dir: string, next: string, meta: VideoRunMeta): void {
  const index = join(dir, "frames.json");
  const kept = listedFrames(index).length ? readVideoRun(dir)?.meta : undefined;
  if (!kept || kept.file !== meta.file) return;
  const writtenAt = statSync(meta.file!, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (kept.duration === meta.duration && writtenAt <= statSync(index).mtimeMs) return;
  const refused = framesRefused(dir);
  if (refused) throw new Error(`the frames there show the video this file held before, and ${refused}`);
  writeFileSync(join(next, "frames.json"), "[]\n");
  writeFileSync(join(next, "FRAMES.md"), framesMarkdown(meta, [], "No frames: the video file has changed since they were taken. Extract them again."));
}

/**
 * Read a video file into `<root>/<key>/` (see localIdentity) — the same run a
 * URL gives — or reuse the run already there, unless `refresh`, or the run
 * was read in another language than `lang` asks. A subtitle file beside the
 * video is read first; whisper transcribes it otherwise. The two are the
 * `manual-subs` and `whisper` rungs of the ladder, and off when those are
 * (`<PREFIX>_VIDEO_ENGINES`, `<PREFIX>_WHISPER_MAX=0`): then no command runs.
 * Never throws.
 *
 * meta.json records the file (`file`), so localFileOf
 * finds it again for frames. Under NO_WRITE the transcript comes back in
 * `markdown` and nothing is written. A refresh that fails leaves the run there
 * was, and says so (see fetchVideoRun). The frames of a video the file no
 * longer holds go with its transcript.
 */
export async function fetchLocalRun(file: string, root: string, opts: LocalRunOptions = {}): Promise<VideoRunResult> {
  const r = await readLocalRun(file, root, opts);
  return !r.ok && r.id && opts.refresh ? withOlderRun(r, join(root, r.id)) : r;
}

interface LocalRunOptions {
  refresh?: boolean;
  lang?: string;
  deps?: Partial<VideoDeps>;
  signal?: AbortSignal;
}

async function readLocalRun(file: string, root: string, opts: LocalRunOptions): Promise<VideoRunResult> {
  const path = resolve(file);
  const { key, title, youtubeId } = localIdentity(path);
  if (!isLocalVideo(path)) return { ok: false, id: key, reason: `no video file at ${path}` };
  const { run } = videoDeps(opts.deps);
  const dir = join(root, key);
  const transcriptPath = join(dir, "TRANSCRIPT.md");
  if (!opts.refresh) {
    const kept = readKept(dir);
    if (kept && servesLang(kept.meta, opts.lang))
      return { ok: true, id: key, dir, transcript: transcriptPath, reused: true, meta: kept.meta, segments: kept.segments.length };
  }
  // What may read the file, settled before anything runs on it.
  const rungs = enabledTranscribers();
  if (!rungs.length) return { ok: false, id: key, reason: everyRungOff() };
  const sub = rungs.includes("manual-subs") ? sidecarSubtitle(path, opts.lang) : undefined;
  if (!sub) {
    const off = rungs.includes("whisper") ? whisperOff() : `whisper is switched off (${envName("VIDEO_ENGINES")})`;
    const looked = rungs.includes("manual-subs") ? `no ${opts.lang ? `${opts.lang} ` : ""}subtitle file beside the video, and ` : "";
    if (off) return { ok: false, id: key, reason: `${looked}${off}` };
  }
  const probed = await ffprobe(path, run, opts.signal);
  if ("error" in probed) return { ok: false, id: key, reason: probed.error };
  const meta: VideoMeta = {
    id: youtubeId ?? key,
    site: youtubeId ? "youtube" : "local",
    key,
    title: probed.title ?? title,
    duration: probed.duration,
    ...(opts.lang ? { language: opts.lang } : {}),
    chapters: probed.chapters,
    subtitles: [],
    autoCaptions: [],
    webpageUrl: youtubeId ? `https://www.youtube.com/watch?v=${youtubeId}` : pathToFileURL(path).href,
  };
  const starts = meta.chapters.map((c) => c.start);
  let segments: VideoSegment[];
  let via: VideoRunMeta["via"];
  let track: string | undefined;
  if (sub) {
    segments = mergeSegments(parseVtt(readFileSync(sub.file, "utf8")), starts);
    via = "manual-subs";
    track = sub.track;
  } else {
    const w = await whisperFile(path, meta.duration, opts.lang, run, opts.signal);
    if ("failed" in w) return { ok: false, id: key, reason: w.failed };
    segments = mergeSegments(w.segments, starts);
    via = "whisper";
  }
  const verdict = assessTranscript(segments, meta.duration);
  if (!verdict.ok) return { ok: false, id: key, reason: verdict.reason };
  const t: VideoTranscript = { text: segments.map((s) => s.text).join("\n"), segments, chapters: meta.chapters, meta, via, ...(track ? { track } : {}) };
  const runMeta: VideoRunMeta = {
    ...meta,
    via,
    ...(track ? { track } : {}),
    ...(opts.lang ? { lang: opts.lang } : {}),
    file: path,
    fetchedAt: new Date().toISOString(),
  };
  const markdown = transcriptMarkdown(t);
  const done = { ok: true as const, id: key, dir, transcript: transcriptPath, reused: false, meta: runMeta, segments: segments.length };
  if (isNoWrite()) return { ...done, markdown };
  try {
    writeRun(dir, segments, markdown, runMeta, (next) => dropOutdatedFrames(dir, next, runMeta));
  } catch (e) {
    return { ok: false, id: key, reason: `cannot write the run in ${dir}: ${(e as Error).message}` };
  }
  return done;
}

/** The file a run was read from, when it was read from disk and the file is still there. */
export function localFileOf(runDir: string): string | undefined {
  const file: unknown = readVideoRun(runDir)?.meta.file;
  return typeof file === "string" && isLocalVideo(file) ? file : undefined;
}

/**
 * Frames from the file on disk rather than a download: extractFrames with
 * `file`, so scene detection, dedup and FRAMES.md are the URL path's own.
 */
export function extractLocalFrames(
  runDir: string,
  file: string,
  opts: { effort?: FrameEffort; deps?: Partial<VideoDeps>; signal?: AbortSignal } = {},
): Promise<FramesResult> {
  return extractFrames(runDir, { ...opts, file });
}
