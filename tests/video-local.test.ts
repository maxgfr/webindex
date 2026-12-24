import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetNoWrite, setNoWrite } from "../src/no-write.js";
import {
  extractFrames,
  extractLocalFrames,
  fetchLocalRun,
  isLocalVideo,
  localFileOf,
  localIdentity,
  resetVideoLadderCache,
  setVideoDeps,
  type VideoRunner,
} from "../src/video.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "video-local-"));
});
afterEach(() => {
  setVideoDeps();
  resetVideoLadderCache();
  resetNoWrite();
  rmSync(dir, { recursive: true, force: true });
});

const probe = { format: { duration: "60.0" }, chapters: [{ start_time: "30.0", end_time: "60.0", tags: { title: "Second half" } }] };
const words = (n: number) => Array.from({ length: n }, (_, i) => `mot${i}`).join(" ");
const ok = { ok: true, status: 0, stdout: "", stderr: "" };

/** ffprobe answers `probe`; ffmpeg drops a wav; whisper writes its JSON next to it. */
function fakeTools(calls: string[][], over: { ffprobe?: unknown } = {}): VideoRunner {
  return async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "ffprobe") return { ...ok, stdout: JSON.stringify(over.ffprobe ?? probe) };
    if (cmd === "ffmpeg") writeFileSync(args[args.length - 1]!, "");
    if (cmd === "uvx") {
      const out = args[args.indexOf("--output_dir") + 1]!;
      const segments = [
        { start: 0, end: 20, text: ` ${words(20)}` },
        { start: 31, end: 50, text: ` ${words(20)}` },
      ];
      writeFileSync(join(out, "speech.json"), JSON.stringify({ segments }));
    }
    return ok;
  };
}

const video = (name: string) => {
  const f = join(dir, name);
  writeFileSync(f, "");
  return f;
};

describe("isLocalVideo", () => {
  it("tells a file on disk from a URL and from a missing path", () => {
    expect(isLocalVideo(video("a.webm"))).toBe(true);
    expect(isLocalVideo(join(dir, "missing.webm"))).toBe(false);
    expect(isLocalVideo(dir)).toBe(false);
    expect(isLocalVideo("https://www.youtube.com/watch?v=jNQXAC9IVRw")).toBe(false);
    expect(isLocalVideo(pathToFileURL(video("b.webm")).href)).toBe(false);
  });
});

describe("localIdentity", () => {
  it("keys a yt-dlp file name by its YouTube id, any other by a slug and a hash of its path", () => {
    expect(localIdentity("/x/Iran： le monde [rA2Dw0SYMHI].webm")).toEqual({
      key: "rA2Dw0SYMHI",
      title: "Iran： le monde",
      youtubeId: "rA2Dw0SYMHI",
    });
    const other = localIdentity("/x/My Talk.mp4");
    expect(other.key).toMatch(/^local-my-talk-[0-9a-f]{8}$/);
    expect(other.title).toBe("My Talk");
    expect(localIdentity("/y/My Talk.mp4").key).not.toBe(other.key);
    expect(localIdentity("/x/[]!.mp4").key).toMatch(/^local-video-[0-9a-f]{8}$/);
  });
});

describe("fetchLocalRun", () => {
  it("transcribes with local whisper into a run, then reuses it without any tool", async () => {
    const f = video("Talk [jNQXAC9IVRw].webm");
    const calls: string[][] = [];
    const r = await fetchLocalRun(f, join(dir, "runs"), { lang: "fr", deps: { run: fakeTools(calls) } });
    if (!r.ok) throw new Error(r.reason);
    expect(calls.map((c) => c[0])).toEqual(["ffprobe", "ffmpeg", "uvx"]);
    // The path reaches ffprobe after `--`, whisper is told the language and runs batched.
    expect(calls[0]!.slice(-2)).toEqual(["--", f]);
    expect(calls[2]).toEqual(expect.arrayContaining(["--language", "fr", "--batched", "True"]));
    expect(r.id).toBe("jNQXAC9IVRw");
    expect(r.meta).toMatchObject({ site: "youtube", via: "whisper", lang: "fr", file: f, duration: 60 });
    const md = readFileSync(r.transcript, "utf8");
    expect(md).toContain("# Talk");
    expect(md).toContain("https://www.youtube.com/watch?v=jNQXAC9IVRw");
    expect(md).toContain("## Second half");
    expect(md).toContain("[00:31]");
    expect(existsSync(join(r.dir, "segments.json"))).toBe(true);

    const again = await fetchLocalRun(f, join(dir, "runs"), { lang: "fr", deps: { run: fakeTools(calls) } });
    expect(again.ok && again.reused).toBe(true);
    expect(calls).toHaveLength(3);
    // Another language, or a refresh, reads the file again.
    expect((await fetchLocalRun(f, join(dir, "runs"), { lang: "en", deps: { run: fakeTools(calls) } })).ok).toBe(true);
    expect(calls).toHaveLength(6);
    const refreshed = await fetchLocalRun(f, join(dir, "runs"), { refresh: true, lang: "en", deps: { run: fakeTools(calls) } });
    expect(refreshed.ok && refreshed.reused).toBe(false);
  });

  it("keys any other file locally, with a file:// URL and the title ffprobe reads", async () => {
    const f = video("My Talk.mp4");
    const r = await fetchLocalRun(f, join(dir, "runs"), {
      deps: { run: fakeTools([], { ffprobe: { ...probe, format: { ...probe.format, tags: { title: "The Talk" } } } }) },
    });
    if (!r.ok) throw new Error(r.reason);
    expect(r.id).toMatch(/^local-my-talk-/);
    expect(r.meta).toMatchObject({ site: "local", title: "The Talk", webpageUrl: pathToFileURL(f).href });
    expect(r.meta.lang).toBeUndefined();
  });

  it("goes through the process-wide deps when the call passes none", async () => {
    const calls: string[][] = [];
    setVideoDeps({ run: fakeTools(calls) });
    const r = await fetchLocalRun(video("clip.mp4"), join(dir, "runs"));
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c[0])).toEqual(["ffprobe", "ffmpeg", "uvx"]);
  });

  it("prefers a subtitle file beside the video over whisper, in the language asked", async () => {
    const f = video("clip.mp4");
    const cue = (from: string, to: string) => `${from}.000 --> ${to}.000\n${words(30)}\n`;
    writeFileSync(join(dir, "clip.en.vtt"), `WEBVTT\n\n${cue("00:01", "00:20")}\n${cue("00:31", "00:50")}`);
    writeFileSync(join(dir, "clip.fr.srt"), `1\n00:00:01,000 --> 00:00:20,000\n${words(30)}\n\n2\n00:00:31,000 --> 00:00:50,000\n${words(30)}\n`);
    const calls: string[][] = [];
    const fr = await fetchLocalRun(f, join(dir, "runs"), { lang: "fr-FR", deps: { run: fakeTools(calls) } });
    if (!fr.ok) throw new Error(fr.reason);
    expect(fr.meta).toMatchObject({ via: "manual-subs", track: "fr" });
    expect(calls.map((c) => c[0])).toEqual(["ffprobe"]);
    // No language asked: WebVTT first.
    const any = await fetchLocalRun(f, join(dir, "runs2"), { deps: { run: fakeTools(calls) } });
    expect(any.ok && any.meta.track).toBe("en");
    // A language no file has: whisper.
    const de = await fetchLocalRun(f, join(dir, "runs3"), { lang: "de", deps: { run: fakeTools(calls) } });
    expect(de.ok && de.meta.via).toBe("whisper");
  });

  it("reads a bare <stem>.vtt only when no language is asked", async () => {
    const f = video("clip.mp4");
    writeFileSync(join(dir, "clip.vtt"), `WEBVTT\n\n00:01.000 --> 00:20.000\n${words(30)}\n`);
    const bare = await fetchLocalRun(f, join(dir, "runs"), { deps: { run: fakeTools([]) } });
    expect(bare.ok && bare.meta.via).toBe("manual-subs");
    expect(bare.ok && bare.meta.track).toBeUndefined();
    const fr = await fetchLocalRun(f, join(dir, "runs2"), { lang: "fr", deps: { run: fakeTools([]) } });
    expect(fr.ok && fr.meta.via).toBe("whisper");
  });

  it("says why when there is no file, no ffmpeg, no uvx or no usable transcript", async () => {
    const runs = join(dir, "runs");
    expect(await fetchLocalRun(join(dir, "missing.mp4"), runs)).toMatchObject({ ok: false, reason: expect.stringContaining("no video file at") });
    const f = video("clip.mp4");
    const missing = (tool: string): VideoRunner => {
      const real = fakeTools([]);
      return async (cmd, args, o) => (cmd === tool ? { ok: false, status: 127, stdout: "", stderr: "", missing: true } : real(cmd, args, o));
    };
    expect(await fetchLocalRun(f, runs, { deps: { run: missing("ffprobe") } })).toMatchObject({ ok: false, reason: "a local file needs ffmpeg (ffprobe)" });
    expect(await fetchLocalRun(f, runs, { deps: { run: missing("ffmpeg") } })).toMatchObject({ ok: false, reason: "whisper needs ffmpeg" });
    expect(await fetchLocalRun(f, runs, { deps: { run: missing("uvx") } })).toMatchObject({ ok: false, reason: expect.stringContaining("whisper needs uvx") });
    const timedOut: VideoRunner = async (cmd, args, o) => (cmd === "uvx" ? { ok: false, status: 124, stdout: "", stderr: "" } : fakeTools([])(cmd, args, o));
    expect(await fetchLocalRun(f, runs, { deps: { run: timedOut } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("WEBINDEX_TEST_WHISPER_TIMEOUT_MS"),
    });
    const unreadable: VideoRunner = async (cmd) => (cmd === "ffprobe" ? { ...ok, stdout: "not json" } : ok);
    expect(await fetchLocalRun(f, runs, { deps: { run: unreadable } })).toMatchObject({ ok: false, reason: "ffprobe returned unreadable metadata" });
    const silent: VideoRunner = async (cmd, args, o) => {
      if (cmd !== "uvx") return fakeTools([])(cmd, args, o);
      writeFileSync(join(args[args.indexOf("--output_dir") + 1]!, "speech.json"), JSON.stringify({ segments: [] }));
      return ok;
    };
    expect(await fetchLocalRun(f, runs, { deps: { run: silent } })).toMatchObject({ ok: false, reason: "empty transcript" });
    expect(existsSync(runs)).toBe(false);
  });

  describe("the subtitle file beside the video", () => {
    const track = async (name: string, runs: string) => {
      const r = await fetchLocalRun(join(dir, name), join(dir, runs), { deps: { run: fakeTools([]) } });
      return r.ok ? `${r.meta.via} ${r.meta.track ?? "-"}` : r.reason;
    };
    const subtitles = (...names: string[]) => {
      for (const n of names) writeFileSync(join(dir, n), `WEBVTT\n\n00:01.000 --> 00:50.000\n${words(30)}\n`);
    };

    it("is never the one of a video whose name starts the same", async () => {
      video("lecture.mp4");
      subtitles("lecture.part2.en.vtt", "lecture.part2.vtt", "lecture.en.part2.srt");
      expect(await track("lecture.mp4", "alone")).toBe("whisper -");
      video("lecture.part2.mp4");
      expect(await track("lecture.mp4", "both")).toBe("whisper -");
      expect(await track("lecture.part2.mp4", "second")).toBe("manual-subs en");
      // The longer name may be a language tag too.
      video("talk.mp4");
      video("talk.en.webm");
      subtitles("talk.en.vtt");
      expect(await track("talk.mp4", "short")).toBe("whisper -");
      expect(await track("talk.en.webm", "long")).toBe("manual-subs -");
      subtitles("talk.fr.vtt");
      expect(await track("talk.mp4", "french")).toBe("manual-subs fr");
    });

    it("is found under each way a language is written", async () => {
      video("clip.mp4");
      for (const [i, tag] of ["en", "EN", "eng", "pt-BR", "zh-Hans", "zh_CN", "en-orig", "es-419", "en.forced", "fr.sdh", "de.cc"].entries()) {
        subtitles(`clip.${tag}.vtt`);
        expect(await track("clip.mp4", `runs${i}`)).toBe(`manual-subs ${tag}`);
        rmSync(join(dir, `clip.${tag}.vtt`));
      }
      // The same video in another container is not another video.
      video("clip.mkv");
      subtitles("clip.en.srt");
      expect(await track("clip.mp4", "container")).toBe("manual-subs en");
    });
  });

  describe("with rungs switched off", () => {
    const read = async (runs = "runs", opts: { lang?: string } = {}) => {
      const calls: string[][] = [];
      const r = await fetchLocalRun(join(dir, "clip.mp4"), join(dir, runs), { ...opts, deps: { run: fakeTools(calls) } });
      return { r, ran: calls.map((c) => c[0]) };
    };
    const subtitle = () => writeFileSync(join(dir, "clip.en.vtt"), `WEBVTT\n\n00:01.000 --> 00:50.000\n${words(30)}\n`);
    beforeEach(() => void video("clip.mp4"));

    it("runs no command at all with VIDEO_ENGINES=none, and still reuses a run on disk", async () => {
      expect((await read("before")).r.ok).toBe(true);
      process.env.WEBINDEX_TEST_VIDEO_ENGINES = "none";
      subtitle();
      expect(await read()).toEqual({
        r: { ok: false, id: expect.stringMatching(/^local-clip-/), reason: "every transcript rung is switched off (WEBINDEX_TEST_VIDEO_ENGINES)" },
        ran: [],
      });
      expect(await read("before")).toMatchObject({ r: { ok: true, reused: true }, ran: [] });
    });

    it("extracts no audio and starts no whisper with WHISPER_MAX=0, but reads the subtitle file", async () => {
      process.env.WEBINDEX_TEST_WHISPER_MAX = "0";
      expect(await read()).toMatchObject({
        r: { ok: false, reason: "no subtitle file beside the video, and whisper is switched off (WEBINDEX_TEST_WHISPER_MAX=0)" },
        ran: [],
      });
      subtitle();
      expect(await read()).toMatchObject({ r: { ok: true, meta: { via: "manual-subs" } }, ran: ["ffprobe"] });
      expect(await read("french", { lang: "fr" })).toMatchObject({ r: { ok: false, reason: expect.stringContaining("no fr subtitle file") }, ran: [] });
    });

    it("runs whisper on a named file whatever the budget left, when there is one", async () => {
      process.env.WEBINDEX_TEST_WHISPER_MAX = "1";
      for (const runs of ["one", "two"]) expect(await read(runs)).toMatchObject({ r: { ok: true }, ran: ["ffprobe", "ffmpeg", "uvx"] });
    });

    it("reads the subtitle file only when manual-subs is a rung, and transcribes only when whisper is", async () => {
      subtitle();
      process.env.WEBINDEX_TEST_VIDEO_ENGINES = "whisper";
      expect(await read("whisper")).toMatchObject({ r: { ok: true, meta: { via: "whisper" } }, ran: ["ffprobe", "ffmpeg", "uvx"] });
      process.env.WEBINDEX_TEST_VIDEO_ENGINES = "auto-subs";
      expect(await read("auto")).toMatchObject({ r: { ok: false, reason: "whisper is switched off (WEBINDEX_TEST_VIDEO_ENGINES)" }, ran: [] });
      process.env.WEBINDEX_TEST_VIDEO_ENGINES = "manual-subs,auto-subs";
      expect(await read("subs")).toMatchObject({ r: { ok: true, meta: { via: "manual-subs" } }, ran: ["ffprobe"] });
    });
  });

  it("writes nothing under NO_WRITE, and hands the transcript back instead", async () => {
    setNoWrite(true);
    const r = await fetchLocalRun(video("clip.mp4"), join(dir, "runs"), { deps: { run: fakeTools([]) } });
    if (!r.ok) throw new Error(r.reason);
    expect(r.markdown).toContain("[00:31]");
    expect(existsSync(join(dir, "runs"))).toBe(false);
  });
});

describe("local frames", () => {
  // ffmpeg replaced: the scene pass leaves one frame at 13.2 s, a single-frame call writes its JPEG.
  const frameTools = (seen: string[][]): VideoRunner => {
    const transcribe = fakeTools([]);
    return async (cmd, args, o) => {
      seen.push([cmd, ...args]);
      if (cmd !== "ffmpeg" || args.includes("-ar")) return transcribe(cmd, args, o);
      const out = args[args.length - 1]!;
      if (args.some((a) => a.startsWith("select='gt(scene"))) {
        writeFileSync(join(dirname(out), "0001.jpg"), "jpg");
        return { ...ok, stderr: "[Parsed_showinfo_1 @ 0x1] n:   0 pts: 202752 pts_time:13.2     duration:    512\n" };
      }
      if (args.includes("-frames:v")) writeFileSync(out, "jpg");
      return ok;
    };
  };

  it("are taken from the file itself: yt-dlp is never run, and scenes are read from keyframes", async () => {
    const f = video("Talk [jNQXAC9IVRw].webm");
    const r = await fetchLocalRun(f, join(dir, "runs"), { deps: { run: fakeTools([]) } });
    if (!r.ok) throw new Error(r.reason);
    expect(localFileOf(r.dir)).toBe(f);
    const seen: string[][] = [];
    const frames = await extractLocalFrames(r.dir, f, { effort: "low", deps: { run: frameTools(seen), have: () => true } });
    if (!frames.ok) throw new Error(frames.reason);
    expect(seen.some((c) => c[0] === "yt-dlp")).toBe(false);
    const scene = seen.find((c) => c.some((x) => x.startsWith("select='gt(scene")))!;
    expect(scene.slice(1, 6)).toEqual(["-nostdin", "-hide_banner", "-skip_frame", "nokey", "-i"]);
    expect(scene[6]).toBe(f);
    // The scene at 13.2 s and the chapter start at 30 s, topped up with evenly spaced frames (fewer than three).
    expect(frames.frames.filter((x) => x.kind !== "interval").map((x) => [x.kind, x.time])).toEqual([
      ["scene", 13.2],
      ["chapter", 31],
    ]);
    expect(readFileSync(frames.markdown, "utf8")).toContain("# Talk — frames");
  });

  describe("once the run is read again", () => {
    let probed: unknown;
    let f: string;
    let runDir: string;
    const again = () => fetchLocalRun(f, join(dir, "runs"), { refresh: true, deps: { run: fakeTools([], { ffprobe: probed }) } });
    const pictures = () => readdirSync(join(runDir, "frames")).filter((p) => p.endsWith(".jpg"));
    beforeEach(async () => {
      probed = probe;
      f = video("clip.mp4");
      utimesSync(f, 1000, 1000);
      const r = await again();
      if (!r.ok) throw new Error(r.reason);
      runDir = r.dir;
      expect((await extractLocalFrames(runDir, f, { deps: { run: frameTools([]), have: () => true } })).ok).toBe(true);
      writeFileSync(join(runDir, "frames", "notes.txt"), "mine");
    });

    it.each([
      ["written over", () => writeFileSync(f, "another video")],
      ["replaced by an older file of another length", () => (probed = { format: { duration: "61.0" } })],
    ])("go when the video was %s", async (_how, change) => {
      expect(pictures().length).toBeGreaterThan(0);
      const later = Date.now() / 1000 + 5;
      change();
      if (probed === probe) utimesSync(f, later, later);
      expect((await again()).ok).toBe(true);
      expect(pictures()).toEqual([]);
      expect(JSON.parse(readFileSync(join(runDir, "frames.json"), "utf8"))).toEqual([]);
      const markdown = readFileSync(join(runDir, "FRAMES.md"), "utf8");
      expect(markdown).toContain("the video file has changed");
      expect(markdown).not.toContain(".jpg");
      expect(readFileSync(join(runDir, "frames", "notes.txt"), "utf8")).toBe("mine");
      // And a new set takes their place.
      expect((await extractLocalFrames(runDir, f, { deps: { run: frameTools([]), have: () => true } })).ok).toBe(true);
      expect(pictures().length).toBeGreaterThan(0);
    });

    it("are not taken from a file replaced during the extraction", async () => {
      const tools = frameTools([]);
      const replacing: typeof tools = async (cmd, args, opts) => {
        const r = await tools(cmd, args, opts);
        if (readFileSync(f, "utf8") !== "another video") {
          writeFileSync(f, "another video");
          expect((await again()).ok).toBe(true);
        }
        return r;
      };
      const r = await extractLocalFrames(runDir, f, { deps: { run: replacing, have: () => true } });
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("changed while its frames were taken") });
      expect(pictures()).toEqual([]);
    });

    it("stay when the video is the same", async () => {
      const kept = [pictures(), readFileSync(join(runDir, "FRAMES.md"), "utf8")];
      expect((await again()).ok).toBe(true);
      expect([pictures(), readFileSync(join(runDir, "FRAMES.md"), "utf8")]).toEqual(kept);
    });
  });

  it("need the file: the run's file:// page is nothing extractFrames may download", async () => {
    const f = video("clip.mp4");
    const r = await fetchLocalRun(f, join(dir, "runs"), { deps: { run: fakeTools([]) } });
    if (!r.ok) throw new Error(r.reason);
    // A file:// page is nothing extractFrames may download from.
    expect(await extractFrames(r.dir, { deps: { run: frameTools([]), have: () => true } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("names no page"),
    });
  });

  it("say why when the file is gone or the run is missing", async () => {
    const f = video("clip.mp4");
    const r = await fetchLocalRun(f, join(dir, "runs"), { deps: { run: fakeTools([]) } });
    if (!r.ok) throw new Error(r.reason);
    rmSync(f);
    expect(localFileOf(r.dir)).toBeUndefined();
    expect(await extractLocalFrames(r.dir, f, { deps: { run: frameTools([]), have: () => true } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no video file at"),
    });
    expect(localFileOf(join(dir, "nothing"))).toBeUndefined();
    expect(await extractLocalFrames(join(dir, "nothing"), video("other.mp4"))).toMatchObject({ ok: false, reason: expect.stringContaining("no video run") });
  });
});
