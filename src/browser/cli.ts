// `<cli> browser <action> …`: the command line over the browser, one action per call.
//
// Library-safe: nothing here prints, exits or reads stdin. runBrowserCommand
// returns what to print and the exit code, and src/cli.ts prints it — 0 done,
// 1 ran and failed (a stale ref, a timeout, a guard refusal, a page error),
// 2 the invocation was wrong, 3 done but a human is needed: a navigation (open,
// back, forward, reload, a click, an Enter, tabs new <url>) ended on a blocking
// challenge. Stdin, for `eval -`, is handed in.
//
// Every command that touches a page runs inside withPage: under the browser
// lock, reconnected to the tab the last call left, detached at the end — the
// browser stays up for the next call. `status`, `close`, `network` and
// `profile` never launch a browser. The MCP server (mcp.ts) runs the same
// handlers on the one session it keeps, through `BrowserCliDeps.page`.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { brand, envName, userTmpDir } from "../brand.js";
import { EXIT_HUMAN, UsageError } from "../cli-kit.js";
import { isNoWrite, writeFileAtomic } from "../no-write.js";
import * as actions from "./actions.js";
import type { ActionOptions, ActionResult, DialogInfo } from "./actions.js";
import type { Challenge } from "./challenge.js";
import { detectChallenge } from "./challenge.js";
import { CdpError } from "./cdp.js";
import { type BrowserDeps, browserDeps } from "./deps.js";
import { BROWSER_KINDS, isBrowserKind } from "./detect.js";
import { parseKey } from "./keys.js";
import { isSameBrowser, readActivePort } from "./launch.js";
import { clearNetworkLog, getNetworkEntry, listNetwork, NetworkRecorder } from "./network.js";
import { ensurePrivateDir, importProfile, profileDir, resetProfile } from "./profile.js";
import { type BrowserSession, type BrowserStatus, type BrowserTab, browserStatus, closeBrowser, type OpenOptions, withPage } from "./session.js";
import { checkRef, type SnapshotOptions, type SnapshotResult, takeSnapshot } from "./snapshot.js";
import { readSession, withBrowserLock } from "./state.js";
import { readPageText } from "./text.js";
import { awaitParsed, settle, type WaitCondition, waitFor } from "./wait.js";

/** The flags a browser command reads, already parsed and checked by the caller. */
export interface BrowserCliFlags {
  json?: boolean;
  /** open: work in a fresh tab. */
  newTab?: boolean;
  headless?: boolean;
  /** Dedicated profile name (`default`). */
  profile?: string;
  /** An already-running browser: port, host:port or URL, loopback only. */
  cdp?: string;
  /** The kind of browser to launch: chrome, brave, chromium or edge. */
  browserKind?: string;
  /** Record the JSON the page fetches while the command runs. */
  capture?: boolean;
  /** Append the snapshot taken after the command. */
  snapshot?: boolean;
  /** text: Markdown instead of plain text. */
  markdown?: boolean;
  interactive?: boolean;
  maxChars?: number;
  /** The user said yes to this very action: past the irreversibility guard. */
  confirm?: boolean;
  submit?: boolean;
  text?: string;
  gone?: string;
  selector?: string;
  url?: string;
  idle?: boolean;
  load?: boolean;
  clear?: boolean;
  ms?: number;
  /** wait, back, forward, reload: how long, in ms. */
  timeout?: number;
  full?: boolean;
  out?: string;
  all?: boolean;
  force?: boolean;
}

export interface BrowserCliDeps {
  browser?: Partial<BrowserDeps>;
  /** Stdin as text, read only for `eval -`. */
  stdin?: () => string;
  /** Where relative paths (upload, --out) are resolved; process.cwd() by default. */
  cwd?: string;
  /**
   * Runs a page command on a session. By default the CLI's: reconnect under
   * the browser lock (withPage), detach at the end. The MCP server hands the
   * one live session it keeps instead.
   */
  page?: <T>(fn: (s: BrowserSession) => Promise<T>, opts: { newTab?: boolean }) => Promise<T>;
  /** How a result names the next step to take; the CLI's own commands by default. */
  followUps?: BrowserFollowUps;
  /** Stops a `wait` between two polls: an MCP client's cancel. */
  signal?: AbortSignal;
}

/** The next step a result points the agent to, in the words of the interface it uses. */
export interface BrowserFollowUps {
  /** Answer the open dialog. */
  dialog: string;
  /** Wait until a challenge is cleared. */
  waitClear: string;
  /** Read what was captured. */
  networkList: string;
  /** How to record what pages fetch. */
  capture: string;
  /** How to read more of a text that was cut. */
  textMore: string;
  /** Wait until the page has loaded. */
  waitLoad: string;
}

const cliFollowUps = (): BrowserFollowUps => ({
  dialog: `\`${cliName()} browser dialog accept|dismiss\``,
  waitClear: `\`${cliName()} browser wait --clear\``,
  networkList: `\`${cliName()} browser network list\``,
  capture: `\`${cliName()} browser open <url> --capture\`, or --capture on an action`,
  textMore: "raise --max-chars, or read one element (a ref or --selector)",
  waitLoad: `\`${cliName()} browser wait --load\``,
});

export interface BrowserCliResult {
  /** What `--json` prints: one document. */
  json: unknown;
  /** What is printed without --json; on failure, the message for stderr. */
  text: string;
  exitCode: 0 | 1 | 2 | typeof EXIT_HUMAN;
  /** A screenshot written to disk. */
  image?: { path: string };
}

const USAGE = {
  open: "open <url> [--new-tab] [--headless] [--profile <n>] [--browser-kind chrome|brave|chromium|edge] [--capture] [--snapshot] [--timeout <ms>]",
  attach: "attach <port|url>",
  status: "status",
  close: "close [--all]",
  snapshot: "snapshot [<ref> | --selector <css>] [--interactive] [--max-chars <n>]",
  text: "text [<ref> | --selector <css>] [--markdown] [--max-chars <n>]",
  click: "click <ref> [--confirm]",
  hover: "hover <ref>",
  type: "type <ref> <text> [--submit] [--confirm]",
  fill: "fill <ref> <text>",
  select: "select <ref> <value…>",
  press: "press <key> [--confirm]",
  upload: "upload <ref> <file…>",
  scroll: "scroll <ref|up|down|top|bottom>",
  wait: "wait --text <s> | --gone <s> | --selector <css> | --url <pattern> | --idle | --load | --clear | --ms <n> [--timeout <ms>]",
  eval: "eval <expr|->",
  screenshot: "screenshot [<ref> | --selector <css>] [--full] [--out <file>]",
  network: "network [list|get <n>|clear]",
  tabs: "tabs [list|new [<url>]|select <tN>|close <tN>]",
  back: "back [--timeout <ms>]",
  forward: "forward [--timeout <ms>]",
  reload: "reload [--timeout <ms>]",
  dialog: "dialog accept [<prompt text>] | dismiss",
  profile: "profile import <chrome|brave|chromium|edge|path> [--force] | reset | path",
} as const;

type Action = keyof typeof USAGE;

/** Every action `<cli> browser` takes. */
export const BROWSER_ACTIONS = Object.keys(USAGE) as Action[];

const SNAPSHOT_MAX_CHARS = 20_000;
const TEXT_MAX_CHARS = 20_000;
/** The actions --selector means something to. */
const SELECTOR_ACTIONS = new Set(["snapshot", "screenshot", "wait", "text"]);
/** The actions --snapshot appends a snapshot to: --selector scopes it there, and never names what they act on. */
const SNAPSHOT_ACTIONS = new Set(["open", "click", "hover", "type", "fill", "select", "press", "upload", "scroll", "back", "forward", "reload", "dialog"]);
/** The actions that may land on another page: one that lands on a blocking challenge exits 3. type only with --submit, tabs only new <url>. */
const NAVIGATING = new Set(["open", "click", "press", "back", "forward", "reload", "tabs"]);

interface Ctx {
  action: Action;
  args: string[];
  flags: BrowserCliFlags;
  deps: BrowserCliDeps;
  /** In the CLI: the dialogs the command's pages opened, each dismissed as it opened. */
  dialogs?: DialogWatch;
}

type Out = Omit<BrowserCliResult, "exitCode"> & {
  /** The page the command ended on is a blocking challenge. */
  challenged?: boolean;
};

const cliName = (): string => brand().cli;
const usageError = (action: Action): UsageError => new UsageError(`usage: ${cliName()} browser ${USAGE[action]}`);

/** Throw the action's usage unless it got between `min` and `max` arguments. */
function arity(ctx: Ctx, min: number, max = min): void {
  if (ctx.args.length < min || ctx.args.length > max) throw usageError(ctx.action);
}

/**
 * Run one `browser` action. Never throws and never prints: a bad invocation is
 * exit 2, any failure exit 1, each with its message in `text`.
 */
export async function runBrowserCommand(action: string, args: string[], flags: BrowserCliFlags = {}, deps: BrowserCliDeps = {}): Promise<BrowserCliResult> {
  const ctx: Ctx = { action: action as Action, args, flags, deps };
  try {
    if (!Object.hasOwn(HANDLERS, action)) throw new UsageError(`usage: ${cliName()} browser ${BROWSER_ACTIONS.join("|")}`);
    // Any other action would ignore it, and act on something the agent did not mean.
    if (flags.selector !== undefined && !SELECTOR_ACTIONS.has(action) && !(flags.snapshot && SNAPSHOT_ACTIONS.has(action)))
      throw new UsageError("--selector goes with snapshot, screenshot, wait and text, or scopes the --snapshot an action prints");
    const { challenged, ...out } = await HANDLERS[action as Action](ctx);
    const dialogs = unreported(ctx);
    // Every success says so in its JSON, as every failure does with `ok: false`.
    return {
      ...out,
      text: withLines(
        out.text,
        dialogs.map((d) => dialogLine(d)),
      ),
      json: { ok: true, ...(out.json as object), ...dialogsJson(dialogs) },
      // Done, and the page needs a human: a script tells it from a plain success without reading the text.
      exitCode: challenged && (NAVIGATING.has(action) || (action === "type" && flags.submit)) ? EXIT_HUMAN : 0,
    };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // A dialog dismissed on the way is said even when the command failed: it may be why (a declined beforeunload).
    const dialogs = unreported(ctx);
    return {
      json: { ok: false, error, ...dialogsJson(dialogs) },
      text: withLines(
        error,
        dialogs.map((d) => dialogLine(d)),
      ),
      exitCode: e instanceof UsageError ? 2 : 1,
    };
  }
}

const dialogsJson = (dialogs: DialogInfo[]) => (dialogs.length ? { dialogs } : {});

/** Put `lines` after the first line of a text, before a snapshot that may follow it. */
function withLines(text: string, lines: string[]): string {
  if (lines.length === 0) return text;
  const cut = text.indexOf("\n");
  return cut < 0 ? [text, ...lines].join("\n") : [text.slice(0, cut), ...lines, text.slice(cut + 1)].join("\n");
}

// --- dialogs in the CLI --------------------------------------------------------
//
// The browser hands a JavaScript dialog only to the connection that saw it open:
// the next command could not answer it, and every command after would wait on
// the page frozen behind it. So in the CLI each dialog is dismissed (never
// accepted) as soon as it opens — an onload alert does not hold `open` until its
// timeout — and the result says so. The MCP server keeps its connection
// (`deps.page`): there a dialog stays open for the agent to answer.

interface DialogWatch {
  /** Each dialog heard: dismissed, or closed in the window first. */
  handled: DialogInfo[];
  /** Those an action's own result already shows. */
  reported: Set<DialogInfo>;
  /** Wait for the dismissals sent so far; throws if one failed. */
  settle(): Promise<void>;
  stop(): void;
}

function dismissDialogs(s: BrowserSession): DialogWatch {
  const handled: DialogInfo[] = [];
  const pending: Promise<void>[] = [];
  let failure: Error | undefined;
  const stop = s.onDialog((d, page) => {
    const info = { type: d.type, message: d.message };
    pending.push(
      page.send("Page.handleJavaScriptDialog", { accept: false }).then(
        () => void handled.push({ ...info, dismissed: true }),
        (e: Error) => {
          // Answered in the window first: nothing left to dismiss. Anything else leaves it open: the command fails.
          if (e instanceof CdpError && /no dialog/i.test(e.message)) handled.push({ ...info, closed: true });
          else failure ??= new Error(`could not dismiss the dialog the page opened (${info.type}: ${JSON.stringify(info.message)}): ${e.message}`);
        },
      ),
    );
  });
  return {
    handled,
    reported: new Set(),
    stop,
    async settle() {
      await Promise.all(pending);
      if (failure) throw failure;
    },
  };
}

/** The dialogs handled during the command that no result has shown yet. */
const unreported = (ctx: Ctx): DialogInfo[] => (ctx.dialogs ? ctx.dialogs.handled.filter((d) => !ctx.dialogs?.reported.has(d)) : []);

/** In the CLI, the dialog an action reports, as it was handled: dismissed, or closed in the window. */
async function handled<R extends { dialog?: DialogInfo }>(ctx: Ctx, r: R): Promise<R> {
  const w = ctx.dialogs;
  if (!r.dialog || !w) return r;
  await w.settle();
  const d = w.handled.find((h) => !w.reported.has(h) && h.type === r.dialog?.type && h.message === r.dialog?.message);
  if (!d) return r;
  w.reported.add(d);
  return { ...r, dialog: d };
}

// --- shared pieces -----------------------------------------------------------

function onPage<T>(ctx: Ctx, fn: (s: BrowserSession) => Promise<T>, extra: { newTab?: boolean } = {}): Promise<T> {
  if (ctx.deps.page) return ctx.deps.page(fn, extra);
  const { cdp, profile, headless, browserKind } = ctx.flags;
  const kind = browserKind?.trim().toLowerCase();
  if (kind !== undefined && !isBrowserKind(kind))
    throw new UsageError(`--browser-kind is one of ${BROWSER_KINDS.join(", ")}, not ${JSON.stringify(browserKind)}`);
  const opts: OpenOptions = {
    ...(cdp !== undefined ? { cdp } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(headless ? { headless } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(ctx.deps.browser ? { deps: ctx.deps.browser } : {}),
    ...extra,
  };
  return withPage(opts, async (s) => {
    const w = (ctx.dialogs = dismissDialogs(s));
    try {
      const out = await fn(s);
      await w.settle();
      return out;
    } catch (e) {
      await w.settle().catch(() => {}); // the dismissals still land, and are said with the error
      throw e;
    } finally {
      w.stop();
    }
  });
}

const actOpts = (ctx: Ctx): ActionOptions => (ctx.deps.browser ? { deps: ctx.deps.browser } : {});

const snapOpts = (ctx: Ctx, ref?: string): SnapshotOptions => ({
  maxChars: ctx.flags.maxChars ?? SNAPSHOT_MAX_CHARS,
  ...(ctx.flags.interactive ? { interactive: true } : {}),
  ...(ref !== undefined ? { ref } : {}),
});

/**
 * A read (text, snapshot) of the current tab, once its document is past
 * parsing — or, if it is still loading when the bounded wait runs out, as it
 * is, with a note saying so: a slow navigation an action's settle did not
 * outlast would otherwise read as an empty page.
 */
async function whenParsed<T>(ctx: Ctx, read: (s: BrowserSession) => Promise<T>): Promise<{ value: T; note?: string }> {
  return onPage(ctx, async (s) => {
    const doc = await awaitParsed(s, ctx.deps.browser ? { deps: ctx.deps.browser } : {});
    const value = await read(s);
    if (!doc.stillLoading) return { value };
    return {
      value,
      note: `the page was still loading after ${doc.waitedMs} ms, so this is only what it held so far — ${follow(ctx).waitLoad}, then look again`,
    };
  });
}

/** What --snapshot appends after an action: the page, or the element --selector names. */
type After = { snap?: SnapshotResult; error?: string };

/**
 * The snapshot an action appends with --snapshot (scoped to --selector), once
 * it is done. The action happened whatever the snapshot meets: a selector that
 * matches nothing, or nothing the tree holds, is said, not failed.
 */
async function afterSnapshot(ctx: Ctx, s: BrowserSession): Promise<After> {
  if (!ctx.flags.snapshot) return {};
  const { selector } = ctx.flags;
  if (selector === undefined) return { snap: await takeSnapshot(s, snapOpts(ctx)) };
  try {
    return { snap: await takeSnapshot(s, { ...snapOpts(ctx), selector }) };
  } catch (e) {
    if (e instanceof CdpError) throw e;
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

const afterJson = (a: After) => (a.snap ? { snapshot: a.snap } : a.error !== undefined ? { snapshotError: a.error } : {});
const afterLines = (a: After): string[] => (a.snap ? ["", a.snap.text] : a.error !== undefined ? ["", `snapshot: ${a.error}`] : []);

/** What --capture recorded: during this command, and in the tab's log, which keeps every command's until `network clear`. */
interface Captured {
  captured: number;
  /** Unknown under no-write: nothing reaches the log. */
  logged?: number;
}

/** Run `fn` with a NetworkRecorder on the page when --capture asks; how many JSON responses it kept, and how many the log holds now. */
async function capturing<T>(ctx: Ctx, s: BrowserSession, fn: () => Promise<T>): Promise<{ value: T; capture?: Captured }> {
  if (!ctx.flags.capture) return { value: await fn() };
  const rec = new NetworkRecorder(s);
  await rec.start();
  let stopped = false;
  try {
    const value = await fn();
    stopped = true;
    const captured = (await rec.stop()).length;
    return { value, capture: { captured, ...(isNoWrite() ? {} : { logged: listNetwork(s.targetId).length }) } };
  } finally {
    // On a throw: detach, and keep what was recorded before it.
    if (!stopped) await rec.stop().catch(() => {});
  }
}

const show = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "undefined" : JSON.stringify(v));
const pretty = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "undefined" : JSON.stringify(v, null, 2));

const where = (url: string, title: string): string => `${url}${title ? ` — ${title}` : ""}`;

const follow = (ctx: Ctx): BrowserFollowUps => ctx.deps.followUps ?? cliFollowUps();

/** The line saying a JavaScript dialog is open, and how to answer it — or how the CLI handled it. */
export const dialogLine = (d: DialogInfo, f: BrowserFollowUps = cliFollowUps()): string => {
  const head = `dialog ${d.type}: ${JSON.stringify(d.message)}`;
  if (d.dismissed) return `${head} — dismissed: a dialog cannot outlive a command; \`${cliName()} mcp --browser\` keeps it open for an answer`;
  if (d.closed) return `${head} — closed in the window before the command could dismiss it`;
  return `${head} — it is still open: ${f.dialog}`;
};

/** A dialog the page cannot get past until it is answered. */
const frozen = (d: DialogInfo | undefined): boolean => d !== undefined && !d.dismissed && !d.closed;

const challengeLine = (ctx: Ctx, c: Challenge): string =>
  `challenge: ${c.kind}${c.blocking ? " (blocking)" : ""} — let the human solve it, then ${follow(ctx).waitClear}`;

const capturedLine = (ctx: Ctx, c: Captured): string =>
  `captured ${c.captured} JSON response${c.captured === 1 ? "" : "s"}${c.logged !== undefined ? ` (${c.logged} in the log)` : ""} — ${follow(ctx).networkList}`;

const capturedJson = (c: Captured | undefined) => (c ? { captured: c.captured, ...(c.logged !== undefined ? { logged: c.logged } : {}) } : {});

/** How much of a field's value a result line shows. */
const VALUE_SHOWN = 200;

/** The value a result line shows: a field's text quoted (so a mask or a maxlength shows), anything else as JSON. */
function valueText(v: unknown): string {
  if (typeof v !== "string") return show(v);
  return JSON.stringify(v.length > VALUE_SHOWN ? `${v.slice(0, VALUE_SHOWN - 1)}…` : v);
}

function actionText(ctx: Ctx, r: ActionResult, capture: Captured | undefined, after: After): string {
  const lines = [`${r.action}${r.ref !== undefined ? ` ${r.ref}` : ""}: ${r.navigated ? "navigated to " : ""}${where(r.url, r.title)}`];
  // What the action yields (the field's value, the options chosen, the scroll position); an empty protocol answer says nothing.
  if (r.valueHidden) lines.push("  value: (hidden)");
  else if (r.value !== undefined && !(typeof r.value === "object" && r.value !== null && Object.keys(r.value).length === 0))
    lines.push(`  value: ${valueText(r.value)}`);
  if (r.note) lines.push(`note: ${r.note}`);
  if (r.dialog) lines.push(dialogLine(r.dialog, follow(ctx)));
  if (r.challenge) lines.push(challengeLine(ctx, r.challenge));
  if (capture) lines.push(capturedLine(ctx, capture));
  lines.push(...afterLines(after));
  return lines.join("\n");
}

/**
 * An action that can change the page: run it (recording the network with
 * --capture), then take the snapshot --snapshot asks for — unless a dialog is
 * open, which freezes the page until it is answered (in the CLI it was dismissed already).
 */
function mutate(ctx: Ctx, run: (s: BrowserSession, o: ActionOptions) => Promise<ActionResult>): Promise<Out> {
  return onPage(ctx, async (s) => {
    const { value: r, capture } = await capturing(ctx, s, async () => handled(ctx, await run(s, actOpts(ctx))));
    const after = frozen(r.dialog) ? {} : await afterSnapshot(ctx, s);
    return {
      json: { ...r, ...capturedJson(capture), ...afterJson(after) },
      text: actionText(ctx, r, capture, after),
      ...(r.challenge?.blocking ? { challenged: true } : {}),
    };
  });
}

/** The ref the action takes as its first argument, checked to be one before any browser is reached for. */
function refArg(ctx: Ctx): string {
  const ref = ctx.args[0] as string;
  checkRef(ref);
  return ref;
}

/** The ref and the rest of the arguments joined with one space (the text of type and fill). */
function refAndText(ctx: Ctx): [string, string] {
  if (ctx.args.length < 2) throw usageError(ctx.action);
  return [refArg(ctx), ctx.args.slice(1).join(" ")];
}

const confirm = (ctx: Ctx) => (ctx.flags.confirm ? { confirm: true } : {});
const timeoutOpts = (ctx: Ctx) => (ctx.flags.timeout !== undefined ? { timeoutMs: ctx.flags.timeout } : {});

export function tabLines(tabs: BrowserTab[]): string {
  return tabs.map((t) => `${t.active ? "*" : " "} ${t.id}  ${where(t.url, t.title)}`).join("\n");
}

/** `status` as text: where the browser runs and whose it is, then its tabs (`*` the current one). */
export function statusText(st: BrowserStatus): string {
  if (!st.alive) return st.port === undefined ? "no browser session" : `no browser answers on port ${st.port} any more`;
  const owner = st.launchedByUs ? `launched by ${brand().name}` : "attached, not ours: close only forgets it";
  const head = `browser on port ${st.port} (${owner}), profile ${st.profile}${st.headless ? ", headless" : ""}`;
  return [head, tabLines(st.tabs ?? [])].filter(Boolean).join("\n");
}

/**
 * Refuse to delete or replace a profile a browser of ours is running on: the
 * live browser would write it back, or (on Windows) hold its files open. Our
 * browser — whether a session or a fetch read started it — is told by the
 * DevToolsActivePort it keeps in the profile, still served by the socket it
 * names: a crashed run's file does not block anything. Never launches.
 */
async function assertProfileIdle(ctx: Ctx, name: string | undefined): Promise<void> {
  const deps = browserDeps(ctx.deps.browser);
  const own = await readActivePort(deps, join(profileDir(name), "DevToolsActivePort"));
  if (own && (await isSameBrowser(deps, own.port, "127.0.0.1", own.path))) {
    throw new Error(`a browser is running on the profile ${name ?? "default"}: close it first: \`${cliName()} browser close\``);
  }
}

/** The current tab of the saved session, for the commands that read its files only. */
function currentTarget(ctx: Ctx): string {
  const saved = readSession();
  if (!saved) throw new Error(`no browser session: record what a page fetches with ${follow(ctx).capture}`);
  return saved.targetId;
}

// --- the actions ---------------------------------------------------------------

const HANDLERS: Record<Action, (ctx: Ctx) => Promise<Out>> = {
  async open(ctx) {
    arity(ctx, 1);
    const url = ctx.args[0] as string;
    return onPage(
      ctx,
      async (s) => {
        const { value: nav, capture } = await capturing(ctx, s, async () => {
          const nav = await s.navigate(url, timeoutOpts(ctx));
          await settle(s, actOpts(ctx));
          return nav;
        });
        const title = await s.title();
        const challenge = await detectChallenge(s);
        const after = await afterSnapshot(ctx, s);
        const notes = s.takeNotes();
        const lines = [`${where(nav.url, title)}${nav.status !== undefined ? ` (HTTP ${nav.status})` : ""}`];
        for (const n of notes) lines.push(`note: ${n}`);
        if (nav.note) lines.push(`note: ${nav.note}`);
        if (challenge) lines.push(challengeLine(ctx, challenge));
        if (capture) lines.push(capturedLine(ctx, capture));
        lines.push(...afterLines(after));
        return {
          json: {
            ok: true,
            url: nav.url,
            title,
            ...(nav.status !== undefined ? { status: nav.status } : {}),
            ...(nav.note ? { note: nav.note } : {}),
            ...(notes.length ? { notes } : {}),
            tab: s.targetId,
            challenge,
            ...capturedJson(capture),
            ...afterJson(after),
          },
          text: lines.join("\n"),
          ...(challenge?.blocking ? { challenged: true } : {}),
        };
      },
      ctx.flags.newTab ? { newTab: true } : {},
    );
  },

  async attach(ctx) {
    arity(ctx, 1);
    // resolveEndpoint checks the address is loopback and answers; the session
    // it saves is marked as not ours, so `close` never shuts that browser down.
    const st = await withPage({ cdp: ctx.args[0] as string, ...(ctx.deps.browser ? { deps: ctx.deps.browser } : {}) }, (s) => s.status());
    return { json: st, text: statusText(st) };
  },

  async status(ctx) {
    arity(ctx, 0);
    const st = await browserStatus(ctx.deps.browser ? { deps: ctx.deps.browser } : {});
    return { json: st, text: statusText(st) };
  },

  async close(ctx) {
    arity(ctx, 0);
    const had = readSession();
    const close = () =>
      closeBrowser({
        ...(ctx.flags.all ? { all: true } : {}),
        ...(ctx.flags.profile !== undefined ? { profile: ctx.flags.profile } : {}),
        ...(ctx.deps.browser ? { deps: ctx.deps.browser } : {}),
      });
    // Under the lock every other action holds, so a running command finishes
    // before its browser and session go. Past the wait it closes anyway: this
    // is also the way out of a tab a page froze, and of a holder that hung.
    let held: string | undefined;
    let r: Awaited<ReturnType<typeof closeBrowser>>;
    try {
      // The MCP server (ctx.deps.page) already holds the lock around every call, and the lock is not re-entrant.
      r = ctx.deps.page ? await close() : await withBrowserLock(close, { deps: browserDeps(ctx.deps.browser) });
    } catch (e) {
      if (!/^browser busy/.test((e as Error).message)) throw e;
      held = "another webindex command still held the browser after 10 s; it was closed under it";
      r = await close();
    }
    if (held) r = { ...r, note: r.note ? `${held}; ${r.note}` : held };
    const text = r.closed
      ? "closed the browser"
      : had && !had.launchedByUs
        ? `forgot the browser on port ${had.port}; it is not ours, so it was left running`
        : "no browser to close";
    return { json: r, text: r.note ? `${text}\nnote: ${r.note}` : text };
  },

  async snapshot(ctx) {
    arity(ctx, 0, 1);
    const { selector } = ctx.flags;
    if (ctx.args[0] !== undefined && selector !== undefined) throw new UsageError("a snapshot is scoped to a ref or to a selector, not both");
    if (ctx.args[0] !== undefined) refArg(ctx);
    const { value: r, note } = await whenParsed(ctx, (s) =>
      takeSnapshot(s, { ...snapOpts(ctx, ctx.args[0]), ...(selector !== undefined ? { selector } : {}) }),
    );
    if (!note) return { json: r, text: r.text };
    // After the url and title lines, as `open` puts its own note after where it landed.
    const lines = r.text.split("\n");
    return { json: { ...r, note }, text: [...lines.slice(0, 2), `note: ${note}`, ...lines.slice(2)].join("\n") };
  },

  async text(ctx) {
    arity(ctx, 0, 1);
    const ref = ctx.args[0];
    const { selector } = ctx.flags;
    if (ref !== undefined && selector !== undefined) throw new UsageError("text reads the element a ref or a selector names, not both");
    if (ref !== undefined) refArg(ctx);
    const max = ctx.flags.maxChars ?? TEXT_MAX_CHARS;
    const { value: r, note } = await whenParsed(ctx, (s) =>
      readPageText(s, {
        ...(ref !== undefined ? { ref } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(ctx.flags.markdown ? { markdown: true } : {}),
        maxChars: max,
      }),
    );
    const element = ref !== undefined || selector !== undefined;
    // An empty body on a page still loading is not a page without text: the note says what to do.
    const body = r.text
      ? r.text
      : element
        ? "(no text in this element)"
        : note
          ? "(no readable text yet: the page is still loading)"
          : "(no readable text on this page: take a snapshot, or read one element with a ref or a selector)";
    const lines = [`url: ${r.url}`, `title: ${r.title}`, ...(note ? [`note: ${note}`] : []), "", body];
    if (r.truncated) lines.push(`… [truncated at ${max} of ${r.chars} characters: ${follow(ctx).textMore}]`);
    if (r.note) lines.push(`[${r.note}]`);
    return { json: note ? { ...r, note: [note, r.note].filter(Boolean).join(" ") } : r, text: lines.join("\n") };
  },

  async click(ctx) {
    arity(ctx, 1);
    const ref = refArg(ctx);
    return mutate(ctx, (s, o) => actions.click(s, ref, { ...o, ...confirm(ctx) }));
  },

  async hover(ctx) {
    arity(ctx, 1);
    const ref = refArg(ctx);
    return mutate(ctx, (s, o) => actions.hover(s, ref, o));
  },

  async type(ctx) {
    const [ref, text] = refAndText(ctx);
    return mutate(ctx, (s, o) => actions.typeText(s, ref, text, { ...o, ...confirm(ctx), ...(ctx.flags.submit ? { submit: true } : {}) }));
  },

  async fill(ctx) {
    const [ref, text] = refAndText(ctx);
    return mutate(ctx, (s, o) => actions.fill(s, ref, text, o));
  },

  async select(ctx) {
    arity(ctx, 2, Number.POSITIVE_INFINITY);
    const ref = refArg(ctx);
    return mutate(ctx, (s, o) => actions.select(s, ref, ctx.args.slice(1), o));
  },

  async press(ctx) {
    arity(ctx, 1);
    parseKey(ctx.args[0] as string); // an unknown key is a usage error, before any browser is reached for
    return mutate(ctx, (s, o) => actions.press(s, ctx.args[0] as string, { ...o, ...confirm(ctx) }));
  },

  async upload(ctx) {
    arity(ctx, 2, Number.POSITIVE_INFINITY);
    const ref = refArg(ctx);
    const cwd = ctx.deps.cwd ?? process.cwd();
    // Checked here, before a browser is reached for, so a typo costs nothing.
    const files = ctx.args.slice(1).map((f) => {
      const path = resolve(cwd, f);
      if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`no such file: ${path}`);
      return path;
    });
    return mutate(ctx, (s, o) => actions.upload(s, ref, files, o));
  },

  async scroll(ctx) {
    arity(ctx, 1);
    if (!/^(up|down|top|bottom|e\d+)$/.test(ctx.args[0] as string)) throw usageError(ctx.action);
    return mutate(ctx, (s, o) => actions.scroll(s, ctx.args[0] as string, o));
  },

  async back(ctx) {
    arity(ctx, 0);
    return mutate(ctx, (s, o) => actions.back(s, { ...o, ...timeoutOpts(ctx) }));
  },

  async forward(ctx) {
    arity(ctx, 0);
    return mutate(ctx, (s, o) => actions.forward(s, { ...o, ...timeoutOpts(ctx) }));
  },

  async reload(ctx) {
    arity(ctx, 0);
    return mutate(ctx, (s, o) => actions.reload(s, { ...o, ...timeoutOpts(ctx) }));
  },

  async dialog(ctx) {
    const answer = ctx.args[0];
    if (answer !== "accept" && answer !== "dismiss") throw usageError(ctx.action);
    if (answer === "dismiss") arity(ctx, 1);
    // Only a connection that saw the dialog open can answer it, and the CLI's ends with its command.
    if (!ctx.deps.page) {
      throw new Error(
        `the CLI dismisses dialogs before each command ends; a dialog the page opened between commands can only be answered in the window or with \`${cliName()} browser close\`; \`${cliName()} mcp --browser\` answers dialogs`,
      );
    }
    const prompt = ctx.args.length > 1 ? ctx.args.slice(1).join(" ") : undefined;
    return mutate(ctx, (s, o) => actions.handleDialog(s, answer === "accept", prompt, o));
  },

  async wait(ctx) {
    arity(ctx, 0);
    const f = ctx.flags;
    const conds: WaitCondition[] = [];
    if (f.text !== undefined) conds.push({ text: f.text });
    if (f.gone !== undefined) conds.push({ gone: f.gone });
    if (f.selector !== undefined) conds.push({ selector: f.selector });
    if (f.url !== undefined) conds.push({ url: f.url });
    if (f.idle) conds.push({ idle: true });
    if (f.load) conds.push({ load: true });
    if (f.clear) conds.push({ clear: true });
    if (f.ms !== undefined) conds.push({ ms: f.ms });
    if (conds.length !== 1) throw new UsageError(`wait takes exactly one condition — usage: ${cliName()} browser ${USAGE.wait}`);
    const cond = conds[0] as WaitCondition;
    const r = await onPage(ctx, (s) =>
      waitFor(s, cond, {
        ...(f.timeout !== undefined ? { timeoutMs: f.timeout } : {}),
        ...(ctx.deps.browser ? { deps: ctx.deps.browser } : {}),
        ...(ctx.deps.signal ? { signal: ctx.deps.signal } : {}),
      }),
    );
    return { json: { ok: true, ...r }, text: `${r.matched} held after ${r.waitedMs} ms` };
  },

  async eval(ctx) {
    if (ctx.args.length === 0) throw usageError(ctx.action);
    let expression = ctx.args.join(" ");
    if (expression === "-") {
      if (!ctx.deps.stdin) throw usageError(ctx.action);
      expression = ctx.deps.stdin();
    }
    expression = expression.trim();
    if (!expression) throw usageError(ctx.action);
    const r = await onPage(ctx, async (s) => handled(ctx, await actions.evaluate(s, expression, actOpts(ctx))));
    const lines = [pretty(r.value)];
    if (r.dialog) lines.push(dialogLine(r.dialog, follow(ctx)));
    return { json: r, text: lines.join("\n") };
  },

  async screenshot(ctx) {
    arity(ctx, 0, 1);
    if (isNoWrite()) throw new Error(`nothing may be written (${envName("NO_WRITE")}), and a screenshot is a file`);
    const stamp = new Date(browserDeps(ctx.deps.browser).now()).toISOString().replace(/[:.]/g, "-");
    // A screenshot shows whatever the page does, a logged-in account included: private, as the profile is.
    const shots = userTmpDir("browser");
    const path = ctx.flags.out !== undefined ? resolve(ctx.deps.cwd ?? process.cwd(), ctx.flags.out) : join(shots, `shot-${stamp}.png`);
    const format = /\.jpe?g$/i.test(path) ? "jpeg" : "png";
    const ref = ctx.args[0];
    const { selector, full } = ctx.flags;
    // Checked here, before a browser is reached for.
    if (ref !== undefined && selector !== undefined) throw new UsageError("a screenshot is of the element a ref or a selector names, not both");
    if ((ref !== undefined || selector !== undefined) && full)
      throw new UsageError("a screenshot is of one element (a ref or a selector) or of the full page, not both");
    if (ref !== undefined) refArg(ctx);
    const bytes = await onPage(ctx, (s) =>
      actions.screenshot(s, {
        format,
        ...(ref !== undefined ? { ref } : {}),
        ...(selector !== undefined ? { selector } : {}),
        ...(full ? { full: true } : {}),
      }),
    );
    if (ctx.flags.out === undefined) ensurePrivateDir(shots);
    else mkdirSync(dirname(path), { recursive: true });
    // Atomic, through a fresh file: an existing one's looser mode is not kept.
    writeFileAtomic(path, bytes, 0o600);
    return { json: { ok: true, path, bytes: bytes.length, format }, text: path, image: { path } };
  },

  async network(ctx) {
    const sub = ctx.args[0] ?? "list";
    if (sub === "list") {
      arity(ctx, 0, 1);
      const entries = listNetwork(currentTarget(ctx));
      const text = entries.length
        ? entries.map((e) => `${e.n}  ${e.method} ${e.status} ${e.url} (${e.mime}, ${e.size} B)`).join("\n")
        : `nothing recorded for this tab — record it with ${follow(ctx).capture}`;
      return { json: { entries }, text };
    }
    if (sub === "get") {
      arity(ctx, 2);
      const n = Number(ctx.args[1]);
      if (!Number.isInteger(n) || n < 1) throw usageError(ctx.action);
      const e = getNetworkEntry(currentTarget(ctx), n);
      if (!e) throw new Error(`no network entry ${n} in this tab's log — ${follow(ctx).networkList}`);
      const text =
        e.json !== undefined
          ? pretty(e.json)
          : e.text !== undefined
            ? e.text
            : `${e.method} ${e.status} ${e.url}: body not kept (${e.bodyTruncated ? `${e.size} B, over the size cap` : (e.error ?? "none")})`;
      return { json: e, text };
    }
    if (sub === "clear") {
      arity(ctx, 1);
      clearNetworkLog(currentTarget(ctx));
      return { json: { ok: true }, text: "cleared this tab's network log" };
    }
    throw usageError(ctx.action);
  },

  async tabs(ctx) {
    const sub = ctx.args[0] ?? "list";
    if (sub === "list") {
      arity(ctx, 0, 1);
      const tabs = await onPage(ctx, (s) => s.listTabs());
      return { json: { tabs }, text: tabLines(tabs) };
    }
    if (sub === "new") {
      arity(ctx, 1, 2);
      const url = ctx.args[1];
      const { tab, challenge } = await onPage(ctx, async (s) => {
        const tab = await s.newTab(url);
        if (url === undefined) return { tab, challenge: undefined };
        // A tab opened on a URL is a navigation like open's: a wall it lands on is said, and exits 3.
        await settle(s, actOpts(ctx));
        return { tab, challenge: await detectChallenge(s) };
      });
      if (challenge === undefined) return { json: tab, text: tabLines([tab]) };
      return {
        json: { ...tab, challenge },
        text: [tabLines([tab]), ...(challenge ? [challengeLine(ctx, challenge)] : [])].join("\n"),
        ...(challenge?.blocking ? { challenged: true } : {}),
      };
    }
    if (sub === "select") {
      arity(ctx, 2);
      const tab = await onPage(ctx, (s) => s.selectTab(ctx.args[1] as string));
      return { json: tab, text: tabLines([tab]) };
    }
    if (sub === "close") {
      arity(ctx, 2);
      const id = ctx.args[1] as string;
      const tabs = await onPage(ctx, async (s) => {
        await s.closeTab(id);
        return s.listTabs();
      });
      return { json: { closed: id, tabs }, text: tabLines(tabs) };
    }
    throw usageError(ctx.action);
  },

  async profile(ctx) {
    const sub = ctx.args[0];
    const name = ctx.flags.profile;
    if (sub === "path") {
      arity(ctx, 1);
      const path = profileDir(name);
      return { json: { path }, text: path };
    }
    if (sub === "import") {
      arity(ctx, 2);
      await assertProfileIdle(ctx, name);
      const r = importProfile(ctx.args[1] as string, { ...(name !== undefined ? { name } : {}), ...(ctx.flags.force ? { force: true } : {}) });
      return { json: r, text: `imported ${r.files} files (${r.bytes} B) from ${r.from} into ${r.to}` };
    }
    if (sub === "reset") {
      arity(ctx, 1);
      await assertProfileIdle(ctx, name);
      const path = profileDir(name);
      const existed = existsSync(path);
      resetProfile(name);
      return { json: { ok: true, path, removed: existed }, text: existed ? `removed ${path}: the next launch starts logged out` : `no profile at ${path}` };
    }
    throw usageError(ctx.action);
  },
};
