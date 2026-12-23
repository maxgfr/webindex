// Signed links and credentials stay out of what is printed, written or handed
// to another program as an argument: an address may carry `?signature=…`,
// `X-Amz-…`, a token or `user:password@`, and an output gets pasted, committed
// and shared.

// The scheme is bounded, or a long dotted word would be read again from each of its parts.
const URLS = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>`\\]+/gi;
const WHOLE = /^[a-z][a-z0-9+.-]{0,30}:\/\/\S+$/i;
const PARAM = /([?&#;])([^=&#;?\s]+)=([^&#;\s)\]]+)/g;
// An address alone on its own has no `)` or `]` around it to stop at.
const PARAM_WHOLE = /([?&#;])([^=&#;?\s]+)=([^&#;\s]+)/g;
/** Words of a parameter's name that say its value grants access. */
const SECRET =
  /^x-(?:amz|goog|ms|oss|cos)-|(?:^|[-_.])(?:sig|sign|signature|hmac|token|auth|authorization|key|secret|password|passwd|pwd|pass|jwt|session|sid|credentials?|policy|ticket|hdn\w*)(?:$|[-_.])|(?:token|secret|signature|password|apikey|accesskey|keyid|sessionid|authkey)$/i;
/** Names that also number things: `?session=42` is a talk of a conference. */
const NUMBERED = /^(?:key|session|sid|ticket)$/i;
/** Names of a signature that a page also gives to what it shows: `?policy=12`, `?sign=leo`. */
const SIGNATURE_LIKE = /^(?!x-)(?:.*[-_.])?(?:sig|sign|signature|hmac|policy)(?:[-_.]id)?$/i;
/** A word or a number, or a few of them joined: no signature is that plain. */
const PLAIN = /^(?:[A-Z]?[a-z]{1,15}|[A-Z]{1,5}|\d{1,8})(?:[-_.+ ](?:[A-Z]?[a-z]{1,15}|\d{1,8})){0,5}$/;

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

function redactValue(name: string, value: string, signs: (name: string) => boolean): string {
  const key = decoded(name);
  if (SECRET.test(key)) {
    if (NUMBERED.test(key) && /^\d{1,6}$/.test(value)) return value;
    // Alone, and plain, it chooses the page; where a whole scheme stands (see withoutSignature) it signs it.
    return SIGNATURE_LIKE.test(key) && PLAIN.test(decoded(value)) && !signs(key) ? value : "REDACTED";
  }
  // An address inside the address: `?url=https%3A%2F%2F…%3Fsignature%3D…`.
  if (!/%3A%2F%2F/i.test(value)) return value;
  const inner = decoded(value);
  const kept = redactUrls(inner);
  return kept === inner ? value : encodeURIComponent(kept);
}

/**
 * `text` with the secret part of every URL in it replaced: the value of a
 * signature, token or key by `REDACTED`, in the query and the fragment, and
 * `user:password@` dropped. Any other URL comes back as it was.
 */
export function redactUrls(text: string): string {
  const param = WHOLE.test(text) ? PARAM_WHOLE : PARAM;
  return text.replace(URLS, (url) => {
    let added: RegExp[] | undefined;
    const signs = (name: string) => (added ??= addedBySigning(url)).some((adds) => adds.test(name));
    return (
      url
        .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1")
        // `&amp;` is `&` in a page: its `;` starts the next parameter.
        .replace(param, (_whole, lead: string, name: string, value: string) => `${lead}${name}=${redactValue(name, value, signs)}`)
    );
  });
}

// The page's own words and links, what a walk has still to fetch, and what a
// site is asked with: not what a read says of itself.
const AS_IT_CAME: ReadonlySet<string> = new Set(["text", "html", "links", "pending", "etag", "lastModified"]);

function mapStrings(value: unknown, change: (s: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, change));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, AS_IT_CAME.has(k) ? v : mapStrings(v, change)]));
}

/**
 * A read as it is shown and as it is kept: the same, with redactUrls over every
 * address that says where it came from (`finalUrl`, `canonical`, the note, the
 * obstacle…). In memory a read keeps the addresses that open its page.
 */
export const shownRead = <T extends object>(read: T): T => mapStrings(read, redactUrls) as T;

/** A kept read, for the caller that has its address: that one is given back whole where shownRead masked it. */
export function readFrom<T extends object>(url: string, kept: T): T {
  const shown = redactUrls(url);
  return shown === url ? kept : (mapStrings(kept, (s) => (s === shown ? url : s)) as T);
}

// What signing an address adds to it, one scheme after the other. A name alone
// proves nothing — `?policy=12`, `?signature=…` may be all that tells two pages
// apart — so what a scheme adds is left out only where the whole of it stands.
const SIGNING: { whole: RegExp[]; adds: RegExp }[] = [
  // S3, Google Cloud Storage and Alibaba OSS, version 4.
  ...["amz", "goog", "oss"].map((cloud) => ({
    whole: [new RegExp(`^x-${cloud}-signature$`, "i"), new RegExp(`^x-${cloud}-credential$`, "i")],
    adds: new RegExp(`^x-${cloud}-(?:algorithm|credential|date|expires|signedheaders|signature|signature-version|security-token)$`, "i"),
  })),
  // The same three before that, and CloudFront.
  {
    whole: [/^signature$/i, /^(?:expires|policy)$/i, /^(?:key-pair-id|awsaccesskeyid|googleaccessid|ossaccesskeyid)$/i],
    adds: /^(?:signature|expires|policy|key-pair-id|awsaccesskeyid|googleaccessid|ossaccesskeyid)$/i,
  },
  // Azure Storage.
  { whole: [/^sig$/i, /^sv$/i, /^s[ei]$/i], adds: /^(?:sig|st|se|skt|ske)$/i },
];
/** Akamai's token: one parameter, whose value ends in its signature. */
const AKAMAI = /([?&](?:hdn\w*|__token__)=)[^&#\s]*\bhmac(?:=|%3D)[^&#\s]*/gi;

/** The names of what a signature added to `url`, scheme by scheme: none, unless the whole of one stands there. */
function addedBySigning(url: string): RegExp[] {
  const names = [...url.matchAll(PARAM_WHOLE)].map((m) => decoded(m[2]!));
  return SIGNING.filter(({ whole }) => whole.every((part) => names.some((n) => part.test(n)))).map(({ adds }) => adds);
}

/** An address as it stands however often it is signed again: for telling pages apart, never for showing. */
export function withoutSignature(url: string): string {
  const added = addedBySigning(url);
  return url
    .replace(AKAMAI, "$1")
    .replace(PARAM_WHOLE, (all, lead: string, name: string) => (added.some((adds) => adds.test(decoded(name))) ? `${lead}${name}=` : all));
}
