# Repository verification — 2026-09-07

## Live check — 2026-10-12

`pnpm live` (`scripts/live-check.mjs`) runs every CLI command, every MCP tool
and every ladder rung against the real web: real sites, real PDFs and office
files, real videos, Chrome and Brave, the Docker stack and whisper. It is not
part of CI — the network decides its outcome — and it writes `report.md` and
`report.json` to `.ultraeval/live/<date>/`, exiting non-zero when a case fails.

```sh
pnpm build                                          # the cases run scripts/webindex.mjs
node scripts/live-check.mjs                         # everything but Docker and the browser
node scripts/webindex.mjs stack up                  # then:
node scripts/live-check.mjs --with-docker --with-browser
node scripts/live-check.mjs --area fetch,feed --id wiki --jobs 2   # a subset
```

Each case runs the built CLI in a subprocess with its own cache, video and
browser directories in a temporary directory, removed afterwards (`--keep`
keeps it). SearXNG, Firecrawl and Ollama are off unless a Docker case turns
its backend on, so the default run measures the built-in path. Cases that hit
the keyless search engines run one at a time, four seconds apart: a burst from
one address is answered with an anti-bot page, which webindex reports as
"blocked, not empty" — correct, but not a measurement. `LIVE_OLLAMA` points the
Docker cases at the stack's Ollama elsewhere when another program holds
`:11434`.

### What the first campaign found

The first run (131 cases, no Docker, no browser) and the Docker and browser
runs that followed found these in webindex itself; each fix carries a
regression test cut down from the real page, and none of those tests touches
the network:

| Found live | Fix | Regression test |
|---|---|---|
| Every Wikipedia read (en, fr, de; text and Markdown) opened with "163 languages" and the 163 links | A block whose links are mostly `hreflang` is a language selector and is dropped, label and edit link included, never past a heading or a paragraph | `tests/extract.test.ts` (`fixtures/html/wiki-langs.html`) |
| Hacker News read "Hacker Newsnew": `</a></b><a>` | A closing inline tag right after `</a>` keeps the two links apart | `tests/extract.test.ts`, `tests/markdown.test.ts` |
| A GitHub `blob` page read "Copy path / Blame / More file actions…" before the file | The file is read from `raw.githubusercontent.com` and cited by the blob URL | `tests/fetch-http.test.ts` |
| An RFC served as `text/plain` opened with four blank lines | Blank lines before the first and after the last line of text are dropped | `tests/retrieval-integrity.test.ts` |
| `package npm:vitest` found nothing | `npm:` / `pypi:` / `crates:` name the registry | `tests/cli.test.ts` |
| `extract -` and `rank` failed with EAGAIN when the parent process wrote stdin a moment late — how an agent's harness spawns the CLI | stdin is read until end of file, waiting out EAGAIN | `tests/mcp-cli-process.test.ts` |
| A `.docx` Firecrawl returned as its ZIP bytes was refused as an "undecodable PDF stream" | The office ladder says the converter returned the file's bytes | `tests/doc-ladder.test.ts` |
| `fetch --markdown`, `sitemap --limit`, `mcp --port` on stdio, `search -x`, `--effort toString` all ran and ignored what they were given | Flags belong to their command; short flags, and `--port`/`--bind` without `--transport http`, are usage errors | `tests/cli-kit.test.ts`, `tests/cli.test.ts` |
| `{"id":null,"method":"ping"}` over MCP went unanswered (HTTP: 202) | `-32600`, as MCP forbids a null id | `tests/mcp-server.test.ts`, `tests/mcp-http.test.ts` |
| With the stack's ports on loopback, a desktop Ollama on `127.0.0.1:11434` made `stack up` fail with docker's words alone | A failed `up` names the ports it publishes and the variable that uses what already holds one | `tests/stack.test.ts` |

The same pass fixed what a code audit found and the tests reproduced: a
self-closing `<svg/>` swallowing the text after it, a `<title>` read as body
text when `</head>` is omitted, xlsx cells without an `r` attribute and empty
shared-string cells, quadratic regexes on hostile input (`url`, `registry`,
`video/vtt`, `cite`), timeouts past 2³¹−1 ms firing at once (`exec`, `repo`,
the OCR and npx rungs), a conditional revalidation sent through Firecrawl,
`hammingDistance` looping on a negative bigint, the Docker stack published on
every interface, unbounded concurrent tool calls over MCP HTTP and an uncapped
`webindex_crawl.max`, shared (not per-user) screenshot, video and clone
directories, a non-atomic takeover of a stale browser lock, ffmpeg 4 rejecting
`-fps_mode`, prefixed Atom feeds, `skill.json` `files` escaping the vendor
directory, and a failed `ensureHistoryDepth` memoised. And four
optimisations, behaviour unchanged: the CDP WebSocket joins a frame's chunks
once (a 4 MB frame copied 8 MB instead of 543 MB), a retried 429/503 body is
cancelled unread and `httpJson` takes a cancel signal (so an MCP cancel stops
Ollama, Qdrant and Wayback requests), a page's title, canonical and
description are read off one cleaned copy (`pageMetadata` on the 2.2 MB bench
page: 139 → 384 ops/s), and a cache read reads every candidate's metadata but
only the served body.

### Final campaign

On the rebuilt bundle, `--with-docker --with-browser` ran 222 cases: 214
passed, every browser case among them on both Chrome and Brave (open, an
interactive snapshot, type, fill, click with `--confirm`, select, upload,
scroll, wait, a full-page screenshot, tabs, network capture, `text
--markdown`, eval, back and reload, a stale ref, `fetch --browser` on a
JavaScript-only page, profile import, and no browser process left behind).
Of the eight failures, three were the harness's own (a site that answers a
script with 403, a JSON key, UTF-8 split across pipe chunks) and pass rerun.
The other five are the keyless engines refusing this address after a day of
queries — DuckDuckGo, DuckDuckGo Lite and Mojeek served anti-bot pages, and
SearXNG's own upstreams reported CAPTCHAs — which a plain `curl` with a
browser User-Agent reproduced, and which webindex reported as "blocked, not
empty". Search itself was exercised live: the first campaign's keyless
searches (English, French, `--region`) passed, and Firecrawl's search rung
returned hits in the final one.

The Docker cases ran against the stack brought up from the rebuilt bundle,
SearXNG, Qdrant and Firecrawl bound to `127.0.0.1` only; a desktop Ollama
held `127.0.0.1:11434`, so the stack's Ollama image ran as an audit
container on `:11435` over the stack's own volume (`LIVE_OLLAMA`). Afterwards
the stack was taken down with its volumes (the pulled embedding model
included) and the audit container removed; the images stay in Docker's cache.

### Is it useful? — 15 real questions, 1.33.1

Each question came with its authoritative page and a phrase that answers it
(Node's globals, MDN 304, the Python and Alan Turing articles, RFC 6585, the
PostgreSQL connection settings, Python's `json`, the Transformer paper's PDF,
React's `useEffect`, SQLite WAL, the Rust book on ownership, Victor Hugo in
French, Kubernetes pods, Effective Go, a GitHub README). Compared with what an
agent gets with no reader at all — the page's bytes with the tags stripped:

| Measure | webindex | Bytes, tags stripped |
|---|---|---|
| Page text holds the answer | 15/15 | 13/15 (no PDF reader; Python's docs write `indent</span><span class="o">=` and stripped tags leave "indent = None") |
| Characters returned, all 15 pages | 748 k | 953 k |
| A ~380-character focused snippet holds the answer | 12/15 → **14/15** after #40 | — |
| `rank` puts the right page first among the 15 | 14/15, top 3: 15/15 (MRR 0.967) | — |
| Median fetch / cached read | 229 ms / 1 ms | 58 ms |

So an agent that reads `focusedSnippet` instead of the page reads under 1% of
it and still has the answer 14 times out of 15. #40 got there by scoring
passages of one section rather than stitching single sentences from across the
page, weighting each term by how rare it is on that page, crediting a
section's heading, preferring prose to infobox cells, and no longer cutting
paragraphs that are hard-wrapped in their HTML (text mode now joins a newline
inside a paragraph, as a browser and the Markdown mode always did). The
remaining miss is lexical: in "En quelle année est né Victor Hugo ?", accent
folding makes "né" the word "ne", which is on every line of a French page. The
ranking miss puts Python's article, which mentions tools, formatting, source
code and Go throughout, just above Effective Go, whose answer is the word
`gofmt` the question never uses.

The snippet costs 12 ms on a 190 000-character page (3.5 ms before): more
work per sentence, still small next to the fetch it saves the agent reading.

### Limits seen, not fixed

- The native PDF rung has no font tables, as `src/pdf/native.ts` says: on a
  TeX paper (arXiv 1706.03762) it refuses the text, whose ligatures are
  control codes, and on a simple PDF it can read the `fi` ligature as `Þ`.
  The default ladder reads both papers through pdf-inspector or pdftotext.
- yt-dlp 2026.08.19's TED extractor fails on talk pages; webindex reports
  its error. The video rungs were exercised on YouTube (manual subtitles,
  auto-captions, whisper), Vimeo and a playlist.
- Self-hosted Firecrawl returns an `application/octet-stream` `.docx` as its
  ZIP bytes; the office ladder refuses that rung and says why.
- Chrome computes doubled accessible names for the controls inside
  `<input type="time">` ("Heures Heures"); snapshots show Chrome's name as is.
- The keyless engines block an address after a burst of queries; a run that
  searches too often measures that, not webindex.

The corrected workspace passes the automated matrix and the live retrieval,
Docker and ChatGPT-search-to-MCP scenarios below. These checks support using
webindex as discovery, extraction and ranking primitives. They do not establish
complete web coverage or guarantee that every third-party page is readable.

## Corrections

| Area | Corrected behavior | Regression coverage |
|---|---|---|
| MCP recovery | An unreadable local file returns a tool error; the process still answers the next request | `tests/mcp-cli-process.test.ts` builds a temporary CLI and sends extract followed by ping |
| MCP boundaries | Reject opaque/empty HTTP origins, normalize validated numeric strings, report malformed rank fields as invalid parameters, and cancel only active requests with the same typed ID | `tests/mcp-http.test.ts`, `tests/mcp-protocol.test.ts`, `tests/mcp-server.test.ts`, `tests/cli.test.ts` |
| CLI outcomes | Failed search, fetch, extract and unrankable queries keep a nonzero exit code in JSON mode | `tests/cli.test.ts` |
| Document integrity | MIME-identified PDF/office downloads get the document budget, explicit caps win, oversized documents fail, and CSV respects its encoding | `tests/retrieval-integrity.test.ts` |
| Text fidelity | Preserve literal markup in plain text/Markdown; read descriptions and hrefs with opposite quotes and entities correctly | `tests/retrieval-integrity.test.ts`, `tests/cli.test.ts`, `tests/crawl-redirect.test.ts` |
| Change detection | Track bytes before decoding, hash complete empty bodies, and never report a truncated prefix as unchanged | `tests/changed.test.ts`, `tests/retrieval-integrity.test.ts` |
| Cache | Reuse MIME-detected document entries, including legacy extractor namespaces and offline reads | `tests/cache.test.ts` |
| Crawl | Authorize every page/sitemap redirect, enforce the origin boundary on robots.txt redirects, strip cross-origin credentials, and resolve links against the final URL | Real HTTP fixtures in `tests/crawl-redirect.test.ts`; transport tests in `tests/retrieval-integrity.test.ts` |
| Timeouts | Exclude authorization/politeness waits while keeping a cumulative network budget across redirects | Fake-timer tests in `tests/retrieval-integrity.test.ts`, including blocked fetch/body and cumulative redirect time |
| Test reliability | Verify subprocess overlap with a shared readiness barrier, replacing a load-sensitive wall-clock assertion | `tests/exec-repo.test.ts` |

README, skill and MCP descriptions now explain native host search followed by
webindex extraction/ranking, the actual PDF ladder order, and the explicit
library-only Wayback rescue. Distributed bundles were regenerated.

## Automated matrix

| Check | Result |
|---|---|
| Node 22.23.2, complete Vitest suite | 1,115 passed, 48 files |
| Node 24.20.0, complete suite with coverage | 1,115 passed, 48 files |
| Coverage: statements / branches / functions / lines | 91.91% / 82.11% / 95.36% / 94.16%; all configured thresholds passed |
| Biome and TypeScript | Passed |
| Component benchmarks | Completed: charset decoding, HTML extraction, hashing and 300-document ranking; results are local measurements, not production latency guarantees |
| Bundle/docs consistency | 122 checks passed |
| Vendorability | Only Node built-in imports; declaration file self-contained |
| Standalone consumer | Library under an unknown brand and CLI MCP passed, without package installation |
| Node 18.20.8 in Docker, Linux amd64 on arm64 host | Standalone library/CLI/MCP smoke passed |
| Reproducibility | Fresh temporary build matches all three distributed files byte for byte |

Reproduce the main gates with:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run lint
pnpm run typecheck
pnpm dlx --allow-build=node node@22 node_modules/vitest/vitest.mjs run
pnpm dlx --allow-build=node node@24 node_modules/vitest/vitest.mjs run --coverage
pnpm run build
pnpm run verify:vendorable
pnpm run verify:bundle
pnpm run verify:standalone
pnpm run bench
docker run --rm --platform linux/amd64 -v "$PWD:/workspace:ro" -w /workspace node:18.20.8-bookworm node scripts/consumer-smoke.mjs
```

`check:build` also compares bundles to Git HEAD. During this uncommitted repair,
that final comparison naturally reports the changed bundles; reproducibility
was instead checked against a separate fresh build, without staging files or
weakening the CI gate.

## Real Docker and extraction trials

An isolated Compose project started eight healthy containers using the repo's
embedded stack, private volumes and random loopback ports. Actual operations:

- SearXNG returned search results including official documentation; two upstreams reported CAPTCHA.
- Firecrawl extracted a static page and rendered `https://quotes.toscrape.com/js/`: 1,574 readable characters versus 24 with native extraction alone.
- Firecrawl refused a private local fixture under its existing network policy; the public JavaScript fixture succeeded.
- Ollama produced two finite 768-dimensional vectors with `nomic-embed-text`; self cosine was 1. Hybrid ranking placed an HTTP 429 document before an unrelated recipe in both lanes.
- Qdrant collection creation, upsert, search, update and deletion passed; deletion was followed by a 404 check.
- Explicitly disabled and unreachable services returned useful notes; hybrid ranking retained its lexical fallback.

Audit containers, volumes, downloaded audit model, network and temporary stack
configuration were removed. Existing PostgreSQL containers were left running.
The integration trial preceded the final crawl timeout/robots corrections;
stack and semantic code did not change afterward. Final Node 18 smoke used the
final rebuilt bundle.

Real local helpers also extracted a text PDF through native, pdftotext,
pdf-inspector and anydoc, a DOCX through anydoc, and an image-only PDF through
OCR. This verifies representative fixtures, not every advertised office format
or arbitrary scanned document. Firecrawl's PDF-specific path was not exercised
live.

## Crawl: the built-in walk and Firecrawl Local — 2026-12-03

`bench/crawl.bench.ts` walks a 100-page site served from the same process
(linked pages, a sitemap, a robots.txt), with `WEBINDEX_POLITE_DELAY_MS=0` and
Firecrawl off — the setup of Firecrawl Local's own "100 pages in 550 ms". The
built-in walk took **11.9 ms mean** (10.5–14.3 ms over 5 runs) on an Apple
Silicon laptop. On localhost the walk was never the slow part; on a real site
the 400 ms politeness floor is, and the hand-off keeps it (Local, given a
delay, fetches one page at a time).

The hand-off itself was exercised end to end against a stand-in
`firecrawl-local` (a Node script serving `/health` and the v2 crawl job routes):
`firecrawl up|status|down` started it detached with `FIRECRAWL_CLOUD=off`, kept
and honoured its pid file, and freed `:3002`; `doctor` reported
`firecrawl-local … (cloud off, started by webindex firecrawl up)`; `crawlSite`
returned `extractor: firecrawl-local` pages with depths rebuilt from their
links and a robots-refused page in `disallowed`; `searchViaFirecrawl` sent no
`/v2/search`. The real binary was not installed, so
`node scripts/live-check.mjs --crawl-bench` (built-in walk vs hand-off, side by
side) has not been run against it yet.

## Firecrawl Local, the real binary: hand-off only at zero delay, start on first use — 2026-12-03

With `firecrawl-local` 0.1.1 installed (`cargo install firecrawl-local`), on an
Apple Silicon laptop: `firecrawl-local serve` answered `/health` about 0.13 s
after it was spawned and sat at about 28 MB resident.

`webindex crawl https://docs.python.org/3/tutorial/ --max 20 --prefix /3/tutorial/`
at the default 400 ms per-host delay: handed to Local, **9.3 s**; the built-in
walk, **7.4 s**; the same 18 URLs both ways. Given any `delay`, Local fetches
one page at a time and waits that page's latency plus the delay before the
next; the built-in walk spaces DEPARTURES 400 ms apart but keeps
`WEBINDEX_CRAWL_CONCURRENCY` (4) responses in flight. So the hand-off was
slower on a real site, and `crawlSite` now hands a walk over only when its
per-host delay comes out at 0 (`WEBINDEX_POLITE_DELAY_MS=0` on a site you own,
or a robots.txt `Crawl-delay: 0`) — where Local runs `maxConcurrency`
requests in parallel, which is where its speed is. At any other delay the
built-in walk runs. `crawl --firecrawl off` is now accepted (it was refused,
while `firecrawl up` already told the user it opted out).

Firecrawl Local now also starts on first use: on the default base, with the
binary on PATH and nothing answering, the first page that wants Firecrawl (a
scrape, the cache's namespace guess, the zero-delay crawl hand-off — never
search, never `doctor`) starts the server `firecrawl up` starts, cloud off,
waits at most 3 s for `/health`, and records it as started on first use in the
shared pid file.

Live, with the built CLI: after `firecrawl down` (`/health` no longer
answered), `fetch https://docs.python.org/3/tutorial/index.html --json`
returned `extractor: firecrawl` (7006 chars) in 0.28 s wall time, start
included; `/health` then answered `{"engine":"firecrawl-local","version":"0.1.1"}`,
the pid file read `<pid>` + `auto`, the process sat at about 18 MB resident,
`doctor` printed `firecrawl-local 0.1.1 (cloud off, started by webindex on first
use)` with `auto-start on`, and `doctor --json` gave `startedBy: "autostart"`.
The tutorial crawl above, at the default delay, walked natively (18 pages,
7.5 s), and the same crawl with `--firecrawl off` was accepted (18 pages,
7.5 s). A zero-delay crawl of a site served on 127.0.0.1 was handed to Local,
which refused it (`127.0.0.1 is a private address; private targets are off`
— Local's own guard), and the walk fell back to the built-in one with that
note: a localhost site is not something Local will walk by default.

## Firecrawl Local as a rescue rung

2026-12-03, `firecrawl-local` 0.1.1 running on `:3002`, Apple Silicon laptop.
v1.41.0 started Firecrawl Local on first use and then read **every** HTML page
through it first. A live A/B against the built-in reader (Firecrawl off) showed
that was a regression wherever the built-in reader already read the page: the
same words in 1.2–2× the characters — Local's Markdown kept every link target
and the chrome the built-in extractor removes (`[Jump to content](…)`,
`[Skip to content](…)`, `### Navigation`), even under the default
`--format text`, because Firecrawl's Markdown was used as it came — and often
slower. Local won only where the built-in reader failed. v1.41.0, words with
link syntax stripped:

| URL | words Local / native | chars Local / native | ms Local / native |
|---|---|---|---|
| en.wikipedia.org/wiki/Web_crawler | 7620 / 7273 | 75314 / 44259 | 312 / 428 |
| github.com/firecrawl/firecrawl | 2773 / 2722 | 31555 / 18068 | 1012 / 232 |
| www.bbc.com/news | 1357 / 1322 | 15316 / 7770 | 270 / 168 |
| docs.python.org/3/tutorial/classes.html | 5558 / 5512 | 40314 / 34299 | 233 / 222 |
| react.dev/learn (JS-heavy) | — | 15887 / 12554 | 426 / 199 |
| www.lemonde.fr/pixels/ | 436 chars / native refused HTTP 402 | | 2249 / 231 |
| arxiv.org/abs/1706.03762 | | 8053 / 4542 | 177 / 230 |
| developer.mozilla.org/…/Cache-Control | | 31803 / 20407 | 269 / 322 |

So Firecrawl Local is now a **rescue rung**. The built-in reader reads every
page first; Local is asked — and started, on the default base — only when that
read fell short by `readFellShort` (src/junk.ts), the same test the browser
fallback uses: refused (HTTP 0/401/402/403/429/503 — 402 added, lemonde.fr's
answer to a bot), a consent or anti-bot wall, a JavaScript shell, fewer than
200 characters. Its read is kept only when it is not a wall itself and carries
more useful characters (`usefulChars`) than the built-in read. Local comes
before the browser fallback: it is headless, sandboxed and cloud-off, the
browser holds the user's profiles. A self-hosted Docker Firecrawl still reads
every page first; `--firecrawl` naming a Local is rescue-only too (the engine
answering `/health` decides). The cache predicts the built-in reader's
namespace for Local and starts nothing; a rescued read is filed under
Firecrawl's namespace marked `fallbackFrom: "native"`, a thin read Local could
not improve is marked `firecrawlTried`. Firecrawl's Markdown (any engine) is now
flattened to the built-in text shape under `--format text`, and its skip-link
chrome is dropped at the top in both formats — on the eight pages above that
brings Local's text to within 1–2 % of the built-in reader's characters.

`pnpm ab` (scripts/ab-check.mjs) reads each page with the built engine twice,
Firecrawl off and the defaults, and fails when a page the baseline read loses
words (< 97 %) or gains characters (> 105 %). After the change, same machine:

| URL | baseline (Firecrawl off) | default (Local as rescue) | verdict |
|---|---|---|---|
| en.wikipedia.org/wiki/Web_crawler | native · 44258 ch · 6876 w · 376 ms | native · 44258 ch · 6876 w · 209 ms | ok |
| github.com/firecrawl/firecrawl | native · 18068 ch · 2290 w · 797 ms | native · 18068 ch · 2290 w · 51 ms | ok |
| www.bbc.com/news | native · 7731 ch · 1278 w · 211 ms | native · 7720 ch · 1274 w · 39 ms | ok (live front page) |
| docs.python.org/3/tutorial/classes.html | native · 34298 ch · 5214 w · 124 ms | native · 34298 ch · 5214 w · 43 ms | ok |
| react.dev/learn | native · 12554 ch · 1768 w · 138 ms | native · 12554 ch · 1768 w · 35 ms | ok |
| www.lemonde.fr/pixels/ | HTTP 402 · 0 ch · 292 ms | HTTP 402 · 0 ch · 1326 ms | both failed, reported |
| arxiv.org/abs/1706.03762 | native · 4542 ch · 659 w · 198 ms | native · 4542 ch · 659 w · 326 ms | ok |
| developer.mozilla.org/…/Cache-Control | native · 20407 ch · 3018 w · 116 ms | native · 20407 ch · 3018 w · 338 ms | ok |

Every page the built-in reader reads now comes back identical with Local
installed and running (the BBC front page changed between the two reads), and
never reaches Local. lemonde.fr: Local's 436 characters in v1.41.0 were the
site's bot-block page — "A required part of this site couldn't load…", then
"Entrez les caractères affichés dans l'image ci-dessous" over a CAPTCHA — cited
as the page; the junk detector now names it (`anti-bot interstitial`) and the
honest HTTP 402 stands, with the browser fallback free to try next.

Where the built-in reader falls short, Local rescues:

| URL | baseline (Firecrawl off) | default (Local as rescue) | why |
|---|---|---|---|
| quotes.toscrape.com/js/ | native · 24 ch · 4 w | firecrawl · 1435 ch · 236 w · 2072 ms | found almost no text |
| www.reddit.com/r/programming/ | HTTP 200 · 0 ch | firecrawl · 10901 ch · 1331 w · 4998 ms | found almost no text |
| www.npmjs.com/package/vitest | HTTP 403 | firecrawl · 375 ch · 53 w · 2411 ms | got HTTP 403 |
| excalidraw.com/ | native · 12 ch · 1 w | firecrawl · 500 ch · 76 w · 1226 ms | found almost no text |

## Staying current with Firecrawl — 2026-12-03

The Firecrawl versions the engine is validated against now live in
`src/firecrawl-pins.ts` (image tag and digest, the two sidecar digests, the
`firecrawl-local` crate version); `COMPOSE_YAML` interpolates them, and the
rendered compose file was compared byte for byte with the one built before the
change: identical.

`node scripts/firecrawl-update.mjs --check`, run for real: ghcr.io's tag list
paginated (1,000 a page, `Link: …; rel="next"`) to the highest stable tag,
**2.11.892** (pinned: 2.10.5), its index digest read with a `HEAD` on the
manifest (`sha256:ef3c128b37e9…`), new `latest` digests for both sidecars, and
crates.io's `max_stable_version` for `firecrawl-local`, **0.1.1** (unchanged) —
so `changed: true`, `parts: ["docker"]`, title
`fix(firecrawl): update Firecrawl image to 2.11.892`, in under 2 s. The image
moved roughly 900 builds within 2.11 alone, which is why the scheduled run
considers it on Mondays only.

`node scripts/firecrawl-smoke.mjs --local` against the built bundle, with a
Firecrawl Local 0.1.1 the user's webindex had already started on `:3002`: it
found the pinned binary in `~/.cargo/bin`, reused the answering server (and left
it running), read `/health` (`0.1.1`), got
`firecrawl-local 0.1.1 running, 0.1.1 installed, 0.1.1 validated` from
`firecrawlLocalUpdateState`, scraped `https://example.com` (156 chars of
Markdown in 119 ms — Local lifts the "Example Domain" heading into the title
under `onlyMainContent`, so the smoke accepts it there), and handed it a
zero-delay crawl of `https://books.toscrape.com/`: 5 pages, every one
`extractor: firecrawl-local`, in 3.1 s. The Docker smoke and the workflow
itself run only in CI.

The machine-side upkeep (background `cargo install` of the pinned version,
restart of a server webindex started) is covered by `tests/firecrawl-update.test.ts`
with every host effect faked; the one real process it runs is the detached
install script, against a fake `cargo` shell script.

## The first update PR, and self-hosted Firecrawl 2.11 — 2026-12-04

The workflow's first real run (PR #67, image 2.10.5 → 2.11.892) failed its
Docker smoke: the scrape of `https://example.com` came back `status 400`, then
`firecrawl down` refused to run docker, then the script crashed with `EACCES`
removing its temp dir. Three separate causes.

**The 400.** Reproduced on a 2.11.892 stack brought up on another host port;
the body the client used to drop:

```json
{"success":false,"code":"BAD_REQUEST","error":"Unrecognized key in body -- please review the v2 API documentation for request body changes","details":[{"code":"unrecognized_keys","keys":["maxAge"],"path":[],"message":"Unrecognized key: \"maxAge\""}]}
```

2.11 took `maxAge` (the server-side page cache) out of the open-source v2
request schema — it is contributed by the hosted service now — and v2's schemas
are strict. The same body without `maxAge` scraped the page (200), and so did
`/v2/search` and a PDF. Not the compose wiring, and not readiness: 2.11 also
stopped reading `USE_DB_AUTHENTICATION`, `NUM_WORKERS_PER_QUEUE`,
`MAX_CONCURRENT_JOBS`, `BROWSER_POOL_SIZE`, `CRAWL_CONCURRENT_REQUESTS`,
`MAX_CPU` and `MAX_RAM` (none appears in the image's `dist/`), which leaves the
stack keyless and bounded by its container limits. The client now drops a key
it can do without when a 400 names it, sends the scrape again once, and
remembers that for the base; every other refusal is reported with the reason
and keys the server gave (`status 400: Unrecognized key in body … (maxAge)`).

**The refused `down`.** SearXNG's entrypoint runs as root and `chown -R`s its
config mount to uid 977 unless `FORCE_OWNERSHIP=false`; seen from inside the
container, the settings directory went to `977:977`, mode 0700. On Linux that is
the host directory, which the caller can then neither read back nor remove — so
`untrustedStack()` refused every later `up`, `status` and `down`, on any Linux
machine that had run the stack once (Docker Desktop on macOS keeps the host
owner, which is why it never showed there). The mount is now read-only and the
entrypoint told not to chown; SearXNG starts and answers `format=json` with both.

**The smoke itself** now waits up to two minutes for a first page while the
answer is the stack still starting, fails at once on any other refusal with its
reason, always takes the stack down (plain `docker compose down` if the engine
will not, which fails the smoke), removes only the volumes it created, and never
lets the temp dir's removal mask the result. `FIRECRAWL_SMOKE_PORT` (test-only)
publishes the stack on another port, so it runs beside a Firecrawl Local on
`:3002`.

`FIRECRAWL_SMOKE_PORT=13002 node scripts/firecrawl-smoke.mjs --docker`, on this
machine, with the fixed engine: the pinned 2.10.5 (`maxAge` accepted, sent as
before) — "Example Domain", 958 chars in 836 ms, OK; and the PR's 2.11.892 pins
— the first request refused, the second without `maxAge` scraped, 958 chars in
692 ms, OK. Both took the stack down and removed `skills_firecrawl_pg`.

## Does combining host search and webindex help?

The session's actual ChatGPT web-search tool discovered primary sources for
three questions. Separately, webindex's keyless DDG search returned three hits
per question with SearXNG and Firecrawl disabled. The relevant primary source
appeared within those three hits each time; this is a small convenience sample,
not a search-engine benchmark.

Four actual source pages were then fetched through the rebuilt MCP stdio
server: the three primary reference pages and the browser AbortSignal page
that DDG ranked above Node.js documentation. All four succeeded. The complete
extracted documents, with caller-retained URLs and titles, were ranked through
`webindex_rank` for each question:

| Question | Top result from the mixed four-document pool | Evidence inspected |
|---|---|---|
| Can an HTTP 304 response contain a body? | [MDN 304](https://developer.mozilla.org/fr/docs/Web/HTTP/Reference/Status/304) | The response must have no body |
| When was Node.js AbortSignal.timeout added? | [Node.js globals](https://nodejs.org/api/globals.html#static-method-abortsignaltimeoutdelay) | The method section names v17.3.0 and v16.14.0 |
| How does Qdrant handle cosine vectors? | [Qdrant collections](https://qdrant.tech/documentation/manage-data/collections/) | The docs describe normalization during upload |

The Node.js search snippet described a neighboring method and version. Fetching
the source let the agent inspect the correct section. This is the concrete
benefit demonstrated here: discovery followed by reusable full-text extraction
and reading order. It does not prove an accuracy or speed advantage over the
host's own page reader. MCP fetches ranged from roughly 0.3 to 16.7 seconds in
this run; latency varied substantially between trials.

Lower-ranked results included zero-score documents. A returned rank alone does
not make a source relevant or substantiate a claim; inspect matched terms and
the underlying text. The calling agent retains responsibility for citations.

**Claude Code:** an actual bounded attempt connected the webindex MCP server
with native `WebSearch`, `webindex_fetch` and `webindex_rank` as the available
tools. The account session quota stopped execution before any tool call.
Connection succeeded; the complete Claude hybrid workflow remains unverified.
No credential inspection or quota workaround was attempted. Setup and usage
are documented in [the host-search guide](../references/host-search.md).

## Evidence and limits

Local raw logs are under the ignored `.ultraeval/` directory:
`final-node22.log`, `final-node24-coverage.log`, `final-bench.log`,
`live-integrations.md`, `live-extraction/results.json`,
`websearch-comparison.json`, `host-search-flow.json`, and `claude-hybrid.md`.

The initial commit `c51ed7a` was audited separately using an immutable archive.
Fifteen reproduced findings were mapped to repairs and current regression
tests in `.ultraeval/REMEDIATION-STATUS.md`. Its independent judge score concerns
that initial archive, not this corrected workspace. No fresh post-repair
quality score is claimed. This report records measured behavior rather than
certifying that no further defect exists.
