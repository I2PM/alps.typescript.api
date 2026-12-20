// The canonical Turtle form and the content hash (alps.conformance FORMAT.md, canonical.ttl), as alps.java.api's
// CanonicalTurtleTest; and the SHA-256 they use.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataFactory } from "n3";
import { afterAll, describe, expect, it } from "vitest";
import { PassDocument, RdfFormat } from "../src/index.js";
import { loadDocument, saveDocument } from "../src/node.js";
import { sha256Hex } from "../src/sha256.js";

const PREFIXES = `@prefix alps: <http://www.imi.kit.edu/abstract-pass-ont#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix pass: <http://www.i2pm.net/standard-pass-ont#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
`;

const dir = mkdtempSync(join(tmpdir(), "alps-canonical-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function turtle(text: string): Promise<PassDocument> {
  return PassDocument.parse(text, { format: RdfFormat.TURTLE, baseIri: "http://example.org/" });
}

function canonical(doc: PassDocument): Promise<string> {
  return doc.serialize(RdfFormat.CANONICAL_TURTLE);
}

describe("SHA-256", () => {
  it("gives the standard test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))
      .toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    expect(sha256Hex("abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu"))
      .toBe("cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
    expect(sha256Hex("a".repeat(1_000_000))).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
  });

  it("hashes the UTF-8 bytes, as Node's crypto does, at every padding length", () => {
    for (let n = 0; n < 200; n++) {
      const text = "ü€😀x".repeat(n).slice(0, n);
      expect(sha256Hex(text), `${n}`).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    }
  });
});

describe("canonical Turtle", () => {
  it("writes the layout, prefixes and escapes", async () => {
    const doc = await turtle(PREFIXES + String.raw`
@prefix : <http://example.org/m#> .
:Model a pass:PASSProcessModel ; pass:hasModelComponentLabel "Order", "Bestellung"@de .
:S pass:hasModelComponentComment "tab\there \"quoted\" back\\slash\nline\u0001end" .
:S <http://example.org/other#p> "1.0"^^xsd:decimal , "x"^^<http://example.org/dt> .
:S pass:hasModelComponentID "a.b" ; rdfs:seeAlso <http://example.org/m#a.b> .
`);
    expect(await canonical(doc)).toBe("@prefix : <http://example.org/m#> .\n" + PREFIXES + String.raw`
:Model pass:hasModelComponentLabel "Bestellung"@de .
:Model pass:hasModelComponentLabel "Order" .
:Model a pass:PASSProcessModel .

:S <http://example.org/other#p> "1.0"^^xsd:decimal .
:S <http://example.org/other#p> "x"^^<http://example.org/dt> .
:S pass:hasModelComponentComment "tab\there \"quoted\" back\\slash\nline\u0001end" .
:S pass:hasModelComponentID "a.b" .
:S rdfs:seeAlso <http://example.org/m#a.b> .
`);
  });

  it("writes no default prefix when the models' namespaces differ", async () => {
    const doc = await turtle(PREFIXES + `
<http://example.org/a#M> a pass:PASSProcessModel .
<http://example.org/b/M> a pass:PASSProcessModel .
`);
    expect((await canonical(doc)).startsWith(PREFIXES + "\n<http://example.org/a#M> a pass:PASSProcessModel .\n")).toBe(true);
  });

  it("is the same after saving and loading in every format", async () => {
    const doc = await turtle(PREFIXES + `
<http://example.org/m#M> a pass:PASSProcessModel ; pass:contains <http://example.org/m#S> .
<http://example.org/m#S> a pass:FullySpecifiedSubject ; pass:hasModelComponentLabel "Kunde"@de, "Customer"@en .
<http://example.org/m#C> rdfs:subClassOf [ a owl:Restriction ; owl:onProperty <http://example.org/m#p> ;
        owl:someValuesFrom [ a owl:Class ; owl:oneOf ( "a" "b" ) ] ] .
`);
    const text = await canonical(doc);
    const hash = doc.contentHash();
    expect(hash).toBe(sha256Hex(text));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    for (const name of ["m.ttl", "m.nt", "m.jsonld", "m.owl"]) {
      await saveDocument(doc, join(dir, name));
      const again = await loadDocument(join(dir, name));
      expect(await canonical(again), name).toBe(text);
      expect(again.contentHash(), name).toBe(hash);
    }
    await saveDocument(doc, join(dir, "c.ttl"), { format: RdfFormat.CANONICAL_TURTLE });
    expect(readFileSync(join(dir, "c.ttl"), "utf8")).toBe(text);
    expect(await canonical(await loadDocument(join(dir, "c.ttl"))), "loading the canonical form changes nothing").toBe(text);
  });

  it("names blank nodes from their content", async () => {
    // Two identical restrictions on one class, each with a nested list: names must be distinct and consistent
    const text = PREFIXES + `
<http://example.org/m#M> a pass:PASSProcessModel .
<http://example.org/m#C> rdfs:subClassOf [ a owl:Restriction ; owl:onProperty <http://example.org/m#p> ;
        owl:someValuesFrom [ a owl:Class ; owl:oneOf ( "a" "b" ) ] ] ,
    [ a owl:Restriction ; owl:onProperty <http://example.org/m#p> ;
        owl:someValuesFrom [ a owl:Class ; owl:oneOf ( "a" "b" ) ] ] ,
    [ a owl:Restriction ; owl:onProperty <http://example.org/m#q> ] .
`;
    const first = await canonical(await turtle(text));
    expect(await canonical(await turtle(first)), "the canonical form of the canonical form is itself").toBe(first);
    const lines = first.split("\n");
    expect(lines.some((l) => /^:C rdfs:subClassOf _:b[0-9a-f]{16}_2 \.$/.test(l)), first).toBe(true);
    // Each blank node has exactly one name and appears as subject in one group
    const subjects = new Set(lines.filter((l) => l.startsWith("_:")).map((l) => l.slice(0, l.indexOf(" "))));
    expect(subjects.size, first).toBe(3 + 2 + 2 * 2);   // 3 restrictions, 2 classes, 2 lists of 2 cells
    // Statement order in the input does not matter
    const reordered = PREFIXES + `
<http://example.org/m#C> rdfs:subClassOf [ a owl:Restriction ; owl:onProperty <http://example.org/m#q> ] ,
    [ owl:someValuesFrom [ owl:oneOf ( "a" "b" ) ; a owl:Class ] ; owl:onProperty <http://example.org/m#p> ; a owl:Restriction ] ,
    [ a owl:Restriction ; owl:onProperty <http://example.org/m#p> ;
        owl:someValuesFrom [ a owl:Class ; owl:oneOf ( "a" "b" ) ] ] .
<http://example.org/m#M> a pass:PASSProcessModel .
`;
    expect(await canonical(await turtle(reordered))).toBe(first);
  });

  it("refuses shared blank nodes", async () => {
    const doc = await turtle(PREFIXES + `
_:x a owl:Restriction .
<http://example.org/A> rdfs:subClassOf _:x .
<http://example.org/B> rdfs:subClassOf _:x .
`);
    expect(() => doc.contentHash()).toThrow(/several statements/);
    await expect(canonical(doc)).rejects.toThrow(/several statements/);
    await expect(saveDocument(doc, join(dir, "refused.ttl"), { format: RdfFormat.CANONICAL_TURTLE })).rejects.toThrow();
    // Other formats still work
    await saveDocument(doc, join(dir, "ok.ttl"));
  });

  it("refuses blank nodes that reach themselves", async () => {
    const doc = await turtle(PREFIXES + "_:x rdfs:subClassOf _:y .\n_:y rdfs:subClassOf _:x .\n");
    expect(() => doc.contentHash()).toThrow(/reach themselves/);
  });

  it("writes an unpaired surrogate as U+FFFD, in the text, the order and the hash", async () => {
    const doc = await turtle(PREFIXES + "<http://example.org/m#M> a pass:PASSProcessModel .\n");
    const { namedNode, literal, quad } = DataFactory;
    for (const value of ["a\ud800b", "a\ufffdc", "a\udc00\ud83d\ude00"]) {
      doc.rawGraph.addQuad(quad(namedNode("http://example.org/m#M"), namedNode("http://example.org/m#p"), literal(value)));
    }
    const text = await canonical(doc);
    // sorted by the text as written: U+FFFD b, U+FFFD c, U+FFFD U+1F600 (a surrogate pair stays)
    expect(text).toContain(':M :p "a\ufffdb" .\n:M :p "a\ufffdc" .\n:M :p "a\ufffd\ud83d\ude00" .\n');
    expect(doc.contentHash()).toBe(sha256Hex(text));
  });

  it("refuses a language tag that Turtle cannot write", async () => {
    const doc = await PassDocument.parse(`<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:pass="http://www.i2pm.net/standard-pass-ont#">
  <pass:PASSProcessModel rdf:about="http://example.org/m#M">
    <pass:hasModelComponentLabel xml:lang="en_US">Order</pass:hasModelComponentLabel>
  </pass:PASSProcessModel>
</rdf:RDF>
`, { format: RdfFormat.RDF_XML, baseIri: "http://example.org/" });
    expect(doc.processModels[0].labels.get("en_US"), "the tag as written").toBe("Order");
    const message = 'Cannot write canonical Turtle: the language tag "en_US" cannot be written in Turtle';
    expect(() => doc.contentHash()).toThrow(message);
    await expect(canonical(doc)).rejects.toThrow(message);
  });

  it("changes the hash with any change", async () => {
    const doc = await turtle(PREFIXES + "<http://example.org/m#M> a pass:PASSProcessModel .\n");
    const before = doc.contentHash();
    doc.processModels[0].setLabel("x", "en");
    expect(doc.contentHash()).not.toBe(before);
    doc.processModels[0].setLabel(undefined, "en");
    expect(doc.contentHash()).toBe(before);
  });
});

describe("RDF/XML", () => {
  it("refuses characters XML does not allow, which other formats write", async () => {
    const doc = await turtle(PREFIXES + String.raw`<http://example.org/m#M> a pass:PASSProcessModel ;
    pass:hasModelComponentComment "control \u0001 here", "tab\tline\nreturn\r" .
`);
    await expect(doc.serialize(RdfFormat.RDF_XML)).rejects.toThrow(/cannot be written in RDF\/XML: it contains U\+0001/);
    await expect(saveDocument(doc, join(dir, "bad.owl"))).rejects.toThrow(/cannot be written in RDF\/XML/);
    expect(existsSync(join(dir, "bad.owl")), "nothing written").toBe(false);
    for (const format of [RdfFormat.TURTLE, RdfFormat.N_TRIPLES, RdfFormat.JSON_LD, RdfFormat.CANONICAL_TURTLE]) {
      expect(await doc.serialize(format), format).toContain("control");
    }
    doc.processModels[0].comment = "tab\tline\nreturn\r";
    expect(await doc.serialize(RdfFormat.RDF_XML)).toContain("tab\tline");
  });
});
