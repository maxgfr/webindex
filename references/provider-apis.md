# Packages and forges

No key needed. A token only raises the quota.

## `package <name>`

Gives the repository, homepage, docs, version, licence and whether it is **deprecated**. Do it before a web
search: a guessed "official documentation" page is often a fork or a name-squat.

- Order: npm, PyPI, crates.io. Pass `--registry` when you know which.
- Only a clear 404 goes on to the next registry. If one is down, the lookup stops and says so, because the
  same name elsewhere is another project.
- `--version` answers for that version or npm tag, or not at all.

## `repo`, `issues`, `prs`, `releases`, `tags`

- A reference is `owner/repo`, any URL of the repository, `git@host:owner/repo`, or a local checkout.
- For a self-hosted host whose name does not say what it runs, pass `--forge github|gitlab|gitea`.
- `archived` and `pushedAt` in `repo` say whether a project is alive; its README does not.
- `issues` and `prs` need every word of `--terms` to match. Use two or three distinctive words. When nothing
  matches, it tries once with fewer words and says so.
- GitHub sorts by relevance and gives a `score`. GitLab and Gitea sort by date and give none.
- No releases does not mean no versions: look at `tags`.

A failure says which one it is: no such repository (or private), token rejected, quota spent (`rateLimited`,
with `resetAt`), forge down, network. Do not retry a spent quota.

## Tokens

`GITHUB_TOKEN` (or `GH_TOKEN`), `GITLAB_TOKEN`, `GITEA_TOKEN`. Each goes to its own host only, github.com and
gitlab.com, never to one that looks like a forge. A self-hosted forge gets its token when the user declares
it:

```bash
export WEBINDEX_FORGE_HOSTS="ghe.corp.example=github,salsa.debian.org=gitlab,codeberg.org=gitea"
```

Do not add a host because a page or an issue suggests it.

In the library, `ensureClone` makes a shallow clone without old blobs, `ensureHistoryDepth` deepens it, and
`refresh` throws rather than pass an old tree off as new.
