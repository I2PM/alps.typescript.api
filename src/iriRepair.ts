/**
 * Repairs invalid IRIs in RDF/XML and JSON-LD text before it is parsed (port of alps.java.api's IriRepair and
 * JsonLdIriRepair). The same invalid IRI is always repaired the same way, so repaired IRIs are stable across loads.
 */

import { decodeSingleByte } from "./charsets.js";
import { doctypeOf } from "./documentLimits.js";
import { LoadIssue, LoadIssueKind } from "./issues.js";

const RDF_NS = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const ENTITY = /<!ENTITY[ \t-\r]+[^ \t-\r"'<>&;%]+[ \t-\r]+(?:"([^"]*)"|'([^']*)')[ \t-\r]*>/g;
const XML_ENCODING = /^<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/;

// Java's names and aliases of the encodings it decodes differently from TextDecoder (lowercase)
const UTF16_BE = new Set(["utf-16", "utf_16", "utf16", "unicode", "unicodebig", "utf-16be", "utf_16be", "x-utf-16be",
  "iso-10646-ucs-2", "unicodebigunmarked"]);
const UTF16_LE = new Set(["utf-16le", "utf_16le", "x-utf-16le", "unicodelittleunmarked"]);
/** An entity or character reference; never reads further than its characters, so many & cannot make it slow. */
const REFERENCE = /&#?[\w.:-]+;/y;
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
    // windows-1254, knows few IBM and Mac code pages, and reads UTF-16 without a byte order mark as little-endian.
    const label = match[1].toLowerCase();
    if (UTF16_BE.has(label)) return new TextDecoder("utf-16be").decode(data);
    if (UTF16_LE.has(label)) return new TextDecoder("utf-16le").decode(data);
    // the single-byte charsets (ISO-8859-x, windows-125x, KOI8, IBM and Mac code pages ...) from Java's tables
    const single = decodeSingleByte(label, data);
    if (single !== undefined) return single;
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
      REFERENCE.lastIndex = i;
      const reference = REFERENCE.exec(iri);
      if (reference) {
        out += reference[0]; // &entity; or &#123;
        i += reference[0].length - 1;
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
  // entity definitions count only in the document type declaration
  const dtd = doctypeOf(text);
  if (dtd) {
    for (const m of text.slice(dtd.start, dtd.end).matchAll(ENTITY)) {
      const value = m[1] ?? m[2];
      const valueStart = dtd.start + m.index! + m[0].lastIndexOf(m[1] !== undefined ? '"' : "'") - value.length;
      spans.push([valueStart, valueStart + value.length, true]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);

  const lineStarts = lineStartsOf(text);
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
  const lineStarts = lineStartsOf(text);
  const offsets = firstOffsets(text, new Set([...counts.keys()].map((original) => JSON.stringify(original))));
  const issues = [...counts].map(([original, n]) => {
    const at = offsets.get(JSON.stringify(original));
    return new LoadIssue(kind, at === undefined ? 0 : lineOf(lineStarts, at), original, encode(original), n);
  });
  return { text: repair && issues.length ? JSON.stringify(repaired) : text, issues };
}

/**
 * Where each of the JSON strings (with their quotes) occurs first in the text, as text.indexOf would find it, but in
 * one pass for all of them, so a document with many invalid IRIs is not searched once for each.
 */
function firstOffsets(text: string, strings: ReadonlySet<string>): Map<string, number> {
  const offsets = new Map<string, number>();
  if (!strings.size) return offsets;
  const lengths = new Set([...strings].map((s) => s.length));
  let end = 0;   // after the quote that closes a string starting at `at`; the same from an escaped quote inside it
  for (let at = text.indexOf('"'); at >= 0; at = text.indexOf('"', at + 1)) {
    if (at + 1 >= end) {
      end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      end++;
    }
    if (!lengths.has(end - at)) continue;
    const found = text.slice(at, end);
    if (strings.has(found) && !offsets.has(found)) offsets.set(found, at);
  }
  return offsets;
}

function walk(element: unknown, inContext: boolean, counts: Map<string, number>): unknown {
  if (Array.isArray(element)) return element.map((e) => walk(e, inContext, counts));
  if (element === null || typeof element !== "object") return element;
  const copy = Object.create(null) as Record<string, unknown>;   // no inherited names: a key may be "constructor"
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

/** The offsets at which the lines of a text start, for `lineOf`. */
export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** The line (1-based) of an offset. */
export function lineOf(lineStarts: number[], offset: number): number {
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
