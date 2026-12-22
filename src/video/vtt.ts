// WebVTT → timestamped text.
//
// Two kinds of track come out of YouTube and they need opposite handling:
//
//   - Manual subtitles are what a person typed: one cue per line or two,
//     punctuated, no repetition. They only need their lines joined.
//   - Auto-captions ROLL. Each cue shows the previous line again above the new
//     one, the new words carry `<00:00:01.234><c>` timing tags, and a 10 ms
//     "bridge" cue repeats the line on its own between the two. Read naively,
//     every sentence appears three times.
//
// parseVtt undoes the rolling (a cue keeps only what was not already said),
// and mergeSegments turns the cues — a few words each — into segments of one
// to three sentences, which is the unit worth citing with a timestamp.

/** One timed piece of transcript, in seconds from the start of the video. */
export interface VideoSegment {
  start: number;
  end: number;
  text: string;
}

// WebVTT writes `00:01.234`, SRT `00:00:01,234`: both are read.
const TIMING = /^((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}[.,]\d{3})/;
// The bridge cues of a rolling track last 10 ms; nothing a person can read does.
const MIN_CUE_S = 0.05;

function seconds(stamp: string): number {
  const parts = stamp.replace(",", ".").split(":").map(Number);
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// Tags first, entities second: `&lt;show&gt;` is text, and must not be read as a tag.
// Tags, and the SSA positioning codes SRT tracks carry (`{\an8}`). Neither
// spans its own opener: `<[^>]*>` scanned to the end of the line from every `<`
// of a run that never closes.
const clean = (line: string) =>
  decode(line.replace(/<[^<>]*>/g, "").replace(/\{\\[^{}]*\}/g, ""))
    .replace(/\s+/g, " ")
    .trim();

/**
 * The cues of a WebVTT (or SRT) file, tags stripped and entities decoded. On a rolling
 * track (auto-captions) each cue opens by repeating what the previous one
 * showed; those leading lines are dropped, and a line that continues the last
 * one keeps only what it adds — while a line said twice on purpose ("no no",
 * a chorus) is kept. `rolling` defaults to what the file looks like: word-timing
 * tags give an auto track away. Empty for anything that is neither WebVTT nor SRT.
 */
export function parseVtt(src: string, opts: { rolling?: boolean } = {}): VideoSegment[] {
  const text = src.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // SRT has no header: it is recognised by a cue timing on one of its first lines.
  const srt = !/^WEBVTT/.test(text) && /^\s*\d+[ \t]*\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->/.test(text);
  if (!/^WEBVTT/.test(text) && !srt) return [];
  const rolling = opts.rolling ?? (/<\d{2}:\d{2}[:.]\d/.test(text) || /<c>/.test(text));
  const out: VideoSegment[] = [];
  // The lines the previous cue put on screen.
  let shown: string[] = [];
  // A track served in pieces (HLS) repeats a cue at every joint.
  let last = "";
  for (const raw of cueBlocks(text)) {
    const m = TIMING.exec(raw[0]!)!;
    const start = seconds(m[1]!);
    const end = seconds(m[2]!);
    const lines = raw.slice(1).map(clean).filter(Boolean);
    const cue = `${start} ${end}\n${lines.join("\n")}`;
    if (cue === last) continue;
    last = cue;
    const previous = shown;
    shown = lines;
    // The 10 ms bridge cues of a rolling track only hold the last line up.
    if (end - start < MIN_CUE_S) continue;
    let fresh = lines;
    if (rolling) {
      fresh = lines.slice(repeatedLead(lines, previous));
      const held = previous[previous.length - 1];
      if (held && fresh[0]?.startsWith(`${held} `)) fresh = [fresh[0].slice(held.length + 1), ...fresh.slice(1)];
    }
    if (fresh.length) out.push({ start, end, text: fresh.join(" ") });
  }
  return out;
}

/**
 * Each cue as its timing line and what follows it. A blank line ends a cue, and
 * so does the next timing line, as WebVTT has it: tracks joined from pieces
 * lose the blank one, and the timing was read as something said. The header,
 * NOTE, STYLE and REGION blocks hold no timing and give nothing.
 */
function cueBlocks(text: string): string[][] {
  const cues: string[][] = [];
  // Whether the file numbers its cues, on the line above the timing (SRT does):
  // told from its first cue, since a lone number can also be what is said.
  let numbered: boolean | undefined;
  for (const block of text.split(/\n{2,}/)) {
    let cue: string[] | undefined;
    let above = "";
    for (const line of block.split("\n")) {
      if (TIMING.test(line)) {
        const index = /^\d+[ \t]*$/.test(above);
        numbered ??= index;
        if (cue && numbered && index) cue.pop();
        cue = [line];
        cues.push(cue);
      } else cue?.push(line);
      above = line;
    }
  }
  return cues;
}

/** How many of a cue's first lines repeat, in order, the end of what was already on screen. */
function repeatedLead(lines: string[], previous: string[]): number {
  for (let n = Math.min(lines.length, previous.length); n > 0; n--) {
    const tail = previous.slice(previous.length - n);
    if (tail.every((l, i) => l === lines[i])) return n;
  }
  return 0;
}

// A sentence ends on . ! ? or …, possibly inside a closing quote or bracket.
// The lookbehind starts a match only at the first mark of a run: started from
// every mark, a run that ends nothing was rescanned once per mark.
const SENTENCE_END = /(?<![.!?…])[.!?…]+["'”’)\]]*(?=\s|$)/g;
const ENDS_SENTENCE = /(?<![.!?…])[.!?…]+["'”’)\]]*$/;
const MAX_SEGMENT_S = 30;
const MAX_SENTENCES = 3;
const PAUSE_S = 5;
const WORDS_TO_CLOSE = 25;
const BREAK_SLACK_S = 0.5;

/**
 * Cues merged into segments of one to three sentences: a segment closes after
 * its third sentence, or on a sentence end once it holds a couple of lines'
 * worth of words. It never spans more than 30 s — which is what bounds an
 * unpunctuated auto-caption stream — nor a pause of more than 5 s, nor any
 * of `breaks` (chapter starts, in seconds).
 */
export function mergeSegments(cues: VideoSegment[], breaks: number[] = []): VideoSegment[] {
  const out: VideoSegment[] = [];
  let cur: VideoSegment | undefined;
  const flush = () => {
    if (cur) out.push(cur);
    cur = undefined;
  };
  // A segment never straddles a break (a chapter start): its heading would
  // otherwise land a paragraph late, or not at all.
  const crossesBreak = (from: number, to: number) => breaks.some((b) => b > from + BREAK_SLACK_S && b <= to + BREAK_SLACK_S);
  // Counted per cue as it joins, never by reading the segment again: on a
  // stream that never closes one, that read grew with every cue. The joining
  // space is outside every mark class, so a cue's sentence ends and whether it
  // ends one are the same alone as at the end of the segment. Words are what
  // `text.split(/\s+/).length` says: one more than the whitespace runs, where
  // the joining space merges with whitespace already on either side of it.
  let sentences = 0;
  let spaceRuns = 0;
  let endsInSpace = false;
  for (const cue of cues) {
    if (cur && (cue.start - cur.end > PAUSE_S || cue.end - cur.start > MAX_SEGMENT_S || crossesBreak(cur.start, cue.start))) flush();
    const found = cue.text.match(SENTENCE_END)?.length ?? 0;
    const runs = cue.text.match(/\s+/g)?.length ?? 0;
    if (cur) {
      sentences += found;
      spaceRuns += runs + 1 - Number(endsInSpace) - Number(/^\s/.test(cue.text));
      endsInSpace = cue.text === "" || /\s$/.test(cue.text);
      cur = { start: cur.start, end: Math.max(cur.end, cue.end), text: `${cur.text} ${cue.text}` };
    } else {
      sentences = found;
      spaceRuns = runs;
      endsInSpace = /\s$/.test(cue.text);
      cur = { ...cue };
    }
    if (sentences >= MAX_SENTENCES || (ENDS_SENTENCE.test(cue.text) && spaceRuns + 1 >= WORDS_TO_CLOSE)) flush();
  }
  flush();
  return out;
}
