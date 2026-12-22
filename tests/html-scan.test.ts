import { describe, expect, it } from "vitest";
import { collapsedLength, elementsWith } from "../src/html.js";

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
