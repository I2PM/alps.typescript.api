/**
 * The canonical Turtle form of alps.conformance's FORMAT.md: one statement per line, sorted, with fixed prefixes and
 * blank node names computed from their content, so that every PASS library writes the same text for the same
 * statements. Made for git: a change to a model changes single lines.
 */

import type { Quad, Store, Term } from "n3";
import { languageOf } from "./langTag.js";
import { sha256Hex } from "./sha256.js";

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";
const PREFIXES: [string, string][] = [
  ["alps", "http://www.imi.kit.edu/abstract-pass-ont#"],
  ["owl", "http://www.w3.org/2002/07/owl#"],
  ["pass", "http://www.i2pm.net/standard-pass-ont#"],
  ["rdf", "http://www.w3.org/1999/02/22-rdf-syntax-ns#"],
  ["rdfs", "http://www.w3.org/2000/01/rdf-schema#"],
  ["xsd", "http://www.w3.org/2001/XMLSchema#"],
];
const LOCAL = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** The language tags Turtle can write; others (such as `en_US`, possible from RDF/XML) refuse the canonical form. */
const TURTLE_LANGUAGE = /^[a-zA-Z]+(-[a-zA-Z0-9]+)*$/;

/** Prefix name and namespace, in the order written. */
type Prefixes = [string, string][];

/**
 * The canonical Turtle text of the statements of `store`. `processModelIris` decide the default prefix `:`.
 * Throws an Error if the blank nodes do not form trees (one is the object of several statements, or can reach itself),
 * or for a language tag that Turtle cannot write.
 */
export function canonicalTurtle(store: Store, processModelIris: readonly string[]): string {
  const statements = store.getQuads(null, null, null, null);
  const names = blankNodeNames(statements);

  const prefixes: Prefixes = [];
  const namespace = sharedNamespace(processModelIris);
  if (namespace !== undefined) prefixes.push(["", namespace]);
  prefixes.push(...PREFIXES);

  const lines = new Map<string, { subject: string; text: string }>();   // by sort key; equal keys are one statement
  for (const s of statements) {
    const subject = term(s.subject, names);
    const key = `${subject} ${iri(s.predicate.value)} ${term(s.object, names)} .`;
    const text = `${shortTerm(s.subject, names, prefixes)} ${
      s.predicate.value === RDF_TYPE ? "a" : shortIri(s.predicate.value, prefixes)} ${shortTerm(s.object, names, prefixes)} .`;
    lines.set(key, { subject, text });
  }

  let out = prefixes.map(([name, ns]) => `@prefix ${name}: ${iri(ns)} .\n`).join("");
  let previous: string | undefined;
  for (const key of [...lines.keys()].sort(compare)) {
    const line = lines.get(key)!;
    if (line.subject !== previous) out += "\n";
    out += line.text + "\n";
    previous = line.subject;
  }
  return out;
}

/** A statement as its three canonical terms (full IRIs, canonical blank node names), as in the sort key. */
export interface CanonicalTerms {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  /** The sort key: the N-Triples line. */
  readonly line: string;
}

/** The statements of `store` as canonical terms, with the same refusals as `canonicalTurtle`. */
export function canonicalTerms(store: Store): CanonicalTerms[] {
  const statements = store.getQuads(null, null, null, null);
  const names = blankNodeNames(statements);
  return statements.map((s) => {
    const subject = term(s.subject, names);
    const predicate = iri(s.predicate.value);
    const object = term(s.object, names);
    return { subject, predicate, object, line: `${subject} ${predicate} ${object} .` };
  });
}

/** The full term of an IRI, as in the sort key. */
export function iriTerm(value: string): string {
  return iri(value);
}

/** Compares by UTF-16 code units, as Java's String.compareTo. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function refused(why: string): Error {
  return new Error(`Cannot write canonical Turtle: ${why}`);
}

// ---------------------------------------------------------------- blank nodes

function blankNodeNames(statements: Quad[]): Map<string, string> {
  const outgoing = new Map<string, Quad[]>();
  const incoming = new Map<string, Quad>();
  const blank = new Set<string>();
  for (const s of statements) {
    if (s.subject.termType === "BlankNode") {
      blank.add(s.subject.value);
      let list = outgoing.get(s.subject.value);
      if (!list) outgoing.set(s.subject.value, list = []);
      list.push(s);
    }
    if (s.object.termType === "BlankNode") {
      blank.add(s.object.value);
      if (incoming.has(s.object.value)) throw refused("a blank node is the object of several statements");
      incoming.set(s.object.value, s);
    }
  }
  const names = new Map<string, string>();
  if (!blank.size) return names;

  // First the blank nodes that hang on nothing or on an IRI, then, level by level, those below them. As each is the
  // object of at most one statement, this finds every blank node once, except those on a cycle.
  const levels: string[][] = [];
  let level = [...blank].filter((b) => incoming.get(b)?.subject.termType !== "BlankNode");
  let reached = 0;
  while (level.length) {
    levels.push(level);
    reached += level.length;
    const next: string[] = [];
    for (const b of level) {
      for (const s of outgoing.get(b) ?? []) if (s.object.termType === "BlankNode") next.push(s.object.value);
    }
    level = next;
  }
  if (reached !== blank.size) throw refused("blank nodes that can reach themselves");

  // from the innermost level outwards, without recursion: nesting may be deeper than the stack
  const content = new Map<string, string>();
  for (let i = levels.length - 1; i >= 0; i--) {
    for (const b of levels[i]) content.set(b, contentOf(b, outgoing, content));
  }

  for (const named of levels) {
    const byKey = new Map<string, string[]>();
    for (const b of named) {
      const s = incoming.get(b);
      const key = s === undefined ? content.get(b)!
        : sha256Hex(`${term(s.subject, names)} ${iri(s.predicate.value)} ${content.get(b)!}`);
      let group = byKey.get(key);
      if (!group) byKey.set(key, group = []);
      group.push(b);
    }
    for (const [key, group] of byKey) {
      group.forEach((b, i) => names.set(b, "b" + key.slice(0, 16) + (i === 0 ? "" : `_${i + 1}`)));
    }
  }
  return names;
}

/** The content hash of a blank node, once those of the blank nodes below it are known. */
function contentOf(b: string, outgoing: Map<string, Quad[]>, content: Map<string, string>): string {
  const lines: string[] = [];
  for (const s of outgoing.get(b) ?? []) {
    const o = s.object;
    const object = o.termType === "BlankNode" ? "_:" + content.get(o.value)! : term(o, new Map());
    lines.push(`${iri(s.predicate.value)} ${object}\n`);
  }
  return sha256Hex(lines.sort(compare).join(""));
}

// ---------------------------------------------------------------- terms

/** The full form of a term, as in the sort key. */
function term(node: Term, names: Map<string, string>): string {
  if (node.termType === "BlankNode") return "_:" + names.get(node.value);
  if (node.termType === "NamedNode") return iri(node.value);
  return literal(node as Term & { termType: "Literal" }, undefined);
}

function shortTerm(node: Term, names: Map<string, string>, prefixes: Prefixes): string {
  if (node.termType === "BlankNode") return "_:" + names.get(node.value);
  if (node.termType === "NamedNode") return shortIri(node.value, prefixes);
  return literal(node as Term & { termType: "Literal" }, prefixes);
}

function shortIri(value: string, prefixes: Prefixes): string {
  let bestName: string | undefined;
  let bestNs = "";
  for (const [name, ns] of prefixes) {
    if (value.startsWith(ns) && ns.length > bestNs.length && LOCAL.test(value.slice(ns.length))) {
      bestName = name;
      bestNs = ns;
    }
  }
  return bestName === undefined ? iri(value) : `${bestName}:${value.slice(bestNs.length)}`;
}

function iri(iriText: string): string {
  const value = wellFormed(iriText);
  let out = "<";
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    out += c <= 0x20 || '<>"{}|^`\\'.includes(value[i]) ? "\\u" + hex4(c) : value[i];
  }
  return out + ">";
}

const ESCAPES: Record<string, string> = {
  "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\",
};

function literal(node: Term & { termType: "Literal" }, prefixes: Prefixes | undefined): string {
  const lit = node as unknown as { value: string; language: string; id?: string; datatype: { value: string } };
  let out = '"';
  const text = wellFormed(lit.value);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const c = text.charCodeAt(i);
    out += ESCAPES[ch] ?? (c < 0x20 || c === 0x7f ? "\\u" + hex4(c) : ch);
  }
  out += '"';
  if (lit.language) {
    const language = languageOf(lit);
    if (!TURTLE_LANGUAGE.test(language)) throw refused(`the language tag "${language}" cannot be written in Turtle`);
    out += "@" + language;
  } else {
    const datatype = lit.datatype?.value;
    if (datatype && datatype !== XSD_STRING) out += "^^" + (prefixes === undefined ? iri(datatype) : shortIri(datatype, prefixes));
  }
  return out;
}

/** The text with each unpaired UTF-16 surrogate (possible in text from JSON-LD) replaced by U+FFFD. */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

function hex4(c: number): string {
  return c.toString(16).toUpperCase().padStart(4, "0");
}

/** The namespace all process models share, or undefined. */
function sharedNamespace(processModelIris: readonly string[]): string | undefined {
  let shared: string | undefined;
  for (const value of processModelIris) {
    let cut = value.lastIndexOf("#");
    if (cut < 0) cut = value.lastIndexOf("/");
    if (cut < 0) return undefined;
    const ns = value.slice(0, cut + 1);
    if (shared !== undefined && shared !== ns) return undefined;
    shared = ns;
  }
  return shared;
}
