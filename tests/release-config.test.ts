import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// The release job reads commit messages with .releaserc.json, and nothing says
// so when it reads one wrong: `feat!:` published nothing, while the convention
// this repository follows makes it a major version. Asked of semantic-release's
// own plugins, with that very configuration.
const root = join(import.meta.dirname, "..");
const config = JSON.parse(readFileSync(join(root, ".releaserc.json"), "utf8")) as { plugins: [string, Record<string, unknown>][] };
const options = (name: string) => config.plugins.find(([n]) => n === name)![1];
const plugin = async (name: string) => {
  const from = createRequire(createRequire(join(root, "package.json")).resolve("semantic-release"));
  return import(pathToFileURL(from.resolve(name)).href);
};
const logger = { log: () => {}, error: () => {} };
const commit = (message: string) => ({ hash: "0123456789abcdef0123456789abcdef01234567", message, committerDate: "2026-01-01" });

describe("the release configuration", () => {
  it.each([
    ["feat: add a rung", "minor"],
    ["feat(video): add a rung", "minor"],
    ["fix: read the page", "patch"],
    ["fix(cite): read the page", "patch"],
    ["chore: update tools", null],
    ["docs(readme): say so", null],
    ["feat!: drop a rung", "major"],
    ["fix(cite)!: drop a rung", "major"],
    ["refactor!: drop a rung", "major"],
    ["fix(parser): accept feat(api)!: in headers", "patch"],
    ["docs: explain why feat!: is a major version", null],
    ["fix: read the page\n\nBREAKING CHANGE: the result has another shape", "major"],
    ["fix: read the page\n\nBREAKING-CHANGE: the result has another shape", "major"],
    ["fix: read the page\n\nNothing here is a\nbreaking change for a caller.", "patch"],
  ])("reads %j as %s", async (message, release) => {
    const { analyzeCommits } = await plugin("@semantic-release/commit-analyzer");
    expect(await analyzeCommits(options("@semantic-release/commit-analyzer"), { cwd: root, commits: [commit(message)], logger })).toBe(release);
  });

  it("announces a breaking change under its own heading", async () => {
    const { generateNotes } = await plugin("@semantic-release/release-notes-generator");
    const notes = await generateNotes(options("@semantic-release/release-notes-generator"), {
      cwd: root,
      commits: [commit("feat(video)!: drop a rung"), commit("fix: read the page")],
      lastRelease: { gitTag: "v1.0.0", gitHead: "a" },
      nextRelease: { gitTag: "v2.0.0", gitHead: "b", version: "2.0.0" },
      options: { repositoryUrl: "https://github.com/maxgfr/webindex" },
    });
    expect(notes).toMatch(/### Features\n\n\* \*\*video:\*\* drop a rung/);
    expect(notes).toMatch(/BREAKING CHANGES\n\n\* \*\*video:\*\* drop a rung/);
  });
});
