// The `--refresh` / `--offline` switches, apart from the cache that defined
// them: the HTTP client, the search rungs and the forge client have to honour
// offline too, and the cache is built on top of all three.

/** How the cache behaves for this run. Both default to off. */
export interface CacheMode {
  /** Ignore any stored entry and re-fetch. The fresh result is still written. */
  refresh: boolean;
  /**
   * Never touch the network. Serve what is on disk however stale, and return an
   * honest note on a genuine miss rather than an empty page — a hole the caller
   * cannot distinguish from "this URL has nothing on it" is worse than a refusal.
   *
   * It holds for every HTTP client of this engine (httpGet, httpJson,
   * fetchAndExtract, the search rungs, the forge client) and every program it
   * runs to reach the network (git, gh, yt-dlp, npx, docker, a browser on a
   * public page, another agent's search or reader),
   * not only for the page cache. A service on this machine (Ollama, Qdrant) is
   * not the network and is still asked; one that answers from the web (SearXNG,
   * Firecrawl) is not.
   */
  offline: boolean;
}

let mode: CacheMode = { refresh: false, offline: false };

const onlineAgain: (() => void)[] = [];

/**
 * Run `forget` each time offline mode is left: what a memo learned while no
 * network could be asked ("npm holds no such package") says nothing of after,
 * and a server that read one document offline would do without for good.
 */
export function whenOnlineAgain(forget: () => void): void {
  onlineAgain.push(forget);
}

function change(next: CacheMode): void {
  const left = mode.offline && !next.offline;
  mode = next;
  if (left) for (const forget of onlineAgain) forget();
}

/** Declare `--refresh` / `--offline` for this process. */
export function setCacheMode(next: Partial<CacheMode>): void {
  change({ ...mode, ...next });
}

/** What the two switches are set to right now. */
export function cacheMode(): CacheMode {
  return { ...mode };
}

/** Test seam: back to plain caching. */
export function resetCacheMode(): void {
  change({ refresh: false, offline: false });
}

const LOOPBACK_HOST = /^(?:localhost|(?:.+\.)?localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Why `url` may not be requested now, or undefined when it may: offline mode is
 * on and the host is not this machine. An unparsable URL is left to the caller,
 * whose own error says more.
 */
export function offlineRefusal(url: string): string | undefined {
  if (!mode.offline) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  return LOOPBACK_HOST.test(host) ? undefined : `offline: ${host} was not asked`;
}
