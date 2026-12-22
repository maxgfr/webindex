// The address of a challenge, and whose it is. A leaf: walls.ts publishes
// challengeUrl, human-check.ts reads the vendor.

// Where a read lands when the host put a challenge in front of the page: the
// path of an anti-bot interstitial, an "abuse detection" apology or a CAPTCHA
// gate, never of a document. Matched on the path (and the query, where some
// vendors put their marker), so a page ABOUT CAPTCHAs is not one.
const CHALLENGE_URLS: [RegExp, ChallengeUrlVendor][] = [
  [/\/apology_objects?\//i, "akamai"], // fda.gov and other Akamai-fronted sites: abuse-detection-apology.html
  [/\/abuse[-_]detection\b/i, "generic"],
  [/\/verify[-_]human\//i, "generic"], // developer.apple.com/forums/verify-human/verify.html
  [/\/cdn-cgi\/challenge-platform\//i, "cloudflare"],
  [/[?&]__cf_chl_\w*=/i, "cloudflare"],
  [/\/\.within\.website\/x\/cmd\/anubis\//i, "anubis"],
  [/\/\.well-known\/sgcaptcha\b/i, "generic"], // SiteGround
  [/\/_incapsula_resource\b/i, "imperva"],
  [/\/distil_r_(?:captcha|blocked)\b/i, "generic"], // Distil
  [/\/px\/captcha(?:-v\d+)?\//i, "perimeterx"], // skyscanner.fr/sttc/px/captcha-v2/index.html
  // A gate at the site's root; anywhere deeper (/wiki/CAPTCHA) it is a topic.
  [/^\/(?:captcha|bot[-_]?check|are[-_]you[-_](?:a[-_])?(?:human|robot))(?:\/|\.html?\b|$|\?)/i, "generic"],
];
export type ChallengeUrlVendor = "akamai" | "cloudflare" | "anubis" | "imperva" | "perimeterx" | "google" | "generic";

// Google's own gates (`/sorry/index?continue=…`, `/sgsync?…`): plain words
// anywhere else, so only on a Google host.
const GOOGLE_HOST = /(?:^|\.)google\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const GOOGLE_GATE = /^\/(?:sorry|sgsync)(?:\/|\?|$)/i;

/**
 * "anti-bot challenge page" when a URL is where a host parks a request it will
 * not serve — the address a blocked read was redirected to — or undefined. A
 * read that ends there did not reach the page it asked for, whatever its status.
 */
export function challengeUrl(url: string): string | undefined {
  return challengeUrlVendor(url) ? "anti-bot challenge page" : undefined;
}

/** Whose challenge `challengeUrl` recognised; `generic` when its address names no vendor. */
export function challengeUrlVendor(url: string): ChallengeUrlVendor | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const target = `${u.pathname}${u.search}`;
  if (GOOGLE_GATE.test(target) && GOOGLE_HOST.test(u.hostname)) return "google";
  return CHALLENGE_URLS.find(([re]) => re.test(target))?.[1];
}
