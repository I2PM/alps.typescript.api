/**
 * Language tags in the case Jena gives them (LangTagX.formatLanguageTag in Jena 6): a tag that is well-formed by
 * RFC 5646, as Jena's parser reads it, is written in the RFC's case (language lowercase, script titlecase, region
 * uppercase, the rest lowercase); any other tag by the basic rule (first subtag lowercase, then two letters
 * uppercase, four titlecase, others lowercase, all lowercase after a one-letter subtag); a tag neither can read is
 * kept as it is.
 *
 * The JavaScript RDF parsers lowercase every language tag, so this gives the case from the lowercase tag. That is
 * the same as Jena's except for tags that neither rule reads (such as `EN_US`), which Jena keeps in their original
 * case.
 */

class LangTagError extends Error {}

const REGULAR = ["art-lojban", "cel-gaulish", "no-bok", "no-nyn", "zh-guoyu", "zh-hakka", "zh-min", "zh-min-nan", "zh-xiang"];
const IRREGULAR_I = ["i-ami", "i-bnn", "i-default", "i-enochian", "i-hak", "i-klingon", "i-lux", "i-mingo", "i-navajo",
  "i-pwn", "i-tao", "i-tay", "i-tsu"];
const IRREGULAR = ["en-GB-oed", ...IRREGULAR_I, "sgn-BE-FR", "sgn-BE-NL", "sgn-CH-DE"];
const GRANDFATHERED = new Set([...IRREGULAR, ...REGULAR].map((t) => t.toLowerCase()));
const SIGN_LANGUAGES = new Map(["sgn-BE-FR", "sgn-BE-NL", "sgn-CH-DE"].map((t) => [t.toLowerCase(), t]));

const isAlphaChar = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isDigit = (c: string) => c >= "0" && c <= "9";
const isAlphaNumChar = (c: string) => isAlphaChar(c) || isDigit(c);
const lower = (s: string) => s.toLowerCase();
const upper = (s: string) => s.toUpperCase();
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

function fail(): never {
  throw new LangTagError();
}

function check(s: string, start: number, end: number, ok: (c: string) => boolean): void {
  for (let i = start; i < end; i++) if (!ok(s[i])) fail();
}

function all(s: string, start: number, end: number, ok: (c: string) => boolean): boolean {
  for (let i = start; i < end; i++) if (!ok(s[i])) return false;
  return true;
}

/** Index of the next '-' or -1 (Jena's segmentNextFinish). */
function nextFinish(s: string, n: number, idx: number): number {
  if (idx === -1 || idx === n) return -1;
  for (; idx < n; idx++) {
    if (s[idx] === "-") {
      if (idx === n - 1) fail();
      return idx;
    }
  }
  return -1;
}

const segmentLength = (n: number, idx: number, idx2: number) => (idx < 0 ? -1 : idx2 < 0 ? n - idx : idx2 - idx);
const nextStart = (idx2: number) => (idx2 === -1 ? -1 : idx2 + 1);

function maybeOneSubtag(s: string, n: number, start: number, alphaOnly: boolean, min: number, max: number): number {
  if (start >= n) return -1;
  const idx2 = nextFinish(s, n, start);
  const len = segmentLength(n, start, idx2);
  if (len === 0) fail();
  if (len < min || len > max) return -1;
  if (!all(s, start, start + len, alphaOnly ? isAlphaChar : isAlphaNumChar)) return -1;
  return start + len;
}

function maybeSubtags(s: string, n: number, start: number, alphaOnly: boolean, min: number, max: number): number {
  let x = start;
  while (x >= 0 && x < n) {
    if (s[x] !== "-") break;
    const x1 = maybeOneSubtag(s, n, x + 1, alphaOnly, min, max);
    if (x1 <= 0) break;
    if (x1 === n) {
      x = n;
      break;
    }
    x = x1;
  }
  return x;
}

/** Jena's RFC 5646 parser and formatter (LangTagRFC5646); throws for a tag it does not read. */
function formatRfc5646(s: string): string {
  const n = s.length;
  if (n === 0) fail();
  if (GRANDFATHERED.has(s.toLowerCase())) {
    if (s.toLowerCase() === "en-gb-oed") return "en-GB-oed";
    return SIGN_LANGUAGES.get(s.toLowerCase()) ?? lower(s);
  }
  const parts: string[] = [];
  let idx = 0;
  let idx2 = nextFinish(s, n, idx);
  let len = segmentLength(n, idx, idx2);
  if (len === 1) {
    if (s.startsWith("x-") || s.startsWith("X-")) {
      if (maybeSubtags(s, n, 1, false, 1, 8) < n) fail();
      return lower(s);
    }
    fail();
  }
  if (len > 8) fail();
  if (idx2 < 0) {
    check(s, 0, n, isAlphaChar);
    return lower(s);
  }
  if (len === 2 || len === 3) {
    const extStart = idx + len;
    check(s, 0, extStart, isAlphaChar);
    const extEnd = maybeSubtags(s, n, extStart, true, 3, 3);
    if (extEnd > extStart) idx2 = extEnd;
  } else if (len >= 4 && len <= 8) {
    check(s, 0, idx2, isAlphaChar);
  } else {
    fail();
  }
  parts.push(lower(s.slice(0, idx2)));
  const advance = () => {
    idx = nextStart(idx2);
    idx2 = nextFinish(s, n, idx);
    len = segmentLength(n, idx, idx2);
  };
  advance();
  // script
  if (len === 4 && isAlphaChar(s[idx])) {
    check(s, idx, idx + len, isAlphaChar);
    parts.push(title(s.slice(idx, idx + len)));
    advance();
  }
  // region
  if (len === 2 || len === 3) {
    check(s, idx, idx + len, len === 2 ? isAlphaChar : isDigit);
    parts.push(upper(s.slice(idx, idx + len)));
    advance();
  }
  // variants (Jena takes any 4-character subtag here)
  let variant0 = -1;
  let variant1 = -1;
  for (;;) {
    if ((len >= 5 && len <= 8) || len === 4) {
      if (variant0 === -1) variant0 = idx;
      variant1 = idx + len;
      check(s, idx, variant1, isAlphaNumChar);
      advance();
      continue;
    }
    break;
  }
  if (variant0 !== -1) parts.push(lower(s.slice(variant0, variant1)));
  // extensions and private use
  let privateUse = false;
  const singletons = new Set<string>();
  let extension0 = -1;
  let extension1 = -1;
  while (len === 1) {
    const singleton = s[idx];
    if (singleton === "x" || singleton === "X") {
      privateUse = true;
      break;
    }
    if (singletons.has(singleton)) fail();
    singletons.add(singleton);
    if (extension0 === -1) extension0 = idx;
    const start = idx + len;
    const end = maybeSubtags(s, n, start, false, 2, 8);
    if (start === end) fail();
    if (end > start) idx2 = end;
    extension1 = idx2;
    check(s, extension0, extension1, (c) => isAlphaNumChar(c) || c === "-");
    advance();
    if ((len as number) === 0) fail(); // advance() changed it
  }
  if (extension0 !== -1) parts.push(lower(s.slice(extension0, extension1)));
  if (privateUse) {
    const privateuse0 = idx;
    const start = idx + len;
    const end = maybeSubtags(s, n, start, false, 1, 8);
    if (start === end) fail();
    if (end > start) idx2 = end;
    check(s, privateuse0, idx2, (c) => isAlphaNumChar(c) || c === "-");
    parts.push(lower(s.slice(privateuse0, idx2)));
    advance();
    if (len === 0) fail();
  }
  if (idx !== -1 && idx < n) fail();
  if (idx2 >= 0) fail();
  return parts.join("-");
}

/** Jena's basic rule (LangTags.basicFormat); throws for a tag it does not read. */
function formatBasic(s: string): string {
  const segments: string[] = [];
  let current = "";
  for (const c of s) {
    if (isAlphaNumChar(c)) current += c;
    else if (c === "-") {
      segments.push(current);
      current = "";
    } else fail();
  }
  if (!current) fail();
  segments.push(current);
  let singleton = false;
  return segments.map((seg, i) => {
    if (i === 0 || singleton) return lower(seg);
    if (seg.length === 1) singleton = true;
    return seg.length === 2 ? upper(seg) : seg.length === 4 ? title(seg) : lower(seg);
  }).join("-");
}

const cache = new Map<string, string>();

/** The language tag as Jena writes it (see the module comment). */
export function jenaLangTag(tag: string): string {
  if (!tag) return tag;
  let formatted = cache.get(tag);
  if (formatted === undefined) {
    try {
      formatted = formatRfc5646(tag);
    } catch (e) {
      if (!(e instanceof LangTagError)) throw e;
      try {
        formatted = formatBasic(tag);
      } catch (e2) {
        if (!(e2 instanceof LangTagError)) throw e2;
        formatted = tag;
      }
    }
    cache.set(tag, formatted);
  }
  return formatted;
}
