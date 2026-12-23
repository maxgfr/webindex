import { spawnSync } from "node:child_process";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractFrames,
  fetchVideoRun,
  listVideoRuns,
  readVideoRun,
  resetVideoLadderCache,
  searchVideoRuns,
  setVideoDeps,
  type VideoRunner,
} from "../src/video.js";

// A run is replaced whole. Every step of a replacement that changes the disk
// in `disk.root` goes through here, and past `disk.left` of them none does:
// what a process killed at that instant leaves.
const disk = vi.hoisted(() => ({ root: "", left: Number.POSITIVE_INFINITY, steps: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const change = <A extends unknown[], R>(f: (...args: A) => R) =>
    function step(...args: A): R {
      if (!args.some((a) => typeof a === "string" && a.startsWith(disk.root))) return f(...args);
      if (disk.left-- <= 0) throw new Error("killed");
      disk.steps++;
      return f(...args);
    };
  return {
    ...fs,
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
const WORDS: Record<string, string> = { en: "hello elephants over there", fr: "bonjour les elephants" };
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
const alive = () => Object.assign(disk, { left: Number.POSITIVE_INFINITY, steps: 0 });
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
  setVideoDeps();
  resetVideoLadderCache();
  rmSync(root, { recursive: true, force: true });
});

const read = async (lang: string) => {
  const r = await fetchVideoRun(ZOO, root, { lang, refresh: true });
  if (!r.ok) throw new Error(r.reason);
  return r;
};
/** A pid that was a process of this machine, and is none any more. */
const gonePid = () => String(spawnSync(process.execPath, ["-e", ""]).pid);
const place = (dir: string) => join(dirname(dir), ".replaced", basename(dir));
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
      // The process that held the lock is gone.
      if (existsSync(join(place(dir), "lock"))) writeFileSync(join(place(dir), "lock"), gonePid());
      const found = languages(dir);
      expect(["en", "fr"], `killed at step ${n + 1} of ${steps}`).toContain(found);
      seen.push(found);
      // Searched meanwhile, then used and refreshed by the next process.
      expect(searchVideoRuns(root, "elephants"), `step ${n + 1}`).toHaveLength(1);
      expect(await fetchVideoRun(ZOO, root)).toMatchObject({ ok: true, reused: true, dir });
      expect(languages(dir)).toBe(found);
      await read("fr");
      expect(languages(dir)).toBe("fr");
      expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("mine");
      expect(readdirSync(root)).toEqual([basename(dir)]);
    }
    expect(new Set(seen)).toEqual(new Set(["en", "fr"]));
  }, 60_000);

  it("is read whole between the two renames, by a reader that may write nothing", async () => {
    const { dir } = await read("en");
    mkdirSync(place(dir), { recursive: true });
    renameSync(dir, join(place(dir), "old"));
    expect(languages(dir)).toBe("en");
    expect(listVideoRuns(root).map((r) => r.dir)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  it("waits for a process that is replacing it, and not for one that is gone", async () => {
    const { dir } = await read("en");
    const lock = join(place(dir), "lock");
    mkdirSync(place(dir), { recursive: true });
    writeFileSync(lock, String(process.pid));
    let done = false;
    const refresh = read("fr").then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(done).toBe(false);
    expect(languages(dir)).toBe("en");
    rmSync(lock);
    await refresh;
    expect(languages(dir)).toBe("fr");
    mkdirSync(place(dir), { recursive: true });
    writeFileSync(lock, gonePid());
    await read("en");
    expect(languages(dir)).toBe("en");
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
      if (existsSync(join(place(dir), "lock"))) writeFileSync(join(place(dir), "lock"), gonePid());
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
