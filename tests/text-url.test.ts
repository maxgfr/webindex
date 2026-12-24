import { describe, expect, it } from "vitest";
import { buildMatcher, excerptWindows, foldTerm, isStopword, keywords, matcherFromTokens, nearestHeading, rankedKeywords, subtokens } from "../src/text.js";
import { capExtract, focusedSnippet } from "../src/fetch.js";
import { bm25Tokenize } from "../src/rank.js";
import { configure, resetBrand } from "../src/brand.js";
import { canonicalizeUrl, domainOf, fnv1a64, LOCAL_FILE_DOMAIN, normalizeDoi } from "../src/url.js";
import { CPU_BUDGET_MS } from "./budget.js";

// Ported from the blocks of each skill's util.test.ts whose subjects moved into
// the engine. The rest of that suite covers functions still on the consumer
// side (slugify, runId, trustScore, rrf, simhash, shq) and follows them when
// the ranking layer lands.

describe("canonicalizeUrl", () => {
  it("lowercases scheme and host but preserves path case", () => {
    // github.com/Microsoft/TypeScript is not github.com/microsoft/typescript,
    // and YouTube ?v= ids are case-bearing.
    expect(canonicalizeUrl("HTTPS://Example.COM/Path/To/Page")).toBe("https://example.com/Path/To/Page");
  });

  it("drops www, the fragment, the default port and a trailing slash", () => {
    expect(canonicalizeUrl("https://www.example.com:443/a/#section")).toBe("https://example.com/a");
    expect(canonicalizeUrl("http://example.com:80/a/")).toBe("http://example.com/a");
  });

  it("strips tracking parameters and sorts what remains", () => {
    expect(canonicalizeUrl("https://x.test/p?utm_source=nl&b=2&a=1&fbclid=zz")).toBe("https://x.test/p?a=1&b=2");
  });

  it("keeps ?ref=, which selects a branch or tag on forge and raw-file APIs", () => {
    // The fetch cache is keyed on this: two versions of one file used to share
    // an entry, and one was served for the other.
    const main = canonicalizeUrl("https://gitlab.test/api/v4/projects/1/repository/files/README.md/raw?ref=main");
    expect(main).not.toBe(canonicalizeUrl("https://gitlab.test/api/v4/projects/1/repository/files/README.md/raw?ref=v1.0"));
    expect(canonicalizeUrl("https://x.test/p?ref=v1.2")).toBe("https://x.test/p?ref=v1.2");
    expect(canonicalizeUrl("https://x.test/p?ref_src=twsrc&ref_url=y")).toBe("https://x.test/p");
  });

  it("strips the ad and social click ids it used to keep", () => {
    expect(canonicalizeUrl("https://x.test/p?msclkid=1&gclsrc=2&_gl=3&dclid=5&yclid=6&twclid=7&ttclid=8&li_fat_id=9&mkt_tok=a&igsh=b&id=42")).toBe(
      "https://x.test/p?id=42",
    );
  });

  it("strips a share link's si only where it is one", () => {
    expect(canonicalizeUrl("https://youtu.be/dQw4w9WgXcQ?si=AbC")).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(canonicalizeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&si=AbC")).toBe("https://youtube.com/watch?v=dQw4w9WgXcQ");
    expect(canonicalizeUrl("https://open.spotify.com/track/1?si=xyz")).toBe("https://open.spotify.com/track/1");
    expect(canonicalizeUrl("https://units.test/convert?si=kg")).toBe("https://units.test/convert?si=kg");
  });

  it("re-encodes values, so an encoded delimiter cannot become one", () => {
    expect(canonicalizeUrl("https://x.test/p?q=a%26b=c")).toBe("https://x.test/p?q=a%26b%3Dc");
  });

  it("degrades gracefully on an unparseable URL instead of throwing", () => {
    expect(canonicalizeUrl("  not a url#frag  ")).toBe("not a url");
  });

  it("collapses the variants of one source to a single key", () => {
    const a = canonicalizeUrl("https://www.Example.com/doc/?utm_campaign=x#top");
    const b = canonicalizeUrl("HTTPS://example.com/doc");
    expect(a).toBe(b);
  });

  it("strips trailing slashes in linear time when a long run of them stops short of the end", () => {
    // A path is whatever the page linked to: a run of slashes that ends in a
    // letter made `/\/+$/` retry from every slash of it.
    const hostile = `https://x.test/${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(canonicalizeUrl(hostile)).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
    expect(canonicalizeUrl("https://x.test/a///")).toBe("https://x.test/a");
  });
});

describe("domainOf", () => {
  it("returns the bare hostname without www", () => {
    expect(domainOf("https://www.example.com/a/b")).toBe("example.com");
  });

  it("names the local-file route rather than calling it unknown", () => {
    // "" reads as "unknown" in a source list and would group every local file
    // with every unparseable URL — a reader should see at a glance that the
    // evidence came off the machine, not the web.
    expect(domainOf("file:///Users/x/report.pdf")).toBe(LOCAL_FILE_DOMAIN);
  });

  it("returns empty for an unparseable URL", () => {
    expect(domainOf("nonsense")).toBe("");
  });
});

describe("normalizeDoi", () => {
  it("reduces a DOI URL and a bare DOI to the same key", () => {
    expect(normalizeDoi("https://doi.org/10.1000/ABC")).toBe("10.1000/abc");
    expect(normalizeDoi("https://dx.doi.org/10.1000/abc")).toBe("10.1000/abc");
    expect(normalizeDoi("  10.1000/AbC ")).toBe("10.1000/abc");
  });
});

describe("fnv1a64", () => {
  it("is deterministic and distinguishes near-identical inputs", () => {
    expect(fnv1a64("https://x.test/a")).toBe(fnv1a64("https://x.test/a"));
    expect(fnv1a64("https://x.test/a")).not.toBe(fnv1a64("https://x.test/b"));
  });

  it("stays inside 64 bits", () => {
    expect(fnv1a64("x")).toBeLessThan(1n << 64n);
  });

  it("matches the official FNV-1a 64-bit test vectors", () => {
    // Cache keys on disk and run ids are derived from this hash: any drift in
    // the output silently invalidates every consumer's cache. These are the
    // reference vectors from the FNV specification, plus a non-ASCII case pinned
    // on the current implementation (UTF-16 code units, not UTF-8 bytes).
    expect(fnv1a64("")).toBe(0xcbf29ce484222325n);
    expect(fnv1a64("a")).toBe(0xaf63dc4c8601ec8cn);
    expect(fnv1a64("foobar")).toBe(0x85944171f73967e8n);
    expect(fnv1a64("héllo — 日本")).toBe(0xffd65f0326cc8740n);
  });

  it("hashes a long string in linear time without BigInt per character", () => {
    const long = "https://x.test/".repeat(20_000);
    const started = performance.now();
    expect(fnv1a64(long)).toBeLessThan(1n << 64n);
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });
});

describe("keywords", () => {
  it("drops stopwords and single characters, keeps identifiers", () => {
    const k = keywords("What is the default for maxRetries in the client?");
    expect(k).toContain("maxRetries");
    expect(k).not.toContain("the");
    expect(k).not.toContain("is");
  });

  it("drops French question scaffolding too", () => {
    const k = keywords("Quelle est la valeur par défaut de maxRetries ?");
    expect(k).toContain("maxRetries");
    expect(k).not.toContain("la");
    expect(k).not.toContain("est");
  });

  it("deduplicates case-insensitively while keeping the original spelling", () => {
    expect(keywords("Retry retry RETRY")).toEqual(["Retry"]);
  });

  it("keeps the distinctive term in C++, C#, .NET and HTTP/2", () => {
    // Splitting on every non-letter left the question without its subject, and
    // rankedKeywords fed narrow search APIs the rest.
    expect(keywords("What is the C++ equivalent of Python's list comprehension?")).toContain("C++");
    expect(keywords("How to use C# async/await?")).toContain("C#");
    expect(keywords("What is .NET 8?")).toContain(".NET");
    expect(keywords("Is HTTP/2 multiplexing faster than HTTP/1.1?")).toEqual(expect.arrayContaining(["HTTP/2", "HTTP/1.1", "multiplexing"]));
    // A '+' between words is still a separator.
    expect(keywords("a+b tuning")).toEqual(["tuning"]);
    expect(keywords("C++20 modules with g++ and F#")).toEqual(["C++20", "modules", "g++", "F#"]);
  });

  it("reads 'Node 18+' as version 18, which a page writes without the '+'", () => {
    // The suffix is C++'s and C#'s: after a digit it made "18+" a keyword no
    // line saying "Node 18" matched, and split the matcher from the ranker.
    expect(keywords("Does it support Node 18+?")).toEqual(["support", "Node", "18"]);
    expect([...buildMatcher("Does it support Node 18+?").matchLine("Requires Node 18 or later.")]).toEqual(expect.arrayContaining(["node", "18"]));
    expect([...buildMatcher("iOS 15+ deployment target").matchLine("Set the deployment target to iOS 15.")]).toContain("15");
    expect([...buildMatcher("Python 3.10+ typing").matchLine("New in Python 3.10: union types")]).toContain("10");
    expect(keywords("ES2015+ features").map(foldTerm)).toEqual([...new Set(bm25Tokenize("ES2015+ features", { subtokens: false }))]);
  });

  it("tokenises a question of hostile '+', '#' and '/' runs in linear time", () => {
    const question = `${"9".repeat(200_000)}++ ${"a1+#".repeat(50_000)} ${"C++x".repeat(50_000)} ${"a/1.1/".repeat(40_000)}`;
    const started = performance.now();
    keywords(question);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("builds a matcher for a question holding one huge capitalised word, and matches with it", () => {
    // Two failures in one input. subtokens() splits camelCase with a regex that
    // backtracks over a run of capitals: 200k of them took 36 s. And the word
    // itself became a pattern too large for V8 to compile, thrown from matchLine.
    const question = `${"A".repeat(200_000)} retry budget`;
    const started = performance.now();
    const m = buildMatcher(question);
    expect([...m.matchLine("the retry budget is spent")]).toEqual(["retry", "budget"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("does not split a word no identifier is as long as", () => {
    const started = performance.now();
    expect(subtokens(`${"A".repeat(200_000)}b`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(subtokens("connectTimeout")).toEqual(["connect", "timeout"]);
  });

  it("drops 'vs' and German question scaffolding", () => {
    expect(keywords("node.js vs deno performance")).not.toContain("vs");
    expect(keywords("Wie funktioniert die Datenschutz-Grundverordnung?")).toEqual(["funktioniert", "Datenschutz", "Grundverordnung"]);
    expect(keywords("Mit welchem Werkzeug?")).toEqual(["welchem", "Werkzeug"]);
  });

  it("keeps a French or German stopword written in capitals, an English acronym there", () => {
    // "mit" dropped MIT from every licence question, and the ranker with it.
    expect(keywords("Is lodash MIT licensed?")).toEqual(["lodash", "MIT", "licensed"]);
    expect(keywords("DAS vs NAS storage")).toEqual(["DAS", "NAS", "storage"]);
    expect(keywords("IM protocol XMPP")).toEqual(["IM", "protocol", "XMPP"]);
    expect(keywords("DES encryption")).toEqual(["DES", "encryption"]);
    expect(bm25Tokenize("Is lodash MIT licensed?", { subtokens: false })).toEqual(["lodash", "mit", "licensed"]);
    expect([...buildMatcher("Is lodash MIT licensed?").matchLine("Released under the MIT license.")]).toContain("mit");
    const page = [...Array.from({ length: 20 }, (_, i) => `Line ${i} of the changelog.`), "License: MIT"].join("\n");
    expect(excerptWindows(page, "MIT")[0]).toMatchObject({ anchor: 20, score: 1 });
    // English scaffolding stays scaffolding in capitals.
    expect(keywords("WHAT IS THE LIMIT")).toEqual(["LIMIT"]);
  });

  it("keeps a word written with combining marks whole", () => {
    // Devanagari, Thai and Tamil write vowels as combining marks. Splitting at
    // each one left fragments that match nothing: "हिन्दी" became "ह" and "न्द".
    expect(keywords("हिन्दी व्याकरण")).toEqual(["हिन्दी", "व्याकरण"]);
    expect(keywords("สวัสดี ภาษาไทย")).toEqual(["สวัสดี", "ภาษาไทย"]);
    expect(keywords("தமிழ் இலக்கணம்")).toEqual(["தமிழ்", "இலக்கணம்"]);
    // A decomposed accent is part of its letter, as a precomposed one is.
    expect(keywords("café menu")).toEqual(["café", "menu"]);
  });

  it("reads Chinese and Japanese as overlapping bigrams, a lone ideograph as itself", () => {
    // A whole clause was one keyword, and no page repeats a question verbatim.
    expect(keywords("東京の天気")).toEqual(["東京", "京の", "の天", "天気"]);
    expect(keywords("水")).toEqual(["水"]);
    expect(keywords("Node.js 的性能")).toEqual(["Node", "js", "的性", "性能"]);
  });

  it("agrees with bm25Tokenize on what a term is in those scripts", () => {
    // The ranker and the excerpt matcher must see the same terms, or a page
    // ranks on words its excerpt never highlights.
    for (const q of ["हिन्दी व्याकरण के नियम", "東京の天気予報", "สวัสดี ภาษาไทย", "தமிழ் இலக்கணம்", "café menu"]) {
      expect(keywords(q).map(foldTerm), q).toEqual([...new Set(bm25Tokenize(q, { subtokens: false }))]);
    }
  });
});

describe("rankedKeywords", () => {
  it("puts the most distinctive terms first", () => {
    // Numbers, camelCase and underscores carry more signal than plain words —
    // which is what lets a narrow search API be fed only its best few terms.
    const r = rankedKeywords("error connectTimeout 5000 happens sometimes");
    expect(r.slice(0, 2)).toContain("connectTimeout");
    expect(r.slice(0, 2)).toContain("5000");
  });
});

describe("buildMatcher", () => {
  it("matches accent-insensitively in both directions", () => {
    const m = buildMatcher("télémétrie");
    expect(m.matchLine("the telemetrie pipeline").size).toBe(1);
    expect(m.matchLine("la télémétrie du serveur").size).toBe(1);
  });

  it("folds plurals onto one canonical term", () => {
    const m = buildMatcher("buckets");
    expect(m.matchLine("a token bucket algorithm").size).toBe(1);
  });

  it("splits camelCase so a prose line still matches an identifier", () => {
    const m = buildMatcher("connectTimeout");
    expect(m.matchLine("the connect timeout is configurable").size).toBeGreaterThan(0);
  });

  it("reports nothing for an unrelated line", () => {
    const m = buildMatcher("rate limiting");
    expect(m.matchLine("an unrelated sentence about cats").size).toBe(0);
  });

  it("counts each keyword once, however many variants hit", () => {
    const m = buildMatcher("retry");
    expect(m.matchLine("retry retry retries").size).toBe(1);
  });

  it("matches a short keyword as a word, not inside one", () => {
    // "go" hit "algorithm" and "Google", and every such line outscored the
    // passage that answered the question.
    const m = buildMatcher("Go generics");
    expect(m.matchLine("a sorting algorithm").size).toBe(0);
    expect(m.matchLine("Google announced it").size).toBe(0);
    expect(m.matchLine("Go 1.18 added type parameters").size).toBe(1);
    expect(m.matchLine("go1.18 release notes").size).toBe(1);
    expect(buildMatcher("js api").matchLine("parse json with jsonapi").size).toBe(0);
    expect(buildMatcher("js api").matchLine("the JS APIs").size).toBe(2);
  });

  it("matches C++ and C# as written", () => {
    expect(buildMatcher("C++ templates").matchLine("templates in C++20").size).toBe(2);
    expect(buildMatcher("C# records").matchLine("C# 9 introduced records").size).toBe(2);
    expect(buildMatcher("C# records").matchLine("CSS records").size).toBe(1);
  });

  it("highlights Hindi, Thai and Chinese or Japanese lines, which it used to miss entirely", () => {
    expect(buildMatcher("हिन्दी व्याकरण").matchLine("यह हिन्दी व्याकरण की पुस्तक है").size).toBe(2);
    expect(buildMatcher("ภาษาไทย").matchLine("เรียนภาษาไทย ออนไลน์").size).toBe(1);
    expect(buildMatcher("東京の天気").matchLine("明日の東京の天気は晴れです").size).toBe(4);
    expect(buildMatcher("天気").matchLine("東京の天気").size).toBe(1);
    expect(buildMatcher("水").matchLine("水は大切です").size).toBe(1);
    expect(buildMatcher("東京の天気").matchLine("an unrelated line").size).toBe(0);
  });

  it("matches a short word as a word in a script with combining marks", () => {
    // "का" continues into "कां" through a combining mark, not a letter.
    expect(buildMatcher("का").matchLine("कां").size).toBe(0);
    expect(buildMatcher("का").matchLine("राम का घर").size).toBe(1);
  });

  it("folds the œ, æ and ß ligatures both ways", () => {
    expect(buildMatcher("cœur réforme").matchLine("le coeur de la reforme").size).toBe(2);
    expect(buildMatcher("coeur").matchLine("le cœur").size).toBe(1);
    expect(buildMatcher("straße").matchLine("Strasse 5").size).toBe(1);
    expect(buildMatcher("strasse").matchLine("Straße 5").size).toBe(1);
    expect(buildMatcher("encyclopaedia").matchLine("encyclopædia").size).toBe(1);
  });
});

describe("nearestHeading", () => {
  it("closes a fence only on its own kind, so a comment in code is not a heading", () => {
    expect(nearestHeading(["# Install", "```sh", "~~~", "# not a heading", "echo", "```", "answer"], 4)).toBe("Install");
    expect(nearestHeading(["# Install", "````md", "```", "# sample", "```", "````", "answer"], 6)).toBe("Install");
    expect(nearestHeading(["# A", "```", "~~~", "```", "# B", "answer"], 5)).toBe("B");
  });

  it("reads a closing run of '#' only after a space, and a '\\#' as the hash it escapes", () => {
    // htmlToMarkdown writes "Issue #" as "## Issue \#": the label read "Issue \".
    expect(nearestHeading(["## Issue \\#", "x"], 1)).toBe("Issue #");
    expect(nearestHeading(["## Learn C#", "x"], 1)).toBe("Learn C#");
    expect(nearestHeading(["## Title ##", "x"], 1)).toBe("Title");
    expect(nearestHeading(["### \\##", "x"], 1)).toBe("##");
    expect(nearestHeading(["# A", "## 5 \\* 3 \\[1\\] ##  ", "x"], 2)).toBe("5 * 3 [1]");
    // Not headings: no space after the marker, nothing but a closing run, seven hashes.
    expect(nearestHeading(["# Kept", "##nospace", "## #", "####### seven", "x"], 4)).toBe("Kept");
    const md = "## Issue \\#\n\nThe tracker number goes after the hash sign in every report.";
    expect(excerptWindows(md, "tracker number report")[0]?.heading).toBe("Issue #");
  });

  it("reads a hostile heading line in linear time", () => {
    const lines = [`## a${" ".repeat(200_000)}b`, `## ${"# ".repeat(100_000)}`, `## x${" \\#".repeat(100_000)}`, `## ${"#".repeat(200_000)}x`, "x"];
    const started = performance.now();
    nearestHeading(lines, 4);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe("excerpts in Hindi, Chinese and Japanese", () => {
  it("centres an excerpt window on the line that answers", () => {
    const hindi = ["# परिचय", "यह पृष्ठ कुछ और बताता है।", "हिन्दी व्याकरण में संज्ञा के आठ भेद होते हैं।"].join("\n");
    expect(excerptWindows(hindi, "हिन्दी व्याकरण", { before: 0, after: 1 })[0]).toMatchObject({ anchor: 2, score: 2, heading: "परिचय" });
    const japanese = ["# 予報", "今日は一日中雨が降るでしょう。", "東京の天気は明日晴れるでしょう。"].join("\n");
    expect(excerptWindows(japanese, "東京の天気", { before: 0, after: 1 })[0]).toMatchObject({ anchor: 2, score: 4 });
  });

  // Cut down from nodejs.org/api/globals.html. The answer sits under a heading
  // holding the question's rarest terms; "Node.js" is on every line of the page.
  it("credits a passage with its heading's terms, weighted by how rare they are on the page", () => {
    const text = [
      "# Global objects",
      "The objects listed here are specific to Node.js.",
      "only if the Node.js binary was compiled with including support for the node:crypto module.",
      "only if the Node.js binary was compiled with including support for the node:crypto module.",
      "#### Static method: AbortSignal.abort([reason])",
      "Added in: v15.12.0, v14.17.0",
      "Returns a new already aborted AbortSignal.",
      "#### Static method: AbortSignal.timeout(delay)",
      "Added in: v17.3.0, v16.14.0",
      "delay <number> The number of milliseconds to wait before triggering the AbortSignal.",
      "Returns a new AbortSignal which will be aborted in delay milliseconds.",
      "### clearTimeout(timeoutObject)",
      "Added in: v0.0.1",
      "clearTimeout is described in the timers section.",
      "### setTimeout(callback, delay[, ...args])",
      "Added in: v0.0.1",
      "setTimeout is described in the timers section.",
    ].join("\n");
    const snippet = focusedSnippet(text, "When was AbortSignal.timeout added to Node.js?", { maxChars: 1200 });
    expect(snippet).toContain("v17.3.0");
    expect(snippet.startsWith("Static method: AbortSignal.timeout(delay) — ")).toBe(true);
  });

  // Cut down from the Rust book: the rules are a list under "Ownership Rules".
  it("returns the passage that holds the answer, not sentences stitched from across the page", () => {
    const text = [
      "# What Is Ownership?",
      "Ownership is a set of rules that govern how a Rust program manages memory.",
      "Some languages have garbage collection; in other languages, the programmer must free the memory.",
      "Rust uses a third approach: memory is managed through a system of ownership with a set of rules that the compiler checks.",
      "### Ownership Rules",
      "First, let’s take a look at the ownership rules.",
      "Each value in Rust has an owner.",
      "There can only be one owner at a time.",
      "When the owner goes out of scope, the value will be dropped.",
      "### Variable Scope",
      "Now that we’re past basic Rust syntax, we won’t include all the fn main() code in examples.",
    ].join("\n");
    const snippet = focusedSnippet(text, "What are the ownership rules in Rust?", { maxChars: 1200 });
    expect(snippet).toContain("Each value in Rust has an owner.");
    expect(snippet.startsWith("Ownership Rules — ")).toBe(true);
  });

  // Cut down from fr.wikipedia.org/wiki/Victor_Hugo: the subject is in every
  // sentence; only the rare term ("né") tells the answer from the rest.
  it("lets a term rare on the page outweigh the subject every sentence names", () => {
    const text = [
      "# Victor Hugo",
      "Victor Hugo, né le 7 ventôse an X (26 février 1802) à Besançon et mort le 22 mai 1885 à Paris, est un poète, dramaturge et romancier français.",
      "## Jersey",
      "Pendant les années d'exil, Victor Hugo réalise des dessins presque fantastiques.",
      "Victor Hugo rassemble ses discours dans Actes et paroles, publié en trois volumes, pour les années 1841 à 1876.",
      "## Guernesey",
      "Victor Hugo s'installe à Hauteville House pour les années suivantes.",
    ].join("\n");
    expect(focusedSnippet(text, "En quelle année est né Victor Hugo ?", { maxChars: 1200 })).toContain("26 février 1802");
  });

  // Cut down from en.wikipedia.org/wiki/Python_(programming_language): an
  // infobox comes out as one cell per line, and its cells hold the question's
  // words as surely as the lead does — but they are not sentences.
  it("prefers prose to the fragments of an infobox holding the same words", () => {
    const text = [
      "# Python (programming language)",
      "General-purpose programming language",
      "Multi-paradigm: object-oriented, procedural, functional",
      "Python Software Foundation",
      "Python is a high-level, general-purpose programming language that emphasizes code readability.[37]",
      "Guido van Rossum began working on Python in the late 1980s as a successor to the ABC programming language.",
    ].join("\n");
    expect(focusedSnippet(text, "Who created the Python programming language?", { maxChars: 1200 })).toContain("Guido van Rossum began working on Python");
  });

  it("never repeats a sentence", () => {
    const line = "Only if the binary was compiled with crypto support, the module loads.";
    const snippet = focusedSnippet([line, line, line].join("\n"), "crypto module support", { maxChars: 1200 });
    expect(snippet.split(line).length - 1).toBe(1);
  });

  it("picks the sentence that answers for a focused snippet", () => {
    const text = [
      "# 天気予報",
      "今日は一日中雨が降るでしょう、傘を持って出かけるのが良いでしょう。",
      "東京の天気は明日には回復して晴れる見込みで、気温も上がるでしょう。",
    ].join("\n");
    // The question is not repeated verbatim anywhere, which is the usual case.
    expect(focusedSnippet(text, "東京の天気予報を知りたい", { maxSentences: 1 })).toBe(
      "天気予報 — 東京の天気は明日には回復して晴れる見込みで、気温も上がるでしょう。",
    );
  });
});

describe("isStopword", () => {
  it("names the scaffolding both scorers must drop", () => {
    // A consumer's own tokeniser calls this so its vocabulary matches
    // buildMatcher's. Two lists that drift make a source rank on a term the
    // excerpt never highlights, which looks like a bug in neither.
    for (const w of ["the", "is", "for", "la", "est", "une"]) expect(isStopword(w), w).toBe(true);
    for (const w of ["retry", "maxRetries", "télémétrie", "5000"]) expect(isStopword(w), w).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isStopword("THE")).toBe(true);
  });
});

describe("extraStopwords", () => {
  it("lets a consumer drop words the shared list keeps", () => {
    // A tool reading source repositories sees "test" and "request" in almost
    // every file — keeping them as keywords scores every document alike. A
    // market-research tool would say the opposite, so the engine cannot decide.
    expect(isStopword("test")).toBe(false);
    configure({ name: "docs-tool", envPrefix: "DOCS", cli: "docs", extraStopwords: ["request", "test"] });
    expect(isStopword("test")).toBe(true);
    expect(isStopword("TEST")).toBe(true);
    expect(isStopword("maxRetries")).toBe(false);
  });

  it("applies to keyword extraction and the matcher, not just the predicate", () => {
    // The two must agree: a term the tokeniser drops but the matcher keeps means
    // a document ranks on a word its excerpt never highlights.
    configure({ name: "docs-tool", envPrefix: "DOCS", cli: "docs", extraStopwords: ["test"] });
    expect(keywords("how does the test harness retry?")).not.toContain("test");
    expect(buildMatcher("test harness").matchLine("a test file").size).toBe(0);
  });

  it("follows a new list, and one extended in place", () => {
    const extras = ["Alpha"];
    configure({ name: "docs-tool", envPrefix: "DOCS", cli: "docs", extraStopwords: extras });
    expect(isStopword("alpha")).toBe(true);
    extras.push("BETA");
    expect(isStopword("beta")).toBe(true);
    configure({ name: "docs-tool", envPrefix: "DOCS", cli: "docs", extraStopwords: ["gamma"] });
    expect(isStopword("alpha")).toBe(false);
    expect(isStopword("gamma")).toBe(true);
  });

  it("costs a lookup per term, not a scan of the extras", () => {
    // The tokeniser asks for every word it reads; lowercasing each extra per
    // word doubled bm25Tokenize's cost with forty extras.
    // Sized so a scan (20 000 extras for each of 100 000 words, ~10 s) is far
    // over the budget while a lookup is milliseconds.
    configure({ name: "docs-tool", envPrefix: "DOCS", cli: "docs", extraStopwords: Array.from({ length: 20_000 }, (_, i) => `Extra${i}`) });
    const started = performance.now();
    for (let i = 0; i < 100_000; i++) isStopword("throttle");
    expect(performance.now() - started).toBeLessThan(CPU_BUDGET_MS);
  });

  it("is absent by default, so the shared list stands alone", () => {
    resetBrand();
    expect(isStopword("test")).toBe(false);
    expect(keywords("the test harness")).toContain("test");
  });
});

describe("matcherFromTokens", () => {
  it("still matches when keyword extraction would leave nothing", () => {
    // "what is it for" is all stopwords: buildMatcher yields an empty matcher,
    // which highlights nothing. The raw tokens are a worse query than a good
    // one and a far better one than none.
    expect(buildMatcher("what is it for").matchLine("what is it for").size).toBe(0);
    expect(matcherFromTokens("what is it for".split(/\s+/)).matchLine("what is it for").size).toBeGreaterThan(0);
  });

  it("keeps the accent folding, so attribution agrees with buildMatcher", () => {
    expect(matcherFromTokens(["télémétrie"]).matchLine("the telemetrie pipeline").size).toBe(1);
  });

  it("ignores empty tokens", () => {
    expect(matcherFromTokens(["", "retry", ""]).matchLine("a retry loop").size).toBe(1);
  });
});

describe("KeywordMatcher.patterns / canonicalOf", () => {
  it("exposes pattern sources an external scanner can use", () => {
    // The difference between a matcher that only works in memory and one that
    // can drive ripgrep over a whole repository.
    const m = buildMatcher("connectTimeout");
    expect(m.patterns.length).toBeGreaterThan(0);
    for (const p of m.patterns) {
      expect(() => new RegExp(p.source, "i")).not.toThrow();
      expect(m.canonicals).toContain(p.canonical);
    }
  });

  it("maps a matched span back to its keyword", () => {
    const m = buildMatcher("télémétrie");
    expect(m.canonicalOf("telemetrie")).toBe(m.canonicals[0]);
    expect(m.canonicalOf("télémétrie")).toBe(m.canonicals[0]);
    expect(m.canonicalOf("unrelated")).toBeUndefined();
  });
});

describe("text cut to a length", () => {
  it("never ends or opens on half a character", () => {
    const whole = (s: string) => expect(Buffer.from(s, "utf8").toString("utf8")).toBe(s);
    for (const pad of ["", "x"]) {
      const text = `answer ${pad}${"😀".repeat(9000)}`;
      whole(excerptWindows(text, "answer", { maxChars: 100 })[0]!.snippet);
      whole(focusedSnippet(text, "answer", { maxChars: 100 }));
      whole(capExtract(text, "standard"));
      whole(excerptWindows(`${pad}${"😀".repeat(9000)} answer`, "answer", { maxChars: 101 })[0]!.snippet);
    }
  });
});
