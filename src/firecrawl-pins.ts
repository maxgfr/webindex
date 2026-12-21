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
export const FIRECRAWL_IMAGE_TAG = "2.11.984";
/** The digest that tag resolved to when it was validated. */
export const FIRECRAWL_IMAGE_DIGEST = "sha256:5623387f26458d55a15963feb3f40198f617cdfc0353918ab5060fe4dc9b432e";
/** `ghcr.io/firecrawl/playwright-service:latest`, as validated. */
export const FIRECRAWL_PLAYWRIGHT_DIGEST = "sha256:937fd57c1f093a2117d40ce0493bee4c9743ecc37f79564653b67425750903d6";
/** `ghcr.io/firecrawl/nuq-postgres:latest`, as validated. */
export const FIRECRAWL_POSTGRES_DIGEST = "sha256:c2e33ff3b8d462800132cb4d9d00ea0069fb046784a85b471293931386b35fc5";
/** The `firecrawl-local` crate version validated against this engine. */
export const FIRECRAWL_LOCAL_VERSION = "0.1.1";
