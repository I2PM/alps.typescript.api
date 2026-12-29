// The API as an application uses it. That the results equal the other libraries' is checked by conformance.test.ts.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { DataFactory } from "n3";
import { describe, expect, it } from "vitest";
import { loadDocument } from "../src/node.js";
import { jsonString } from "../src/sisi/modelCheck.js";
import {
  BehaviorKind,
  InvalidIriError,
  IriHandling,
  LayerKind,
  Links,
  PassDocument,
  RdfFormat,
  StandardPass,
  State,
  StateKind,
  Subject,
  SubjectBehavior,
  SubjectKind,
  Transition,
  TransitionSnapshot,
  UnreadableDocumentError,
  setLogger,
  sisi,
} from "../src/index.js";

const TTL = `
@prefix pass: <${StandardPass.NS}> .
<http://example.org/m#M> a pass:PASSProcessModel ; pass:contains <http://example.org/m#S> .
<http://example.org/m#S> a pass:FullySpecifiedSubject ; pass:hasModelComponentID "S" ;
    pass:containsBaseBehavior <http://example.org/m#B> .
<http://example.org/m#B> a pass:SubjectBaseBehavior ; pass:contains <http://example.org/m#A>, <http://example.org/m#E> .
<http://example.org/m#A> a pass:DoState ; pass:hasModelComponentID "A" .
<http://example.org/m#E> a pass:DoState, pass:EndState ; pass:hasModelComponentID "E" .
<http://example.org/m#T> a pass:DoTransition ; pass:hasSourceState <http://example.org/m#A> ;
    pass:hasTargetState <http://example.org/m#E> ; pass:belongsTo <http://example.org/m#B> .
`;

describe("PassDocument", () => {
  it("parses text and reads links from both ends", async () => {
    const doc = await PassDocument.parse(TTL, { format: RdfFormat.TURTLE });
    const subject = doc.elementById("S");
    expect(subject).toBeInstanceOf(Subject);
    const a = doc.elementById("A") as State;
    expect(a.outgoingTransitions.map((t) => t.iri)).toEqual(["http://example.org/m#T"]);
    expect(a.kind).toBe(StateKind.DO);
    expect((doc.elementById("E") as State).isEndState).toBe(true);
    expect(a.hasType(StandardPass.State)).toBe(true);
  });

  it("refuses invalid IRIs in strict mode and repairs them otherwise", async () => {
    const xml = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
      xmlns:pass="${StandardPass.NS}"><pass:PASSProcessModel rdf:about="http://example.org/SID 1#M"/></rdf:RDF>`;
    await expect(PassDocument.parse(xml, { iriHandling: IriHandling.STRICT })).rejects.toBeInstanceOf(InvalidIriError);
    const doc = await PassDocument.parse(xml);
    expect(doc.processModels.map((m) => m.iri)).toEqual(["http://example.org/SID%201#M"]);
    expect(doc.loadIssues).toHaveLength(1);
  });

  it("rejects files that are no RDF", async () => {
    await expect(PassDocument.parse("<html><body/></html>", { name: "page.xml" })).rejects.toBeInstanceOf(UnreadableDocumentError);
  });

  it("creates, edits and saves in every format", async () => {
    const doc = PassDocument.create("http://example.org/new");
    const layer = doc.createProcessModel("Model").createLayer("Base", LayerKind.BASE);
    const shop = layer.createSubject("Shop");
    const sbd = shop.createBaseBehavior("SBD");
    const a = sbd.createState("A", StateKind.DO);
    const b = sbd.createState("B", StateKind.DO);
    b.isEndState = true;
    sbd.createTransition("AB", a, b);
    expect(sbd.initialState?.equals(a)).toBe(true);
    for (const format of [RdfFormat.TURTLE, RdfFormat.N_TRIPLES, RdfFormat.RDF_XML, RdfFormat.JSON_LD]) {
      const text = await doc.serialize(format, Links.AS_STATED);
      const again = await PassDocument.parse(text, { format, baseIri: "http://example.org/new" });
      expect(again.rawGraph.size, format).toBe(doc.rawGraph.size);
      expect((again.elementById("A") as State).outgoingTransitions.length, format).toBe(1);
    }
  });

  it("gives new layers and behaviors priorities", () => {
    // As the PASS tools write it: layers numbered in creation order, behaviors 1
    const doc = PassDocument.create("http://example.org/new");
    const model = doc.createProcessModel("Model");
    const layer = model.createLayer("Base", LayerKind.BASE);
    expect(layer.priority).toBe(1);
    expect(model.createLayer("Extension", LayerKind.EXTENSION).priority).toBe(2);
    layer.priority = 7;
    expect(model.createLayer("Third").priority).toBe(8);
    const sbd = layer.createSubject("Customer").createBaseBehavior("SBD_Customer");
    expect(sbd.priority).toBe(1);
    sbd.priority = 3;
    expect(sbd.priority).toBe(3);
    const a = sbd.createState("A", StateKind.DO);
    const b = sbd.createState("B", StateKind.DO);
    b.isEndState = true;
    const t = sbd.createTransition("AB", a, b);
    expect(t.priority).toBeUndefined();
    t.priority = 2;
    expect(t.priority).toBe(2);
    t.priority = 5;
    expect(t.priority).toBe(5);
    expect(doc.validate().ofRule("behavior-priority")).toHaveLength(0);
    expect(doc.validate().ofRule("layer-priority")).toHaveLength(0);
  });

  it("finds elements of a kind by ID", () => {
    const doc = PassDocument.create("http://example.org/new");
    const layer = doc.createProcessModel("Model").createLayer("Base");
    const customer = layer.createSubject("Customer");
    const sbd = customer.createBaseBehavior("SBD_Customer");
    const found: Subject | undefined = doc.elementById("Customer", Subject);
    expect(found?.iri).toBe(customer.iri);
    expect(doc.elementById("SBD_Customer", SubjectBehavior)?.iri).toBe(sbd.iri);
    expect(doc.elementById("Customer", State), "not of that kind").toBeUndefined();
    expect(doc.elementById("Nobody", Subject)).toBeUndefined();
    // Several elements with one ID: of those of the kind, the one with the smallest IRI
    const dup = sbd.createState("Dup", StateKind.DO);
    dup.id = "Customer";
    expect(doc.elementById("Customer", Subject)?.iri).toBe(customer.iri);
    expect(doc.elementById("Customer", State)?.iri).toBe(dup.iri);
    expect(doc.elementById("Customer", Transition)).toBeUndefined();
  });
});

describe("validation", () => {
  it("reports, filters and refuses to save with errors", async () => {
    const { Check, Severity, ValidationOptions } = await import("../src/index.js");
    const doc = await PassDocument.parse(TTL, { format: RdfFormat.TURTLE });
    const report = doc.validate();
    expect(report.issues.length).toBeGreaterThan(0);
    expect(report.issues.every((i) => i.toString().includes(i.rule))).toBe(true);
    expect(doc.validate(ValidationOptions.off()).issues).toHaveLength(0);
    const onlyBehavior = doc.validate(ValidationOptions.defaults().only(Check.BEHAVIOR));
    expect(onlyBehavior.issues.every((i) => i.check === Check.BEHAVIOR)).toBe(true);
    const errorsOnly = doc.validate(new ValidationOptions({ minimumSeverity: Severity.ERROR }));
    expect(errorsOnly.issues.every((i) => i.severity === Severity.ERROR)).toBe(true);
    const rule = report.issues[0].rule;
    expect(doc.validate(ValidationOptions.defaults().disable(rule)).ofRule(rule)).toHaveLength(0);
  });

  it("reuses the validation of an unchanged document", async () => {
    const { Check, ValidationOptions } = await import("../src/index.js");
    const doc = await PassDocument.parse(TTL, { format: RdfFormat.TURTLE });
    expect(doc.currentValidation, "never validated").toBeUndefined();
    const first = doc.validate();
    expect(doc.currentValidation).toBe(first);
    expect(doc.validate(), "validating the unchanged document again gives the same report").toBe(first);
    expect(doc.validate(ValidationOptions.defaults().without(Check.INTERACTION)), "other checks: validated anew").not.toBe(first);

    const revision = doc.revision;
    (doc.element("http://example.org/m#S") as Subject).setLabel("Kunde", "de");
    expect(doc.revision, "a change through the API counts").toBeGreaterThan(revision);
    expect(doc.currentValidation, "after a change the validation is no longer current").toBeUndefined();
    expect(doc.validate()).not.toBe(first);

    doc.validate();
    doc.rawGraph.addQuad(DataFactory.quad(DataFactory.namedNode("http://example.org/x"),
      DataFactory.namedNode("http://example.org/p"), DataFactory.literal("direct")));
    expect(doc.currentValidation, "a change made directly in the raw graph counts too").toBeUndefined();
  });
});

describe("validation details as Java", () => {
  it("counts an element as part of the document when it appears in any position of its statements", async () => {
    const doc = await PassDocument.parse(`${TTL}
<http://example.org/m#A> <http://example.org/m#Linked> <http://example.org/m#E> .`, { format: RdfFormat.TURTLE });
    // a type that only the graph with inferences holds, for an IRI the document uses only as a predicate
    doc.graph.addQuad(DataFactory.quad(DataFactory.namedNode("http://example.org/m#Linked"),
      DataFactory.namedNode("http://www.w3.org/1999/02/22-rdf-syntax-ns#type"), DataFactory.namedNode(StandardPass.Transition)));
    const rules = doc.validate().issues.filter((i) => i.elementIri === "http://example.org/m#Linked").map((i) => i.rule);
    expect(rules).toContain("transition-source");
  });

  it("splits IRIs into namespace and local name as Jena does", async () => {
    const { jenaLocalName, jenaNamespace } = await import("../src/jenaIri.js");
    expect(jenaLocalName(StandardPass.NS + "FullySpecifiedSubject")).toBe("FullySpecifiedSubject");
    expect(jenaNamespace(StandardPass.NS + "1Subject")).toBe(StandardPass.NS + "1");
    expect(jenaLocalName(StandardPass.NS + "Fully%20Specified")).toBe("Specified");
    expect(jenaLocalName(StandardPass.NS + "Sub-ject.v2")).toBe("Sub-ject.v2");
    expect(jenaLocalName("http://example.org/a/%41bc")).toBe("bc");
    expect(jenaLocalName("http://example.org/x%2")).toBe("");
    expect(jenaLocalName("mailto:abc")).toBe("bc");
  });

  it("orders findings that tie in severity, rule and element by message, by UTF-16 code units", async () => {
    const doc = await PassDocument.parse(TTL, { format: RdfFormat.TURTLE });
    const issues = doc.validate().issues;
    for (let i = 1; i < issues.length; i++) {
      const [a, b] = [issues[i - 1], issues[i]];
      if (a.severity === b.severity && a.rule === b.rule && a.elementIri === b.elementIri) expect(a.message < b.message).toBe(true);
    }
  });

  it("writes RDF/XML with property names split as Jena does, and refuses properties without an XML name", async () => {
    const doc = await PassDocument.parse(`${TTL}
<http://example.org/m#A> <http://example.org/p#1value> "x" ; <urn:x-p:limit-5> "y" .`, { format: RdfFormat.TURTLE });
    const xml = await doc.serialize(RdfFormat.RDF_XML, Links.AS_STATED);
    expect(xml).toContain(":value>x</");
    const again = await PassDocument.parse(xml, { format: RdfFormat.RDF_XML });
    expect(again.rawGraph.size).toBe(doc.rawGraph.size);
    const bad = await PassDocument.parse(`${TTL}
<http://example.org/m#A> <http://example.org/p/9> "z" .`, { format: RdfFormat.TURTLE });
    await expect(bad.serialize(RdfFormat.RDF_XML)).rejects.toThrow(/cannot be written in RDF\/XML/);
    expect(await bad.serialize(RdfFormat.TURTLE)).toContain("<http://example.org/p/9>");
  });

  it("gives language tags Jena's case", async () => {
    const { jenaLangTag } = await import("../src/langTag.js");
    const cases: [string, string][] = [["en-us", "en-US"], ["zh-hant-tw", "zh-Hant-TW"], ["de-a-xyz", "de-a-xyz"],
      ["sgn-be-fr", "sgn-BE-FR"], ["en-gb-oed", "en-GB-oed"], ["i-klingon", "i-klingon"], ["x-private", "x-private"],
      ["en-latn-latn", "en-Latn-latn"], ["ab-cd-ef", "ab-CD-EF"], ["en-us-a", "en-US-a"], ["en-abcd-efgh", "en-Abcd-efgh"],
      ["qaa-qaaa-qm", "qaa-Qaaa-QM"], ["en-us-latn-cd", "en-US-Latn-CD"], ["en_us", "en_us"], ["123", "123"], ["", ""]];
    for (const [tag, jena] of cases) expect(jenaLangTag(tag), tag).toBe(jena);
    const doc = await PassDocument.parse(`${TTL}
<http://example.org/m#S> <${StandardPass.hasModelComponentLabel}> "Kunde"@DE-at , "client"@zh-hant-TW .`,
    { format: RdfFormat.TURTLE });
    expect([...(doc.elementById("S") as Subject).labels.keys()].sort()).toEqual(["de-AT", "zh-Hant-TW"]);
  });

  it("orders labels by language tag, keeping the smallest text per tag", async () => {
    const doc = await PassDocument.parse(`${TTL}
<http://example.org/m#S> <${StandardPass.hasModelComponentLabel}> "Customer"@en , "Kunde"@de , "Abnehmer"@de ,
    "client"@fr , "Zeta" .`, { format: RdfFormat.TURTLE });
    const expected = [["", "Zeta"], ["de", "Abnehmer"], ["en", "Customer"], ["fr", "client"]];
    expect([...(doc.elementById("S") as Subject).labels]).toEqual(expected);
    expect([...doc.processModels[0].snapshot().subject("S")!.labels]).toEqual(expected);
  });

  it("decodes single-byte charsets as Java does", async () => {
    const { decode } = await import("../src/iriRepair.js");
    const bytes = (encoding: string, ...high: number[]) =>
      new Uint8Array([...new TextEncoder().encode(`<?xml version="1.0" encoding="${encoding}"?>`), ...high]);
    const tail = (encoding: string, ...high: number[]) => decode(bytes(encoding, ...high)).slice(-high.length);
    expect(tail("ISO-8859-15", 0xa4, 0xa6)).toBe("\u20ac\u0160");
    expect(tail("windows-1250", 0x8a, 0x81, 0x98)).toBe("\u0160\ufffd\ufffd"); // TextDecoder: U+0081, U+0098
    expect(tail("ISO-8859-9", 0x80, 0xfd)).toBe("\u0080\u0131"); // TextDecoder reads windows-1254: U+20AC
    expect(tail("Cp1251", 0xc0)).toBe("\u0410");
    expect(tail("KOI8-R", 0xc1)).toBe("\u0430");
  });
});

describe("model check", () => {
  const EXAMPLE5 = join(process.env.ALPS_CONFORMANCE ?? join(import.meta.dirname, "..", "..", "alps.conformance"),
    "models", "basic", "Example5.owl");
  const example5 = () => loadDocument(EXAMPLE5);

  it.skipIf(!existsSync(EXAMPLE5))("sorts the findings into the sections of the add-in", async () => {
    const check = sisi.modelCheck((await example5()).processModels[0]);
    expect(check.depth).toBe(2);
    expect(check.simulated).toBe(true);
    expect(check.validation).toBeUndefined();
    // Example5: two SID messages the behavior never uses (construction), a response that never comes (additional),
    // the end-state chances adding up to 75% (runtime chance)
    expect(check.constructionProblems, check.toString()).toHaveLength(3);
    expect(check.additionalProblems, check.toString()).toHaveLength(1);
    expect(check.runtimeChanceProblems, check.toString()).toHaveLength(1);
    expect(check.findings.length).toBe(check.constructionProblems.length + check.additionalProblems.length
      + check.runtimeChanceProblems.length);
    expect(check.advice.startsWith("Fix the construction problems first")).toBe(true);
    expect(check.isClean).toBe(false);
    const text = check.toString();
    expect(text).toContain("#### Construction Problems (3)");
    expect(text).toContain("Advice: ");
  });

  it.skipIf(!existsSync(EXAMPLE5))("writes valid JSON with counts and findings", async () => {
    const check = sisi.modelCheck((await example5()).processModels[0]);
    const json = JSON.parse(check.toJson());
    expect(json.depth).toBe(2);
    expect(json.validation).toBeNull();
    expect(json.counts.construction).toBe(3);
    expect(json.findings).toHaveLength(check.findings.length);
    expect(json.findings[0].section).toBe("CONSTRUCTION");
    expect(jsonString("a\"b\\c\n\u0001")).toBe("\"a\\\"b\\\\c\\n\\u0001\"");
    for (const s of ["a\"b\\c\n\u0001\b\f\r\t\u001f", "ünïcödé €", "\u{1F600}", ""]) expect(jsonString(s)).toBe(JSON.stringify(s));
  });

  it.skipIf(!existsSync(EXAMPLE5))("does not validate an unchanged document twice", async () => {
    const doc = await example5();
    const model = doc.processModels[0];
    const options = sisi.ModelCheckOptions.defaults().withValidation();
    const first = sisi.modelCheck(model, options);
    expect(first.validation).toBeDefined();
    expect(first.validationReused).toBe(false);
    const second = sisi.modelCheck(model, options);
    expect(second.validationReused, "the document has not changed").toBe(true);
    expect(second.validation).toBe(first.validation);
    model.setLabel("changed", "");
    expect(sisi.modelCheck(model, options).validationReused, "changed documents are validated again").toBe(false);
    expect(JSON.parse(second.toJson()).validation.reused).toBe(true);
  });

  it.skipIf(!existsSync(EXAMPLE5))("does not run SiSi after validation errors unless asked", async () => {
    const doc = await example5();
    const model = doc.processModels[0];
    // a send state that is also an end state: types the ontology declares disjoint, a validation error
    const behavior = model.layers[0].subjects[0].baseBehavior!;
    behavior.createState("SendAndEnd", StateKind.SEND).isEndState = true;
    const stopped = sisi.modelCheck(model, sisi.ModelCheckOptions.defaults().withValidation());
    expect(stopped.validation!.conforms, stopped.toString()).toBe(false);
    expect(stopped.simulated).toBe(false);
    expect(stopped.validationReused, "the changed document was validated anew").toBe(false);
    expect(stopped.findings).toHaveLength(0);
    expect(stopped.advice).toContain("SiSi did not run");
    const forced = sisi.modelCheck(model, sisi.ModelCheckOptions.defaults().withValidation().simulatingDespiteValidationErrors());
    expect(forced.simulated).toBe(true);
    expect(forced.validationReused).toBe(true);
    expect(forced.advice.startsWith("The ontology validation found")).toBe(true);
  });

  it.skipIf(!existsSync(EXAMPLE5))("cannot validate a snapshot", async () => {
    const model = (await example5()).processModels[0];
    expect(() => sisi.modelCheck(model.snapshot(), sisi.ModelCheckOptions.defaults().withValidation())).toThrow();
    expect(sisi.modelCheck(model.snapshot()).toJson()).toBe(sisi.modelCheck(model).toJson());
  });

  it("has a depth of 1 to 5", () => {
    expect(() => sisi.ModelCheckOptions.defaults().withDepth(0)).toThrow(RangeError);
    expect(() => sisi.ModelCheckOptions.defaults().withDepth(6)).toThrow(RangeError);
    expect(sisi.ModelCheckOptions.defaults().withDepth(5).depth).toBe(5);
  });

  it.skipIf(!existsSync(EXAMPLE5))("logs through the logger that is set", async () => {
    const messages: string[] = [];
    setLogger({ debug: (m) => messages.push("DEBUG " + m), info: (m) => messages.push("INFO " + m), warn: (m) => messages.push("WARN " + m) });
    try {
      const doc = await example5();
      doc.validate();
      sisi.modelCheck(doc.processModels[0], sisi.ModelCheckOptions.defaults().withValidation());
    } finally {
      setLogger(undefined);
    }
    expect(messages.some((m) => m.startsWith("INFO Model check of ") && m.includes("validation reused"))).toBe(true);
    expect(messages.some((m) => m.startsWith("INFO SiSi on ") && m.includes("(depth 2): 2 subject(s), 5 finding(s): 3 construction, 1 additional, 1 runtime chance;"))).toBe(true);
    expect(messages.some((m) => m.startsWith("DEBUG SiSi finding CONSTRUCTION "))).toBe(true);
    expect(messages.some((m) => m.startsWith("DEBUG SiSi worked through the subjects "))).toBe(true);
  });
});

describe("snapshots", () => {
  it("copies the model into linked, immutable objects", async () => {
    const { DayTimeDuration } = await import("../src/index.js");
    const doc = await PassDocument.parse(TTL, { format: RdfFormat.TURTLE });
    const snap = doc.processModels[0].snapshot();
    const a = snap.subject("S")!.baseBehavior!.state("A")!;
    expect(a.outgoingTransitions[0].target?.id).toBe("E");
    expect(snap.size).toBe(5);
    expect(() => { (a as { kind: unknown }).kind = StateKind.SEND; }).toThrow();
    expect(DayTimeDuration.parse("P1DT2H30M")?.toString()).toBe("PT26H30M");
    expect(DayTimeDuration.parse("PT1.5S")?.milliseconds).toBe(1500);
    expect(DayTimeDuration.parse("P1M")).toBeUndefined();
  });
});

describe("sisi", () => {
  const ALPS = "http://www.imi.kit.edu/abstract-pass-ont#";
  const SISI_TTL = `
@prefix pass: <${StandardPass.NS}> .
@prefix alps: <${ALPS}> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<http://example.org/m#M> a pass:PASSProcessModel ; pass:contains <http://example.org/m#S> .
<http://example.org/m#S> a pass:FullySpecifiedSubject ; pass:hasModelComponentID "S" ;
    pass:containsBaseBehavior <http://example.org/m#B> .
<http://example.org/m#B> a pass:SubjectBaseBehavior ; pass:contains <http://example.org/m#A>, <http://example.org/m#E> .
<http://example.org/m#A> a pass:DoState, pass:InitialStateOfBehavior ; pass:hasModelComponentID "A" ;
    alps:hasSimpleSimDurationMeanValue "PT2H"^^xsd:dayTimeDuration .
<http://example.org/m#E> a pass:DoState, pass:EndState ; pass:hasModelComponentID "E" ;
    alps:hasSimpleSimDurationMeanValue "PT30M"^^xsd:dayTimeDuration .
<http://example.org/m#T> a pass:DoTransition ; pass:hasSourceState <http://example.org/m#A> ;
    pass:hasTargetState <http://example.org/m#E> ; pass:belongsTo <http://example.org/m#B> .
`;

  it("adds up a sequence of states and reports it", async () => {
    const doc = await PassDocument.parse(SISI_TTL, { format: RdfFormat.TURTLE });
    const result = sisi.runSisi(doc.processModels[0]);
    const s = result.subject("S")!;
    expect(s.simulated).toBe(true);
    expect(s.activeDuration.meanHours).toBe(2.5);
    expect(s.activeDuration.known).toBe(true);
    expect([...s.endStateChances]).toEqual([["E", 1]]);
    expect(sisi.subjectsCsv(result).split("\n")[1]).toMatch(/^S;true;true;true;true;2\.50;0\.00;2\.50;2\.50;/);
    expect(sisi.endStatesCsv(result)).toBe("subject;endState;chance\nS;E;1.0000\n");
    // a snapshot gives the same times; settings can be changed
    const again = sisi.runSisi(doc.processModels[0].snapshot(), new sisi.SiSiSettings().withMaxRecursionDepth(1));
    expect(again.subject("S")!.activeDuration).toEqual(s.activeDuration);
  });
});

describe("incremental inference", () => {
  it("keeps the inferences equal to a full recomputation, and editing stays fast", async () => {
    const { materialize } = await import("../src/inference.js");
    const doc = PassDocument.create("http://example.org/incremental");
    const layer = doc.createProcessModel("M").createLayer("L", LayerKind.BASE);
    const shop = layer.createSubject("Shop");
    const clerk = layer.createSubject("Clerk");
    const order = layer.createMessageSpecification("Order");
    const sbd = shop.createBaseBehavior("SBD");
    const started = Date.now();
    let prev: State | undefined;
    for (let i = 0; i < 500; i++) {
      const s = sbd.createState("S" + i, i % 3 === 0 ? StateKind.SEND : StateKind.DO);
      if (prev) {
        const t = sbd.createTransition("T" + i, prev, s);
        if (prev.kind === StateKind.SEND) t.setMessage(clerk, order);
      }
      prev = s;
      void sbd.states; // read between edits, as building code does
    }
    prev!.isEndState = true;
    // removals, each checked against a full recomputation below
    const states = sbd.states;
    for (const t of sbd.transitions.slice(0, 50)) t.target = states[0]; // re-linking: a removal and an addition
    states[2].isInitialState = true; // the old initial state loses its type, but stays a state
    for (let i = 3; i < 200; i += 3) states[i].delete(); // cascading deletes
    prev!.isEndState = false;
    sbd.createState("After", StateKind.DO);
    expect(states[0].hasType(StandardPass.State)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    const fresh = materialize(doc.rawGraph, doc.hierarchy);
    const key = (q: { subject: { value: string }; predicate: { value: string }; object: { value: string; termType: string } }) =>
      `${q.subject.value} ${q.predicate.value} ${q.object.termType}:${q.object.value}`;
    const actual = new Set(doc.graph.getQuads(null, null, null, null).map(key));
    const expected = new Set(fresh.getQuads(null, null, null, null).map(key));
    expect(actual.size).toBe(expected.size);
    for (const k of expected) expect(actual.has(k), k).toBe(true);
  });
});

describe("behaviors listed twice", () => {
  // sorted before and after the shop
  it.each(["A_Guard", "Z_Guard"])("belong to the extension %s", (name) => {
    const model = PassDocument.create("http://example.org/twice").createProcessModel("M");
    const customer = model.createSubject("Customer");
    const shop = model.createSubject("Shop");
    const order = model.createMessageSpecification("Order");
    const c = customer.createBaseBehavior("SBD_Customer");
    c.createTransition("Send", c.createState("C1", StateKind.SEND), c.createState("C2", StateKind.DO)).setMessage(shop, order);
    const guard = model.createSubject(name, SubjectKind.GUARD_EXTENSION);
    guard.extendedSubject = shop;
    const behavior = guard.createBehavior("SBD_Guard", BehaviorKind.GUARD);
    shop.addRelated(StandardPass.containsBehavior, behavior);
    expect(behavior.subject?.id).toBe(name);
    expect(shop.behaviors.map((b) => b.id)).toEqual(["SBD_Guard"]);

    const receive = behavior.createTransition("Receive", behavior.createState("G1", StateKind.RECEIVE), behavior.createState("G2", StateKind.DO));
    receive.setMessage(customer, order);
    expect(model.messageExchanges.length).toBe(1); // the exchange with the shop serves the guard too
    const snap = model.snapshot();
    const send = snap.matchingSends(snap.element(receive.iri) as TransitionSnapshot);
    expect(send.map((t) => t.id)).toEqual(["Send"]);
    expect(snap.matchingReceives(send[0]!).map((t) => t.id)).toEqual(["Receive"]);
  });
});
