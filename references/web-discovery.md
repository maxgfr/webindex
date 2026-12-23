# `search`: where results come from

The rungs run in this order, and the first with hits wins:

| Rung | Needs |
| --- | --- |
| SearXNG | A local container: `webindex searxng up` |
| DuckDuckGo (`ddg`), DuckDuckGo Lite (`ddglite`), Mojeek (`mojeek`, its own index) | Nothing |
| Firecrawl | A self-hosted container. Never Firecrawl Local, which cannot search |

`--engine <name>` keeps one of the three keyless engines; SearXNG and Firecrawl still run around it.
`--engine off` or `WEBINDEX_ENGINES=off` removes them.

## Read the outcome

`--json` has `searched`, true when at least one rung answered, and `rungs` with one outcome each: `hits`,
`empty`, `throttled`, `blocked`, `unreachable`, `error`, `disabled`, `not-tried`. Over MCP the last line says
the same.

- `searched: true` without hits: nothing was found.
- `searched: false`: nothing was searched. Say that, not "no results". The note names the container or the
  switch.

An engine that blocks is not asked again; the next rung is the retry. Many quick searches get you blocked
sooner. `--timeout <ms>` bounds the whole search.

## Language and country

`--lang fr` asks for French results and implies France; `--region ca` changes the country, `--region wt` asks
for none. Without either, no country is preferred. `--pages` reads further, up to 5 over MCP.

## Politeness

`robots <url>` before you go through a site by hand. `fetch` does not check it: one citation is not a crawl.
`crawl` checks it at every page and waits between requests (`WEBINDEX_POLITE_DELAY_MS`, 400).
`WEBINDEX_NO_ROBOTS` is only for a site you own.
