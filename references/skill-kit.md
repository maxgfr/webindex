# For skill authors: `webindex skill`

Checks for a repository built on this engine. They read the repository from outside and never ship in it. Use
the `@maxgfr/webindex` dev dependency through `pnpm exec`. **Never `npx webindex`**: on npm that name belongs to
another project.

## `skill.json`

```json
{
  "name": "ultrasearch",
  "engines": {
    "webindex": { "repo": "maxgfr/webindex", "minRef": "v1.15.0", "meta": "webindex.meta.json" }
  },
  "usageFloor": 148,
  "forks": {},
  "allowedForeignFlags": ["profile", "wait"]
}
```

An invalid value is refused, never replaced by a default.

## Commands

| Command | What it does |
| --- | --- |
| `vendor --ref <tag>` | Fetches the engine by the commit of the tag and pins its sha256 |
| `vendor --check` | Offline: fails if the bytes changed (**tampered**) or the pin is older than `minRef` (**stale**) |
| `check` | Fails if a module under `src/` declares a name that the engine exports, exported or not. Re-exporting is fine |
| `bundle` | Proves that the skill installs whole from `skills/<name>/`, and that docs and CLI agree |
| `copy` | Puts the built engine in the package |
| `doctor` | Pins, lag, forks |
| `init <name>` | A new repository |
| `repin` | Moves every pin to the newest stable release. Needs `gh` |
| `finish` | Runs and waits for the workflows in `repin.workflows`. Needs `gh` |
| `recall [--ref <base>]` | Checks that regenerated files kept every identity |

- Raise `minRef` in the commit that replaces a local copy with an engine export. Otherwise the old engine is
  inlined and every test still passes.
- `forks` may only shrink. An entry that matches nothing fails.
- Each workflow named in `repin.workflows` (default `ci.yml` and `release.yml`) needs `workflow_dispatch`: a push
  made with `GITHUB_TOKEN` starts no other workflow.
