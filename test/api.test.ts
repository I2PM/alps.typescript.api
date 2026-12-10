// The API as an application uses it. That the results equal the other libraries' is checked by conformance.test.ts.

import { describe, expect, it } from "vitest";
import {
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
  UnreadableDocumentError,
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
