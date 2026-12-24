import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendixMask,
  bracketedTokensIn,
  citationTokensIn,
  type ClaimUnit,
  codeMask,
  collectCitations,
  danglingTokens,
  extractClaimUnits,
  extractNumerals,
  FILE_LINE_TOKEN,
  markedQuoteMask,
  normalizeNumeralText,
  orMasks,
  parseFileLine,
  SOURCE_TOKEN,
  stripHtmlComments,
  stripInlineCode,
  uncitedIds,
  unitTexts,
} from "../src/cite.js";
import { CPU_BUDGET_MS, growth, LINEAR_GROWTH } from "./budget.js";

const isSource = (t: string) => SOURCE_TOKEN.test(t);
const texts = (units: ClaimUnit[]) => units.flatMap(unitTexts);

describe("the boundary this module holds", () => {
  it("exports nothing that returns a pass or a fail", () => {
    // The one invariant that keeps citation POLICY with the skill. A function
    // here returning ok/valid/passed is the signal the line has been crossed —
    // whether an uncited claim is fatal is not this package's sentence to write.
    const src = readFileSync(join(import.meta.dirname, "..", "src", "cite.ts"), "utf8");

    // A SCALAR boolean return is the tell. `boolean[]` is a per-line mask —
    // data about the document — while `boolean` is a judgment of it.
    const verdicts = [...src.matchAll(/^export (?:async )?function (\w+)[^\n]*\):\s*(?:Promise<)?boolean>?\s*\{/gm)].map((m) => m[1]);
    expect(verdicts).toEqual([]);

    // The same rule stated over the shapes it hands back, and over the name
    // every skill's gate goes by. Comments are stripped first, or the module's
    // own paragraph explaining the rule trips the assertion enforcing it.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\b(ok|valid|passed|grounded|conforms):\s*boolean\b/);
    expect(code).not.toMatch(/^export (?:async )?function (run)?[Cc]heck/m);

    // A negative control: the assertion above has to be able to see a return
    // type at all, or it passes on an empty match forever.
    expect(src).toMatch(/^export function \w+[^\n]*\): string\[\] \{/m);
  });
});

describe("tokens", () => {
  it("does not read a markdown link as a citation", () => {
    // [see the spec](https://…) is a link whose text happens to be bracketed.
    expect(citationTokensIn("As [S1] says, see [the spec](https://x.test)", isSource)).toEqual(["S1"]);
  });

  it("returns each token once, in order of first appearance", () => {
    expect(citationTokensIn("[S2] then [S1] then [S2]", isSource)).toEqual(["S2", "S1"]);
  });

  it("hands back the tokens the predicate rejected, for a caller that reports them", () => {
    expect(bracketedTokensIn("[S1] and [TODO] and [M]")).toEqual(["S1", "TODO", "M"]);
  });

  it("parses a file-and-line citation, single line or range", () => {
    expect(parseFileLine("src/foo.ts:12")).toEqual({ path: "src/foo.ts", start: 12, end: 12 });
    expect(parseFileLine("src/foo.ts:12-40")).toEqual({ path: "src/foo.ts", start: 12, end: 40 });
  });

  it("refuses a backwards or zero range rather than resolving nothing quietly", () => {
    expect(parseFileLine("src/foo.ts:40-12")).toBeUndefined();
    expect(parseFileLine("src/foo.ts:0")).toBeUndefined();
    expect(parseFileLine("S1")).toBeUndefined();
  });
});

describe("what cannot ground a claim", () => {
  it("ignores a citation inside inline code", () => {
    expect(citationTokensIn("write it as `[S1]`", isSource)).toEqual([]);
  });

  it("blanks HTML comments but keeps the line numbering", () => {
    const text = "a\n<!-- [S1]\nstill hidden -->\nb";
    const out = stripHtmlComments(text);
    expect(out.split("\n")).toHaveLength(4);
    expect(out).not.toContain("S1");
  });

  it("masks fenced code, fence lines included", () => {
    expect(codeMask(["prose", "```", "[S1]", "```", "prose"])).toEqual([false, true, true, true, false]);
  });

  it("closes a fence only with the same character, at least as long, and nothing after it", () => {
    // A report documenting markdown shows a ``` sample inside a ```` block; a
    // bash block may echo ~~~. Flipping on every fence-looking line masked the
    // sample's closing line as prose and the real claim after it as code.
    const nested = ["````md", "```", "Claim here [S1]", "```", "````", "Real claim [S2]"];
    expect(codeMask(nested)).toEqual([true, true, true, true, true, false]);
    expect(collectCitations(nested.join("\n"), isSource)).toEqual({ grounding: ["S2"], inertOnly: ["S1"] });

    const tilde = ["```bash", "echo ~~~", "~~~", "x [S1]", "```", "Real [S2]"];
    expect(codeMask(tilde)).toEqual([true, true, true, true, true, false]);
    expect(collectCitations(tilde.join("\n"), isSource)).toEqual({ grounding: ["S2"], inertOnly: ["S1"] });

    // A closing fence carries no info string; a line that does is content.
    expect(codeMask(["```", "```js", "[S1]", "```", "after"])).toEqual([true, true, true, true, false]);
    // A backtick fence whose info string holds a backtick is not a fence at all.
    expect(codeMask(["``` a`b", "prose [S1]"])).toEqual([false, false]);
  });

  it("masks a marked blockquote region as a whole", () => {
    const lines = ["a", "> [model-hint]", "> still the hint", "b", "> a plain quote"];
    const { mask, regions } = markedQuoteMask(lines, /\[model-hint\]/i);
    expect(mask).toEqual([false, true, true, false, false]);
    expect(regions).toBe(1);
  });

  it("finds every marked region with a global marker, whose lastIndex would otherwise drift", () => {
    const lines = ["> a [model-hint]", "", "> b [model-hint]", "", "> c [model-hint]", "", "> d [model-hint]"];
    const marker = /\[model-hint\]/g;
    const { mask, regions } = markedQuoteMask(lines, marker);
    expect(regions).toBe(4);
    expect(mask).toEqual([true, false, true, false, true, false, true]);
    // …and the caller's regex comes back as it was handed over.
    expect(marker.lastIndex).toBe(0);
  });

  it("masks a Sources appendix to the next heading of the same or shallower level", () => {
    const lines = ["# Report", "body", "## Sources", "- [S1] a", "## Appendix", "more"];
    expect(appendixMask(lines)).toEqual([false, false, true, true, false, false]);
  });

  it("does not let a deeper heading end the appendix", () => {
    const lines = ["## References", "### Primary", "- [S1]", "## Next"];
    expect(appendixMask(lines)).toEqual([true, true, true, false]);
  });

  it.each([
    "## Références",
    "## Références bibliographiques",
    "## Bibliographie",
    "## Fuentes",
    "## Referencias",
    "## Quellen",
    "## Literaturverzeichnis",
    "# References",
    "## Works cited",
    "## Sources:",
    "## Sources ##",
    "## Sources {#sources}",
  ])("recognises %s as the rendered appendix", (heading) => {
    // A report written in the reader's language titles its appendix in that
    // language — the normal path for the skills on this engine, not the odd one.
    expect(appendixMask([heading, "- [S1] a", "- [S2] b"])).toEqual([true, true, true]);
  });

  it("recognises a setext appendix heading, and a setext heading ends one", () => {
    expect(appendixMask(["Claim [S1].", "", "Sources", "-------", "- [S1] a"])).toEqual([false, false, true, true, true]);
    expect(appendixMask(["References", "==========", "- [S1] a", "", "Appendix", "========", "More [S2]."])).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it("does not mask a section whose title merely starts with an appendix word", () => {
    // "## Sources and methodology" carries claims; the old trailing \b masked it.
    expect(appendixMask(["## Sources and methodology", "We measured X [S3]."])).toEqual([false, false]);
    expect(appendixMask(["## Referenced work", "claim"])).toEqual([false, false]);
  });

  it("lets a caller name its own appendix headings", () => {
    const lines = ["## Fonti e riferimenti", "- [S1] a", "## Next"];
    expect(appendixMask(lines)).toEqual([false, false, false]);
    expect(appendixMask(lines, { headings: /^fonti e riferimenti$/i })).toEqual([true, true, false]);
    // A global regex does not drift between headings.
    expect(appendixMask(["## Mine", "a", "## Next", "## Mine", "b"], { headings: /^mine$/gi })).toEqual([true, true, false, true, true]);
  });

  it.each([
    ["an H1", ["```markdown", "# References", "- [S1] x", "```"]],
    ["an RST section", ["```rst", "References", "----------", "- [S1] x", "```"]],
    ["a French H2", ["~~~", "## Références", "- [S1] x", "~~~"]],
  ])("does not start an appendix at %s inside a code fence", (_, sample) => {
    // A report documenting its own citation format shows an appendix in a
    // fence. Read as a heading, a level-1 one masked everything to the end of
    // the report: the claims after the sample vanished and their citations
    // read as inert.
    const md = [
      "# Rate limiting report",
      "",
      "Token buckets smooth bursts [S1].",
      "",
      ...sample,
      "",
      "Bursts past the limit get 429 [S2].",
      "",
      "## Sources",
      "- [S2] a",
    ].join("\n");
    expect(collectCitations(md, isSource, { exclude: (lines) => appendixMask(lines) })).toEqual({ grounding: ["S1", "S2"], inertOnly: [] });
  });

  it("does not end an appendix at a heading inside a code fence", () => {
    const lines = ["## Sources", "- [S1] a", "```", "# Heading", "```", "- [S2] b", "## Next"];
    expect(appendixMask(lines)).toEqual([true, true, true, true, true, true, false]);
    // …and a fenced line is no setext underline for the prose above it.
    expect(appendixMask(["Sources", "```", "---", "```", "Claim [S1]."])).toEqual([false, false, false, false, false]);
  });

  it("ors masks together", () => {
    expect(orMasks([true, false, false], [false, true, false])).toEqual([true, true, false]);
  });
});

describe("claim units", () => {
  it("treats headings, rules and blank lines as structure", () => {
    expect(texts(extractClaimUnits("# Title\n\n---\n\nThe body asserts something."))).toEqual(["The body asserts something."]);
  });

  it("makes a table row a claim, but not the header row", () => {
    const md = "| Engine | Keyless |\n|---|---|\n| Mojeek | yes [S1] |";
    expect(texts(extractClaimUnits(md))).toEqual(["Mojeek yes [S1]"]);
  });

  it("keeps the header row when the caller asks for it", () => {
    const md = "| Engine | Keyless |\n|---|---|\n| Mojeek | yes |";
    expect(texts(extractClaimUnits(md, { skipTableHeader: false }))).toEqual(["Engine Keyless", "Mojeek yes"]);
  });

  it("does not let a blockquote inherit the citation above it", () => {
    // The default. Folding the quote into the paragraph would let a fabricated
    // quotation pass on someone else's source.
    const md = "Grounded prose [S1].\n\n> An unattributed quotation.";
    const units = texts(extractClaimUnits(md));
    expect(units).toEqual(["Grounded prose [S1].", "An unattributed quotation."]);
    expect(citationTokensIn(units[1] as string, isSource)).toEqual([]);
  });

  it("folds a blockquote into prose when the caller prefers that reading", () => {
    const md = "Lead in.\n> quoted";
    expect(texts(extractClaimUnits(md, { blockquotes: "prose" }))).toEqual(["Lead in. quoted"]);
  });

  it("folds consecutive quote lines into one unit", () => {
    expect(texts(extractClaimUnits("> one\n> two"))).toEqual(["one two"]);
  });

  it("groups a list and folds continuation lines into their item", () => {
    const md = "- first item\n  continued here\n- second item";
    const units = extractClaimUnits(md);
    expect(units).toEqual([{ kind: "list", items: ["first item continued here", "second item"] }]);
  });

  it("excludes whatever the caller masks, on top of fences and comments", () => {
    const md = "Real claim.\n\n## Sources\n\n- [S1] something";
    const units = texts(extractClaimUnits(md, { exclude: (lines) => appendixMask(lines) }));
    expect(units).toEqual(["Real claim."]);
  });

  it("strips inline code from the stored text by default", () => {
    expect(texts(extractClaimUnits("call `makeRetriable` first"))).toEqual(["call   first"]);
  });

  it("keeps inline code when the caller wants to echo the claim verbatim", () => {
    expect(texts(extractClaimUnits("call `makeRetriable` first", { keepInlineCode: true }))).toEqual(["call `makeRetriable` first"]);
  });

  it("does not end a paragraph or an item at a line that holds only code", () => {
    const keep = { keepInlineCode: true };
    expect(texts(extractClaimUnits("The value\n`true`\nis supported [E1].", keep))).toEqual(["The value `true` is supported [E1]."]);
    expect(texts(extractClaimUnits("The value\n`true`\nis supported [E1]."))).toEqual(["The value is supported [E1]."]);
    expect(texts(extractClaimUnits("- the value\n  `true`\n  is supported [E1]\n- next", keep))).toEqual(["the value `true` is supported [E1]", "next"]);
    expect(extractClaimUnits("`npm install`\n\nText.", keep)).toEqual([{ kind: "text", text: "Text." }]);
  });

  it("does not read a pipe inside backticks as a table", () => {
    expect(texts(extractClaimUnits("use `a | b` here"))).toEqual(["use   here"]);
  });

  it("tags units with the caller's own section label, and stops at the next heading", () => {
    // Generalises "this section plays by different rules" without the engine
    // knowing which rules — one skill exempts a declared-unknowns section.
    const md = "## Findings\n\nA grounded claim.\n\n## Unknowns\n\nWhat we could not settle.\n\n## More\n\nBack to claims.";
    const units = extractClaimUnits(md, { sectionTag: (h) => (/unknowns/i.test(h) ? "unknown" : undefined) });
    expect(units.map((u) => u.section)).toEqual([undefined, "unknown", undefined]);
  });
});

describe("collecting citations", () => {
  it("separates tokens that ground a claim from tokens that only look like it", () => {
    const md = ["Grounded prose [S1].", "", "```", "example: [S2]", "```", "", "## Sources", "- [S3] listed"].join("\n");
    const { grounding, inertOnly } = collectCitations(md, isSource, { exclude: (lines) => appendixMask(lines) });
    expect(grounding).toEqual(["S1"]);
    // S2 is a sample inside a fence; S3 is the rendered appendix listing.
    expect(inertOnly).toEqual(["S2", "S3"]);
  });

  it("does not read a link reference definition as a claim", () => {
    // `[S1]: https://…` renders as nothing, like an HTML comment. Read as prose
    // it made a report whose claims cite nothing look fully grounded.
    const md = "# Report\n\nToken buckets smooth bursts.\n\nThey refill at a fixed rate.\n\n[S1]: https://a.test\n[S2]: https://b.test 'B'\n";
    expect(texts(extractClaimUnits(md))).toEqual(["Token buckets smooth bursts.", "They refill at a fixed rate."]);
    expect(collectCitations(md, isSource)).toEqual({ grounding: [], inertOnly: ["S1", "S2"] });
  });

  it("still reads a line that only looks like a definition as prose", () => {
    // Not a definition: text after the destination that is not a title, or a
    // line continuing a paragraph (a definition cannot interrupt one).
    expect(collectCitations("[S1]: The study found a 40% drop.", isSource).grounding).toEqual(["S1"]);
    expect(collectCitations("Buckets refill steadily\n[S2]: https://b.test", isSource).grounding).toEqual(["S2"]);
  });

  it("reads grouped and doubly-bracketed citations as their parts", () => {
    // LLM-written reports group citations; each skill otherwise re-grows its
    // own splitting regex, which is the drift this module exists to stop.
    expect(citationTokensIn("Claim [S1, S2] here", isSource)).toEqual(["S1", "S2"]);
    expect(citationTokensIn("Claim [S3; S1] here", isSource)).toEqual(["S3", "S1"]);
    expect(citationTokensIn("Claim [[S1]] here", isSource)).toEqual(["S1"]);
    expect(citationTokensIn("[S1][S2]", isSource)).toEqual(["S1", "S2"]);
    // All parts must pass, or none is taken: the predicate stays the boundary.
    expect(citationTokensIn("Claim [S1, see also S2] here", isSource)).toEqual([]);
    expect(collectCitations("Claim [S1, S2].\n\n```\n[S3, S4]\n```", isSource)).toEqual({ grounding: ["S1", "S2"], inertOnly: ["S3", "S4"] });
  });

  it("splits a group of file:line citations, which the whole-token pattern also accepts", () => {
    // FILE_LINE_TOKEN's lazy path took the whole bracket as one citation,
    // path "src/limit.ts:12, src/bucket.ts": a caller resolved a path that
    // does not exist and never checked the first citation.
    const isFileLine = (t: string) => FILE_LINE_TOKEN.test(t);
    expect(citationTokensIn("Handled in the limiter [src/limit.ts:12, src/bucket.ts:40-52].", isFileLine)).toEqual(["src/limit.ts:12", "src/bucket.ts:40-52"]);
    expect(citationTokensIn("See [src/a.ts:3; src/b.ts:7].", isFileLine)).toEqual(["src/a.ts:3", "src/b.ts:7"]);
    // A path that holds a comma is still one citation: its parts do not pass.
    expect(citationTokensIn("See [docs/a, b.md:3].", isFileLine)).toEqual(["docs/a, b.md:3"]);
    expect(citationTokensIn("Single [src/a.ts:3].", isFileLine)).toEqual(["src/a.ts:3"]);
  });
});

describe("set differences", () => {
  it("names cited tokens that resolve to nothing", () => {
    expect(danglingTokens(["S1", "S9", "S9"], ["S1", "S2"])).toEqual(["S9"]);
  });

  it("names known ids that nothing cites", () => {
    expect(uncitedIds(["S1"], ["S1", "S2", "S3"])).toEqual(["S2", "S3"]);
  });
});

describe("numerals", () => {
  it("reads a figure through any digit-group separator", () => {
    expect(normalizeNumeralText("10,000")).toBe("10000");
    expect(normalizeNumeralText("10 000")).toBe("10000");
    expect(normalizeNumeralText("1'000")).toBe("1000");
    expect(normalizeNumeralText("12 345 678")).toBe("12345678");
  });

  it("does not glue two figures a space separates into one", () => {
    // A space after four digits groups nothing — no thousands group is four
    // digits long — so "In 2019 150 firms" asserted 2019150.
    expect(normalizeNumeralText("In 2019 150 firms")).toBe("In 2019 150 firms");
    expect(extractNumerals("In 2019 150 firms left")).toEqual(["2019", "150"]);
    expect(normalizeNumeralText("between 1 000 and 2024 305")).toBe("between 1000 and 2024 305");
    // ...and the figure after the year is still read through its own groups.
    expect(extractNumerals("In 2019 150 000 firms left")).toEqual(["2019", "150000"]);
  });

  it("extracts the figures a claim asserts, normalised", () => {
    expect(extractNumerals("throughput rose to 10,000 rps at 99.9% uptime")).toEqual(["10000", "99.9"]);
  });

  it("ignores digits in citations, inline code and link URLs", () => {
    expect(extractNumerals("as [S12] shows, `port 8080`, see [the doc](https://x.test/v2/44)")).toEqual([]);
  });

  it("drops a bare single digit as too weak to check anything with", () => {
    expect(extractNumerals("there are 3 ways and 2 reasons")).toEqual([]);
    expect(extractNumerals("3.5 seconds")).toEqual(["3.5"]);
  });

  it("returns every figure, and caps only when asked", () => {
    expect(extractNumerals("10, 20, 30, 40, 50, 60, 70, 80, 90, 11, 12 and 13")).toHaveLength(12);
    expect(extractNumerals("10 20 30", 2)).toEqual(["10", "20"]);
  });

  // A comma between digits is a group separator in English and a DECIMAL mark
  // almost everywhere else. Stripping it unconditionally turned "0,25" into
  // "025" and "1,5" into "15" — so a report written in the reader's language
  // over English sources accused itself of inventing every figure it had
  // correctly transcribed. The skills on this engine are told to search in the
  // audience's language and report in the user's, which makes that the normal
  // path rather than the odd one.
  it("reads a decimal comma as a decimal point, not as a group separator", () => {
    expect(normalizeNumeralText("0,25")).toBe("0.25");
    expect(normalizeNumeralText("1,5")).toBe("1.5");
    expect(extractNumerals("0,25 %")).toEqual(["0.25"]);
    expect(extractNumerals("1,5 million")).toEqual(["1.5"]);
  });

  it("still reads a three-digit group as one number, comma or space", () => {
    expect(normalizeNumeralText("1,000")).toBe("1000");
    expect(normalizeNumeralText("1 000")).toBe("1000");
    // The token pattern never allowed a plain space, so this used to come back
    // as "000" with the leading 1 dropped as a bare single digit.
    expect(extractNumerals("1 000 requêtes par seconde")).toEqual(["1000"]);
  });

  it("reads a figure of a million or more through every group separator", () => {
    // The group pass used to consume the digit before each separator, so the
    // second comma of "1,000,000" had no free leading digit, was skipped, and
    // the decimal-comma pass turned it into a point: "1000.000".
    expect(normalizeNumeralText("1,000,000")).toBe("1000000");
    expect(normalizeNumeralText("10 000 000")).toBe("10000000");
    expect(normalizeNumeralText("$1,234,567.89")).toBe("$1234567.89");
    expect(normalizeNumeralText("3,14159")).toBe("3.14159");
    expect(extractNumerals("Revenue hit $1,234,567 and 2,500,000 users; 1 000 000 requêtes")).toEqual(["1234567", "2500000", "1000000"]);
    // …so a report and a source that write one figure in two notations agree.
    expect(extractNumerals("2 500 000 utilisateurs")).toEqual(extractNumerals("2,500,000 users"));
  });

  it("keeps the separator pass linear on a long run of digit groups", () => {
    const long = `1${",000".repeat(50_000)}`;
    const started = performance.now();
    expect(normalizeNumeralText(long)).toBe(`1${"000".repeat(50_000)}`);
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });

  it("lets a figure survive translation between the two notations", () => {
    const source = extractNumerals("For a 60-second window, 150ms of skew is 0.25%");
    const report = extractNumerals("150 ms représentent 0,25 % sur une fenêtre de 60 secondes");
    expect(report.filter((n) => !source.includes(n))).toEqual([]);
  });
});

describe("adversarial input", () => {
  it("reads headings, definitions and brackets in linear time on long runs of spaces and markers", () => {
    const pad = " ".repeat(20_000);
    const lines = [
      `## a${pad}b`,
      `## Sources${pad}#`,
      `## x ${"{#".repeat(10_000)}`,
      `[S1]: https://a.test${pad}x`,
      `Claim [S1${pad}x]`,
      `${"#".repeat(20_000)} x`,
    ];
    const started = performance.now();
    appendixMask(lines);
    extractClaimUnits(lines.join("\n\n"));
    collectCitations(lines.join("\n\n"), isSource);
    codeMask([`\`\`\`${pad}\``, `~~~${pad}x`]);
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });

  it("blanks HTML comments in linear time when none of them ever closes", () => {
    // A lazy `<!--[\s\S]*?-->` scanned to the end from every opener.
    const hostile = "<!--".repeat(50_000);
    const started = performance.now();
    expect(stripHtmlComments(hostile)).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
    expect(stripHtmlComments("a<!-- x -->b<!--y-->c<!-- open")).toBe("a          b        c<!-- open");
  });
});

describe("stripInlineCode", () => {
  it("leaves a lone backtick alone rather than eating the rest of the line", () => {
    expect(stripInlineCode("a ` b [S1]")).toBe("a ` b [S1]");
  });
});

describe("citations that must not ground a claim", () => {
  const grounded = (md: string) => collectCitations(md, isSource, { exclude: appendixMask }).grounding;

  it("closes an inline-code span on a run as long as the one that opened it", () => {
    // Paired one backtick at a time, `` was an empty span and [S1] was left bare.
    expect(grounded("A source is written ``[S1]`` in this report.")).toEqual([]);
    expect(grounded("Shown as ``` [S1] ``` here, proven by [S2].")).toEqual(["S2"]);
    expect(stripInlineCode("``a ` [S1]`` b")).toBe("  b");
    // A run that nothing closes is text, as it is rendered.
    expect(stripInlineCode("`` [S1] `")).toBe("`` [S1] `");
    expect(stripInlineCode("a `b\nc [S1]` d")).toBe("a `b\nc [S1]` d");
    expect(stripInlineCode("a `b` c `d` e")).toBe("a   c   e");
  });

  it("recognises the listing of sources whatever its heading wears", () => {
    for (const title of ["**Sources**", "1. Sources", "5.2 Sources", "7) References", "__Sources:__", "\u{1F4DA} Sources", "— Références", "Sources :"]) {
      expect(grounded(`Claim without proof.\n\n## ${title}\n\n- [S1] A page\n`), title).toEqual([]);
    }
  });

  it("recognises it in Japanese, Chinese and Korean", () => {
    for (const title of ["参考文献", "出典", "出典一覧", "情報源", "参考资料", "参考来源", "资料来源", "來源", "참고문헌", "출처", "5. 参考文献", "出典："]) {
      expect(grounded(`根拠のない主張。\n\n## ${title}\n\n- [S1] ページ\n`), title).toEqual([]);
    }
  });

  it("still reads a section ABOUT sources as claims", () => {
    for (const title of ["Sources and methodology", "3 sources disagree", "情報源の信頼性", "Open-source references compared"]) {
      expect(grounded(`## ${title}\n\nA claim [S1].\n`), title).toEqual(["S1"]);
    }
  });

  it("reads brackets in one pass on a line that never closes them", () => {
    const started = performance.now();
    for (const hostile of ["[".repeat(60_000), "[S1 ".repeat(15_000), "[a](".repeat(15_000), "`[``".repeat(15_000)]) {
      bracketedTokensIn(hostile);
      collectCitations(hostile, isSource);
      extractNumerals(hostile);
    }
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });
});

describe("a bracket that closes far away", () => {
  it("is looked for once, not once per line before it", () => {
    const lines = (n: number) => `${"claim [\n".repeat(n)}]`;
    expect(growth((n) => void citationTokensIn(lines(n), isSource), 25_000)).toBeLessThan(LINEAR_GROWTH);
    expect(growth((n) => void extractNumerals(lines(n)), 25_000)).toBeLessThan(LINEAR_GROWTH);
    expect(citationTokensIn(`${lines(3)} and [S1]`, isSource)).toEqual(["S1"]);
  });
});

describe("figures as other scripts and countries write them", () => {
  it("reads full-width digits", () => {
    expect(extractNumerals("売上は１２３４円、前年比２５％増")).toEqual(["1234", "25"]);
    expect(extractNumerals("１０，０００人が３．５倍")).toEqual(["10000", "3.5"]);
    expect(extractNumerals("在2019，150家公司")).toEqual(["2019", "150"]);
  });

  it("reads a thin space and a typographic apostrophe as group separators", () => {
    expect(extractNumerals("10\u2009000 habitants")).toEqual(["10000"]);
    expect(extractNumerals("CHF 1\u2019250\u2019000")).toEqual(["1250000"]);
    expect(extractNumerals("12\u200950")).toEqual(["12", "50"]);
  });

  it("reads dots as group separators only where they can be nothing else", () => {
    expect(extractNumerals("1.000.000 Euro")).toEqual(["1000000"]);
    expect(extractNumerals("1.234,56 €")).toEqual(["1234.56"]);
    expect(extractNumerals("12.345.678,9 Stück")).toEqual(["12345678.9"]);
    // One dot stays a decimal point, and a version or a date stays what it was.
    expect(extractNumerals("1.234 seconds")).toEqual(["1.234"]);
    expect(extractNumerals("10.5.2")).toEqual(["10.5"]);
    expect(extractNumerals("3.14159, 1,234.56")).toEqual(["3.14159", "1234.56"]);
  });

  it("reads a raised point, and one with nothing before it, as decimal points", () => {
    expect(extractNumerals("HR 0·94 (95% CI 0·89–1·02)")).toEqual(["0.94", "95", "0.89", "1.02"]);
    expect(extractNumerals("sensitivity .86, p=.04, (.5)")).toEqual(["0.86", "0.04", "0.5"]);
    expect(extractNumerals("about 25·10⁵ cells, 25·10^5")).toEqual(["25", "10"]);
    expect(extractNumerals("0·89,1·02 and 0·94.")).toEqual(["0.89", "1.02", "0.94"]);
    // Factors: none of their pairs is a figure the text states.
    expect(extractNumerals("3·5·7 units, 12·13·14 cm, 1.2·3 mm")).toEqual(["12", "13", "14", "1.2"]);
    expect(extractNumerals("see v.12 and 10.5.2")).toEqual(["12", "10.5"]);
  });

  it("reads a raised dot as a decimal point only where it can be nothing else", () => {
    // A formula, a product, a hydrate: the dot joins two things.
    expect(extractNumerals("Blue vitriol is CuSO4·5H2O")).toEqual([]);
    expect(extractNumerals("Washing soda is Na2CO3·10H2O")).toEqual(["10"]);
    expect(extractNumerals("6 = 2·3")).toEqual([]);
    expect(extractNumerals("3·5 = 15")).toEqual(["15"]);
    expect(extractNumerals("1·2 + 2·3 + 3·4 = 20")).toEqual(["20"]);
    // A zero before it, a range or a percentage beside it: a figure, as medical journals print them.
    expect(extractNumerals("relative risk 0·94")).toEqual(["0.94"]);
    expect(extractNumerals("HR 3·5 (95% CI 2·1–4·8)")).toEqual(["3.5", "95", "2.1", "4.8"]);
    expect(extractNumerals("12·3% of patients")).toEqual(["12.3"]);
  });

  it("decides each raised dot on what stands beside it, not on the rest of the text", () => {
    expect(extractNumerals("The product of 12·34 is 408. The rate is 0·8%.")).toEqual(["12", "34", "408", "0.8"]);
    expect(extractNumerals("A grid of 12·16 cells covers 0·94 of it, or 12·3%.")).toEqual(["12", "16", "0.94", "12.3"]);
    // What says so right beside it: a side of a range or a margin, an interval after it, a unit, a currency, a statistic's name.
    expect(extractNumerals("from 21·12 to 48·15")).toEqual(["21.12", "48.15"]);
    expect(extractNumerals("63·4 ± 11·2")).toEqual(["63.4", "11.2"]);
    // A bracket holds no figure of the claim (it may be a citation), and still says what the one before it is.
    expect(extractNumerals("13·5 [12·1 to 14·8], 23·5, 95% CI 22·1–24·8")).toEqual(["13.5", "23.5", "95", "22.1", "24.8"]);
    expect(extractNumerals("aged 63·4 years, 12·5 mg, £13·50, median of 14·2, 15·5 per 1000")).toEqual(["63.4", "12.5", "13.50", "14.2", "15.5", "1000"]);
  });

  it("reads no decimal in an operand of a stated calculation, whatever unit stands beside it", () => {
    expect(extractNumerals("Total mass = 4·25 kg = 100 kg")).toEqual(["25", "100"]);
    expect(extractNumerals("100 kg = 4·25 kg")).toEqual(["100", "25"]);
    expect(extractNumerals("a load of 4·25 kg + 50 kg = 150 kg")).toEqual(["25", "50", "150"]);
    expect(extractNumerals("the cost is 3·15 € per day = 45 €")).toEqual(["15", "45"]);
    // A dose is not one, nor what an equals sign only gives; and a zero says what it is by itself.
    expect(extractNumerals("12·5 mg × 3 daily, weight = 63·4 kg, 2·5 × 10⁵ cells")).toEqual(["12.5", "63.4", "10"]);
    expect(extractNumerals("0·94 kg = 940 g, 1·02 kg = 1020 g")).toEqual(["0.94", "940", "1.02", "1020"]);
  });

  it("does not ground a figure on a formula, nor lose one a formula holds", () => {
    const held = (claim: string, source: string) => extractNumerals(claim).every((n) => extractNumerals(source).includes(n));
    expect(held("The hazard ratio was 4.5", "Blue vitriol is CuSO4·5H2O")).toBe(false);
    for (const source of ["CuSO₄·5H₂O", "CuSO4 · 5H2O"]) expect(held("CuSO4·5H2O", source)).toBe(true);
  });

  it("keeps an address, a German decimal and a year after a stop what they are", () => {
    expect(extractNumerals("1.234,567 kg")).toEqual(["1234.567"]);
    expect(extractNumerals("1,234,567 kg")).toEqual(["1234567"]);
    expect(extractNumerals("192.168.100.200")).toEqual(["192.168", "100.200"]);
    expect(extractNumerals("1.234.567.890")).toEqual(["1234567890"]);
    expect(extractNumerals("updated in May .2024 edition")).toEqual(["2024"]);
    expect(extractNumerals("p = .2024")).toEqual(["0.2024"]);
  });

  it("keeps two neighbouring figures apart when their separators differ", () => {
    expect(extractNumerals("84 200,000")).toEqual(["84", "200000"]);
    expect(extractNumerals("1,234 567")).toEqual(["1234", "567"]);
    expect(extractNumerals("in 2019 150,000 people")).toEqual(["2019", "150000"]);
    // Groups that cannot be figures of their own, then a decimal comma.
    expect(extractNumerals("1 000 000,500 km")).toEqual(["1000000.500"]);
    expect(extractNumerals("84 200 000 and 84,200,000")).toEqual(["84200000"]);
  });

  it("reads every thin space as a group separator", () => {
    for (const gap of ["\u2006", "\u2008", "\u2009", "\u200a"]) expect(extractNumerals(`84${gap}200${gap}000`)).toEqual(["84200000"]);
  });

  it("stays linear on a long run of groups", () => {
    const started = performance.now();
    normalizeNumeralText(`1${".000".repeat(20_000)}x`);
    normalizeNumeralText("1.000,".repeat(15_000));
    normalizeNumeralText("１，".repeat(30_000));
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
    const dotted = process.cpuUsage();
    normalizeNumeralText("1·".repeat(300_000));
    normalizeNumeralText(`${"1".repeat(300_000)}·${"1".repeat(300_000)}·`);
    normalizeNumeralText(`1${".000".repeat(150_000)}.00`);
    expect(process.cpuUsage(dotted).user / 1000).toBeLessThan(CPU_BUDGET_MS);
  });
});

describe("comments and code, whichever opens first", () => {
  const cited = (text: string) => collectCitations(text, (t) => SOURCE_TOKEN.test(t));

  it("does not read a comment opener shown as inline code as one", () => {
    const text = "Open with `<!--` [S1].\n\nClaim [S9] here.\n\nClose with `-->` [S2].";
    expect(stripHtmlComments(text)).toBe(text);
    expect(cited(text)).toEqual({ grounding: ["S1", "S9", "S2"], inertOnly: [] });
  });

  it("does not let one shown in a fence swallow the fence's end", () => {
    const text = "```html\n<!-- start\n```\n\nClaim [S1].\n\nArrow --> [S2].";
    expect(stripHtmlComments(text)).toBe(text);
    expect(cited(text).grounding).toEqual(["S1", "S2"]);
  });

  it("still blanks a comment that holds code, fences and backticks", () => {
    expect(cited("<!--\n```\n[S1] `\n-->\n\nClaim [S2]. <!-- `[S3]` --> `x` <!-- [S4] -->")).toEqual({ grounding: ["S2"], inertOnly: ["S1", "S3", "S4"] });
    // A backtick with no partner opens nothing.
    expect(cited("A ` alone <!-- [S1] --> and [S2]")).toEqual({ grounding: ["S2"], inertOnly: ["S1"] });
  });

  it("stays linear on lines of backtick runs and openers", () => {
    const started = performance.now();
    stripHtmlComments(`${"` `` <!-- ".repeat(60_000)}\n${"```\n<!--\n".repeat(60_000)}`);
    stripHtmlComments(`${"` `` <!-- --> ".repeat(60_000)}\n${"```\n<!-- -->\n".repeat(60_000)}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("Windows line endings", () => {
  it("reads a report the same with CRLF as with LF", () => {
    const text = [
      "~~~js",
      "sample [S1]",
      "~~~",
      "",
      "Claim [S2].",
      "",
      "[S3]: https://a.test/",
      "",
      "| Head [S4] |",
      "| --- |",
      "| Cell [S5] |",
      "",
      "Sources",
      "-------",
      "- [S6] a",
      "",
      "## References",
      "- [S7] b",
    ].join("\n");
    const opts = { exclude: (lines: readonly string[]) => appendixMask(lines) };
    const crlf = text.replace(/\n/g, "\r\n");
    expect(collectCitations(crlf, isSource, opts)).toEqual(collectCitations(text, isSource, opts));
    expect(collectCitations(text, isSource, opts).grounding).toEqual(["S2", "S5"]);
    expect(extractClaimUnits(crlf, opts)).toEqual(extractClaimUnits(text, opts));
    // The masks take a caller's own lines, split on "\n" alone.
    expect(codeMask(crlf.split("\n"))).toEqual(codeMask(text.split("\n")));
    expect(appendixMask(crlf.split("\n"))).toEqual(appendixMask(text.split("\n")));
  });
});
