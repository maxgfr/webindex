import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env, envName, userTmpDir } from "../brand.js";
import { isNoWrite } from "../no-write.js";
import { openPrivateTmpDir } from "../private-dir.js";
import { redactUrls } from "../redact.js";
import { bm25Score, buildBm25Index, type Bm25Doc } from "../rank.js";
import { type RunFile, readWhole, replaceRun } from "./generation.js";
import { transcribeVideo, videoDeps, type VideoLadderOptions, type VideoTranscriberId, type VideoTranscript } from "./ladder.js";
import { formatStamp, transcriptMarkdown } from "./markdown.js";
import { pageHash, videoSource, videoUrlAt } from "./url.js";
import type { VideoSegment } from "./vtt.js";
import { probeVideo, type VideoChapter, type VideoMeta } from "./ytdlp.js";

// A video read once and kept: `<root>/<videoId>/` holds the transcript as
// Markdown (TRANSCRIPT.md, what a reader opens), its segments (segments.json,
// what search and citation checks read) and its metadata (meta.json).
//
// The directory IS the cache. Asking about a video already read costs no
// yt-dlp call at all — which is the point: a question about a talk should not
// re-download its subtitles, let alone transcribe it again with whisper.

/** Where video runs live: `--out`, else `<PREFIX>_VIDEO_DIR`, else `<tmp>/<brand>-<uid>/video`. */
export function videoRoot(out?: string): string {
  // A blank `--out=` is none, as a blank variable is unset: resolve("") is the
  // current directory, and the runs were written wherever the command ran.
  const named = (out?.trim() ? out : undefined) ?? env("VIDEO_DIR");
  if (named !== undefined || typeof process.getuid !== "function") return resolve(named ?? userTmpDir("video"));
  // The default sits under the shared temp dir, at a path any local user can
  // predict and create first: it must prove to be the caller's own (0700, no
  // link, not writable by others — see openPrivateTmpDir), as the fetch cache
  // and the clone cache beside it must. A run planted there was searched and
  // cited as the video's transcript. A directory that is named is taken as given.
  const dir = resolve(userTmpDir("video"));
  const { refused } = openPrivateTmpDir(dir, !isNoWrite());
  if (refused) throw new Error(`the video directory is not used: ${refused}. Remove it, or set ${envName("VIDEO_DIR")} to a directory only you can write.`);
  return dir;
}

/** meta.json: the video's metadata plus how and when its transcript was made. */
export interface VideoRunMeta extends VideoMeta {
  via: VideoTranscriberId;
  /** The subtitle track read (`en`, `fr`, `en-orig`); absent for whisper. */
  track?: string;
  /** The language the caller asked for, when it asked. */
  lang?: string;
  /**
   * Which page was asked for, as a hash (see pageHash): `webpageUrl` may be
   * masked, and two pages then look alike. Absent for a file, and from the runs
   * of earlier versions.
   */
  pageHash?: string;
  /** The file on this machine the run was read from (see fetchLocalRun); absent for a URL. */
  file?: string;
  fetchedAt: string;
}

export type VideoRunResult =
  | {
      ok: true;
      id: string;
      dir: string;
      transcript: string;
      reused: boolean;
      meta: VideoRunMeta;
      segments: number;
      /**
       * The transcript itself: when it was asked for, or when nothing was written
       * (NO_WRITE), and `transcript` then names a file that does not exist.
       */
      markdown?: string;
    }
  | {
      ok: false;
      id?: string;
      reason: string;
      /** A refresh failed, and the run read before it is still there: what searches and frames go on using, as old as its `fetchedAt`. */
      older?: { dir: string; transcript: string; meta: VideoRunMeta; segments: number; markdown?: string };
    };

const baseLang = (tag: string) =>
  tag
    .toLowerCase()
    .replace(/-orig$/, "")
    .split(/[-_]/)[0];

/** Whether a kept run answers a request for `lang`: any run when none is asked, else one read in that language. */
export function servesLang(meta: VideoRunMeta, lang: string | undefined): boolean {
  if (!lang) return true;
  const read = meta.track ?? meta.lang ?? meta.language;
  return read !== undefined && baseLang(read) === baseLang(lang);
}

const parsed = <T>(json: string | undefined): T | undefined => {
  try {
    return json === undefined ? undefined : (JSON.parse(json) as T);
  } catch {
    return undefined;
  }
};

const readJson = <T>(path: string): T | undefined => {
  try {
    return parsed<T>(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** What a run holds: its metadata and its segments. */
export interface VideoRun {
  meta: VideoRunMeta;
  segments: VideoSegment[];
}

/** A run already on disk: its metadata and segments, or undefined when either is missing or unreadable. */
export function readVideoRun(dir: string): VideoRun | undefined {
  return readWhole(dir, readFiles);
}

const readMeta = (file: RunFile) => parsed<Partial<VideoRunMeta>>(file("meta.json"));

function readFiles(file: RunFile): VideoRun | undefined {
  const meta = readMeta(file) as VideoRunMeta | undefined;
  const segments = parsed<VideoSegment[]>(file("segments.json"));
  if (!meta?.id || !Array.isArray(segments)) return undefined;
  // A run written before addresses were masked (see VideoMeta) still holds a
  // signed one whole: it goes no further than its own files.
  const webpageUrl = redactUrls(String(meta.webpageUrl ?? ""));
  return { meta: webpageUrl && webpageUrl !== meta.webpageUrl ? { ...meta, webpageUrl, signed: true } : meta, segments };
}

/** A run with its transcript as Markdown, both of one reading: what an answer is made of. Undefined when any of it is missing. */
export function readKept(dir: string): (VideoRun & { markdown: string }) | undefined {
  return readWhole(dir, (file) => {
    const run = readFiles(file);
    const markdown = file("TRANSCRIPT.md");
    return run && markdown !== undefined ? { ...run, markdown } : undefined;
  });
}

/** Write a run's three files, in place of those of an earlier reading: all of them, or none (see replaceRun). `also` writes in `next` what else has to change with them. */
export function writeRun(dir: string, segments: VideoSegment[], markdown: string, meta: VideoRunMeta, also?: (next: string) => void): void {
  replaceRun(dir, (next) => {
    also?.(next);
    writeFileSync(join(next, "segments.json"), `${JSON.stringify(segments, null, 1)}\n`);
    writeFileSync(join(next, "TRANSCRIPT.md"), markdown);
    writeFileSync(join(next, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  });
}

/** The day a run was read, for a reader. */
export const readOn = (meta: VideoRunMeta): string => (typeof meta.fetchedAt === "string" ? meta.fetchedAt.slice(0, 10) : "a day it does not say");

/**
 * What a failed refresh answers: why, and that the run in `dir`, read earlier,
 * is what is left to use. Unchanged when there is no such run.
 */
export function withOlderRun(r: VideoRunResult, dir: string | undefined, opts: { markdown?: boolean } = {}): VideoRunResult {
  if (r.ok || !dir) return r;
  const run = readKept(dir);
  if (!run) return r;
  return {
    ...r,
    reason: `${r.reason} — the refresh failed; what is kept is the older copy, read on ${readOn(run.meta)}`,
    older: {
      dir,
      transcript: join(dir, "TRANSCRIPT.md"),
      meta: run.meta,
      segments: run.segments.length,
      ...(opts.markdown ? { markdown: run.markdown } : {}),
    },
  };
}

/**
 * Read a video into `<root>/<key>/` — the YouTube id, else `<site>-<id>` —
 * or reuse the run already there —
 * unless `refresh`, or the run was read in another language than `lang` asks.
 * Never throws: a video with no transcript, or a run that cannot be written,
 * comes back as a reason.
 *
 * The run is replaced whole, so one cut short is never taken for a whole one,
 * nor for a part of the one before it. Under NO_WRITE nothing is written, and nothing is collected either —
 * the transcript comes back in `markdown`: a long-lived MCP server would
 * otherwise keep every transcript it ever read in memory.
 *
 * A refresh that fails deletes nothing: the run read earlier stays, and comes
 * back in `older` with its date in the reason.
 *
 * With `markdown`, the transcript comes back too. A caller that shows it asks
 * for it here: opened afterwards, the file may be that of a later reading.
 */
export async function fetchVideoRun(
  url: string,
  root: string,
  opts: VideoLadderOptions & { refresh?: boolean; markdown?: boolean } = {},
): Promise<VideoRunResult> {
  const r = await readRun(url, root, opts);
  if (r.ok || !opts.refresh) return r;
  return withOlderRun(r, r.id ? join(root, r.id) : runOfPage(root, url), opts);
}

/**
 * The latest run under `root` read from the page at `url`, when the page could
 * not be reached to say which run is its own. Two pages may differ by a part
 * of their address that is masked in what is kept: a run is only that of this
 * very page, by its hash, or by its whole address where that is what it holds.
 * Only the metadata of the others is read, one run after the other: a root can
 * hold years of transcripts.
 */
export function runOfPage(root: string, url: string): string | undefined {
  const page = videoSource(url, { anySite: true })?.url;
  if (!page) return undefined;
  const hash = pageHash(page);
  let found: { dir: string; readAt: number } | undefined;
  for (const name of childNames(root)) {
    const dir = join(root, name);
    const kept = readWhole(dir, readMeta);
    if (!kept?.id || !(kept.pageHash === hash || (!kept.signed && kept.webpageUrl === page))) continue;
    const readAt = Date.parse(String(kept.fetchedAt)) || 0;
    if (!found || readAt > found.readAt) found = { dir, readAt };
  }
  return found?.dir;
}

/** fetchVideoRun, without what is left of an earlier read when a refresh fails: a corpus says of each video what this read gave. */
export async function readRun(url: string, root: string, opts: VideoLadderOptions & { refresh?: boolean; markdown?: boolean } = {}): Promise<VideoRunResult> {
  const source = videoSource(url, { anySite: !opts.knownHostsOnly });
  if (!source) return { ok: false, reason: `not a video URL${opts.knownHostsOnly ? " on a known video host" : ""}: ${redactUrls(url)}` };
  const kept = (key: string): VideoRunResult | undefined => {
    if (opts.refresh) return undefined;
    const dir = join(root, key);
    const run = readKept(dir);
    if (!run || !servesLang(run.meta, opts.lang)) return undefined;
    const done = { ok: true as const, id: key, dir, transcript: join(dir, "TRANSCRIPT.md"), reused: true, meta: run.meta, segments: run.segments.length };
    return opts.markdown ? { ...done, markdown: run.markdown } : done;
  };
  // A known host's URL names its run: no yt-dlp at all for a video already read.
  if (source.key) {
    const reused = kept(source.key);
    if (reused) return reused;
  }
  // Any other page is probed first — once, the ladder reuses the probe — to learn its key.
  let probed: VideoLadderOptions["probed"];
  if (!source.key) {
    const probe = await probeVideo(source.url, videoDeps(opts.deps).run, opts.signal, opts.knownHostsOnly);
    if ("error" in probe) return { ok: false, reason: probe.error };
    const reused = kept(probe.meta.key ?? probe.meta.id);
    if (reused) return reused;
    probed = probe;
  }
  const t: VideoTranscript = await transcribeVideo(url, { ...opts, ...(probed ? { probed } : {}) });
  // Written where the next lookup will look: the URL's own key when it has one.
  const id = source.key ?? t.meta?.key ?? t.meta?.id;
  if (!t.via || !t.meta || !id) return { ok: false, ...(id ? { id } : {}), reason: t.reason ?? "no transcript" };
  const dir = join(root, id);
  const transcriptPath = join(dir, "TRANSCRIPT.md");
  const meta: VideoRunMeta = {
    ...t.meta,
    via: t.via,
    ...(t.track ? { track: t.track } : {}),
    ...(opts.lang ? { lang: opts.lang } : {}),
    pageHash: pageHash(source.url),
    fetchedAt: new Date().toISOString(),
  };
  const markdown = transcriptMarkdown(t);
  const done = { ok: true as const, id, dir, transcript: transcriptPath, reused: false, meta, segments: t.segments.length };
  if (isNoWrite()) return { ...done, markdown };
  try {
    writeRun(dir, t.segments, markdown, meta);
  } catch (e) {
    return { ok: false, id, reason: `cannot write the run in ${dir}: ${(e as Error).message}` };
  }
  return opts.markdown ? { ...done, markdown } : done;
}

/** One passage a search found: where it is, a link that opens the video there, and its text. */
export interface VideoHit {
  /** `V1`… when the directory is a corpus, else the run key. */
  label: string;
  /** The run key: the YouTube id, else `<site>-<id>`. */
  videoId: string;
  title: string;
  chapter?: string;
  /** Where the words that answer begin: the passage's best-matching segment, not the passage's own start. */
  start: number;
  stamp: string;
  url: string;
  /** The whole passage, for context. */
  text: string;
  score: number;
}

const PASSAGE_S = 45;

/** Consecutive segments grouped into passages of about 45 s — the unit a search returns — never across a chapter start. */
export function videoPassages(segments: VideoSegment[], chapterStarts: number[] = []): VideoSegment[] {
  return passageGroups(segments, chapterStarts).map((g) => ({ start: g[0]!.start, end: g[g.length - 1]!.end, text: g.map((s) => s.text).join(" ") }));
}

/** The segments of each passage, kept apart so a hit can point at the one that answers. */
function passageGroups(segments: VideoSegment[], chapterStarts: number[]): VideoSegment[][] {
  const out: VideoSegment[][] = [];
  let cur: VideoSegment[] = [];
  for (const s of segments) {
    if (cur.length && chapterStarts.some((b) => b > cur[0]!.start + 0.5 && b <= s.start + 0.5)) {
      out.push(cur);
      cur = [];
    }
    cur.push(s);
    if (s.end - cur[0]!.start >= PASSAGE_S) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

export { videoUrlAt };

/** What a directory holds, by name and in a stable order. */
function childNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** The runs under a directory, in a stable order: the directory itself when it is one run, else its children that are. */
export function listVideoRuns(dir: string): { dir: string; meta: VideoRunMeta; segments: VideoSegment[] }[] {
  const self = readVideoRun(dir);
  if (self) return [{ dir, ...self }];
  return childNames(dir).flatMap((name) => {
    const child = join(dir, name);
    // No folder, no run: readVideoRun looks for none in a file.
    const run = readVideoRun(child);
    return run ? [{ dir: child, ...run }] : [];
  });
}

/** A corpus directory's V# labels (from its corpus.json), keyed by video id; empty for any other directory. */
export function corpusLabels(dir: string): Map<string, string> {
  const c = readJson<{ videos?: ({ label?: unknown; id?: unknown } | null)[] }>(join(dir, "corpus.json"));
  const out = new Map<string, string>();
  for (const v of Array.isArray(c?.videos) ? c.videos : []) if (typeof v?.id === "string" && typeof v.label === "string") out.set(v.id, v.label);
  return out;
}

/**
 * The runs under `dir` that its last corpus could not read, by id, with the
 * reason. A transcript left there by an earlier read says nothing of what the
 * video holds now; one read since that corpus was written does.
 */
export function unreadInCorpus(dir: string): Map<string, string> {
  const c = readJson<{ createdAt?: unknown; videos?: ({ id?: unknown; reason?: unknown } | null)[] }>(join(dir, "corpus.json"));
  const out = new Map<string, string>();
  for (const v of Array.isArray(c?.videos) ? c.videos : []) {
    if (typeof v?.id !== "string" || typeof v.reason !== "string") continue;
    const readAt = Date.parse(String(readWhole(join(dir, v.id), readMeta)?.fetchedAt));
    // NaN, when either date is missing, is later than nothing.
    if (!(readAt > Date.parse(String(c!.createdAt)))) out.set(v.id, v.reason);
  }
  return out;
}

// The latest chapter that has started by `t`, whatever order meta.json lists them in.
const chapterAt = (chapters: VideoChapter[], t: number) => [...chapters].sort((a, b) => b.start - a.start).find((c) => c.start <= t + 0.5)?.title;

/**
 * Search the transcripts under `dir` — one run, or every run in it — for a
 * question: ~45 s passages ranked by BM25F, chapter titles weighted as
 * headings. Each hit is labelled with its video's V# when `dir` is a corpus
 * (see fetchVideoCorpus), or `labels` says so; with its id otherwise. A video
 * the corpus could not read answers nothing (see unreadInCorpus).
 */
export function searchVideoRuns(dir: string, query: string, opts: { limit?: number; labels?: Map<string, string> } = {}): VideoHit[] {
  const labels = opts.labels ?? corpusLabels(dir);
  const docs: (Bm25Doc & { parts: VideoSegment[]; meta: VideoRunMeta; key: string; chapter?: string })[] = [];
  const unread = unreadInCorpus(dir);
  for (const run of listVideoRuns(dir)) {
    const { meta } = run;
    const key = meta.key ?? meta.id;
    if (unread.has(key)) continue;
    for (const parts of passageGroups(
      run.segments,
      (meta.chapters ?? []).map((c) => c.start).sort((a, b) => a - b),
    )) {
      const chapter = chapterAt(meta.chapters ?? [], parts[0]!.start);
      docs.push({ id: `${key}@${parts[0]!.start}`, title: "", headings: chapter ?? "", body: parts.map((s) => s.text).join(" "), parts, meta, key, chapter });
    }
  }
  const index = buildBm25Index(query, docs);
  const scored = docs
    .map((d) => ({ d, score: Math.round(bm25Score(index, d) * 1000) / 1000 }))
    .filter((x) => x.score > 0)
    // Ties by id in code-unit order: localeCompare reads LANG, and two machines printed two orders.
    .sort((a, b) => b.score - a.score || (a.d.key < b.d.key ? -1 : a.d.key > b.d.key ? 1 : 0) || a.d.parts[0]!.start - b.d.parts[0]!.start)
    .slice(0, opts.limit ?? 10);
  return scored.map(({ d, score }) => {
    // The stamp a reader cites: the segment inside the passage that matches
    // best, not a passage start up to 45 s before the words that answer.
    let best = d.parts[0]!;
    let top = 0;
    for (const s of d.parts) {
      const sc = bm25Score(index, { id: `${d.id}#${s.start}`, title: "", headings: "", body: s.text });
      if (sc > top) {
        top = sc;
        best = s;
      }
    }
    return {
      label: labels.get(d.key) ?? d.key,
      videoId: d.key,
      title: d.meta.title,
      ...(d.chapter ? { chapter: d.chapter } : {}),
      start: best.start,
      stamp: formatStamp(best.start),
      url: videoUrlAt(d.meta.webpageUrl, best.start),
      text: d.body,
      score,
    };
  });
}
