// A page that answers with a human check — Cloudflare's "verify you are human",
// a Turnstile gate, DataDome, a CAPTCHA — told apart from a page, whatever its
// status code. It used to come back as "status 403", as an empty page (AWS WAF
// answers 202 with no body), or as the check's own text cited as the page's.
//
// The answer to one is a hand-off, never an attempt: nothing here solves a
// check, retries it, or changes how this engine presents itself to get past it.
// The caller is told who asked and where, and may bring the text back from a
// reader it has of its own (readHostPage).
//
// Decided on what the vendor sends in every language — its response header, its
// scripts, its elements — before any wording. Pure: no I/O.

import { type Challenge, type ChallengeKind, type ChallengeSignature, CHALLENGE_SELECTORS, classifyChallenge } from "./browser/challenge.js";
import { dropElements, HIDDEN_ELEMENTS, htmlAttributes, INLINE_TAGS, TAG_RE, tagName } from "./html.js";
import { decodeEntities } from "./entities.js";
import { challengePage, looksLikeJunkExtraction } from "./junk.js";
import { isCheckSpeaking } from "./stand-in.js";
import { challengeUrlVendor } from "./challenge-url.js";

/** Who put the check there: a vendor, or `generic` for one that names nobody. */
export type HumanCheckVendor = ChallengeKind | "aws-waf" | "vercel" | "anubis" | "google";

/** A read stopped by a human check. It says nothing about the page: neither that it is empty nor that it is gone. */
export interface HumanCheck {
  by: HumanCheckVendor;
  /** Where the check answered, after redirects. */
  finalUrl: string;
  /** The status it answered with: 403 as often as 200, 202, 429 or 503. */
  status: number;
  /** What gave it away, for a log. */
  signals: string[];
}

/** The part of a response the decision reads; an HttpResult fits. */
export interface HumanCheckInput {
  url: string;
  status: number;
  body?: string;
  contentType?: string;
  challengedBy?: { by: HumanCheckVendor; signal: string };
}

const CHALLENGE_HEADERS: [string, RegExp, HumanCheckVendor][] = [
  ["cf-mitigated", /^challenge$/i, "cloudflare"],
  ["x-vercel-mitigated", /^challenge$/i, "vercel"],
  ["x-amzn-waf-action", /^(?:challenge|captcha)$/i, "aws-waf"],
];

/** The vendor's own word for it, in a response header: decisive, and there before any body is read. */
export function challengeHeader(headers: { get(name: string): string | null }): { by: HumanCheckVendor; signal: string } | undefined {
  for (const [name, value, by] of CHALLENGE_HEADERS) {
    const got = headers.get(name)?.trim();
    if (got && value.test(got)) return { by, signal: `${name}: ${got}` };
  }
  return undefined;
}

// A check is a small page. Past this the head still holds its scripts.
const SCAN_CHARS = 262_144;
/** Past this much text, what a script or a widget suggests is outweighed: the page is a page. */
const PAGE_TEXT = 1500;

// What only the check's own inline script says. Read from script elements alone,
// so a page quoting one in its text is not one; and a script that carries a
// page's text (a framework's hydration data) comes with that text.
const INLINE: [RegExp, HumanCheckVendor, string][] = [
  [/\b_cf_chl_opt\s*=/, "cloudflare", "_cf_chl_opt"],
  [/\/cdn-cgi\/challenge-platform\/(?:h\/[a-z]\/)?orchestrate\//, "cloudflare", "challenge-platform orchestrate"],
  [/\bcaptcha-delivery\.com\b/, "datadome", "captcha-delivery.com"],
  [/\bgokuProps\s*=/, "aws-waf", "gokuProps"],
  [/\/\.well-known\/vercel\/security\//, "vercel", "vercel security checkpoint"],
];

/** A gate's sentence to its visitor. Not "captcha" alone, which is also a topic. */
const GATE_PHRASE =
  /\b(?:verify(?:ing)?|confirm|prove) (?:that )?(?:you are|you're) (?:a )?human\b|\bverifying you are human\b|\bare you (?:a )?(?:human|robot)\b|\bchecking your browser\b|\bverif(?:iez|ier|ication) que vous etes (?:un )?humain\b|\bbestatigen sie, dass sie ein mensch sind\b|\bverifi(?:que|car|ca) que (?:usted )?(?:es|eres) (?:un )?humano\b|人間であることを(?:確認|検証)|请(?:验证|确认)您是真人|請(?:驗證|確認)您是(?:人類|真人)/i;

/** Read as written and without accents: "Vérifiez" is "Verifiez", but a kana loses its voicing mark with them. */
const asksTheVisitor = (text: string): boolean => GATE_PHRASE.test(text) || GATE_PHRASE.test(text.normalize("NFD").replace(/\p{M}/gu, ""));

interface PageScan {
  sig: ChallengeSignature;
  text: string;
  /** The title and the text, a line per block: what `wordedAsCheck` reads. */
  lines: () => string;
  /** Vendors named by an inline script. */
  inline: { by: HumanCheckVendor; signal: string }[];
  /** A field to type in: the page is a form that carries a check, not a check. */
  form: boolean;
}

const TYPED_INPUT = new Set(["", "text", "email", "password", "search", "tel", "url", "number"]);

function scan(res: HumanCheckInput): PageScan {
  const html = (res.body ?? "").slice(0, SCAN_CHARS);
  const scriptUrls: string[] = [];
  const frameUrls: string[] = [];
  const selectors = new Set<string>();
  const inline: PageScan["inline"] = [];
  let form = false;
  // As a browser reads it: what a comment or a script holds is no element. Each
  // is stepped over whole, so none of it is read twice; the close of one that
  // never comes is looked for once, not once per opener (32,000 `<script>` in
  // the scanned part cost a second and a half).
  const next = new RegExp(`<!--|${TAG_RE.source}`, "g");
  const scriptEnd = /<\/script(?=[\s/>])/gi;
  let openComment = false;
  let openScript = false;
  for (let m = next.exec(html); m; m = next.exec(html)) {
    const tag = m[0];
    if (tag === "<!--") {
      const end = openComment ? -1 : html.indexOf("-->", m.index + 2);
      if (end < 0) openComment = true;
      else next.lastIndex = end + 3;
      continue;
    }
    if (tag[1] === "/" || tag[1] === "!" || tag[1] === "?") continue;
    const name = tagName(tag);
    const attrs = htmlAttributes(tag);
    if (name === "script" && !openScript) {
      const from = next.lastIndex;
      scriptEnd.lastIndex = from;
      const end = scriptEnd.exec(html)?.index;
      const src = attrs.get("src");
      if (src) scriptUrls.push(src);
      else if (!/json/i.test(attrs.get("type") ?? "")) {
        const code = html.slice(from, end);
        for (const [re, by, signal] of INLINE) if (re.test(code)) inline.push({ by, signal });
      }
      if (end === undefined) openScript = true;
      else next.lastIndex = end;
    } else if (name === "iframe") frameUrls.push(attrs.get("src") ?? "");
    else if (name === "textarea" || (name === "input" && TYPED_INPUT.has((attrs.get("type") ?? "").toLowerCase()))) form = true;
    const id = attrs.get("id");
    if (name === "script" && id === "anubis_challenge") inline.push({ by: "anubis", signal: "anubis_challenge" });
    const classes = attrs.get("class");
    if (!id && !classes) continue;
    for (const s of CHALLENGE_SELECTORS) {
      if (s[0] === "#" ? id === s.slice(1) : s[0] === "." && classes?.split(/\s+/).includes(s.slice(1))) selectors.add(s);
    }
  }
  const title = decodeEntities(/<title[^<>]*>([^<]*)/i.exec(html)?.[1] ?? "").trim();
  const shown = dropElements(html, HIDDEN_ELEMENTS);
  const text = decodeEntities(shown.replace(TAG_RE, " ")).replace(/\s+/g, " ").trim();
  const lines = () => `${title}\n${decodeEntities(shown.replace(/\s+/g, " ").replace(TAG_RE, (tag) => (INLINE_TAGS.has(tagName(tag)) ? "" : "\n")))}`;
  return {
    sig: { url: res.url, title, text, frameUrls: frameUrls.filter(Boolean), scriptUrls, selectors: [...selectors], status: res.status },
    text,
    lines,
    inline,
    form,
  };
}

/**
 * Whether a challenge the browser's classifier found is a check a human (or
 * another reader) may get past, rather than a plain refusal: a blocked status on
 * an almost empty page, or a vendor's denial, asks nobody anything.
 */
export function asksForAHuman(c: Challenge): boolean {
  return c.blocking && !c.signals.every((s) => /^status \d+ with almost no text$|^Access Denied \+ Reference #$|^edgesuite\.net$/.test(s));
}

// Signals read off the page's words, which a page about checks has too, and tags
// an ordinary page of a protected site carries.
const WORDED = /^title "| mentions "|^Press & Hold$|^Incapsula incident ID$|^edgesuite\.net$/;
const TAGGED = /^\/cdn-cgi\/challenge-platform\/$| (?:script|cookie)$|^_Incapsula_Resource$/;

/**
 * Whether what gave a check away is on the page however it is worded: an
 * element, a frame, an address. Without one, on an answer that calls itself a
 * success, the words decide, and they must be all the page says: a forum
 * question titled "Stuck on Checking your browser" is a page.
 */
export function provenByMarkup(signals: readonly string[]): boolean {
  return signals.some((s) => !WORDED.test(s) && !TAGGED.test(s));
}

/** Cloudflare's firewall block, which shares its title and its vendor with the old CAPTCHA page. */
const DENIED = /\bsorry, you have been blocked\b|\byou are unable to access\b/i;

/**
 * The human check a response is, or undefined when it is a page (or a plain
 * failure). Holds for any status and for an empty body, and is silent on a page
 * that merely loads a vendor's script, embeds a Turnstile in a form, or writes
 * about Cloudflare.
 */
export function detectHumanCheck(res: HumanCheckInput): HumanCheck | undefined {
  const found = (by: HumanCheckVendor, ...signals: string[]): HumanCheck => ({ by, finalUrl: res.url, status: res.status, signals });
  if (res.challengedBy) return found(res.challengedBy.by, res.challengedBy.signal);
  const parked = challengeUrlVendor(res.url);
  if (parked) return found(parked, "challenge address");
  const body = res.body ?? "";
  if (!body.trim()) return undefined;
  if (!/\bhtml\b/i.test(res.contentType ?? "") && !/^\s*<(?:!doctype|html|head|body|title|script)\b/i.test(body)) {
    return res.contentType && !/^text\//i.test(res.contentType) ? undefined : inText(body, () => body, res.status, found);
  }
  const page = scan(res);
  const small = page.text.length < PAGE_TEXT;
  if (small && page.inline.length) return found(page.inline[0]!.by, ...page.inline.map((x) => x.signal));
  if (DENIED.test(page.text)) return undefined;
  const c = classifyChallenge(page.sig);
  const succeeded = res.status >= 200 && res.status < 300;
  if (c && small && !page.form && asksForAHuman(c) && (!succeeded || provenByMarkup(c.signals) || isCheckSpeaking(page.lines()))) {
    // A tag of the vendor on a blocked page is on every page of a protected
    // site, its real 403 included; and a bare mention of "captcha" is a topic.
    const loose = c.signals.every((s) => s === "/cdn-cgi/challenge-platform/" || / mentions "captcha"$/.test(s));
    if (!loose) return found(c.kind, ...c.signals);
  }
  // A widget on a page that holds nothing but the request to use it.
  if (c && small && !page.form && asksTheVisitor(`${page.sig.title}\n${page.text}`) && (!succeeded || isCheckSpeaking(page.lines(), "a widget")))
    return found(c.kind, ...c.signals);
  return inText(page.text, page.lines, res.status, found, page.sig.title, page.form);
}

/**
 * The check a page's text is, by its template's wording: what is left when the
 * reader kept no markup. On a success the text must say nothing else.
 */
function inText(
  text: string,
  lines: () => string,
  status: number,
  found: (by: HumanCheckVendor, ...signals: string[]) => HumanCheck,
  title = "",
  form = false,
): HumanCheck | undefined {
  const itself = () => status < 200 || status >= 300 || isCheckSpeaking(lines());
  const template = challengePage(text) ?? challengePage(title);
  if (template) return itself() ? found(/proof-of-work/.test(template) ? "anubis" : "generic", template) : undefined;
  // A page with a form of its own asks for more than a check: it is that form.
  if (form) return undefined;
  const junk = looksLikeJunkExtraction(text);
  if (junk !== "anti-bot interstitial" || DENIED.test(text) || /\baccess denied\b/i.test(text) || !itself()) return undefined;
  return found("generic", junk);
}

/**
 * What a read says about the check that stopped it: enough for an agent to act
 * on. `lead` is the failure as it was always worded.
 */
export function humanCheckNote(lead: string, check: HumanCheck): string {
  const who = check.by === "generic" ? "an anti-bot challenge" : `${/^[aeiou]/.test(check.by) ? "an" : "a"} ${check.by} challenge`;
  return `${lead}: ${who} stands in front of the page. This is not the page's text, and asking again will not change it — read the page with your own web tools, or let a person open it.`;
}
