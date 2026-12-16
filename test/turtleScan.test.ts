// The Turtle scan that names the line of an invalid literal as the reference does (where the literal starts).

import { describe, expect, it } from "vitest";
import { scanTurtle, turtleLiteralLines } from "../src/turtleScan.js";
import { PassDocument, RdfFormat } from "../src/index.js";

describe("scanTurtle", () => {
  it("finds strings with their start line, value and datatype", () => {
    const t = scanTurtle("# \"no\"\n<http://x/a{b}> <p> \"x\"^^<d> ;\n <q> \"\"\"multi\nline\"\"\" , 'a\\u00e4' .");
    expect(t.map((s) => [s.line, s.value, s.typed])).toEqual([[2, "x", true], [3, "multi\nline", false], [4, "aä", false]]);
  });

  it("resolves escapes", () => {
    const t = scanTurtle(String.raw`<a> <p> "\u0074wo\t\U0001F600\n\"q\"\\" .`);
    expect(t[0].value).toBe("two\t\u{1F600}\n\"q\"\\");
  });

  it("reads long and single-quoted strings", () => {
    const t = scanTurtle("<a> <p> '''it's\n''' , 'one' ,\n \"\"\"say \"hi\"\n\"\"\"^^<d> .");
    expect(t.map((s) => [s.line, s.value, s.typed])).toEqual([[1, "it's\n", false], [2, "one", false], [3, 'say "hi"\n', true]]);
  });

  it("ignores comments and strings inside IRIs", () => {
    const t = scanTurtle("# a \"P1X\"^^<d>\n<http://x/\"P1X\"> <p> <o'x> .\n<a> <p> \"P1X\"\n  ^^<d> .");
    expect(t.map((s) => [s.line, s.value, s.typed])).toEqual([[3, "P1X", true]]);
  });

  it("refuses what it cannot make sense of", () => {
    expect(() => scanTurtle("<a> <p> \"open .")).toThrow();
    expect(() => scanTurtle("<a> <p> \"line\nbreak\" .")).toThrow();
    expect(() => scanTurtle("<a> <p> <open")).toThrow();
    expect(scanTurtle("<a> <p> << <a> <b> <c> >> .")).toEqual([]);
  });

  it("names the first typed literal of each value, or nothing if it cannot scan", () => {
    const text = "<a> <p> \"P2X\" .\n<a> <q> \"P2X\"^^<d> .\n<a> <r> \"P2X\"^^<d> .";
    expect([...turtleLiteralLines(text, new Set(["P2X", "none"]))!]).toEqual([["P2X", 2]]);
    expect(turtleLiteralLines("<a> <p> \"open", new Set(["x"]))).toBeUndefined();
  });
});

describe("lines of invalid literals", () => {
  const XSD = "http://www.w3.org/2001/XMLSchema#";

  it("Turtle: where the literal starts", async () => {
    const doc = await PassDocument.parse(`# P1X
<http://x/a> <http://x/p> "aP1Xb" ;
  <http://x/q> "\\u0050\\u0031X"^^<${XSD}duration> .`, { format: RdfFormat.TURTLE });
    expect(doc.loadIssues.map((i) => i.line)).toEqual([3]);
  });

  it("RDF/XML: where the element is closed, with entities and CDATA", async () => {
    const doc = await PassDocument.parse(`<?xml version="1.0"?>
<!DOCTYPE rdf:RDF [ <!ENTITY v "P3X"> ]>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:x="http://x/">
  <!-- P1X P2X P3X -->
  <rdf:Description rdf:about="http://x/a" x:c="P1X">
    <x:p rdf:datatype="${XSD}duration">&#x50;1X
    </x:p>
    <x:q rdf:datatype="${XSD}duration"><![CDATA[P2X]]></x:q>
    <x:r rdf:datatype="${XSD}duration">&v;</x:r>
  </rdf:Description>
</rdf:RDF>`, { format: RdfFormat.RDF_XML });
    expect(doc.loadIssues.map((i) => [i.original, i.line])).toEqual([["P1X\n    ", 7], ["P2X", 8], ["P3X", 9]]);
  });
});
