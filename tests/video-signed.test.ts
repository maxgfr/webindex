import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, webindexAdapter } from "../src/cli.js";
import { shAsync } from "../src/exec.js";
import {
  extractFrames,
  fetchVideoCorpus,
  fetchVideoRun,
  listVideos,
  resetVideoLadderCache,
  searchVideoRuns,
  setVideoDeps,
  transcribeVideo,
  type VideoRunner,
} from "../src/video.js";

// A video behind a signed address: what is kept, said and handed to yt-dlp
// must never hold the part of the address that grants access.
const MARK = "REVIEW_MARKER";
const SIGNED = `https://cdn.example.com/talk.mp4?signature=${MARK}`;
const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "" });

let root: string;
let argv: string[];
let inputs: (string | undefined)[];
let refuse: string | undefined;
const run: VideoRunner = async (cmd, args, opts) => {
  argv.push(cmd, ...args);
  if (cmd !== "yt-dlp") {
    const out = args.at(-1)!;
    if (out.endsWith(".jpg") && !out.includes("%")) writeFileSync(out, "jpeg");
    return ok();
  }
  inputs.push(opts?.input);
  if (refuse) return { ok: false, status: 1, stdout: "", stderr: refuse };
  if (args.includes("--flat-playlist")) return ok(JSON.stringify({ title: "P", entries: [{ _type: "url", id: "talk", title: "Talk", url: SIGNED }] }));
  if (args.includes("-J"))
    return ok(
      JSON.stringify({
        id: "talk",
        extractor_key: "Generic",
        title: "T",
        duration: 9,
        webpage_url: opts?.input?.trim() ?? args.at(-1),
        subtitles: { en: [] },
        automatic_captions: {},
      }),
    );
  const o = args[args.indexOf("-o") + 1]!;
  if (args.includes("--load-info-json")) writeFileSync(join(dirname(o), "sub.en.vtt"), "WEBVTT\n\n00:01.000 --> 00:05.000\nhello elephants over there\n");
  else writeFileSync(join(dirname(o), "video.mp4"), "mp4");
  return ok();
};

const filesHoldingIt = () =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), "utf8").includes(MARK))
    .map((e) => e.name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "video-signed-"));
  argv = [];
  inputs = [];
  refuse = undefined;
  setVideoDeps({ run, have: () => true });
});
afterEach(() => {
  setVideoDeps();
  resetVideoLadderCache();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("a video read from a signed address", () => {
  it("leaves the signature out of its run, its hits and yt-dlp's arguments", async () => {
    const r = await fetchVideoRun(SIGNED, root);
    if (!r.ok) throw new Error(r.reason);
    expect(filesHoldingIt()).toEqual([]);
    expect(readFileSync(r.transcript, "utf8")).toContain("- URL: https://cdn.example.com/talk.mp4?signature=REDACTED");
    expect(JSON.stringify(r)).not.toContain(MARK);
    const hits = searchVideoRuns(root, "elephants");
    expect(hits).toHaveLength(1);
    expect(JSON.stringify(hits)).not.toContain(MARK);
    expect(argv.join(" ")).not.toContain(MARK);
    // yt-dlp reads the real address, on its standard input.
    expect(inputs[0]).toBe(`${SIGNED}\n`);
    expect(argv.slice(-2)).not.toContain("--");
  });

  it("is the same video signed again, and another one when any other part of its address differs", async () => {
    const signed = (sig: string) => `https://cdn.example.com/talk.mp4?Expires=${sig}&Signature=${sig}&Key-Pair-Id=K`;
    const first = await fetchVideoRun(signed("one"), root);
    expect(first).toMatchObject({ ok: true, reused: false });
    expect(await fetchVideoRun(signed("two"), root)).toMatchObject({ ok: true, reused: true });
    // Nothing says of a lone `signature` that it does not choose the video.
    expect(await fetchVideoRun(SIGNED, root)).toMatchObject({ ok: true, reused: false });
    expect(await fetchVideoRun(SIGNED.replace(MARK, "another"), root)).toMatchObject({ ok: true, reused: false });
    refuse = "ERROR: HTTP Error 500";
    expect(await fetchVideoRun(signed("three"), root, { refresh: true })).toMatchObject({ ok: false, older: { dir: first.ok && first.dir } });
  });

  it("never answers for a video whose address differs by what is masked", async () => {
    const watch = (token: string) => `https://example.com/watch?token=${token}`;
    const first = await fetchVideoRun(watch("one"), root);
    if (!first.ok) throw new Error(first.reason);
    refuse = "ERROR: HTTP Error 500";
    const other = await fetchVideoRun(watch("two"), root, { refresh: true });
    expect(other.ok).toBe(false);
    expect(other).not.toHaveProperty("older");
    await expect(webindexAdapter().callTool("webindex_video_fetch", { url: watch("two"), refresh: true, dir: root })).rejects.toThrow(/^No transcript for/);
    expect(await fetchVideoRun(watch("one"), root, { refresh: true })).toMatchObject({ ok: false, older: { dir: first.dir } });
    // As the published version wrote it: the address whole, and no hash.
    const { signed: _, pageHash: __, ...meta } = first.meta as unknown as Record<string, unknown>;
    writeFileSync(join(first.dir, "meta.json"), JSON.stringify({ ...meta, webpageUrl: watch("one") }));
    expect(await fetchVideoRun(watch("one"), root, { refresh: true })).toMatchObject({ ok: false, older: { dir: first.dir } });
    expect(await fetchVideoRun(watch("two"), root, { refresh: true })).not.toHaveProperty("older");
  });

  it("leaves it out of every reason", async () => {
    refuse = `ERROR: [generic] Unable to download webpage ${SIGNED}: HTTP Error 500`;
    const reasons = [
      await fetchVideoRun(SIGNED, root),
      await transcribeVideo(SIGNED),
      await listVideos(SIGNED),
      await fetchVideoCorpus(SIGNED, root),
      await fetchVideoRun(SIGNED, root, { knownHostsOnly: true }),
      await listVideos(`ftp://x.test/?signature=${MARK}`),
    ].map((r) => JSON.stringify(r));
    for (const r of reasons) {
      expect(r).toContain("signature=REDACTED");
      expect(r).not.toContain(MARK);
    }
    // Cut to a readable length, an address is not cut before its login is seen.
    refuse = `ERROR: ${"x".repeat(170)} https://someone:${MARK}${"y".repeat(60)}@cdn.example.com/v`;
    expect(await fetchVideoRun(SIGNED, root)).toMatchObject({ ok: false, reason: expect.not.stringContaining("MARK") });
    expect(JSON.stringify(await fetchVideoRun(SIGNED, root))).not.toContain("someone:");
  });

  it("leaves it out of a corpus, its files and the command line's output", async () => {
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await main(["video", "list", SIGNED, "--out", root]);
    await main(["video", "fetch", SIGNED, "--out", root, "--json"]);
    refuse = `ERROR: [generic] Unable to download webpage ${SIGNED}: HTTP Error 500`;
    await main(["video", "fetch", SIGNED, "--out", root, "--refresh"]);
    expect(filesHoldingIt()).toEqual([]);
    expect(existsSync(join(root, "corpus.json"))).toBe(true);
    const said = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("");
    expect(said).toContain("no transcript for https://cdn.example.com/talk.mp4?signature=REDACTED");
    expect(said).not.toContain(MARK);
    expect(argv.join(" ")).not.toContain(MARK);
  });

  it("asks for the address again to take its frames", async () => {
    const r = await fetchVideoRun(SIGNED, root);
    if (!r.ok) throw new Error(r.reason);
    argv = [];
    expect(await extractFrames(r.dir)).toEqual({ ok: false, reason: "the run was read from a signed link: pass the URL again" });
    expect(argv).toEqual([]);
    expect(await extractFrames(r.dir, { url: SIGNED })).toMatchObject({ ok: true });
    expect(inputs.at(-1)).toBe(`${SIGNED}\n`);
    expect(argv.join(" ")).not.toContain(MARK);
    expect(filesHoldingIt()).toEqual([]);
  });

  it("is masked when read back from a run an older version wrote", async () => {
    const r = await fetchVideoRun(SIGNED, root);
    if (!r.ok) throw new Error(r.reason);
    const { signed: _, ...old } = r.meta;
    writeFileSync(join(r.dir, "meta.json"), JSON.stringify({ ...old, webpageUrl: SIGNED }));
    expect(JSON.stringify(searchVideoRuns(root, "elephants"))).not.toContain(MARK);
    expect(await extractFrames(r.dir)).toMatchObject({ ok: false, reason: expect.stringContaining("signed link") });
  });

  it("changes nothing for an ordinary address", async () => {
    const page = "https://example.com/talks/intro?lang=en";
    await fetchVideoRun(page, root).catch(() => {});
    expect(argv.slice(argv.indexOf("-J")).join(" ")).toContain(`-- ${page}`);
    expect(inputs[0]).toBeUndefined();
  });
});

describe("shAsync's input", () => {
  it("reaches the command's standard input, and a command that ignores it still answers", async () => {
    expect(await shAsync(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "line\n" })).toMatchObject({ ok: true, stdout: "line\n" });
    expect(await shAsync(process.execPath, ["-e", "process.stdin.destroy(); console.log('done')"], { input: "x".repeat(1 << 20) })).toMatchObject({
      ok: true,
      stdout: "done\n",
    });
  });
});
