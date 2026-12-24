import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, webindexAdapter } from "../src/cli.js";
import { fetchLocalRun, fetchVideoCorpus, fetchVideoRun, resetVideoLadderCache, searchVideoRuns, setVideoDeps, type VideoRunner } from "../src/video.js";

// A video read once, then a refresh that fails: the earlier transcript is
// neither lost nor passed off as what the video holds now.
const ZOO = "jNQXAC9IVRw";
const TED = "iG9CE55wbtY";
const LIST = "https://www.youtube.com/playlist?list=PLx";
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "" });

let root: string;
let listed: string[];
let unreadable: Set<string>;
const run: VideoRunner = async (cmd, args) => {
  if (cmd === "ffprobe")
    return unreadable.has("file") ? { ok: false, status: 1, stdout: "", stderr: "moov atom not found" } : ok('{"format":{"duration":"9"}}');
  if (args.includes("--flat-playlist"))
    return ok(JSON.stringify({ title: "P", entries: listed.map((id) => ({ _type: "url", ie_key: "Youtube", id, title: `Title ${id}` })) }));
  if (args.includes("-J")) {
    const url = args.at(-1)!;
    const id = new URL(url).searchParams.get("v") ?? "talk";
    if (unreadable.has(id)) return { ok: false, status: 1, stdout: "", stderr: `ERROR: [youtube] ${id}: Private video` };
    const extractor_key = id === "talk" ? "Generic" : "Youtube";
    return ok(JSON.stringify({ id, extractor_key, title: `Title ${id}`, duration: 9, webpage_url: url, subtitles: { en: [] }, automatic_captions: {} }));
  }
  writeFileSync(join(dirname(args[args.indexOf("-o") + 1]!), "sub.en.vtt"), "WEBVTT\n\n00:01.000 --> 00:05.000\nhello elephants over there\n");
  return ok();
};
const files = (dir: string) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
/** Make a run as old as a day in 2020. */
const age = (dir: string) => {
  const path = join(dir, "meta.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), fetchedAt: "2020-02-03T04:05:06.000Z" }));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "video-refresh-"));
  listed = [ZOO];
  unreadable = new Set();
  setVideoDeps({ run, have: () => true });
});
afterEach(() => {
  setVideoDeps();
  resetVideoLadderCache();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("refreshing one video that can no longer be read", () => {
  const PRIVATE = "private video — the refresh failed; what is kept is the older copy, read on 2020-02-03";

  it("keeps the older copy, and says that it is one and from when", async () => {
    const first = await fetchVideoRun(watch(ZOO), root);
    if (!first.ok) throw new Error(first.reason);
    age(first.dir);
    const before = files(first.dir);
    unreadable.add(ZOO);
    const r = await fetchVideoRun(watch(ZOO), root, { refresh: true });
    expect(r).toMatchObject({ ok: false, id: ZOO, reason: PRIVATE, older: { dir: first.dir, transcript: first.transcript, segments: 1 } });
    expect(files(first.dir)).toEqual(before);
    // Not marked as unread: searches still answer from it.
    expect(searchVideoRuns(root, "elephants")).toHaveLength(1);
    // With nothing kept there is nothing to say of it.
    expect(await fetchVideoRun(watch(ZOO), join(root, "empty"), { refresh: true })).toEqual({ ok: false, id: ZOO, reason: "private video" });
  });

  it("finds the older copy of a page whose address does not name it", async () => {
    const page = "https://example.com/talks/talk";
    const first = await fetchVideoRun(page, root);
    if (!first.ok) throw new Error(first.reason);
    age(first.dir);
    unreadable.add("talk");
    expect(await fetchVideoRun(page, root, { refresh: true })).toMatchObject({ ok: false, reason: PRIVATE, older: { dir: first.dir } });
    expect((await fetchVideoRun("https://example.com/talks/other", root, { refresh: true })).ok).toBe(false);
    expect(await fetchVideoRun("https://example.com/talks/other", root, { refresh: true })).not.toHaveProperty("older");
  });

  it("reads the segments of no other run to find it", async () => {
    const page = "https://example.com/talks/talk";
    const first = await fetchVideoRun(page, root);
    if (!first.ok) throw new Error(first.reason);
    for (let i = 0; i < 5; i++) {
      const dir = join(root, `web-other-${i}`);
      cpSync(first.dir, dir, { recursive: true });
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...first.meta, webpageUrl: `https://example.com/talks/${i}`, pageHash: `${i}` }));
      writeFileSync(join(dir, "segments.json"), '[{"start":1,"end":5,"text":"of another run"}]');
    }
    unreadable.add("talk");
    const parsed = vi.spyOn(JSON, "parse");
    expect(await fetchVideoRun(page, root, { refresh: true })).toMatchObject({ ok: false, older: { dir: first.dir } });
    const texts = parsed.mock.calls.map(([text]) => String(text));
    expect(texts.filter((t) => t.includes("hello elephants"))).toHaveLength(1);
    expect(texts.filter((t) => t.includes("of another run"))).toEqual([]);
  });

  it("does the same for a file on disk", async () => {
    const f = join(root, "clip.mp4");
    writeFileSync(f, "");
    writeFileSync(join(root, "clip.vtt"), "WEBVTT\n\n00:01.000 --> 00:05.000\nhello elephants over there\n");
    const first = await fetchLocalRun(f, join(root, "runs"));
    if (!first.ok) throw new Error(first.reason);
    age(first.dir);
    unreadable.add("file");
    expect(await fetchLocalRun(f, join(root, "runs"), { refresh: true })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^ffprobe cannot read .*older copy, read on 2020-02-03$/),
      older: { dir: first.dir },
    });
  });

  it("never leaves half a new run over half the older one", async () => {
    const first = await fetchVideoRun(watch(ZOO), root);
    if (!first.ok) throw new Error(first.reason);
    writeFileSync(join(first.dir, "segments.json"), '[{"start":0,"end":1,"text":"older words"}]');
    // TRANSCRIPT.md cannot be written, once segments.json has been.
    rmSync(first.transcript);
    mkdirSync(first.transcript);
    expect((await fetchVideoRun(watch(ZOO), root, { refresh: true })).ok).toBe(false);
    expect(readFileSync(join(first.dir, "segments.json"), "utf8")).toContain("older words");
  });

  it("serves the older copy on the command line and over MCP, named as such", async () => {
    const first = await fetchVideoRun(watch(ZOO), root);
    if (!first.ok) throw new Error(first.reason);
    age(first.dir);
    unreadable.add(ZOO);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await main(["video", "fetch", watch(ZOO), "--refresh", "--out", root]);
    expect(process.exitCode).toBe(1);
    expect(out.mock.calls.join("")).toBe(`${first.transcript}\n`);
    expect(err.mock.calls.join("")).toContain(PRIVATE);
    const tool = await webindexAdapter().callTool("webindex_video_fetch", { url: watch(ZOO), refresh: true, dir: root });
    expect(tool.text).toContain("hello elephants over there");
    expect(tool.text).toContain(`(NOT refreshed: ${PRIVATE})`);
  });
});

describe("refreshing a list", () => {
  it("is a failure when no video could be read, and answers nothing from the older transcripts", async () => {
    expect(await fetchVideoCorpus(LIST, root)).toMatchObject({ ok: true, unread: 0 });
    expect(searchVideoRuns(root, "elephants")[0]).toMatchObject({ label: "V1" });
    unreadable.add(ZOO);
    const r = await fetchVideoCorpus(LIST, root, { refresh: true });
    expect(r).toMatchObject({
      ok: false,
      reason: "none of the listed videos had a transcript",
      corpus: join(root, "CORPUS.md"),
      videos: [{ label: "V1", id: ZOO, reason: "private video" }],
    });
    expect(searchVideoRuns(root, "elephants")).toEqual([]);
    // Nothing is lost for all that.
    expect(readFileSync(join(root, ZOO, "TRANSCRIPT.md"), "utf8")).toContain("elephants");
  });

  it("leaves the corpus of another list, and files that are none, when it could read no video", async () => {
    const corpus = () => ["CORPUS.md", "corpus.json"].map((f) => readFileSync(join(root, f), "utf8"));
    expect((await fetchVideoCorpus(LIST, root)).ok).toBe(true);
    const before = corpus();
    listed = [TED];
    unreadable.add(TED);
    const r = await fetchVideoCorpus("https://www.youtube.com/playlist?list=PLy", root);
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/^none of the listed videos had a transcript.*V1: private video.*left as/) });
    expect(corpus()).toEqual(before);
    expect(searchVideoRuns(root, "elephants")[0]).toMatchObject({ label: "V1" });
    writeFileSync(join(root, "corpus.json"), "my own");
    writeFileSync(join(root, "CORPUS.md"), "my own");
    expect((await fetchVideoCorpus(LIST.replace("PLx", "PLy"), root)).ok).toBe(false);
    expect(corpus()).toEqual(["my own", "my own"]);
  });

  it("leaves the corpus there was when it is cancelled", async () => {
    expect((await fetchVideoCorpus(LIST, root)).ok).toBe(true);
    const before = readFileSync(join(root, "corpus.json"), "utf8");
    const stop = new AbortController();
    const cancelling: VideoRunner = async (cmd, args, opts) => {
      if (args.includes("--flat-playlist")) return run(cmd, args, opts);
      stop.abort();
      return { ok: false, status: 1, stdout: "", stderr: "" };
    };
    expect(await fetchVideoCorpus(LIST, root, { refresh: true, signal: stop.signal, deps: { run: cancelling } })).toEqual({ ok: false, reason: "cancelled" });
    expect(readFileSync(join(root, "corpus.json"), "utf8")).toBe(before);
    expect(searchVideoRuns(root, "elephants")).toHaveLength(1);
  });

  it("counts the videos it could not read, until one is read by itself again", async () => {
    listed = [ZOO, TED];
    expect((await fetchVideoCorpus(LIST, root)).ok).toBe(true);
    unreadable.add(ZOO);
    expect(await fetchVideoCorpus(LIST, root, { refresh: true })).toMatchObject({ ok: true, unread: 1 });
    expect(searchVideoRuns(root, "elephants").map((h) => h.label)).toEqual(["V2"]);
    unreadable.clear();
    await new Promise((r) => setTimeout(r, 5)); // read after the list, by the clock both dates come from
    expect((await fetchVideoRun(watch(ZOO), root, { refresh: true })).ok).toBe(true);
    expect(searchVideoRuns(root, "elephants").map((h) => h.label)).toEqual(["V2", "V1"]);
  });

  it.each([
    ["-J", "its page cannot be reached"],
    ["--load-info-json", "its page is read, and its subtitles are not"],
  ])("answers nothing from the older transcript of a video on another site, when %s fails: %s", async (failing) => {
    const page = "https://example.com/talks/talk";
    let failed = false;
    setVideoDeps({
      have: (c) => c === "yt-dlp",
      run: async (cmd, args, opts) => {
        if (args.includes("--flat-playlist")) return ok(JSON.stringify({ title: "P", entries: [{ _type: "url", id: "entry-1", title: "Talk", url: page }] }));
        if (failed && args.includes(failing)) return { ok: false, status: 1, stdout: "", stderr: "ERROR: HTTP Error 500" };
        return run(cmd, args, opts);
      },
    });
    const list = "https://example.com/talks";
    const first = await fetchVideoCorpus(list, root);
    if (!first.ok) throw new Error(first.reason);
    const { id } = first.videos[0]!;
    expect(searchVideoRuns(root, "elephants")).toHaveLength(1);
    failed = true;
    expect(await fetchVideoCorpus(list, root, { refresh: true })).toMatchObject({ ok: false, videos: [{ label: "V1", id, reason: expect.any(String) }] });
    expect(searchVideoRuns(root, "elephants")).toEqual([]);
    // One that was never read has no run to name.
    expect(await fetchVideoCorpus(list, join(root, "empty"), { refresh: true })).toMatchObject({ videos: [{ id: failing === "-J" ? "entry-1" : id }] });
  });

  it("says why for each video, on the command line and over MCP", async () => {
    unreadable.add(ZOO);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await main(["video", "list", LIST, "--out", root]);
    expect(process.exitCode).toBe(1);
    expect(out.mock.calls.join("")).toContain("V1  not read — private video");
    expect(err.mock.calls.join("")).toContain("none of the listed videos had a transcript");
    await expect(webindexAdapter().callTool("webindex_video_list", { url: LIST, dir: root })).rejects.toThrow(/none of the listed.*\nV1 .*private video/);
  });
});
