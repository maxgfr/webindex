import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webindexAdapter } from "../src/cli.js";
import { resetNoWrite, setNoWrite } from "../src/no-write.js";
import { extractFrames, fetchVideoRun, readVideoRun, resetVideoLadderCache, searchVideoRuns, setVideoDeps, type VideoRunner } from "../src/video.js";
import { writeRun } from "../src/video/run.js";

// A run is replaced whole. Every step of a replacement that changes the disk
// in `disk.root` goes through here, and past `disk.left` of them none does:
// what a process killed at that instant leaves. `disk.meanwhile` is what
// happens elsewhere just before a step, or before a transcript is opened.
type Elsewhere = ((step: number | "TRANSCRIPT.md") => void) | undefined;
const disk = vi.hoisted(() => ({ root: "", left: Number.POSITIVE_INFINITY, steps: 0, meanwhile: undefined as Elsewhere }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const elsewhere = (step: number | "TRANSCRIPT.md") => {
    const happens = disk.meanwhile;
    disk.meanwhile = undefined;
    happens?.(step);
    disk.meanwhile ??= happens;
  };
  const change = <A extends unknown[], R>(f: (...args: A) => R) =>
    function step(...args: A): R {
      if (!args.some((a) => typeof a === "string" && a.startsWith(disk.root))) return f(...args);
      if (disk.left-- <= 0) throw new Error("killed");
      elsewhere(disk.steps++);
      return f(...args);
    };
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith("TRANSCRIPT.md")) elsewhere("TRANSCRIPT.md");
      return fs.readFileSync(...args);
    }) as typeof fs.readFileSync,
    writeFileSync: change(fs.writeFileSync),
    renameSync: change(fs.renameSync),
    rmSync: change(fs.rmSync),
    rmdirSync: change(fs.rmdirSync),
    mkdirSync: change(fs.mkdirSync),
    linkSync: change(fs.linkSync),
    symlinkSync: change(fs.symlinkSync),
    copyFileSync: change(fs.copyFileSync),
    chmodSync: change(fs.chmodSync),
    unlinkSync: change(fs.unlinkSync),
  };
});

const ZOO = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const WORDS: Record<string, string> = { en: "hello elephants over there", fr: "bonjour les elephants", de: "hallo elephants" };
const ok = (stdout = "", stderr = "") => ({ ok: true, status: 0, stdout, stderr });
/** The times of the pictures ffmpeg finds, and what happens elsewhere while it looks. */
let shown: number[];
let meanwhile: () => Promise<unknown>;
const run: VideoRunner = async (cmd, args) => {
  if (cmd === "ffmpeg") {
    const out = args[args.length - 1]!;
    if (args.includes("rawvideo")) {
      await meanwhile();
      writeFileSync(out, "");
      return ok();
    }
    shown.forEach((t, i) => {
      writeFileSync(join(dirname(out), `000${i + 1}.jpg`), `picture at ${t}`);
    });
    return ok("", shown.map((t, i) => `[Parsed_showinfo_1 @ 0x1] n:   ${i} pts: ${t} pts_time:${t} duration:1`).join("\n"));
  }
  if (args.includes("-J"))
    return ok(JSON.stringify({ id: "jNQXAC9IVRw", extractor_key: "Youtube", title: "Zoo", duration: 9, webpage_url: ZOO, subtitles: { en: [], fr: [] } }));
  if (!args.includes("--write-subs")) {
    writeFileSync(join(dirname(args[args.indexOf("-o") + 1]!), "video.mp4"), "mp4");
    return ok();
  }
  const lang = args[args.indexOf("--sub-langs") + 1]!;
  writeFileSync(join(dirname(args[args.indexOf("-o") + 1]!), `sub.${lang}.vtt`), `WEBVTT\n\n00:01.000 --> 00:05.000\n${WORDS[lang]}\n`);
  return ok();
};

let root: string;
const alive = () => Object.assign(disk, { left: Number.POSITIVE_INFINITY, steps: 0, meanwhile: undefined });
beforeEach(() => {
  alive();
  root = realpathSync(mkdtempSync(join(tmpdir(), "video-replace-")));
  disk.root = root;
  shown = [1, 2, 6];
  meanwhile = async () => {};
  setVideoDeps({ run, have: () => true });
});
afterEach(() => {
  alive();
  resetNoWrite();
  setVideoDeps();
  resetVideoLadderCache();
  rmSync(root, { recursive: true, force: true });
});

const read = async (lang: string) => {
  const r = await fetchVideoRun(ZOO, root, { lang, refresh: true });
  if (!r.ok) throw new Error(r.reason);
  return r;
};
/** A German reading of the same video, written by somebody else. */
const german = (dir: string) => writeRun(dir, [{ start: 1, end: 5, text: WORDS.de! }], `[00:01] ${WORDS.de}\n`, { ...readVideoRun(dir)!.meta, track: "de" });
/** The language each part of the run is in, as one word when they agree. */
const languages = (dir: string): string => {
  const kept = readVideoRun(dir);
  const said = kept?.segments[0]?.text;
  const transcript = existsSync(join(dir, "TRANSCRIPT.md")) ? readFileSync(join(dir, "TRANSCRIPT.md"), "utf8") : undefined;
  const parts = [kept?.meta.track];
  for (const text of transcript === undefined ? [said] : [said, transcript]) parts.push(Object.keys(WORDS).find((l) => text?.includes(WORDS[l]!)));
  return [...new Set(parts)].join("+");
};

describe("replacing a run", () => {
  it("leaves the older one or the new one, wherever the process is killed", async () => {
    const { dir } = await read("en");
    alive();
    await read("fr");
    const steps = disk.steps;
    expect(steps).toBeGreaterThan(3);
    const seen: string[] = [];
    for (let n = 0; n < steps; n++) {
      alive();
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      await read("en");
      writeFileSync(join(dir, "notes.txt"), "mine");
      disk.left = n;
      await fetchVideoRun(ZOO, root, { lang: "fr", refresh: true }).catch(() => {});
      alive();
      // Something is saved in the folder of the run before anybody opens it again.
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "later.txt"), "later");
      // Read by one that may write nothing, then by one that may.
      setNoWrite(true);
      const found = readVideoRun(dir)?.meta.track;
      expect(["en", "fr"], `killed at step ${n + 1} of ${steps}`).toContain(found);
      expect(readVideoRun(dir)!.segments[0]!.text).toContain(WORDS[found!]);
      setNoWrite(false);
      expect(languages(dir)).toBe(found);
      seen.push(found!);
      // Searched meanwhile, then used and refreshed by the next process.
      expect(searchVideoRuns(root, "elephants"), `step ${n + 1}`).toHaveLength(1);
      expect(await fetchVideoRun(ZOO, root)).toMatchObject({ ok: true, reused: true, dir });
      expect(languages(dir)).toBe(found);
      await read("fr");
      expect(languages(dir)).toBe("fr");
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
      expect(readFileSync(join(dir, "later.txt"), "utf8")).toBe("later");
      expect(readdirSync(root)).toEqual([basename(dir)]);
    }
    expect(new Set(seen)).toEqual(new Set(["en", "fr"]));
  }, 60_000);

  /** Refresh in French, once per step of it, with `happens` just before that step. */
  const atEachStep = async (happens: (dir: string) => void, then: (dir: string, r: Awaited<ReturnType<typeof fetchVideoRun>>) => void) => {
    await read("en");
    alive();
    await read("fr");
    const steps = disk.steps;
    for (let n = 0; n < steps; n++) {
      alive();
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const { dir } = await read("en");
      writeFileSync(join(dir, "notes.txt"), "mine");
      alive();
      let done = false;
      disk.meanwhile = (step) => {
        if (step !== n || done) return;
        done = true;
        happens(dir);
      };
      const r = await fetchVideoRun(ZOO, root, { lang: "fr", refresh: true });
      alive();
      expect(done).toBe(true);
      then(dir, r);
      expect(readdirSync(dir).sort()).toEqual(["TRANSCRIPT.md", "meta.json", "notes.txt", "segments.json"]);
      expect(readdirSync(root)).toEqual([basename(dir)]);
    }
  };

  it("keeps what is saved in the folder of the run at any instant of a refresh", async () => {
    await atEachStep(
      (dir) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "notes.tmp"), "edited");
        renameSync(join(dir, "notes.tmp"), join(dir, "notes.txt"));
      },
      (dir) => {
        expect(languages(dir)).toBe("fr");
        expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("edited");
      },
    );
  }, 60_000);

  it("lets two processes replace it at once, at any instant of one another", async () => {
    await atEachStep(german, (dir, r) => {
      expect(r).toMatchObject({ ok: true });
      expect(["fr", "de"]).toContain(languages(dir));
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
    });
  }, 60_000);

  it("stops a writer that slept so long that another took it for dead", async () => {
    const { dir } = await read("en");
    alive();
    let slept = false;
    disk.meanwhile = () => {
      const own = readdirSync(dir).find((n) => n.startsWith(".next-"));
      if (!own || !existsSync(join(dir, own, "meta.json")) || slept) return;
      slept = true;
      utimesSync(join(dir, own), 1, 1);
      german(dir);
    };
    expect(await fetchVideoRun(ZOO, root, { lang: "fr", refresh: true })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("took this one for dead"),
    });
    expect(languages(dir)).toBe("de");
    expect(readdirSync(dir).sort()).toEqual(["TRANSCRIPT.md", "meta.json", "segments.json"]);
  });

  it("leaves alone a .next folder that is not its own, like the build of a Next.js application", async () => {
    // `--out .` in the folder of the application: a search opens it as if it were a run.
    const { dir } = await read("en");
    for (const at of [root, dir]) {
      writeFileSync(join(at, "package.json"), "mine");
      mkdirSync(join(at, ".next", "server"), { recursive: true });
      writeFileSync(join(at, ".next", "package.json"), "built");
      writeFileSync(join(at, ".next", "server", "app.js"), "built");
    }
    mkdirSync(join(dir, ".next-project"));
    utimesSync(join(dir, ".next-project"), 1, 1);
    expect(searchVideoRuns(root, "elephants")).toHaveLength(1);
    await fetchVideoRun(ZOO, root, { lang: "fr", refresh: true });
    for (const at of [root, dir]) {
      expect(readFileSync(join(at, "package.json"), "utf8")).toBe("mine");
      expect(readFileSync(join(at, ".next", "server", "app.js"), "utf8")).toBe("built");
    }
    expect(existsSync(join(dir, ".next-project"))).toBe(true);
  });

  it("answers over MCP with the transcript of the reading it chose, not of one that landed since", async () => {
    const { dir } = await read("en");
    alive();
    let landed = false;
    disk.meanwhile = (step) => {
      if (step !== "TRANSCRIPT.md" || landed) return;
      landed = true;
      german(dir);
    };
    const tool = await webindexAdapter().callTool("webindex_video_fetch", { url: ZOO, lang: "en", dir: root });
    expect(landed).toBe(true);
    expect(tool.text).toContain(WORDS.en);
    expect(tool.text).not.toContain(WORDS.de);
  });

  it.skipIf(process.platform === "win32")("keeps whatever else the folder holds, links and private subfolders included", async () => {
    const { dir } = await read("en");
    mkdirSync(join(dir, "sub"), { mode: 0o700 });
    writeFileSync(join(dir, "sub", "a.txt"), "a");
    writeFileSync(join(root, "elsewhere.txt"), "elsewhere");
    symlinkSync("../elsewhere.txt", join(dir, "link"));
    await read("fr");
    expect(readFileSync(join(dir, "sub", "a.txt"), "utf8")).toBe("a");
    expect(lstatSync(join(dir, "sub")).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "link"), "utf8")).toBe("elsewhere");
  });

  it("reads a run the published version wrote, and replaces it", async () => {
    const dir = join(root, "jNQXAC9IVRw");
    mkdirSync(dir);
    writeFileSync(join(dir, "segments.json"), JSON.stringify([{ start: 1, end: 5, text: WORDS.en }]));
    writeFileSync(join(dir, "TRANSCRIPT.md"), `[00:01] ${WORDS.en}\n`);
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: "jNQXAC9IVRw", title: "Zoo", chapters: [], webpageUrl: ZOO, via: "manual-subs", track: "en" }));
    expect(await fetchVideoRun(ZOO, root)).toMatchObject({ ok: true, reused: true });
    await read("fr");
    expect(languages(dir)).toBe("fr");
  });

  /** The times of the frames, each as frames.json, FRAMES.md and the pictures have them, as one list when they agree. */
  const times = (dir: string): string => {
    const listed = JSON.parse(readFileSync(join(dir, "frames.json"), "utf8")) as { time: number }[];
    const shownIn = [...readFileSync(join(dir, "FRAMES.md"), "utf8").matchAll(/!\[00:0(\d)\]/g)].map((m) => m[1]);
    const pictures = readdirSync(join(dir, "frames")).filter((f) => f.endsWith(".jpg"));
    const taken = pictures.map((f) => readFileSync(join(dir, "frames", f), "utf8").slice(-1));
    return [...new Set([listed.map((f) => f.time).join(), shownIn.join(), taken.join()])].join(" and ");
  };

  it("leaves the older frames or the new ones, wherever an extraction is killed", async () => {
    const { dir } = await read("en");
    await extractFrames(dir);
    shown = [3, 4, 5];
    alive();
    expect(await extractFrames(dir)).toMatchObject({ ok: true });
    const steps = disk.steps;
    const seen: string[] = [];
    for (let n = 0; n < steps; n++) {
      alive();
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      await read("en");
      shown = [1, 2, 6];
      await extractFrames(dir);
      writeFileSync(join(dir, "frames", "notes.txt"), "mine");
      shown = [3, 4, 5];
      disk.left = n;
      await extractFrames(dir).catch(() => {});
      alive();
      // Used again by the next process, which finds the run where it was.
      expect(await fetchVideoRun(ZOO, root)).toMatchObject({ ok: true, reused: true, dir });
      const found = times(dir);
      expect(["1,2,6", "3,4,5"], `killed at step ${n + 1} of ${steps}`).toContain(found);
      seen.push(found);
      expect(await extractFrames(dir)).toMatchObject({ ok: true });
      expect(times(dir)).toBe("3,4,5");
      expect(readFileSync(join(dir, "frames", "notes.txt"), "utf8")).toBe("mine");
      expect(readdirSync(root)).toEqual([basename(dir)]);
    }
    expect(new Set(seen)).toEqual(new Set(["1,2,6", "3,4,5"]));
  }, 60_000);

  it("quotes beside the frames the transcript they are put with, refreshed or not while they were extracted", async () => {
    const { dir } = await read("en");
    meanwhile = () => read("fr");
    const r = await extractFrames(dir);
    if (!r.ok) throw new Error(r.reason);
    expect(languages(dir)).toBe("fr");
    expect(r.frames[0]!.text).toContain(WORDS.fr);
    expect(readFileSync(r.markdown, "utf8")).toContain(WORDS.fr);
    expect(readFileSync(r.markdown, "utf8")).not.toContain(WORDS.en);
  });
});
