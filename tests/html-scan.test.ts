import { describe, expect, it } from "vitest";
import { linksFrom } from "../src/crawl.js";
import { htmlToText } from "../src/fetch.js";
import { collapsedLength, elementsWith } from "../src/html.js";
import { htmlToMarkdown } from "../src/markdown.js";
import { extractTables } from "../src/tables.js";

// Both replace a regular expression that said the same thing more slowly: the
// expression is kept here, as what they are held to.
const seeded = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const strings = (pieces: readonly string[], count: number, seed: number) => {
  const next = seeded(seed);
  return Array.from({ length: count }, () => Array.from({ length: Math.floor(next() * 14) }, () => pieces[Math.floor(next() * pieces.length)]).join(""));
};

describe("collapsedLength", () => {
  const PIECES = [
    " ",
    "\n",
    "\t",
    "\u00a0",
    "\u2003",
    "\u3000",
    "\ufeff",
    "\u0085",
    "\u200b",
    "a",
    "é",
    "漢",
    "😀",
    "<",
    ">",
    "<b>",
    "</p>",
    "<a href='x'>",
    "\u0000",
  ];

  it("counts what collapsing and trimming would leave", () => {
    for (const s of strings(PIECES, 5000, 1)) {
      expect(collapsedLength(s), JSON.stringify(s)).toBe(s.replace(/\s+/g, " ").trim().length);
      const bare = s
        .replace(/<[^<>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim().length;
      expect(collapsedLength(s, 0, s.length, true), JSON.stringify(s)).toBe(bare);
    }
  });

  it("agrees with \\s on every UTF-16 unit", () => {
    for (let c = 0; c <= 0xffff; c++) expect(collapsedLength(String.fromCharCode(c)) === 0, c.toString(16)).toBe(/\s/.test(String.fromCharCode(c)));
  });

  it("reads only between its two offsets", () => {
    expect(collapsedLength("one  two <b> three", 3, 13, true)).toBe(3);
  });
});

describe("elementsWith", () => {
  const ROLE = `\\srole\\s*=\\s*["']?main(?=["'\\s/>])`;
  const byTag = (html: string) =>
    new Set([...html.matchAll(new RegExp(`<([a-zA-Z][a-zA-Z0-9-]*)(?=[\\s/>])[^<>]*${ROLE}`, "gi"))].map((m) => m[1]!.toLowerCase()));
  const PIECES = [
    "<div",
    "<Main",
    "<my-el",
    "<1",
    "</div",
    ">",
    "<",
    " role=main",
    ' role="main"',
    "\nROLE = 'main'",
    " role=mainly",
    " class='x'",
    ' title="a > b"',
    "text",
    " ",
  ];

  it("finds the elements that reading every tag to its end found", () => {
    for (const s of strings(PIECES, 5000, 2)) expect(elementsWith(s, new RegExp(ROLE, "gi")), JSON.stringify(s)).toEqual(byTag(s));
  });

  it("stays linear on one tag of a hundred thousand roles", () => {
    const start = performance.now();
    elementsWith(`<div${" role=main".repeat(100_000)}`, new RegExp(ROLE, "gi"));
    elementsWith(" role=main".repeat(100_000), new RegExp(ROLE, "gi"));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("end tags and nested templates", () => {
  it("ends an element at an end tag that carries attributes, as a browser does", () => {
    const page = '<p>before</p><script>var a = "<p>no</p>";</script foo="1"><p>after</p><style>p{}</style/><p>last</p>';
    expect(htmlToText(page, { fullPage: true })).toBe("before\nafter\nlast");
    expect(htmlToMarkdown(page)).toBe("before\n\nafter\n\nlast");
  });

  it("drops a template whole when another is inside it", () => {
    const page = '<p>Real</p><template><template>x</template><a href="/ghost">phantom</a></template><p>End</p>';
    expect(htmlToText(page, { fullPage: true })).toBe("Real\nEnd");
    expect(linksFrom(page, "http://a.test/")).toEqual([]);
    // One shown in a comment or a script inside it opens nothing.
    const shown = '<template><!-- <template> --><script>"<template>"</script>x</template><p>Kept</p><template>y</template>';
    expect(htmlToText(shown, { fullPage: true })).toBe("Kept");
  });

  it("keeps what follows a template that never balances, and stays linear", () => {
    expect(htmlToText("<template><template>x</template><p>Kept</p>", { fullPage: true })).toBe("Kept");
    const started = performance.now();
    htmlToText("<template><template></template>".repeat(60_000), { fullPage: true });
    htmlToText(`${"<template><!-- <script>".repeat(40_000)}</template>`, { fullPage: true });
    htmlToText("</script x".repeat(100_000) + "<script>".repeat(50_000), { fullPage: true });
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe("a stray quote in a tag", () => {
  // `<a href="x"">` and `<img alt=don't>` are common typos. A browser opens a
  // quoted value after "=" and nowhere else; pairing the stray quote with the
  // next one on the page hid the tag and those up to there.
  it("neither hides a link nor loses a cell", () => {
    const page = `<p>One <a href="/x"">Link</a> middle <a title=don't href=/y>Two</a> end <a href="/z">Three</a></p>`;
    expect(linksFrom(page, "http://a.test/")).toEqual(["http://a.test/x", "http://a.test/y", "http://a.test/z"]);
    expect(htmlToMarkdown(page)).toBe("One [Link](/x) middle [Two](/y) end [Three](/z)");
    expect(extractTables('<table><tr><td class="a"">A</td><td class="b">B</td></tr></table>')[0]!.rows).toEqual([["A", "B"]]);
  });

  it("still reads a `>` inside a quoted value as text", () => {
    const page = `<p>a <a title="1 > 2" href = '/x?a>b' data-n=1=2>b</a> <b title='"'>c</b></p>`;
    expect(htmlToMarkdown(page)).toBe("a [b](/x?a%3Eb) **c**");
  });

  it("stays linear on unclosed quotes and long runs", () => {
    const started = performance.now();
    for (const piece of ['<a href="', "<a =", '<a = "', "<a x='", "<a = ' = ", "= ", "<a", '<a x="1"" ', '<a href=x"y'])
      htmlToText(piece.repeat(60_000), { fullPage: true });
    htmlToText(`<a ${"=".repeat(300_000)}`, { fullPage: true });
    htmlToText(`<a =${" ".repeat(300_000)}`, { fullPage: true });
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
