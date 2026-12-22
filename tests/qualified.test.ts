import { describe, expect, it } from "vitest";
import { bm25MatchedTerms, bm25Score, buildBm25Index, buildMatcher, keywords, qualifiedTerms, termCoverage } from "../src/index.js";
import { qualifiedKeysIn } from "../src/qualified.js";

describe("a one-letter word is read with its neighbour", () => {
  it.each([
    ["is vitamin D good for bones?", ["vitamin D"]],
    ["about vitamin D.", ["vitamin D"]],
    ["hepatitis B vs hepatitis C", ["hepatitis B", "hepatitis C"]],
    ["type 2 diabetes", ["type 2"]],
    ["Raspberry Pi 5 benchmarks", ["Pi 5"]],
    ["vitamine d et os", ["vitamine d"]],
    ["C programming language", ["C programming"]],
    ["T cell exhaustion", ["T cell"]],
  ])("%s", (question, terms) => {
    expect(qualifiedTerms(question)).toEqual(terms);
  });

  it.each([
    "what I built",
    "il y a 5 ans",
    "5 ways to sleep",
    "The A team",
    "C++ vs C#",
    "HTTP/2 or HTTP/3",
    "Python 3.12",
    "vitamin B-12",
    "Node 18+",
    "J. R. Tolkien",
    "don't",
    "l'hiver",
    "un café à Paris",
  ])("finds none in: %s", (question) => {
    expect(qualifiedTerms(question)).toEqual([]);
  });

  const page = (body: string, title = "") => ({ id: title + body, title, headings: "", body });

  it("ranks the page on vitamin D above a longer match on the other words", () => {
    const docs = [
      page("Vitamin C deficiency in adults: vitamin C, vitamin A and deficiency in adults."),
      page("Low vitamin D status is common."),
      page("Bone density and age."),
      page("Vitamin deficiency."),
    ];
    const index = buildBm25Index("vitamin D deficiency", docs);
    const best = docs.map((d) => bm25Score(index, d)).reduce((b, s, i, all) => (s > all[b]! ? i : b), 0);
    expect(best).toBe(1);
    expect(bm25MatchedTerms(index, docs[1]!)).toEqual(["vitamin", "vitamin d"]);
    expect(bm25MatchedTerms(index, docs[0]!)).toEqual(["vitamin", "deficiency"]);
    // A page scored without being indexed is read the same way.
    expect(bm25MatchedTerms(index, page("x", "The vitamin-D receptor"))).toEqual(["vitamin", "vitamin d"]);
    expect(termCoverage([{ text: "Vitamins D and K" }, { text: "vitamin C" }], index.queryTerms)).toContainEqual({ term: "vitamin d", sources: 1 });
  });

  it("highlights the term, and not a word that begins like it", () => {
    const m = buildMatcher("vitamin D deficiency");
    expect(m.canonicals).toEqual(["vitamin d", "vitamin", "deficiency"]);
    expect([...m.matchLine("Vitamin D, in winter")]).toEqual(["vitamin d", "vitamin"]);
    expect([...m.matchLine("a vitamin deficiency")]).toEqual(["vitamin", "deficiency"]);
    expect(m.canonicalOf("vitamin-D")).toBe("vitamin d");
    // An external scanner is handed these: no lookaround.
    expect(m.patterns.filter((p) => p.source.includes("(?"))).toEqual([]);
  });

  it("changes nothing for a question without one", () => {
    const q = "how does the token bucket rate limiter work";
    expect(buildBm25Index(q, [page("a d b")]).queryTerms.some((t) => t.includes(" "))).toBe(false);
    // `keywords` keeps its words: callers compare its sets.
    expect(keywords("vitamin D deficiency")).toEqual(["vitamin", "deficiency"]);
  });

  it("reads each word before a label once, a long one included", () => {
    // Timed against the same text with no label in it: looked for from each of
    // its 63 letters, the word before "(d)" cost hundreds of times that.
    const time = (s: string) => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 4; i++) {
        const from = performance.now();
        qualifiedKeysIn(s, ["vitamin d"]);
        best = Math.min(best, performance.now() - from);
      }
      return best;
    };
    const run = "a".repeat(63);
    expect(time(`${run}(d) `.repeat(4000))).toBeLessThan(Math.max(1, time(`${run}(e) `.repeat(4000))) * 25);
    expect(qualifiedKeysIn("low vitamin D, not vitamin (D) nor a d", ["vitamin d"])).toEqual(["vitamin d"]);
  });

  it("stays linear", () => {
    const start = performance.now();
    for (const s of ["d ".repeat(200_000), `${"a".repeat(1_000_000)} d`, "vitamin d ".repeat(50_000)]) {
      qualifiedKeysIn(s, ["vitamin d"]);
      qualifiedTerms(s);
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
