// Files made to do harm are refused quickly and clearly; the conformance suite's models/hostile has more of them.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { HttpLocation, PassDocument, RdfFormat, UnreadableDocumentError, sisi, StateKind, type LoadOptions, type State } from "../src/index.js";
import { checkTurtleNesting, expandEntities } from "../src/documentLimits.js";

const ROOT = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"'
  + ' xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#" xml:base="http://x/m">';
const TIMEOUT = 30_000;

function load(text: string, format: RdfFormat, options: LoadOptions = {}): Promise<PassDocument> {
  return PassDocument.parse(text, { ...options, format, baseIri: "http://x/m" });
}

async function refused(reason: string, text: string, format: RdfFormat): Promise<void> {
  const error: unknown = await load(text, format).then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(UnreadableDocumentError);
  expect((error as Error).message).toMatch(new RegExp(`^Not a readable ${format} document: `));
  expect((error as Error).message).toContain(reason);
}

function label(dtd: string, text: string): string {
  return `${dtd}${ROOT}<rdf:Description rdf:about="#A"><rdfs:label>${text}</rdfs:label></rdf:Description></rdf:RDF>`;
}

/** Entities a1 to a15, each `times` times the one before; a0 is given. */
function doubling(a0: string, times: number): string {
  let dtd = `<!DOCTYPE rdf:RDF [<!ENTITY a0 "${a0}">`;
  for (let i = 1; i <= 15; i++) dtd += `<!ENTITY a${i} "${`&a${i - 1};`.repeat(times)}">`;
  return dtd + "]>";
}

describe("files made to do harm", () => {
  it("entities cannot make a document huge", async () => {
    await refused("too large", label(doubling("lol", 10), "&a15;"), RdfFormat.RDF_XML);
    await refused("contains itself", label('<!DOCTYPE rdf:RDF [<!ENTITY a "&a;">]>', "&a;"), RdfFormat.RDF_XML);
  }, TIMEOUT);

  it("entities that double without text are harmless", async () => {
    await load(label(doubling("", 100), "x&a15;"), RdfFormat.RDF_XML);
  }, TIMEOUT);

  it("broken entity definitions do not slow down loading", async () => {
    await refused("", `<!DOCTYPE rdf:RDF [${'<!ENTITY a "x" '.repeat(100_000)}]>${ROOT}</rdf:RDF>`, RdfFormat.RDF_XML);
    await refused("does not end", `<!DOCTYPE rdf:RDF [${'<!ENTITY a "x">'.repeat(1000)}${ROOT}</rdf:RDF>`, RdfFormat.RDF_XML);
    await refused("", `${ROOT}<rdf:Description rdf:about="${"&".repeat(1_000_000)}"/></rdf:RDF>`, RdfFormat.RDF_XML);
    await refused("", "<" + "a".repeat(1_000_000), RdfFormat.RDF_XML);
  }, TIMEOUT);

  it("replaces entities only where they count, and keeps the lines", () => {
    const dtd = '<!DOCTYPE r [\n<!-- <!ENTITY c "no"> -->\n<!ENTITY q \'"\'>\n<!ENTITY amp "no">\n<!ENTITY q "second">]>';
    expect(expandEntities(`${dtd}<r a="&q;">&q;&amp;&#38; & <!--&q;--><![CDATA[&q;]]><?p &q;?></r>`))
      .toBe('\n\n\n\n<r a="&#34;">"&amp;&#38; & <!--&q;--><![CDATA[&q;]]><?p &q;?></r>');
    expect(() => expandEntities(`${dtd}<r>&c;</r>`)).toThrow("the entity &c; is not defined in the document");
  });

  it("refuses RDF/XML that is cut off, and keeps every part of a text", async () => {
    const whole = label("", "a &lt;<!-- c --> <![CDATA[<b> & ]]>c");
    expect(await (await load(whole, RdfFormat.RDF_XML)).serialize(RdfFormat.N_TRIPLES)).toContain('"a < <b> & c"');
    await refused("unclosed tag", whole.slice(0, -"</rdf:RDF>".length), RdfFormat.RDF_XML);
    await refused("", label("", "Q & A"), RdfFormat.RDF_XML);
  });

  it("refuses deep nesting", async () => {
    const n = 100_000;
    await refused("levels deep", ROOT + "<rdf:Description><rdfs:seeAlso>".repeat(n), RdfFormat.RDF_XML);
    await refused("levels deep", "<http://x/a> <http://x/p> " + "(".repeat(n), RdfFormat.TURTLE);
    await refused("levels deep", "[".repeat(n), RdfFormat.JSON_LD);
  }, TIMEOUT);

  it("counts only brackets that open something", () => {
    const many = "[".repeat(200);
    expect(() => checkTurtleNesting(`<http://x/${many}> <p> "${many}\\"${many}", """${many}"${many}""", 'a' . # ${many}`)).not.toThrow();
    expect(() => checkTurtleNesting(`"a" ${many}`)).toThrow("nested more than 100 levels deep");
  });

  it("gives deeply nested blank nodes a canonical form and saves them", async () => {
    let chain = "<http://x/a> <http://x/p> _:b0 .\n";
    for (let i = 0; i < 30_000; i++) chain += `_:b${i} <http://x/p> _:b${i + 1} .\n`;
    const doc = await load(chain, RdfFormat.N_TRIPLES);
    expect(doc.contentHash()).toHaveLength(64);
    // the writers do not nest blank nodes, so unlike in Java this works
    expect(await doc.serialize(RdfFormat.TURTLE)).toContain("<http://x/a> <http://x/p> _:");
  }, TIMEOUT);

  it("saves only what can be opened again", async () => {
    const rdf = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#";
    let text = "<http://x/a> <http://x/p> _:b0 .\n";
    for (let i = 0; i < 150; i++) text += `_:b${i} ${rdf}first> _:b${i + 1} .\n_:b${i} ${rdf}rest> ${rdf}nil> .\n`;
    const doc = await load(text, RdfFormat.N_TRIPLES);
    for (const format of Object.values(RdfFormat)) {
      if (format === RdfFormat.JSON_LD) await expect(doc.serialize(format)).rejects.toThrow("levels deep");
      else expect((await load(await doc.serialize(format), format)).contentHash()).toBe(doc.contentHash());
    }
  }, TIMEOUT);

  it("loads external contexts only when allowed", async () => {
    let requests = 0;
    let model = "";
    const server = createServer((request, response) => {
      if (request.url === "/model") {
        response.writeHead(200, { "Content-Type": "application/ld+json" }).end(model);
        return;
      }
      requests++;
      response.writeHead(200, { "Content-Type": "application/ld+json" }).end('{"@context":{"p":"http://x/p"}}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/c`;
      const json = `{"@context":"${address}","@id":"http://x/a","p":"v"}`;
      await refused("external context", json, RdfFormat.JSON_LD);
      await refused("external context", `{"@context":{"@version":1.1,"@import":"${address}"},"@id":"http://x/a","p":"v"}`, RdfFormat.JSON_LD);
      await refused("external context", `{"@id":"http://x/a","http://x/p":{"@context":["${address}"],"@id":"http://x/b"}}`, RdfFormat.JSON_LD);
      expect(requests).toBe(0);
      const doc = await load(json, RdfFormat.JSON_LD, { allowRemoteContexts: true });
      expect(requests).toBe(1);
      expect(await doc.serialize(RdfFormat.N_TRIPLES)).toContain('<http://x/p> "v"');

      // the same for a document on a server
      model = json;
      const location = HttpLocation.at(address.replace(/\/c$/, "/model"));
      await expect(PassDocument.open(location)).rejects.toThrow("external context");
      expect(requests).toBe(1);
      const opened = await PassDocument.open(location, { allowRemoteContexts: true });
      expect(opened.contentHash()).toBe(doc.contentHash());
    } finally {
      server.close();
    }
  }, TIMEOUT);

  it("reads keys that JavaScript objects have by themselves like any other", async () => {
    const doc = await load('{"@context":{"constructor":"http://x/c d"},"@id":"http://x/a","constructor":"v"}', RdfFormat.JSON_LD);
    expect(await doc.serialize(RdfFormat.N_TRIPLES)).toContain('<http://x/a> <http://x/c%20d> "v"');
  });
});

describe("SiSi on models with too many paths", () => {
  function clerk() {
    const doc = PassDocument.create("http://example.org/sisi-test");
    const model = doc.createProcessModel("Model");
    const behavior = model.createLayer("Layer").createSubject("Clerk").createBaseBehavior("SBD_Clerk");
    const state = (id: string): State => behavior.createState(id, StateKind.DO);
    return { model, behavior, state };
  }
  const simulated = (result: sisi.SimulationResult) => result.subjects.find((s) => s.name === "Clerk")!.simulated;

  it("reports them instead of using up the memory", () => {
    const { model, behavior, state } = clerk();
    let previous = state("S0");
    for (let i = 1; i <= 40; i++) {
      const next = state(`S${i}`);
      behavior.createTransition(`T${i}a`, previous, next);
      behavior.createTransition(`T${i}b`, previous, next);
      previous = next;
    }
    previous.isEndState = true;

    const result = sisi.runSisi(model);
    expect(simulated(result)).toBe(false);
    expect(result.findings.some((f) => f.severity === sisi.Severity.ERROR
      && f.message.startsWith("The behavior of Clerk is not simulated: the paths of the model have more than")), result.report()).toBe(true);
    expect(result.findings.some((f) => f.message.includes("not in a valid path")), result.report()).toBe(false);
  }, TIMEOUT);

  it("the limit of path steps can be changed", () => {
    const { model, behavior, state } = clerk();
    const [a, b, c] = [state("A"), state("B"), state("C")];
    behavior.createTransition("AB", a, b);
    behavior.createTransition("BC", b, c);
    c.isEndState = true;
    expect(simulated(sisi.runSisi(model, new sisi.SiSiSettings().withMaxPathSteps(2)))).toBe(false);
    expect(simulated(sisi.runSisi(model, new sisi.SiSiSettings().withMaxPathSteps(3)))).toBe(true);
  });
});
