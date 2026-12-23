// Why a read did not bring the page, as one value a caller can branch on.
//
// It was only ever said in the note, in prose: a 403 left the caller to guess
// between a human check, a sign-in, a paywall and a plain refusal, each of which
// calls for something else — hand the page over, ask for the account, look for a
// free copy, look elsewhere — and a link that is dead behind a site that checks
// everybody looked like a page worth handing over.

import type { HumanCheck, HumanCheckVendor } from "./human-check.js";
import { contactUa, htmlToText, httpJson } from "./fetch.js";
import { collapsedLength, dropElements, METADATA_HIDDEN } from "./html.js";
import { type StandIn, standIn } from "./stand-in.js";

/**
 * - `check`: a human check (Cloudflare, a CAPTCHA…). Another reader, or a person, may get the page.
 * - `sign-in`: it asks for an account.
 * - `paywall`: it is paid for. `text` may hold the part everybody is shown.
 * - `dead`: there is no such page. Nobody can read it; the link is wrong or old.
 * - `refused`: it was refused and nothing says why. Do not read it as one of the others.
 *
 * Not one of them: a throttled or failing server (`rateLimited`, a 5xx, no
 * answer), which says "later" rather than "no".
 */
export type ReadObstacleKind = "check" | "sign-in" | "paywall" | "dead" | "refused";

export interface ReadObstacle {
  kind: ReadObstacleKind;
  /** The status the site answered with: a 200 as well as a 403. */
  status: number;
  /** Where the answer came from, after redirects. */
  finalUrl: string;
  /** Whose check it is, when a human check stands there — of a `dead` page too. */
  by?: HumanCheckVendor;
  /** What it was decided on, for a log. */
  signals: string[];
}

/** The part of a read it is decided on; an ExtractResult fits. */
export interface ObstacleInput {
  status: number;
  finalUrl: string;
  humanCheck?: HumanCheck;
  paywalled?: boolean;
  rateLimited?: boolean;
  obstacle?: ReadObstacle;
}

// "Later", not "no".
const TRANSIENT = new Set([408, 425, 429]);

/** What stands between a read and its page, or undefined when nothing does (or nothing that lasts). */
export function readObstacle(read: ObstacleInput): ReadObstacle | undefined {
  if (read.obstacle) return read.obstacle;
  if (read.rateLimited && !read.humanCheck) return undefined;
  const { status, finalUrl } = read;
  const found = (kind: ReadObstacleKind, ...signals: string[]): ReadObstacle => ({ kind, status, finalUrl, signals });
  if (read.humanCheck) {
    const { by, signals } = read.humanCheck;
    return { ...found("check", ...signals), by };
  }
  if (status === 401) return found("sign-in", "status 401");
  if (status === 402) return found("paywall", "status 402");
  if (status === 404 || status === 410) return found("dead", `status ${status}`);
  if (status >= 400 && status < 500 && !TRANSIENT.has(status)) return found("refused", `status ${status}`);
  if (read.paywalled) return found("paywall", "isAccessibleForFree: false");
  return undefined;
}

/** What a text its page declares paid carries, wherever it is served from. */
export const paidNote = (url: string): string => `${url} declares itself paid content, so this text may be only the part shown before its paywall.`;

// A site's own door, as a path or as a host. In a path it is a whole segment
// (`/login`, `/wp-login.php`, `/customer-login`): inside a longer one it is as
// often a subject (`/blog/login-flow-explained`), and the text has to say so too.
const DOOR = "(?:log-?in|log-?on|sign-?in|sign-?on|sso|connexion|anmelden|idp|saml2?|oauth2?|authenticate|authorize)";
const SIGN_IN_PATH = new RegExp(`/(?:[a-z0-9]{1,12}[-_.])?${DOOR}(?:[-_.](?:page|form|required|redirect|start|gate))?(?:\\.[a-z]{2,5})?(?:/|$)`, "i");
const SIGN_IN_WORD = new RegExp(`[/_.-]${DOOR}(?:[/_.-]|$)`, "i");
const SIGN_IN_HOST = /^(?:accounts|auth|cas|idp|login|signin|sso)\./i;
const PASSWORD_FIELD = /<input\b[^<>]*\btype\s*=\s*["']?password\b/i;

// A form, its help and a cookie notice: no sign-in page says this much.
const SIGN_IN_PAGE_MAX = 5000;
const readsLong = (html: string): boolean =>
  html.length > SIGN_IN_PAGE_MAX && collapsedLength(dropElements(html, METADATA_HIDDEN), 0, undefined, true) > SIGN_IN_PAGE_MAX;

const parsed = (u: string): URL | undefined => {
  try {
    return new URL(u);
  } catch {
    return undefined;
  }
};
const isDoor = (u: URL): boolean => SIGN_IN_HOST.test(u.hostname) || SIGN_IN_PATH.test(u.pathname);

/**
 * What a text supplied for a page is instead of it (see standIn), or undefined
 * when it reads as a page. The sign-in form of a page asked for by its own
 * sign-in address is that page.
 */
export function insteadOf(asked: string, read: { finalUrl: string; text: string; title?: string; html?: string }): StandIn | undefined {
  const [from, to] = [parsed(asked), parsed(read.finalUrl)];
  const found = standIn(read.text, { title: read.title, password: PASSWORD_FIELD.test(read.html ?? ""), door: !!to && isDoor(to) });
  return found?.kind === "sign-in" && from && isDoor(from) ? undefined : found;
}

/**
 * The sign-in page a response is, or undefined. Asked for one page and led to
 * another whose address is a door, with a password to type or a refusal; or
 * refused with a form that asks for a password. A page asked for by its own
 * sign-in address is that page.
 */
export function signInPage(asked: string, res: { url: string; status: number; body?: string }): ReadObstacle | undefined {
  const from = parsed(asked);
  const to = parsed(res.url);
  if (!from || !to || isDoor(from)) return undefined;
  const refused = res.status >= 400 && res.status < 500 && res.status !== 404 && res.status !== 410 && !TRANSIENT.has(res.status);
  const password = PASSWORD_FIELD.test(res.body ?? "");
  const door =
    isDoor(to) ||
    (password && SIGN_IN_WORD.test(to.pathname) && !readsLong(res.body!) && standIn(htmlToText(res.body!), { password, door: true })?.kind === "sign-in");
  const signals = [door ? "sign-in address" : "", password ? "password field" : ""].filter(Boolean);
  // An article moved to `/blog/how-sso-works`, under a header that signs people in, is an article.
  const form = () => password && !readsLong(res.body ?? "");
  if (door ? refused || SIGN_IN_HOST.test(to.hostname) || form() : refused && password)
    return { kind: "sign-in", status: res.status, finalUrl: res.url, signals };
  return undefined;
}

/** What a read led to a sign-in page says of its text. */
export const signInNote = (asked: string, finalUrl: string): string =>
  `${asked} led to a sign-in page (${finalUrl}): this is that page's text, not the one asked for.`;

/**
 * The DOI a publisher's address is made of, or undefined. Stricter than
 * doiFromUrl: a registry asked about a DOI with a page's suffix left on it
 * would call a living article dead, so anything after the DOI, or stuck to it, rules it out.
 */
function wholeDoi(url: string): string | undefined {
  try {
    const m = /\/doi\/(?:(?:abs|full|pdf|epdf|e?pub|book)\/)?(10\.\d{4,9}\/[^/]+)$/i.exec(new URL(url).pathname);
    const doi = m && decodeURIComponent(m[1]!);
    return doi && !NEVER_REGISTERED.test(doi) && !/\.(?:e?pdf|full|abstract|short|html?)$/i.test(doi) ? doi : undefined;
  } catch {
    return undefined;
  }
}

// ACM's library names what has no DOI under this prefix, the one set aside for
// examples: no registry knows them, and the articles are there.
const NEVER_REGISTERED = /^10\.5555\//;

const REGISTRY_TIMEOUT_MS = 5000;
const KEPT = 500;
const answers = new Map<string, boolean>();

/**
 * The DOI of `url` when the DOI registry has none by that name: most likely a
 * mistyped or invented link. A publisher that turns everybody away gives the
 * same 403 for it and for an article. Undefined when it
 * exists, when the address holds no DOI, and when the registry did not say.
 */
export async function unknownDoi(
  url: string,
  opts: { authorizeUrl?: (url: string) => Promise<boolean>; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const doi = wholeDoi(url);
  if (!doi || opts.signal?.aborted) return undefined;
  let missing = answers.get(doi);
  if (missing === undefined) {
    const ask = `https://doi.org/api/handles/${doi.split("/").map(encodeURIComponent).join("/")}?type=URL`;
    if (opts.authorizeUrl && !(await opts.authorizeUrl(ask).catch(() => false))) return undefined;
    // Under the tool's own name: the registry turns away a browser's from anything that is not one.
    const res = await httpJson("GET", ask, undefined, { timeoutMs: REGISTRY_TIMEOUT_MS, retries: 0, userAgent: contactUa(), signal: opts.signal });
    const code = (res?.data as { responseCode?: unknown } | undefined)?.responseCode;
    // 1: it exists. 100: no such handle, which comes with a 404. Anything else is no answer.
    if (code !== 1 && code !== 100) return undefined;
    missing = code === 100;
    if (answers.size >= KEPT) answers.clear();
    answers.set(doi, missing);
  }
  return missing ? doi : undefined;
}

/** Test seam: forget what the registry said. */
export function resetUnknownDois(): void {
  answers.clear();
}
