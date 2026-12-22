import { foldTerm, isStopword } from "./text.js";

// ── One-letter words ────────────────────────────────────────────────────────
// "vitamin D", "hepatitis B", "type 2", "Pi 5", "C programming". A word of one
// character says nothing alone, so every reader here drops it — and what is left
// names another subject: a question about vitamin D ranked papers on vitamins A
// and C. It is read with its neighbour instead, as one term.

// Alone between spaces or beside a hyphen: not "l'eau", "don't", "5.2", "5 %"
// written close, "C++" (which TOKEN_RE keeps) or one of the initials "J.R.".
const LABEL_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}_'’.,])";
const LABEL_AFTER = "(?![\\p{L}\\p{M}\\p{N}_'’%+#]|[.,][\\p{L}\\p{N}]|-\\p{N})";
const LABEL = new RegExp(`${LABEL_BEFORE}([A-Za-z\\d])${LABEL_AFTER}`, "gu");
// How far a neighbour is looked for. Longer is no word.
const NEIGHBOUR_CHARS = 64;
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]/u;
// Each is asked at one place and reads one run of letters away from it: searched
// for in the text before a label, the word was looked for from every letter of it.
const WORD_BEFORE = new RegExp(`(?<=([\\p{L}\\p{M}\\p{N}_]{1,${NEIGHBOUR_CHARS}}))[ \\t\\u00a0-]`, "uy");
const WORD_AFTER = new RegExp(`[ \\t\\u00a0-]([\\p{L}\\p{M}\\p{N}_]{1,${NEIGHBOUR_CHARS}})`, "uy");
const LETTER = /\p{L}/u;

/** The word a separator at `at` keeps apart from a label, on one side of it. */
function wordAt(side: RegExp, text: string, at: number): string | undefined {
  if (at < 0) return undefined;
  side.lastIndex = at;
  const word = side.exec(text)?.[1];
  return word && LETTER.test(word) ? word : undefined;
}

/** A one-character word and the neighbour it qualifies. */
interface Label {
  word: string;
  label: string;
  /** "C programming", where it comes first. */
  first: boolean;
}

// In lower case, the letters that are no word of their own in a European
// language: "a", "y", "o" or "z" are, and "à la vitamine c" is about vitamin C.
const LABEL_LOWER = /[b-df-hj-np-tvx]/;

function labelsIn(question: string): Label[] {
  const out: Label[] = [];
  const neighbour = (word: string | undefined): string | undefined => (word && [...word].length > 1 && !isStopword(word) && !CJK.test(word) ? word : undefined);
  for (const m of question.matchAll(LABEL)) {
    const label = m[1]!;
    // "I" is the pronoun, and "Type I" is lost with it.
    if (label === "I" || (/[a-z]/.test(label) && !LABEL_LOWER.test(label))) continue;
    const before = neighbour(wordAt(WORD_BEFORE, question, m.index - 1));
    if (before) {
      out.push({ word: before, label, first: false });
      continue;
    }
    // Before its noun only as a capital: "5 ways", "A guide" and "b sides" are not names.
    const after = /[B-Z]/.test(label) ? neighbour(wordAt(WORD_AFTER, question, m.index + 1)) : undefined;
    if (after) out.push({ word: after, label, first: true });
  }
  return out;
}

const labelText = (l: Label): string => (l.first ? `${l.label} ${l.word}` : `${l.word} ${l.label}`);

/**
 * The terms of a question that a one-character word completes, as it writes
 * them and in its order: `vitamin D`, `type 2`, `C programming`. `keywords`
 * gives the other word alone; a caller that builds a query from it can put
 * these in its place.
 */
export function qualifiedTerms(question: string): string[] {
  const seen = new Set<string>();
  return labelsIn(question.normalize("NFC"))
    .map(labelText)
    .filter((t) => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
}

/** Whether a keyword is one of these terms rather than a single word. */
export const isQualified = (term: string): boolean => /^(?:\S{2,} [a-z\d]|[a-z] \S{2,})$/i.test(term);

/** The word of such a term, without its one-character companion. */
export const qualifiedWord = (term: string): string => (term[1] === " " ? term.slice(2) : term.slice(0, -2));

/** The ranker's key for such a term: folded as any other, the two words a space apart. */
export function qualifiedKeys(question: string): string[] {
  return [...new Set(labelsIn(question.normalize("NFC")).map((l) => labelText({ ...l, word: foldTerm(l.word), label: l.label.toLowerCase() })))];
}

/** Those of `keys` (qualifiedKeys) that `text` holds, once per occurrence. */
export function qualifiedKeysIn(text: string, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const at = key.indexOf(" ");
    const first = at === 1;
    const [label, word] = first ? [key[0]!, key.slice(2)] : [key.slice(at + 1), key.slice(0, at)];
    for (const m of text.matchAll(new RegExp(`${LABEL_BEFORE}${label}${LABEL_AFTER}`, "giu"))) {
      const found = first ? wordAt(WORD_AFTER, text, m.index + 1) : wordAt(WORD_BEFORE, text, m.index - 1);
      if (found !== undefined && foldTerm(found.normalize("NFC")) === word) out.push(key);
    }
  }
  return out;
}
