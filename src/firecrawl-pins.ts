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
export const FIRECRAWL_IMAGE_TAG = "2.11.892";
/** The digest that tag resolved to when it was validated. */
export const FIRECRAWL_IMAGE_DIGEST = "sha256:ef3c128b37e933637882335249c28f201c19568eb13bc03a30f5d2673b5e22bd";
/** `ghcr.io/firecrawl/playwright-service:latest`, as validated. */
export const FIRECRAWL_PLAYWRIGHT_DIGEST = "sha256:227ce3d8059173925a5a0697c63a1e947662cca934a609151651f578774edd5d";
/** `ghcr.io/firecrawl/nuq-postgres:latest`, as validated. */
export const FIRECRAWL_POSTGRES_DIGEST = "sha256:ee267d9b736b15939c8306029d138ec98b38896bcdfb62f7aaa54f5118b61426";
/** The `firecrawl-local` crate version validated against this engine. */
export const FIRECRAWL_LOCAL_VERSION = "0.1.1";
