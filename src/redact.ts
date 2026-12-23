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

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

function redactValue(name: string, value: string): string {
  const key = decoded(name);
  if (SECRET.test(key)) return NUMBERED.test(key) && /^\d{1,6}$/.test(value) ? value : "REDACTED";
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
  return text.replace(URLS, (url) =>
    url
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1")
      // `&amp;` is `&` in a page: its `;` starts the next parameter.
      .replace(param, (_whole, lead: string, name: string, value: string) => `${lead}${name}=${redactValue(name, value)}`),
  );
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

// What signing an address adds to it, and nothing that could name the page: a
// share token or a session may be all that tells two of them apart.
const SIGNING = /^(?:x-(?:amz|goog|ms|oss|cos)-.+|sig|signature|hmac|policy|expires|key-pair-id|awsaccesskeyid|googleaccessid|hdn\w*)$/i;

/** An address as it stands however often it is signed again: for telling pages apart, never for showing. */
export function withoutSignature(url: string): string {
  return url.replace(PARAM_WHOLE, (whole, lead: string, name: string) => (SIGNING.test(decoded(name)) ? `${lead}${name}=` : whole));
}
