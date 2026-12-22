import { type ChildProcess, type SpawnOptions, spawn as nodeSpawn } from "node:child_process";
import { type FileHandle, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { askHuman, type HumanAnswer, type HumanAskPage, notifyHumanDone } from "../ask.js";
import { env as brandEnv } from "../brand.js";
import { CdpClient } from "./cdp.js";
import { type BrowserBinary, type BrowserKind, detectBrowserBinary } from "./detect.js";
import * as discovery from "./discovery.js";
import { hasSystemKeyring } from "./profile.js";
import { pidAlive } from "./state.js";

// The seams later tasks fake in tests. Everything here is resolved lazily, in
// defaultBrowserDeps(), so importing this module has no side effect.

/** The slice of a child process the launcher uses. */
export interface SpawnedProcess {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  /** A binary that cannot be started emits this instead of "exit"; unheard, it would crash the process. */
  on(event: "error", listener: (err: Error) => void): unknown;
  unref(): void;
}

/** The slice of node:fs/promises the state and launch code use. */
export interface BrowserFs {
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  writeFile(path: string, data: string | Uint8Array, opts?: { mode?: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, opts?: { recursive?: boolean; mode?: number }): Promise<unknown>;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; mtimeMs: number; size: number }>;
  /** `open(path, "wx")` is how the lock file is created: it fails if the file exists. */
  open(path: string, flags: string, mode?: number): Promise<Pick<FileHandle, "writeFile" | "close">>;
}

export interface BrowserDeps {
  spawn(cmd: string, args: string[], opts: SpawnOptions): SpawnedProcess;
  fs: BrowserFs;
  now(): number;
  sleep(ms: number): Promise<void>;
  connectCdp(wsUrl: string): Promise<CdpClient>;
  discovery: typeof discovery;
  /** Which browser to launch when no binary is named (`detectBrowserBinary`): of that `kind` only, when one is given. */
  detectBrowser(kind?: BrowserKind): BrowserBinary | null;
  /** Signal a process we launched in an earlier call, known only by its pid. */
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Whether the process `pid` is still running: closing waits on it. */
  alive(pid: number): boolean;
  /** Reads `WEBINDEX_<name>` (brand-aware), like the rest of the library. */
  env(name: string): string | undefined;
  platform: NodeJS.Platform;
  /** Whether the system keychain (macOS) or keyring (Linux) can answer (hasSystemKeyring). */
  hasKeyring(): boolean;
  /** Ask the person before a handoff brings the browser forward (askHuman). */
  askHuman(pages: HumanAskPage[]): Promise<HumanAnswer>;
  /** Tell the person, in a notification, that they got past `cleared` of `total` pages (notifyHumanDone). */
  notifyHuman(cleared: number, total: number): Promise<boolean>;
}

export function defaultBrowserDeps(): BrowserDeps {
  return {
    spawn: (cmd, args, opts): ChildProcess => nodeSpawn(cmd, args, opts),
    fs: { readFile, writeFile, rename, mkdir, rm, stat, open },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    connectCdp: (wsUrl) => CdpClient.connect(wsUrl),
    discovery,
    detectBrowser: (kind) => detectBrowserBinary(kind ? { kind } : {}),
    kill: (pid, signal) => void process.kill(pid, signal),
    alive: pidAlive,
    env: (name) => brandEnv(name),
    platform: process.platform,
    hasKeyring: () => hasSystemKeyring(),
    askHuman: (pages) => askHuman(pages),
    notifyHuman: (cleared, total) => notifyHumanDone(cleared, total),
  };
}

/** The defaults with `own` laid over them: what every entry point taking `deps?` runs with. */
export function browserDeps(own?: Partial<BrowserDeps>): BrowserDeps {
  return { ...defaultBrowserDeps(), ...own };
}
