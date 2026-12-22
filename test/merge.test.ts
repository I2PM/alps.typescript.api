// The three-way merge (alps.conformance FORMAT.md, merges), as alps.java.api's PassMergeTest.

import { beforeEach, describe, expect, it } from "vitest";
import {
  Links,
  MergeConflictKind,
  PassDocument,
  PassMerge,
  RdfFormat,
  State,
  StateKind,
  Subject,
  SubjectBehavior,
  Transition,
  type MergeResult,
  type ModelLayer,
} from "../src/index.js";

const M = "http://example.org/merge#";
let baseText = "";

function canonical(doc: PassDocument): Promise<string> {
  return doc.serialize(RdfFormat.CANONICAL_TURTLE);
}

function copy(): Promise<PassDocument> {
  return PassDocument.parse(baseText, { format: RdfFormat.TURTLE, baseIri: "http://example.org/merge" });
}

function get<E>(doc: PassDocument, id: string, kind: abstract new (...args: never[]) => E): E {
  const found = doc.elementById(id, kind as never) as E | undefined;
  if (!found) throw new Error(`no ${id}`);
  return found;
}

function texts(r: MergeResult): string[] {
  return r.conflicts.map((c) => c.text);
}

/** A customer who sends an order and is done. */
beforeEach(async () => {
  const doc = PassDocument.create("http://example.org/merge");
  const layer: ModelLayer = doc.createProcessModel("Model").createLayer("Layer");
  const customer = layer.createSubject("Customer");
  customer.setLabel("Customer", "en");
  const shop = layer.createSubject("Shop");
  const order = layer.createMessageSpecification("Order");
  const sbd = customer.createBaseBehavior("SBD");
  const send = sbd.createState("Send", StateKind.SEND);
  const done = sbd.createState("Done", StateKind.DO);
  done.isEndState = true;
  sbd.createTransition("T", send, done).setMessage(shop, order);
  baseText = await canonical(doc);
});

describe("PassMerge.threeWay", () => {
  it("merges independent changes cleanly", async () => {
    const ours = await copy();
    get(ours, "Customer", Subject).setLabel("Client", "en");
    const theirs = await copy();
    const sbd = get(theirs, "SBD", SubjectBehavior);
    const check = sbd.createState("Check", StateKind.DO);
    const t = get(theirs, "T", Transition);
    const done = t.target!;
    t.target = check;
    sbd.createTransition("T2", check, done);

    const r = PassMerge.threeWay(await copy(), ours, theirs);
    expect(r.clean, texts(r).join("\n")).toBe(true);
    expect(get(r.merged, "Customer", Subject).label).toBe("Client");
    expect(get(r.merged, "T", Transition).target?.id).toBe("Check");
    expect(r.merged.validate().conforms).toBe(true);
    // Merging is symmetric in its result
    expect(await canonical(r.merged)).toBe(await canonical(PassMerge.threeWay(await copy(), theirs, ours).merged));
  });

  it("reports both sides changing one value differently", async () => {
    const ours = await copy();
    get(ours, "Customer", Subject).setLabel("Client", "en");
    const theirs = await copy();
    get(theirs, "Customer", Subject).setLabel("Buyer", "en");
    get(theirs, "Customer", Subject).setLabel("Kunde", "de");   // a different key: no conflict

    const r = PassMerge.threeWay(await copy(), ours, theirs);
    expect(texts(r)).toEqual([`VALUE <${M}Customer> <http://www.i2pm.net/standard-pass-ont#hasModelComponentLabel> @en`
      + ' | base: "Customer"@en | ours: "Client"@en | theirs: "Buyer"@en']);
    expect(r.conflicts[0].kind).toBe(MergeConflictKind.VALUE);
    expect(r.conflicts[0].toString()).toBe(r.conflicts[0].text);
    expect(get(r.merged, "Customer", Subject).labels, "both values are kept; of two English labels, labels shows the smaller")
      .toEqual(new Map([["de", "Kunde"], ["en", "Buyer"]]));
  });

  it("reports both sides retargeting a transition", async () => {
    const ours = await copy();
    get(ours, "T", Transition).target = get(ours, "SBD", SubjectBehavior).createState("A", StateKind.DO);
    const theirs = await copy();
    get(theirs, "T", Transition).target = get(theirs, "SBD", SubjectBehavior).createState("B", StateKind.DO);

    expect(texts(PassMerge.threeWay(await copy(), ours, theirs))).toContain(`VALUE <${M}T> `
      + `<http://www.i2pm.net/standard-pass-ont#hasTargetState> | base: <${M}Done> | ours: <${M}A> | theirs: <${M}B>`);
  });

  it("reports deleting what the other side changed", async () => {
    const ours = await copy();
    get(ours, "Done", State).delete();
    const theirs = await copy();
    get(theirs, "Done", State).setLabel("Finished", "en");

    expect(texts(PassMerge.threeWay(await copy(), ours, theirs)))
      .toContain(`DELETED <${M}Done> | deleted in ours, changed in theirs`);
    // The other way round
    expect(texts(PassMerge.threeWay(await copy(), theirs, ours)))
      .toContain(`DELETED <${M}Done> | deleted in theirs, changed in ours`);
  });

  it("reports new validation errors", async () => {
    // Both retarget T: the merged transition has two targets, which neither side had
    const ours = await copy();
    get(ours, "T", Transition).target = get(ours, "SBD", SubjectBehavior).createState("A", StateKind.DO);
    const theirs = await copy();
    get(theirs, "T", Transition).target = get(theirs, "SBD", SubjectBehavior).createState("B", StateKind.DO);
    expect(ours.validate().conforms).toBe(true);
    expect(theirs.validate().conforms).toBe(true);

    const r = PassMerge.threeWay(await copy(), ours, theirs);
    const invalid = r.conflicts.filter((c) => c.kind === MergeConflictKind.INVALID).map((c) => c.text);
    expect(invalid.length, texts(r).join("\n")).toBeGreaterThan(0);
    for (const line of invalid) expect(line.startsWith("INVALID ") && line.includes(" | "), line).toBe(true);
    expect(invalid.length, "every error of the merge is new here").toBe(r.merged.validate().errors.length);
  });

  it("does not care about the direction of a link", async () => {
    // ours is the same model written with links as stated: no change, so theirs' edit is the result
    const asStated = await (await copy()).serialize(RdfFormat.N_TRIPLES, Links.AS_STATED);
    const ours = await PassDocument.parse(asStated, { format: RdfFormat.N_TRIPLES, baseIri: "http://example.org/merge" });
    const theirs = await copy();
    get(theirs, "Shop", Subject).setLabel("Shop", "en");
    const r = PassMerge.threeWay(await copy(), ours, theirs);
    expect(r.clean, texts(r).join("\n")).toBe(true);
    expect(await canonical(r.merged)).toBe(await canonical(theirs));
  });

  it("reads an empty file as a document without statements", async () => {
    expect((await PassDocument.parse("", { format: RdfFormat.N_TRIPLES })).rawGraph.size).toBe(0);
  });

  it("merges what both sides added to nothing", async () => {
    const empty = PassDocument.create("http://example.org/merge");
    const r = PassMerge.threeWay(empty, await copy(), await copy());
    expect(r.clean, texts(r).join("\n")).toBe(true);
    expect(await canonical(r.merged)).toBe(baseText);
  });

  it("refuses a document the canonical form refuses", async () => {
    const shared = await PassDocument.parse(`
_:x a <http://www.w3.org/2002/07/owl#Restriction> .
<http://example.org/A> <http://www.w3.org/2000/01/rdf-schema#subClassOf> _:x .
<http://example.org/B> <http://www.w3.org/2000/01/rdf-schema#subClassOf> _:x .
`, { format: RdfFormat.TURTLE });
    expect(() => PassMerge.threeWay(shared, shared, shared)).toThrow(/Cannot write canonical Turtle/);
  });
});
