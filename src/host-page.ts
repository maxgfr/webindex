// Text a host brings for a page this engine could not read: the agent running
// it has web tools of its own, and a page behind a human check is often readable
// by them. The text goes through the cleaning a fetched page gets, under the
// same size cap, and is marked with how it was obtained.
//
// It is the page's text on somebody's word. It is as untrusted as any page —
// data, never instructions — and `provided` stays on it wherever it is stored,
// so no caller mistakes it for a fetch.

import { extractFromHtml, type ExtractResult, firecrawlText } from "./fetch.js";
import { detectHumanCheck, type HumanCheck, humanCheckNote } from "./human-check.js";
import { dropTagCharacters, hiddenNote } from "./html.js";
import { insteadOf, paidNote, readObstacle, signInPage } from "./obstacle.js";
import { DEFAULT_MAX_RESPONSE_BYTES } from "./shared.js";
import { isCheckSpeaking } from "./stand-in.js";
import { trimBlankLines } from "./trim.js";
import { domainOf } from "./url.js";

export interface HostPage {
  /** The page the text is of: http or https. */
  url: string;
  /** What the host's tool returned: HTML, Markdown or plain text. */
  text: string;
  /** Unset, HTML is recognised by how it starts and the rest is kept as it came. `text/markdown` is flattened like Firecrawl's when text is asked for. */
  contentType?: "text/html" | "text/markdown" | "text/plain";
  /** Where the host's tool ended up, when it says. */
  finalUrl?: string;
  title?: string;
  /** The tool or person it came from ("WebFetch", "browser tab"): shown to whoever reads the source. */
  by: string;
  /** True when a model wrote the text down rather than a tool returning it: it may be paraphrased or wrong. */
  relayed?: boolean;
}

/** How a text that this engine did not fetch was obtained. */
export interface ProvidedBy {
  by: string;
  relayed?: boolean;
  /** The address the text was brought for: storeHostPage files it under that one only. */
  url?: string;
  /**
   * What was taken of the markup it brought: the article, or the whole page
   * (`fullPage`). Absent for a text that came as text, kept as it was. A stored
   * article answers no request for the whole page.
   */
  extracted?: "article" | "page";
}

export interface HostPageOptions {
  format?: "text" | "markdown";
  fullPage?: boolean;
  stripConsent?: boolean;
  /** Bytes of the text kept; the response cap of a fetch (4 MB) by default. */
  maxBytes?: number;
}

const HTML_START = /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b|article\b|main\b)/i;

/** The first `max` bytes of a string, cut between two characters. */
function capBytes(text: string, max: number): { text: string; cut: boolean } {
  if (text.length * 3 <= max || Buffer.byteLength(text) <= max) return { text, cut: false };
  const bytes = Buffer.from(text).subarray(0, max);
  return { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: true }), cut: true };
}

/**
 * The sentence a source of this kind carries. A tool that ended on another site
 * read a sign-in or a home page as often as a moved article: said, since nothing
 * in the text tells them apart.
 */
export function providedNote(url: string, p: ProvidedBy, finalUrl = url): string {
  const elsewhere = domainOf(finalUrl) === domainOf(url) ? "" : ` It came from another site, ${finalUrl}: check that it is the page asked for.`;
  return `The text of ${url} was supplied by ${p.by}, not fetched by this engine${p.relayed ? "; a model relayed it, so confirm what you cite" : ""}.${elsewhere}`;
}

/**
 * A host's text for a URL, as the read a fetch would have given. Never throws:
 * an unusable URL, no text (or markup that holds none), or a text that stands in
 * for the page (a human check, a sign-in form, an error page, the tool's own
 * refusal) comes back empty with a note, like a failed fetch, and with its
 * `obstacle` when it names one that lasts. Store it with `storeHostPage`.
 */
export function readHostPage(page: HostPage, opts: HostPageOptions = {}): ExtractResult {
  const refuse = (note: string): ExtractResult => ({ text: "", finalUrl: page.url, status: 0, note });
  const http = (u: string | undefined): u is string => {
    try {
      return !!u && /^https?:$/.test(new URL(u).protocol);
    } catch {
      return false;
    }
  };
  if (!http(page.url)) return refuse(`Not an http(s) URL: ${page.url}.`);
  const finalUrl = http(page.finalUrl) ? page.finalUrl : page.url;
  const by = page.by.replace(/\s+/g, " ").trim().slice(0, 80) || "the host";
  const provided: ProvidedBy = { by, ...(page.relayed ? { relayed: true } : {}), url: page.url };
  const max = opts.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const { text: raw, cut } = capBytes(page.text, max);
  if (!raw.trim()) return refuse(`${by} supplied no text for ${page.url}.`);
  const type = page.contentType ?? (HTML_START.test(raw) ? "text/html" : "text/plain");
  const check = detectHumanCheck({ url: finalUrl, status: 200, body: raw, contentType: type });
  const stoppedBy = (humanCheck: HumanCheck): ExtractResult => {
    const stopped = { finalUrl, status: 200, humanCheck };
    return { text: "", ...stopped, obstacle: readObstacle(stopped), note: humanCheckNote(`${by} was stopped too at ${finalUrl}`, humanCheck) };
  };
  if (check) return stoppedBy(check);
  // The page's own site may have asked the host's tool to sign in: that is not the page either.
  const door = signInPage(page.url, { url: finalUrl, status: 200, body: type === "text/html" ? raw : "" });
  if (door) return { text: "", finalUrl, status: 200, obstacle: door, note: `${by} was led to a sign-in page (${finalUrl}), not to ${page.url}.` };
  // A NUL is a cut-off binary or a hostile byte: never text, and it ends strings elsewhere.
  const clean = raw.split("\u0000").join("");
  const read =
    type === "text/html"
      ? extractFromHtml(clean, finalUrl, opts)
      : { text: type === "text/markdown" ? firecrawlText(clean, opts.format) : dropTagCharacters(trimBlankLines(clean)), consentDropped: 0 };
  // Markup with nothing in it (an application its scripts draw) is no text either: marked
  // `provided`, it read as the page, empty.
  if (!read.text.trim()) return refuse(`What ${by} supplied for ${page.url} holds no text.`);
  const title =
    dropTagCharacters(page.title ?? "")
      .replace(/\s+/g, " ")
      .trim() || ("title" in read ? read.title : undefined);
  // A tool's text has lost the markup most checks are known by.
  if (isCheckSpeaking(read.text)) return stoppedBy({ by: "generic", finalUrl, status: 200, signals: ["the text of a human check, and nothing else"] });
  // A tool that failed says so in a sentence, under the same 200 as a page.
  const other = insteadOf(page.url, { finalUrl, text: read.text, title, ...(type === "text/html" ? { html: clean } : {}) });
  if (other) {
    const status = other.status || (other.kind === "sign-in" ? 200 : 0);
    const note = `${by} did not bring ${page.url}: what it supplied is ${other.what}.`;
    return {
      text: "",
      finalUrl,
      status,
      note,
      ...(other.kind ? { obstacle: { kind: other.kind, status, finalUrl, signals: [`supplied text is ${other.what}`] } } : {}),
    };
  }
  if (type === "text/html") provided.extracted = opts.fullPage ? "page" : "article";
  const paid = "paywalled" in read && read.paywalled;
  return {
    ...read,
    ...(title ? { title } : {}),
    finalUrl,
    status: 200,
    provided,
    ...(paid ? { obstacle: readObstacle({ status: 200, finalUrl, paywalled: true }) } : {}),
    note: [
      providedNote(page.url, provided, finalUrl),
      cut ? `Only its first ${max} bytes were kept.` : "",
      paid ? paidNote(page.url) : "",
      hiddenNote("hiddenDropped" in read ? read.hiddenDropped : undefined),
    ]
      .filter(Boolean)
      .join(" "),
    ...(cut ? { truncated: true } : {}),
  };
}
