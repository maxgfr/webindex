# `rank`: a pool becomes a reading order

Input: a JSON array of `{url, title, text}` from `--docs` or stdin. Without `--dense` there is no model and no
network, and the same input gives the same order on every machine.

1. **BM25F** scores the words, with title above headings above body. `RateLimiter` also matches "rate
   limiter". Chinese and Japanese are read as pairs of characters.
2. **Near-duplicates** are collapsed. `duplicates` names each dropped copy: a mirror is another citation, and
   shows you if a collapse was wrong.
3. **MMR** puts pages that say different things near the top. It only changes the order, never drops one.

## Read the scores

- `0.7` means 70% of the best document in this pool. It is not a probability, not comparable between runs, and
  says nothing about truth, authority or date.
- If a document has its own `score` (from a search engine), or with `--dense`, the number only shows an
  order.
- When no document contains a word of the question, a note says so: the order then means nothing.
- `--dense` finds pages that never use your words. It needs `webindex semantic up`; without it the ranking is
  the plain one, with a note. See [semantic.md](./semantic.md).

## In the library

| Export | Use |
| --- | --- |
| `rrf`, `fuse` | Merge lists whose scores cannot be compared; `fuse` also merges the documents, and `meta.foundBy` counts the lists |
| `diversify(items, tokensOf, λ, { window })` | MMR alone. Quadratic, so give a window on large pools |
| `applyRelevanceFloor` | Drops off-topic candidates, but never below `floor` |
| `termCoverage`, `underCovered` | The words of the question that the top sources hardly cover: the list for a second search |
| `looksLikeWall`, `isWordedWall`, `challengeUrl` | Tell a consent or bot wall from a thin page |

They keep the caller's own fields, and break ties by URL, code unit by code unit.
