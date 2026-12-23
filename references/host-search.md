# Your own search, then webindex

If you have web search, use it to find sources, then send the useful URLs to `webindex_fetch`. Use
`webindex_search` when you have none, or to fill what it missed. Do not search twice for the sake of it.

1. Keep the URL, title and origin of each hit; merge duplicates by URL.
2. Fetch before you rank: ranking snippets ranks the search engine's words. A snippet may come from another
   section, version or product.
3. Rank with the fetched text, then read the passage:

   ```json
   {"name": "webindex_rank", "arguments": {
     "question": "Node.js AbortSignal.timeout added version",
     "documents": [{"url": "https://nodejs.org/api/globals.html", "title": "Node.js globals", "text": "<fetched text>"}],
     "limit": 3 }}
   ```

4. The result has URLs, scores and matched terms only, so keep the texts and origins yourself.
5. Cite the source's own URL. If a page stays unreadable, say so.

`webindex_fetch` ends with the final URL, the canonical URL, the title and notes. Ask for
`"format": "markdown"` when the answer is in code or a table.

## Connect it

```bash
claude mcp add webindex -- webindex mcp
codex mcp add webindex -- webindex mcp
opencode mcp add webindex -- webindex mcp
```

From a clone: `node /absolute/path/webindex/scripts/webindex.mjs mcp`. A hosted service cannot reach a local
stdio server. It needs `webindex mcp --transport http --bind <addr> --allow-remote` with
`WEBINDEX_MCP_TOKEN` set.
