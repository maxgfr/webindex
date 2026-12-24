// Trailing-character trims, written as a loop.
//
// `/\/+$/` reads as linear and is not: on a run of slashes that stops short of
// the end, the engine starts again from every slash of the run, and 200 000 of
// them in a URL path took 27 s. URLs, repository fields and configured base
// URLs all come from someone else, so every such trim goes through here.
//
// Internal on purpose: src/index.ts re-exports url.ts and rank.ts wholesale,
// and a string helper is not API the engine means to promise.

/** `s` without any run of `ch` at its end. */
export function trimTrailing(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end--;
  return s.slice(0, end);
}

/** `s` cut to at most `max` UTF-16 units, never through the middle of a character. */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * A plain-text body without the blank lines before its first line of text and
 * after its last — an RFC opens with four, the printed page's top margin.
 * Everything between, indentation and page breaks included, stays literal, and
 * so does the newline that ends the last line: that is a terminator, not a line.
 * Two scans, not a regex: a run of blank lines that ends in text is exactly
 * what makes an anchored whitespace regex retry from every position.
 */
export function trimBlankLines(s: string): string {
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) start = i + 1;
    else if (c !== 32 && c !== 9 && c !== 13) break;
  }
  let end = s.length;
  for (let i = s.length - 1; i >= start; i--) {
    const c = s.charCodeAt(i);
    if (c === 10) end = i + 1;
    else if (c !== 32 && c !== 9 && c !== 13) break;
  }
  return start === 0 && end === s.length ? s : s.slice(start, end);
}
