import { describe, expect, it } from "vitest";
import { formatStamp, stampSeconds, transcriptMarkdown, type VideoTranscript } from "../src/video.js";

describe("formatStamp", () => {
  it.each([
    [0, "00:00"],
    [5.9, "00:05"],
    [65, "01:05"],
    [3599, "59:59"],
    [3600, "1:00:00"],
    [3723.5, "1:02:03"],
    [-3, "00:00"],
    [Number.NaN, "00:00"],
  ])("%s s → %s", (s, out) => {
    expect(formatStamp(s)).toBe(out);
  });
});

describe("stampSeconds", () => {
  it.each([
    ["00:00", 0],
    ["12:34", 754],
    ["0:05", 5],
    ["59:59", 3599],
    ["1:02:03", 3723],
    ["10:00:00", 36_000],
    ["123:00:00", 442_800],
    [" 01:05 ", 65],
  ])("%s → %s s", (stamp, s) => {
    expect(stampSeconds(stamp)).toBe(s);
  });

  it.each(["", "12", "12:3", "1:2:3", "123:45", "12:60", "1:60:00", "12:34:56:78", "-1:00", "12:34.5", "1h02", "V1 12:34", "aa:bb"])("refuses %j", (stamp) => {
    expect(stampSeconds(stamp)).toBeUndefined();
  });

  it("reads back every stamp formatStamp writes", () => {
    for (const s of [0, 1, 59, 60, 61, 599, 3599, 3600, 3601, 3723, 35_999, 36_000, 86_399, 360_000]) expect(stampSeconds(formatStamp(s))).toBe(s);
    // Fractions are floored on the way out, so the round trip lands on the whole second.
    expect(stampSeconds(formatStamp(27.9))).toBe(27);
  });

  it("writes back every stamp it reads in formatStamp's own form", () => {
    for (const stamp of ["00:00", "00:59", "01:00", "59:59", "1:00:00", "1:02:03", "12:34:56"]) expect(formatStamp(stampSeconds(stamp)!)).toBe(stamp);
  });
});

const transcript = (over: Partial<VideoTranscript> = {}): VideoTranscript => ({
  text: "",
  segments: [
    { start: 1.2, end: 3, text: "All right, so here we are." },
    { start: 5.3, end: 12, text: "The cool thing about these guys." },
    { start: 17, end: 19, text: "That's all." },
  ],
  chapters: [
    { start: 0, end: 5, title: "Intro" },
    { start: 5, end: 17, title: "The cool thing" },
    { start: 17, end: 19, title: "End" },
  ],
  meta: {
    id: "jNQXAC9IVRw",
    title: "Me at the zoo",
    channel: "jawed",
    uploadDate: "2005-04-24",
    duration: 19,
    chapters: [],
    subtitles: ["en"],
    autoCaptions: [],
    webpageUrl: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
  },
  via: "manual-subs",
  ...over,
});

describe("transcriptMarkdown", () => {
  it("writes the header, one heading per chapter and stamped paragraphs", () => {
    expect(transcriptMarkdown(transcript())).toBe(
      [
        "# Me at the zoo",
        "",
        "- Channel: jawed",
        "- Published: 2005-04-24",
        "- Duration: 00:19",
        "- URL: https://www.youtube.com/watch?v=jNQXAC9IVRw",
        "- Transcript: manual subtitles (manual-subs)",
        "",
        "## Intro",
        "",
        "[00:01] All right, so here we are.",
        "",
        "## The cool thing",
        "",
        "[00:05] The cool thing about these guys.",
        "",
        "## End",
        "",
        "[00:17] That's all.",
        "",
      ].join("\n"),
    );
  });

  it("writes no heading without chapters, and keeps a chapter with nothing in it", () => {
    const md = transcriptMarkdown(transcript({ chapters: [] }));
    expect(md).not.toContain("##");
    const kept = transcriptMarkdown(
      transcript({
        chapters: [
          { start: 0, end: 1, title: "Cold open" },
          { start: 1, end: 5, title: "Intro" },
          { start: 5, end: 19, title: "Rest" },
        ],
      }),
    );
    expect(kept).toContain("## Cold open\n\n## Intro\n\n[00:01]");
  });

  it("names the track, and says when it is a translation", () => {
    const own = transcriptMarkdown(transcript({ track: "en", meta: { ...transcript().meta!, language: "en" } }));
    expect(own).toContain("- Transcript: manual subtitles (manual-subs, track en)\n");
    const auto = transcriptMarkdown(transcript({ via: "auto-subs", track: "en-orig", meta: { ...transcript().meta!, language: "en-US" } }));
    expect(auto).toContain("- Transcript: YouTube auto-captions (auto-subs, track en-orig)\n");
    const translated = transcriptMarkdown(transcript({ track: "fr", meta: { ...transcript().meta!, language: "en" } }));
    expect(translated).toContain("- Transcript: manual subtitles (manual-subs, track fr) — a translation: the video speaks en");
  });

  it("is empty when there is no transcript", () => {
    expect(transcriptMarkdown(transcript({ segments: [] }))).toBe("");
  });
});
