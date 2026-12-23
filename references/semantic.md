# Local embeddings

Local, without a key: no text leaves the machine.

```bash
webindex semantic up                       # Qdrant and Ollama in Docker, and one model download
webindex doctor
webindex embed --docs passages.json --json # a JSON array of texts, vectors in the same order
webindex hybrid --query "<q>" --docs docs.json
webindex rank --query "<q>" --docs docs.json --dense
```

`semantic up` starts containers and downloads a model, so tell the user first; `semantic down` stops them.
`WEBINDEX_OLLAMA=off` and `WEBINDEX_QDRANT=off` disable each part.

`hybrid` fuses words (BM25F) and meaning (vectors) by rank. Words miss a page that uses others; vectors miss an
exact identifier or version. `rank --dense` also collapses duplicates and diversifies. Without an embedding
server, both give the plain word ranking and a note.

## In the library

- `embed(texts)` returns one vector per text, in order, or none at all with a `note`. A failed batch voids the
  whole call, so that no vector ends up on the wrong text.
- `hybridSearch(question, docs)` gives `lexicalRank` and `denseRank` per hit.
- `ensureCollection`, `upsert`, `searchVectors` and `deleteCollection` talk to Qdrant, for a corpus too large
  to embed at each query. Take the size from a real vector. A collection made with another model is refused.
- `nomic-embed-text` (the default) needs `search_query: ` before a question and `search_document: ` before a
  passage. `hybridSearch` adds them; `embed` does not. Use the same pair for indexing and for queries:
  `embedPrefixes(model)`.
