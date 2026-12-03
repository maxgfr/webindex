// The Firecrawl versions this engine was validated against — the one place
// they are written down.
//
// Two products, two version lines that move independently:
//   - the self-hosted Firecrawl (Docker): the image the embedded compose file
//     runs (COMPOSE_YAML in stack.ts), pinned by tag AND digest, plus the
//     digests of the two sidecars it ships with, which upstream only tags
//     `latest`;
//   - Firecrawl Local: the `firecrawl-local` crate (one Rust binary), which the
//     engine keeps installed at this version on a machine that has it (see
//     "Keeping Firecrawl Local current" in stack.ts).
//
// Rewritten by scripts/firecrawl-update.mjs, run daily in CI: it resolves the
// latest releases, writes them here, and the update is merged only once the
// gate and a smoke against the real thing pass. Keep it trivially machine-
// editable: one `export const` per value, each a plain string literal on one
// line.

/** The self-hosted Firecrawl image tag (`ghcr.io/firecrawl/firecrawl`). */
export const FIRECRAWL_IMAGE_TAG = "2.10.5";
/** The digest that tag resolved to when it was validated. */
export const FIRECRAWL_IMAGE_DIGEST = "sha256:8ce1af201332e1de046d70d5d516fbfe7f0f6229820d271d880873eeca531ea6";
/** `ghcr.io/firecrawl/playwright-service:latest`, as validated. */
export const FIRECRAWL_PLAYWRIGHT_DIGEST = "sha256:8c50add7293201e575110e6c7489fa383a9dfc46f168936526a458e06ffc5c28";
/** `ghcr.io/firecrawl/nuq-postgres:latest`, as validated. */
export const FIRECRAWL_POSTGRES_DIGEST = "sha256:aed86f62858f29bd971abddcdeb301c12888098d2cf5d33c1ba42b053bc460f6";
/** The `firecrawl-local` crate version validated against this engine. */
export const FIRECRAWL_LOCAL_VERSION = "0.1.1";
