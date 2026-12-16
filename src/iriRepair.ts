/**
 * Repairs invalid IRIs in RDF/XML and JSON-LD text before it is parsed (port of alps.java.api's IriRepair and
 * JsonLdIriRepair). The same invalid IRI is always repaired the same way, so repaired IRIs are stable across loads.
 */

import { singleByteTable } from "./charsets.js";
import { LoadIssue, LoadIssueKind } from "./issues.js";

const RDF_NS = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const ENTITY = /<!ENTITY\s+[\w.-]+\s+(["'])(.*?)\1\s*>/gs;
const XML_ENCODING = /^<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/;

// Java's names and aliases of the encodings it decodes differently from TextDecoder (lowercase)
const UTF16_BE = new Set(["utf-16", "utf_16", "utf16", "unicode", "unicodebig", "utf-16be", "utf_16be", "x-utf-16be",
  "iso-10646-ucs-2", "unicodebigunmarked"]);
const UTF16_LE = new Set(["utf-16le", "utf_16le", "x-utf-16le", "unicodelittleunmarked"]);
const LATIN1 = new Set(["iso-8859-1", "iso8859_1", "iso_8859_1", "iso_8859-1", "iso8859-1", "8859_1", "latin1", "l1",
  "ibm819", "ibm-819", "cp819", "csisolatin1", "819", "iso-ir-100", "iso_8859-1:1987"]);
const ASCII = new Set(["us-ascii", "ascii", "iso646-us", "us", "cp367", "ibm367", "csascii", "default", "646",
  "iso_646.irv:1983", "ansi_x3.4-1968", "ansi_x3.4-1986", "iso_646.irv:1991", "iso-ir-6"]);
const WINDOWS_1252 = new Set(["windows-1252", "cp1252", "cp5348", "ibm-1252", "ibm1252"]);
// as Java's windows-1252: the five unassigned bytes become U+FFFD
const WINDOWS_1252_HIGH = [
  0x20ac, 0xfffd, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0xfffd,
  0x017d, 0xfffd, 0xfffd, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
  0x0153, 0xfffd, 0x017e, 0x0178,
];

/** Decodes a single-byte encoding, one character per byte. */
function singleBytes(data: Uint8Array, char: (b: number) => number): string {
  const parts: string[] = [];
  for (let i = 0; i < data.length; i += 8192) {
    parts.push(String.fromCharCode(...Array.from(data.subarray(i, i + 8192), char)));
  }
  return parts.join("");
}
const REFERENCE = /^#?[\w.:-]+$/;
/** Characters that are never allowed in an IRI (except brackets in an IPv6 host). */
const FORBIDDEN = new Set(" \t\r\n[]{}|\\^`\"<>");

export interface ScanResult {
  readonly text: string;
  readonly issues: LoadIssue[];
}

/** Decodes RDF/XML bytes, honoring a byte order mark and the XML declaration's encoding. */
export function decode(data: Uint8Array): string {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return new TextDecoder("utf-8").decode(data.subarray(3));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
  const head = String.fromCharCode(...data.subarray(0, 200));
  const match = XML_ENCODING.exec(head);
  if (match) {
    // As Java decodes: TextDecoder follows the WHATWG Encoding standard, which reads ISO-8859-1 and US-ASCII as
    // windows-1252, maps the unassigned bytes of windows-125x to C1 controls instead of U+FFFD, reads ISO-8859-9 as
    // windows-1254, and reads UTF-16 without a byte order mark as little-endian.
    const label = match[1].toLowerCase();
    if (UTF16_BE.has(label)) return new TextDecoder("utf-16be").decode(data);
    if (UTF16_LE.has(label)) return new TextDecoder("utf-16le").decode(data);
    if (LATIN1.has(label)) return singleBytes(data, (b) => b);
    if (ASCII.has(label)) return singleBytes(data, (b) => (b < 0x80 ? b : 0xfffd));
    if (WINDOWS_1252.has(label)) return singleBytes(data, (b) => (b >= 0x80 && b < 0xa0 ? WINDOWS_1252_HIGH[b - 0x80] : b));
    // the other common single-byte charsets (ISO-8859-x, windows-125x, KOI8, IBM code pages) from Java's tables
    const high = singleByteTable(label);
    if (high) return singleBytes(data, (b) => (b < 0x80 ? b : high.charCodeAt(b - 0x80)));
    try {
      return new TextDecoder(match[1]).decode(data);
    } catch {
      // unknown encoding: keep UTF-8
    }
  }
  return new TextDecoder("utf-8").decode(data);
}

/** Percent-encodes the characters that make an IRI invalid; leaves entity and character references alone. */
export function encode(iri: string): string {
  const [hostStart, hostEnd] = ipv6HostRange(iri);
  let out = "";
  for (let i = 0; i < iri.length; i++) {
    const c = iri[i];
    if (c === "&") {
      const semi = iri.indexOf(";", i);
      if (semi > i && REFERENCE.test(iri.slice(i + 1, semi))) {
        out += iri.slice(i, semi + 1); // &entity; or &#123;
        i = semi;
        continue;
      }
    }
    const code = c.charCodeAt(0);
    const inIpv6Host = i >= hostStart && i < hostEnd;
    if (c === "%" && !(i + 2 < iri.length && isHex(iri[i + 1]) && isHex(iri[i + 2]))) {
      out += "%25";
    } else if ((FORBIDDEN.has(c) && !((c === "[" || c === "]") && inIpv6Host)) || code < 0x20 || code === 0x7f) {
      out += "%" + code.toString(16).toUpperCase().padStart(2, "0");
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Scans RDF/XML text for invalid IRIs in rdf:about, rdf:resource, rdf:ID, rdf:datatype (for every prefix bound to the
 * RDF namespace), xml:base, namespace declarations and <!ENTITY> definitions. With `repair` the result holds the
 * repaired text and IRI_REPAIRED issues; without, the text is unchanged and the issues are IRI_INVALID.
 */
export function scanRdfXml(text: string, repair: boolean): ScanResult {
  const prefixes = new Set(["rdf"]);
  const rdfPrefix = new RegExp(`xmlns:([\\w.-]+)\\s*=\\s*(["'])(?:${escapeRegExp(RDF_NS)}|&rdf;)\\2`, "g");
  for (const m of text.matchAll(rdfPrefix)) prefixes.add(m[1]);
  const names = `(?:${[...prefixes].sort().map(escapeRegExp).join("|")}):(?:about|resource|ID|datatype)|xml:base|xmlns(?::[\\w.-]+)?`;
  const attributes = new RegExp(`(?<=\\s)(${names})\\s*=\\s*(["'])(.*?)\\2`, "gs");

  // spans: [start, end, inside an <!ENTITY> definition]
  const spans: [number, number, boolean][] = [];
  for (const m of text.matchAll(attributes)) {
    const valueStart = m.index! + m[0].length - 1 - m[3].length;
    spans.push([valueStart, valueStart + m[3].length, false]);
  }
  for (const m of text.matchAll(ENTITY)) {
    const valueStart = m.index! + m[0].lastIndexOf(m[2] + m[1]);
    spans.push([valueStart, valueStart + m[2].length, true]);
  }
  spans.sort((a, b) => a[0] - b[0]);

  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
  const found = new Map<string, { line: number; repaired: string; count: number }>();
  let out = "";
  let pos = 0;
  for (const [start, end, inEntity] of spans) {
    if (start < pos) continue; // overlapping match (cannot normally happen)
    const value = text.slice(start, end);
    const fixed = encode(value);
    out += text.slice(pos, start);
    if (fixed !== value) {
      let entry = found.get(value);
      if (!entry) found.set(value, entry = { line: lineOf(lineStarts, start), repaired: fixed, count: 0 });
      entry.count++;
      // In a DTD entity value '%' starts a parameter entity reference; write it as a character reference.
      const written = inEntity ? fixed.replaceAll("%", "&#37;") : fixed;
      out += repair ? written : value;
    } else {
      out += value;
    }
    pos = end;
  }
  out += text.slice(pos);
  const kind = repair ? LoadIssueKind.IRI_REPAIRED : LoadIssueKind.IRI_INVALID;
  const issues = [...found].map(([original, f]) => new LoadIssue(kind, f.line, original, f.repaired, f.count));
  return { text: repair ? out : text, issues };
}

/**
 * Replaces references to the document's own internal entities (`&sid;` after `<!ENTITY sid "...">`) by their values,
 * so that parsing does not depend on how an XML parser handles a DTD: the JavaScript parser, for example, does not
 * expand the character reference `&#37;` the IRI repair writes into entity values. Predefined entities (`&amp;` ...)
 * and character references outside entity values are left to the parser.
 */
export function expandInternalEntities(text: string): string {
  const doctype = /<!DOCTYPE[^[>]*\[(.*?)\]\s*>/s.exec(text);
  if (!doctype) return text;
  const entities = new Map<string, string>();
  for (const m of doctype[1].matchAll(/<!ENTITY\s+([\w.-]+)\s+(["'])(.*?)\2\s*>/gs)) {
    if (!entities.has(m[1])) entities.set(m[1], m[3].replace(/&#37;|&#x25;/gi, "%"));
  }
  if (!entities.size) return text;
  const expand = (s: string, depth = 0): string => depth > 8 ? s
    : s.replace(/&([\w.-]+);/g, (whole, name: string) => entities.has(name) ? expand(entities.get(name)!, depth + 1) : whole);
  const end = doctype.index + doctype[0].length;
  // the DTD becomes as many line breaks as it had, so line numbers stay the same
  const lineBreaks = "\n".repeat(doctype[0].split("\n").length - 1);
  return text.slice(0, doctype.index) + lineBreaks + text.slice(end).replace(/&([\w.-]+);/g,
    (whole, name: string) => entities.has(name) ? expand(entities.get(name)!) : whole);
}

const IRI_KEYWORDS = new Set(["@id", "@type", "@base", "@vocab"]);
const WALKED_KEYWORDS = new Set(["@list", "@set", "@graph", "@reverse", "@included", "@nest"]);

/**
 * Scans JSON-LD text for invalid IRIs: the values of @id, @type, @base and @vocab, term definitions inside @context,
 * and compact IRIs used as keys. Never touched: @value and other literal values.
 */
export function scanJsonLd(text: string, repair: boolean): ScanResult {
  const root: unknown = JSON.parse(text);
  const counts = new Map<string, number>();
  const repaired = walk(root, false, counts);
  const kind = repair ? LoadIssueKind.IRI_REPAIRED : LoadIssueKind.IRI_INVALID;
  const issues = [...counts].map(([original, n]) => {
    const at = text.indexOf(JSON.stringify(original));
    const line = at < 0 ? 0 : text.slice(0, at).split("\n").length;
    return new LoadIssue(kind, line, original, encode(original), n);
  });
  return { text: repair && issues.length ? JSON.stringify(repaired) : text, issues };
}

function walk(element: unknown, inContext: boolean, counts: Map<string, number>): unknown {
  if (Array.isArray(element)) return element.map((e) => walk(e, inContext, counts));
  if (element === null || typeof element !== "object") return element;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(element as Record<string, unknown>)) {
    let newValue: unknown;
    if (IRI_KEYWORDS.has(key)) newValue = repairStrings(value, counts);
    else if (key === "@context") newValue = walk(value, true, counts);
    else if (key.startsWith("@")) newValue = WALKED_KEYWORDS.has(key) ? walk(value, inContext, counts) : value;
    else if (inContext && typeof value === "string") newValue = repairString(value, counts);
    else newValue = walk(value, inContext, counts);
    const newKey = key.startsWith("@") || !key.includes(":") ? key : repairString(key, counts);
    if (newKey in copy) {
      // a repaired key now equals an existing one: merge the values
      const existing = copy[newKey];
      copy[newKey] = [...(Array.isArray(existing) ? existing : [existing]), ...(Array.isArray(newValue) ? newValue : [newValue])];
    } else {
      copy[newKey] = newValue;
    }
  }
  return copy;
}

function repairStrings(value: unknown, counts: Map<string, number>): unknown {
  if (typeof value === "string") return repairString(value, counts);
  if (Array.isArray(value)) return value.map((v) => repairStrings(v, counts));
  return value;
}

function repairString(iri: string, counts: Map<string, number>): string {
  const fixed = encode(iri);
  if (fixed !== iri) counts.set(iri, (counts.get(iri) ?? 0) + 1);
  return fixed;
}

function ipv6HostRange(iri: string): [number, number] {
  const scheme = iri.indexOf("://");
  if (scheme > 0 && scheme + 3 < iri.length && iri[scheme + 3] === "[") {
    const close = iri.indexOf("]", scheme + 3);
    if (close > 0) return [scheme + 3, close + 1];
  }
  return [0, 0];
}

function lineOf(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo; // 1-based
}

function isHex(c: string): boolean {
  return /^[0-9a-fA-F]$/.test(c);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
