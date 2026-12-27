/** Reading and writing the four RDF formats. Parsing is asynchronous, as the JavaScript parsers are. */

import { JsonLdParser } from "jsonld-streaming-parser";
import { DataFactory, Parser as N3Parser, Store, Writer as N3Writer, type Quad } from "n3";
import { RdfXmlParser } from "rdfxml-streaming-parser";
import { RdfFormat } from "./issues.js";
import { isValid } from "./literalCheck.js";
import { splitNamespaceXml } from "./jenaIri.js";
import { keepCaseFactory, languageOf } from "./langTag.js";
import { prepare, resolve } from "./xmlLiteral.js";

const XML_LITERAL = "http://www.w3.org/1999/02/22-rdf-syntax-ns#XMLLiteral";
/** The characters XML 1.0 does not allow (tab, line feed and carriage return are allowed). */
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

/** Loads no context, so reading a document never contacts an address it names. */
const NO_REMOTE_CONTEXTS = {
  load: (address: string): Promise<never> => Promise.reject(new Error(`it refers to the external context <${address}>,`
    + " which is only loaded with the option allowRemoteContexts")),
};

/**
 * Parses text in a format into quads. Rejects with the parser's error. For RDF/XML, `literalLines` receives the line
 * of the first invalid literal of each value: where its element is closed, as the reference names it.
 *
 * Language tags keep their case (see langTag.ts); XML literals of RDF/XML are given in Jena's canonical form, taken
 * from the source text (see xmlLiteral.ts).
 *
 * A context that JSON-LD only refers to (by address, or with `@import`) is refused, unless `remoteContexts` allows
 * loading it.
 */
export async function parseText(text: string, format: RdfFormat, baseIri: string,
                                literalLines?: Map<string, number>, remoteContexts = false): Promise<Quad[]> {
  if (format === RdfFormat.TURTLE || format === RdfFormat.CANONICAL_TURTLE || format === RdfFormat.N_TRIPLES) {
    return parseTriples(text, format, baseIri);
  }
  const prepared = format === RdfFormat.RDF_XML ? prepare(text) : undefined;
  const parser = prepared ? rdfXmlParser(baseIri, literalLines)
    : new JsonLdParser({ baseIRI: baseIri, dataFactory: keepCaseFactory as never,
      ...(remoteContexts ? {} : { documentLoader: NO_REMOTE_CONTEXTS }) });
  const quads: Quad[] = [];
  await new Promise<void>((resolve, reject) => {
    parser.on("data", (q: Quad) => quads.push(q));
    parser.on("error", reject);
    parser.on("end", () => resolve());
    parser.write(prepared ? prepared.text : text, (error) => {
      if (error) return;   // told through the event
      // the RDF/XML parser does not tell its XML parser where the text ends: without this, a document that is cut
      // off, or has a & that swallows the rest, would be read as far as it goes
      if (parser instanceof RdfXmlParser) (parser as unknown as XmlInternals).saxParser.close();
      parser.end();
    });
  });
  if (!prepared) return quads;
  return quads.map((q) => {
    const o = q.object;
    if (o.termType !== "Literal" || o.datatype.value !== XML_LITERAL) return q;
    const canonical = resolve(o.value, prepared);
    return canonical === undefined ? q
      : keepCaseFactory.quad(q.subject, q.predicate, keepCaseFactory.literal(canonical, o.datatype), q.graph) as Quad;
  });
}

/** Parses Turtle or N-Triples, synchronously (N3.js parses in one go). Throws the parser's error. */
export function parseTriples(text: string, format: RdfFormat, baseIri: string): Quad[] {
  return new N3Parser({ baseIRI: baseIri, factory: keepCaseFactory,
    format: format === RdfFormat.N_TRIPLES ? "application/n-triples" : "text/turtle" }).parse(text);
}

/** What the library uses of the RDF/XML parser's inside. */
interface XmlInternals {
  onTag(tag: XmlTag): void;
  onText(text: string): void;
  activeTagStack: { predicate?: unknown; childrenStringTags?: unknown; text?: string }[];
  saxParser: {
    line?: unknown;
    close(): void;
    on(event: "opentag", handler: (tag: XmlTag) => void): void;
    on(event: "text" | "cdata", handler: (text: string) => void): void;
  };
}
type XmlTag = { attributes: Record<string, { uri: string; local: string; value: string }> };

/**
 * An RDF/XML parser that notes the XML parser's line when it gives an invalid literal: a literal's statement is given
 * when its element is closed, and the line is then that of the end tag.
 */
function rdfXmlParser(baseIri: string, literalLines: Map<string, number> | undefined): RdfXmlParser {
  const parser = new RdfXmlParser({ baseIRI: baseIri, trackPosition: true, dataFactory: keepCaseFactory as never });
  // the parser lowercases xml:lang values; a value whose toLowerCase() is itself keeps the tag as written (the parser
  // registered its tag handler with the XML parser, which keeps one handler per event)
  const internals = parser as unknown as XmlInternals;
  internals.saxParser.on("opentag", (tag) => {
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === "http://www.w3.org/XML/1998/namespace" && attribute.local === "lang" && attribute.value) {
        attribute.value = asWritten(attribute.value);
      }
    }
    internals.onTag(tag);
  });
  // a literal's text may come in parts, around CDATA sections; the parser would keep only the last one
  const onText = (text: string) => {
    const tag = internals.activeTagStack.at(-1);
    if (tag?.predicate && !tag.childrenStringTags) tag.text = (tag.text ?? "") + text;
    else internals.onText(text);
  };
  internals.saxParser.on("text", onText);
  internals.saxParser.on("cdata", onText);
  const sax = internals.saxParser;
  if (!literalLines) return parser;
  const push = parser.push.bind(parser);
  parser.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
    try {
      const q = chunk as Quad | null;
      if (q && q.object?.termType === "Literal" && typeof sax.line === "number" && !literalLines.has(q.object.value)
          && !isValid(q.object)) {
        literalLines.set(q.object.value, sax.line);
      }
    } catch {
      // the line is only a hint; the text search names it then
    }
    return push(chunk, encoding);
  };
  return parser;
}

/** Turtle and N-Triples by extension; otherwise the content decides ('<' RDF/XML, '[' or '{' JSON-LD). */
export function detectFormat(name: string, text: string, byName: RdfFormat | undefined): RdfFormat | undefined {
  if (byName === RdfFormat.TURTLE || byName === RdfFormat.N_TRIPLES) return byName;
  const start = text.replace(/^﻿/, "").slice(0, 4096);
  for (const c of start) {
    if (c === "\0" || c === "￾" || /\s/.test(c)) continue;
    if (c === "<") return RdfFormat.RDF_XML;
    if (c === "[" || c === "{") return RdfFormat.JSON_LD;
    break;
  }
  return byName;
}

/** Writes quads in a format; the canonical form is written by canonical.ts. */
export async function serialize(store: Store, format: RdfFormat, prefixes: Record<string, string>): Promise<string> {
  if (format === RdfFormat.CANONICAL_TURTLE) throw new Error("written by canonical.ts");
  const quads = store.getQuads(null, null, null, null);
  if (format === RdfFormat.TURTLE || format === RdfFormat.N_TRIPLES) {
    const writer = new N3Writer(format === RdfFormat.TURTLE ? { prefixes } : { format: "N-Triples" });
    // language tags in Jena's case (N3.js's writer would write them lowercase)
    writer.addQuads(quads.map((q) => q.object.termType === "Literal" && q.object.language
      ? DataFactory.quad(q.subject, q.predicate, { termType: "Literal", value: q.object.value, language: languageOf(q.object),
        direction: (q.object as { direction?: string }).direction, datatype: q.object.datatype, equals: () => false } as never)
      : q));
    return new Promise((resolve, reject) => writer.end((error, result) => error ? reject(error) : resolve(result ?? "")));
  }
  if (format === RdfFormat.JSON_LD) {
    const jsonld = (await import("jsonld")).default;
    // the quads as a dataset, not as N-Quads text: jsonld's N-Quads parser refuses language tags that are not
    // BCP 47 (such as en_US), which Jena writes and reads in JSON-LD
    const term = (t: Quad["subject"] | Quad["object"]) => t.termType === "Literal"
      ? { termType: "Literal", value: t.value, language: languageOf(t), datatype: { termType: "NamedNode", value: t.datatype.value } }
      : { termType: t.termType, value: t.value };
    const dataset = quads.map((q) => ({ subject: term(q.subject), predicate: term(q.predicate), object: term(q.object),
      graph: { termType: "DefaultGraph", value: "" } }));
    const expanded = await jsonld.fromRDF(dataset as never);
    return JSON.stringify(expanded, null, 2) + "\n";
  }
  return rdfXml(quads, prefixes);
}

/** A plain RDF/XML serialization: one rdf:Description per subject, properties as elements. */
function rdfXml(quads: Quad[], prefixes: Record<string, string>): string {
  // as Jena, which refuses characters that XML 1.0 does not allow
  for (const q of quads) {
    for (const t of [q.subject, q.predicate, q.object]) {
      if (t.termType === "NamedNode" || t.termType === "Literal") {
        const bad = NOT_XML.exec(t.value);
        if (bad) {
          const code = bad[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
          throw new Error(`${t.termType === "Literal" ? "A literal" : `<${t.value}>`} cannot be written in RDF/XML: it`
            + ` contains U+${code}, a character XML does not allow`);
        }
      }
    }
  }
  const namespaces = new Map<string, string>([["http://www.w3.org/1999/02/22-rdf-syntax-ns#", "rdf"]]);
  for (const [prefix, ns] of Object.entries(prefixes)) if (prefix && !namespaces.has(ns)) namespaces.set(ns, prefix);
  const qname = (iri: string): [string, string] => {
    // split as Jena does: the local name is the longest XML name at the end
    const cut = splitNamespaceXml(iri);
    const ns = iri.slice(0, cut);
    const local = iri.slice(cut);
    if (!local) {
      // as Jena, which refuses such a property too
      throw new Error(`<${iri}> cannot be written in RDF/XML: it does not end in an XML name, which a property needs`);
    }
    if (!namespaces.has(ns)) namespaces.set(ns, `ns${namespaces.size}`);
    return [namespaces.get(ns)!, local];
  };
  const bySubject = new Map<string, Quad[]>();
  for (const q of quads) {
    const key = (q.subject.termType === "BlankNode" ? "_:" : "") + q.subject.value;
    let list = bySubject.get(key);
    if (!list) bySubject.set(key, list = []);
    list.push(q);
  }
  const body: string[] = [];
  for (const [key, list] of [...bySubject].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const about = key.startsWith("_:") ? `rdf:nodeID="${esc(key.slice(2))}"` : `rdf:about="${esc(key)}"`;
    body.push(`  <rdf:Description ${about}>`);
    for (const q of list) {
      const [prefix, local] = qname(q.predicate.value);
      const name = `${prefix}:${local}`;
      const o = q.object;
      if (o.termType === "NamedNode") body.push(`    <${name} rdf:resource="${esc(o.value)}"/>`);
      else if (o.termType === "BlankNode") body.push(`    <${name} rdf:nodeID="${esc(o.value)}"/>`);
      else if (o.termType === "Literal") {
        const attrs = o.language ? ` xml:lang="${esc(languageOf(o))}"`
          : o.datatype.value !== "http://www.w3.org/2001/XMLSchema#string" ? ` rdf:datatype="${esc(o.datatype.value)}"` : "";
        body.push(`    <${name}${attrs}>${esc(o.value)}</${name}>`);
      }
    }
    body.push("  </rdf:Description>");
  }
  const decls = [...namespaces].map(([ns, p]) => `    xmlns:${p}="${esc(ns)}"`).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n<rdf:RDF\n${decls}>\n${body.join("\n")}\n</rdf:RDF>\n`;
}

function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** A string whose lowercase form is itself: xml:lang as written, through the RDF/XML parser's toLowerCase(). */
function asWritten(value: string): string {
  const kept = new String(value) as string & { toLowerCase(): string };
  Object.defineProperty(kept, "toLowerCase", { value: () => value });
  return kept;
}
