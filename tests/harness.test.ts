import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envName } from "../src/brand.js";
import { main, webindexAdapter } from "../src/cli.js";
import {
  detectHarness,
  firstJsonObject,
  harnessMaxReads,
  harnessTimeoutMs,
  harnessWorthReading,
  type HarnessRunner,
  readOpencodeEvents,
  readVia,
  rescueViaHarnesses,
  resolveHarnesses,
  searchVia,
  setHarnessRunner,
  worthAHarness,
} from "../src/harness.js";
import { installFetchMock, routes } from "./fetchmock.js";

// Other agent CLIs as an opt-in reader of last resort (issue #61). Every call
// goes through the harness runner, stubbed here with setHarnessRunner — the
// same seam a consumer uses — so no CLI is spawned and no model is asked.

const PAGE = "Codes promo JW PEI : utilisez le code RC12 pour 12 % de remise sur tout le site jwpei.fr. ".repeat(8);
const WALL = "<html><body>Just a moment… Checking your browser before accessing. Enable JavaScript and cookies to continue.</body></html>";

type Answer = { search?: object; read?: object; fetched?: { url: string; output: string } };
const calls: { cmd: string; args: string[]; input: string; env?: NodeJS.ProcessEnv }[] = [];

function stubHarnesses(installed: string[], answers: Record<string, Answer>): void {
  const run: HarnessRunner = async (cmd, args, input, _t, opts) => {
    calls.push({ cmd, args, input: input.toString("utf8"), ...(opts?.env ? { env: opts.env } : {}) });
    if (!installed.includes(cmd)) return { ok: false, stdout: "", error: "not installed" };
    if (args[0] === "--version") return { ok: true, stdout: `${cmd} 1.0.0\n` };
    const prompt = cmd === "opencode" ? (args.at(-1) as string) : input.toString("utf8");
    const a = answers[cmd] ?? {};
    const body = prompt.includes("page-reading helper") ? a.read : a.search;
    if (!body) return { ok: false, stdout: "", error: "exit 1" };
    if (cmd === "claude") return { ok: true, stdout: JSON.stringify({ type: "result", is_error: false, result: "", structured_output: body }) };
    if (cmd === "codex") {
      writeFileSync(args[args.indexOf("-o") + 1] as string, JSON.stringify(body));
      return { ok: true, stdout: "" };
    }
    const events = [
      ...(a.fetched
        ? [
            {
              type: "tool_use",
              part: { type: "tool", tool: "webfetch", state: { status: "completed", input: { url: a.fetched.url }, output: a.fetched.output } },
            },
          ]
        : []),
      { type: "text", part: { type: "text", text: JSON.stringify(body) } },
    ];
    return { ok: true, stdout: events.map((e) => JSON.stringify(e)).join("\n") };
  };
  setHarnessRunner(vi.fn(run));
}

const MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "OPENCODE", "OPENCODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_NON_INTERACTIVE"];

beforeEach(() => {
  calls.length = 0;
  for (const k of [...MARKERS, envName("HARNESS"), envName("HARNESS_TIMEOUT"), envName("HARNESS_MAX_READS")]) vi.stubEnv(k, "");
  stubHarnesses([], {});
});
afterEach(() => {
  setHarnessRunner(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("detectHarness", () => {
  it("reads each harness's own marker, the most specific first, never AI_AGENT alone", () => {
    expect(detectHarness({})).toBeUndefined();
    expect(detectHarness({ CLAUDECODE: "1" })).toBe("claude");
    expect(detectHarness({ CODEX_THREAD_ID: "t" })).toBe("codex");
    expect(detectHarness({ OPENCODE: "1" })).toBe("opencode");
    expect(detectHarness({ CLAUDECODE: "1", OPENCODE: "1", AI_AGENT: "claude-code" })).toBe("opencode");
    expect(detectHarness({ AI_AGENT: "claude-code" })).toBeUndefined();
  });
  it("lets <PREFIX>_HARNESS name it", () => {
    expect(detectHarness({ [envName("HARNESS")]: "codex", CLAUDECODE: "1" })).toBe("codex");
    expect(detectHarness({ [envName("HARNESS")]: "none", CLAUDECODE: "1" })).toBeUndefined();
  });
});

describe("knobs", () => {
  it("timeout and budget come from the brand's env, with defaults that survive garbage", () => {
    expect(harnessTimeoutMs({})).toBe(180_000);
    expect(harnessTimeoutMs({ [envName("HARNESS_TIMEOUT")]: "30" })).toBe(30_000);
    expect(harnessMaxReads({})).toBe(8);
    expect(harnessMaxReads({ [envName("HARNESS_MAX_READS")]: "0" })).toBe(0);
    expect(harnessMaxReads({ [envName("HARNESS_MAX_READS")]: "lots" })).toBe(8);
  });
  it("only a wall is worth a harness — never a page that is not there", () => {
    for (const s of [401, 403, 429, 503]) expect(worthAHarness(s, false)).toBe(true);
    for (const s of [0, 404, 410, 451, 500]) expect(worthAHarness(s, false)).toBe(false);
    expect(harnessWorthReading({ status: 403, text: "" })).toBe(true);
    expect(harnessWorthReading({ status: 0, text: "" })).toBe(false);
    expect(harnessWorthReading({ status: 200, text: PAGE })).toBe(false);
  });
});

describe("resolveHarnesses", () => {
  it("none asks nothing; auto skips the current harness; a list keeps the installed", async () => {
    stubHarnesses(["claude", "codex", "opencode"], {});
    expect((await resolveHarnesses(undefined, {})).use).toEqual([]);
    expect(calls).toEqual([]);
    expect(await resolveHarnesses("auto", { CLAUDECODE: "1" })).toMatchObject({ current: "claude", use: ["codex", "opencode"] });
    stubHarnesses(["codex"], {});
    const r = await resolveHarnesses("codex,opencode,gemini", {});
    expect(r.use).toEqual(["codex"]);
    expect(r.notes.join(" ")).toMatch(/unknown harness\(es\) gemini.*not installed, skipped: opencode/);
  });
});

describe("invocations", () => {
  it("are read-only and shell-less for every CLI", async () => {
    stubHarnesses(["claude", "codex", "opencode"], { claude: { search: { hits: [] } }, codex: { search: { hits: [] } }, opencode: { search: { hits: [] } } });
    await Promise.all((["claude", "codex", "opencode"] as const).map((h) => searchVia(h, ["q"])));
    const of = (cmd: string) => calls.find((c) => c.cmd === cmd)!;
    expect(of("claude").args).toEqual(expect.arrayContaining(["-p", "--tools", "WebSearch,WebFetch", "--permission-mode", "dontAsk", "--strict-mcp-config"]));
    expect(of("claude").input).toContain("- q");
    expect(of("codex").args.slice(0, 4)).toEqual(["--search", "--disable", "shell_tool", "exec"]);
    expect(of("codex").args).toEqual(expect.arrayContaining(["-s", "read-only", "--ephemeral"]));
    const perms = JSON.parse(of("opencode").env!.OPENCODE_CONFIG_CONTENT!).permission;
    expect(perms).toMatchObject({ "*": "deny", bash: "deny", edit: "deny", execute: "deny", webfetch: "allow", websearch: "allow" });
  });
});

describe("searchVia / readVia", () => {
  it("keeps only http(s) hits, once each", async () => {
    stubHarnesses(["codex"], {
      codex: {
        search: {
          hits: [
            { url: "https://a.test/1", title: "A", snippet: "s" },
            { url: "https://a.test/1", title: "dup", snippet: "" },
            { url: "javascript:alert(1)", title: "x", snippet: "" },
          ],
        },
      },
    });
    expect((await searchVia("codex", ["q"])).hits).toEqual([{ url: "https://a.test/1", title: "A", snippet: "s" }]);
  });
  it("prefers OpenCode's raw fetch output (not relayed), marks a retelling relayed, a refusal blocked", async () => {
    stubHarnesses(["opencode", "claude", "codex"], {
      opencode: { read: { status: "read", title: "T", text: "a paraphrase" }, fetched: { url: "https://w.test/p", output: PAGE } },
      claude: { read: { status: "read", title: "T", text: PAGE } },
      codex: { read: { status: "blocked", title: "", text: "" } },
    });
    expect(await readVia("opencode", "https://w.test/p")).toMatchObject({ status: "read", relayed: false });
    expect(await readVia("claude", "https://w.test/p")).toMatchObject({ status: "read", relayed: true });
    expect(await readVia("codex", "https://w.test/p")).toMatchObject({ status: "blocked" });
  });
  it("says why a harness failed — OpenCode's error event included — and never throws", async () => {
    const stdout = JSON.stringify({ type: "error", error: { message: "Free usage limit reached." } });
    setHarnessRunner(async () => ({ ok: false, stdout, error: "exit 1" }));
    expect((await searchVia("opencode", ["q"])).notes[0]).toMatch(/opencode: exit 1 — Free usage limit reached/);
    expect(await readVia("opencode", "https://w.test/p")).toMatchObject({ status: "failed" });
  });
  it("reads JSON out of a fenced answer and OpenCode's event stream", () => {
    expect(firstJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(firstJsonObject("none")).toBeUndefined();
    expect(readOpencodeEvents('{"type":"text","part":{"type":"text","text":"x"}}\nnot json').answer).toBe("x");
  });
});

describe("rescueViaHarnesses", () => {
  it("asks each harness in turn until one reads the page, and nothing for a page that is not walled", async () => {
    stubHarnesses(["codex", "claude"], {
      codex: { read: { status: "blocked", title: "", text: "" } },
      claude: { read: { status: "read", title: "T", text: PAGE } },
    });
    const got = await rescueViaHarnesses("https://w.test/p", { status: 403, text: "" }, ["codex", "claude"]);
    expect(got).toMatchObject({ harness: "claude", relayed: true });
    expect(got.notes).toHaveLength(2);
    calls.length = 0;
    expect((await rescueViaHarnesses("https://gone.test/p", { status: 404, text: "" }, ["codex"])).notes).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("webindex fetch --harnesses", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(process.stdout, "write").mockImplementation((c: any) => {
      out.push(String(c));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());
  async function run(argv: string[]): Promise<number> {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit__${code ?? 0}`);
    }) as never);
    process.exitCode = undefined;
    try {
      await main(argv);
      return Number(process.exitCode ?? 0);
    } catch (e) {
      const m = /^__exit__(\d+)$/.exec((e as Error).message);
      if (m) return Number(m[1]);
      throw e;
    } finally {
      exit.mockRestore();
      process.exitCode = undefined;
    }
  }

  it("reads a walled page through a harness and says which one, relayed or not", async () => {
    stubHarnesses(["codex"], { codex: { read: { status: "read", title: "JW PEI", text: PAGE } } });
    installFetchMock(routes([["walled.test", { status: 403, body: WALL, contentType: "text/html" }]]));
    expect(await run(["fetch", "https://walled.test/p", "--harnesses", "codex", "--json"])).toBe(0);
    const rec = JSON.parse(out.join(""));
    expect(rec).toMatchObject({ harness: "codex", relayed: true });
    expect(rec.text).toContain("RC12");
  });

  it("asks no harness without the flag", async () => {
    stubHarnesses(["codex"], { codex: { read: { status: "read", title: "JW PEI", text: PAGE } } });
    installFetchMock(routes([["walled.test", { status: 403, body: WALL, contentType: "text/html" }]]));
    expect(await run(["fetch", "https://walled.test/p"])).not.toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("webindex_fetch harnesses", () => {
  it("reads a walled page through a harness and names it in the trailer", async () => {
    stubHarnesses(["codex"], { codex: { read: { status: "read", title: "JW PEI", text: PAGE } } });
    installFetchMock(routes([["walled.test", { status: 403, body: WALL, contentType: "text/html" }]]));
    const r = await webindexAdapter().callTool("webindex_fetch", { url: "https://walled.test/p", harnesses: "codex" });
    expect(r.text).toContain("RC12");
    expect(r.text).toMatch(/read via: codex \(relayed by its model/);
  });

  it("is refused on a server others can reach, or behind --public-only", async () => {
    stubHarnesses(["codex"], {});
    await expect(webindexAdapter({ remote: true }).callTool("webindex_fetch", { url: "https://walled.test/p", harnesses: "codex" })).rejects.toThrow(
      /`harnesses` is off on this server/,
    );
    expect(calls).toEqual([]);
  });
});
