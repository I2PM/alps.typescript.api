// Opening a model from a location and saving it back, as alps.java.api's ModelLocationTest (alps.conformance
// design/remote-storage.md, section 4), and what is particular to asynchronous saving.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DataFactory } from "n3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConcurrentChangeError,
  HttpLocation,
  IriHandling,
  InvalidIriError,
  PassDocument,
  RdfFormat,
  StandardPass,
  StateKind,
  Subject,
  UnreadableDocumentError,
  ValidationOptions,
  fileLocation,
  loadDocument,
  modelLocation,
  openDocument,
  saveDocument,
  type LoadIssue,
  type ModelLocation,
  type StoredModel,
} from "../src/node.js";

// the conformance suite, as test/conformance.test.ts finds it
const SUITE = [process.env.ALPS_CONFORMANCE, join(import.meta.dirname, "..", "..", "alps.conformance")]
  .find((p) => p && existsSync(join(p, "FORMAT.md")));

let dir = "";
let file = "";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "alps-location-"));
  file = join(dir, "model.ttl");
  const doc = PassDocument.create("http://example.org/m");
  doc.createProcessModel("M").createLayer("L").createSubject("Customer").setLabel("Customer", "en");
  await doc.saveAs(fileLocation(file));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function customer(doc: PassDocument): Subject {
  return doc.elementById("Customer", Subject)!;
}

function text(path = file): string {
  return readFileSync(path, "utf8");
}

const ENOENT = { code: "ENOENT" };

/** A program's own storage: here a variable with a counter. `gate` holds writes up. */
class Memory implements ModelLocation {
  readonly name = "memory";
  readonly format: RdfFormat = RdfFormat.JSON_LD;
  content = new Uint8Array();
  version = 1;
  writes = 0;
  gate: Promise<void> = Promise.resolve();

  async read(): Promise<StoredModel> {
    return { content: this.content, format: this.format, baseIri: "http://example.org/m", revision: `v${this.version}` };
  }

  async write(content: Uint8Array, expected?: string): Promise<string> {
    this.writes++;
    await this.gate;
    if (expected !== undefined && expected !== `v${this.version}`) throw new ConcurrentChangeError(this.name);
    this.content = content;
    return `v${++this.version}`;
  }
}

describe("model locations, as in Java", () => {
  it("opens, edits and saves back", async () => {
    const doc = await openDocument(file);
    expect(doc.location?.name).toBe(file);
    expect(doc.hasUnsavedChanges).toBe(false);
    customer(doc).setLabel("Client", "en");
    expect(doc.hasUnsavedChanges).toBe(true);
    await doc.save();
    expect(doc.hasUnsavedChanges).toBe(false);
    customer(doc).setLabel("Kunde", "de");
    await doc.save();   // a second save knows its own first one
    const again = await openDocument(pathToFileURL(file).href);
    expect(customer(again).label).toBe("Client");
    expect(customer(again).labels.get("de")).toBe("Kunde");
    expect(text().startsWith("@prefix : <http://example.org/m#> ."), ".ttl is canonical Turtle").toBe(true);
  });

  it("leaves the file alone when saving without changes", async () => {
    // Written by another tool: not the text this library would write
    const foreign = "# a comment\n" + text();
    writeFileSync(file, foreign);
    const doc = await openDocument(file);
    doc.validate();
    await doc.save();
    expect(text()).toBe(foreign);
    // Not even a change by someone else is a problem then
    writeFileSync(file, foreign + "# more\n");
    await doc.save();
    expect(text()).toBe(foreign + "# more\n");
  });

  it("never overwrites the changes of others", async () => {
    const mine = await openDocument(file);
    const other = await openDocument(file);
    customer(other).setLabel("Kunde", "de");
    await other.save();
    const stored = text();

    customer(mine).setLabel("Client", "en");
    await expect(mine.save()).rejects.toThrow(ConcurrentChangeError);
    expect(text(), "nothing written").toBe(stored);
    expect(mine.hasUnsavedChanges).toBe(true);

    // Merge both, and save the result
    const r = await mine.mergeWithStored();
    expect(r.clean, r.conflicts.join("\n")).toBe(true);
    expect(customer(await loadDocument(file)).label, "merging does not save").toBe("Customer");
    expect(r.merged.hasUnsavedChanges).toBe(true);
    await r.merged.save();
    const again = await openDocument(file);
    expect(customer(again).labels.get("en")).toBe("Client");
    expect(customer(again).labels.get("de")).toBe("Kunde");
    await expect(mine.save(), "mine itself still has the old base").rejects.toThrow(ConcurrentChangeError);
  });

  it("merges with the last saved state as base", async () => {
    const mine = await openDocument(file);
    customer(mine).setLabel("Client", "en");
    await mine.save();
    const other = await openDocument(file);
    customer(other).setLabel("Buyer", "en");
    await other.save();
    customer(mine).setLabel("Kunde", "de");
    const r = await mine.mergeWithStored();
    expect(r.clean, r.conflicts.join("\n")).toBe(true);
    expect(customer(r.merged).labels.get("en"), "mine changed the English label before its last save").toBe("Buyer");
  });

  it("reports colliding changes", async () => {
    const mine = await openDocument(file);
    const other = await openDocument(file);
    customer(other).setLabel("Buyer", "en");
    await other.save();
    customer(mine).setLabel("Client", "en");
    const { conflicts } = await mine.mergeWithStored();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].text.endsWith('| ours: "Client"@en | theirs: "Buyer"@en'), conflicts[0].text).toBe(true);
    // Or overwrite on purpose
    await mine.saveAs(mine.location!);
    expect(customer(await loadDocument(file)).label).toBe("Client");
  });

  it("takes a deleted model as a change too", async () => {
    const doc = await openDocument(file);
    customer(doc).setLabel("Client", "en");
    rmSync(file);
    await expect(doc.save()).rejects.toThrow(ConcurrentChangeError);
    await expect(doc.mergeWithStored()).rejects.toMatchObject(ENOENT);
    expect(existsSync(file)).toBe(false);
    await doc.saveAs(doc.location!);
    expect(existsSync(file)).toBe(true);
    await expect(openDocument(join(dir, "missing.ttl"))).rejects.toMatchObject(ENOENT);
  });

  it("moves the document with saveAs", async () => {
    const doc = await openDocument(file);
    const owl = join(dir, "model.owl");
    await doc.saveAs(fileLocation(owl));
    expect(doc.location?.name).toBe(owl);
    const before = text();
    customer(doc).setLabel("Client", "en");
    await doc.save();
    expect(text()).toBe(before);
    expect(text(owl)).toContain("Client");
    // A named format wins over the extension, also for files without one
    const plain = join(dir, "model");
    await doc.saveAs(fileLocation(plain, RdfFormat.N_TRIPLES));
    expect((await openDocument(fileLocation(plain, RdfFormat.N_TRIPLES))).contentHash()).toBe(doc.contentHash());
    for (const format of Object.values(RdfFormat)) {
      const odd = fileLocation(join(dir, format === RdfFormat.RDF_XML ? "odd.ttl" : "odd.owl"), format);
      await doc.saveAs(odd);
      expect((await openDocument(odd)).contentHash(), `${format} is read as it was written`).toBe(doc.contentHash());
    }
    // Of a chosen RDF/XML or JSON-LD the content decides which of the two it is
    writeFileSync(join(dir, "json"), await doc.serialize(RdfFormat.JSON_LD));
    expect((await openDocument(fileLocation(join(dir, "json"), RdfFormat.RDF_XML))).contentHash()).toBe(doc.contentHash());
    await doc.saveAs(fileLocation(plain, RdfFormat.N_TRIPLES));
    await expect(doc.saveAs(fileLocation(join(dir, "other")))).rejects.toThrow(/Cannot tell the RDF format/);
    expect(doc.location?.name, "a failed saveAs changes nothing").toBe(plain);
  });

  it("treats documents without a location as unsaved", async () => {
    for (const doc of [PassDocument.create("http://example.org/m"), await loadDocument(file)]) {
      expect(doc.location).toBeUndefined();
      expect(doc.hasUnsavedChanges).toBe(true);
      await expect(doc.save()).rejects.toThrow(/no location/);
      await expect(doc.mergeWithStored()).rejects.toThrow(/no location/);
    }
    const opened = await openDocument(file);
    customer(opened).setLabel("Client", "en");
    await saveDocument(opened, join(dir, "copy.ttl"));
    expect(opened.hasUnsavedChanges, "saveDocument writes a copy; the document stays where it was").toBe(true);
    for (const address of ["https://example.org/model", "HTTP://example.org/model"]) {
      expect(modelLocation(address)).toBeInstanceOf(HttpLocation);
      expect(modelLocation(address).name).toBe(address);
    }
    // mistyped addresses are no file names
    for (const address of ["https:/example.org/m.ttl", "http:example.org/m.ttl", "HTTPS:/example.org/m.ttl"]) {
      expect(() => modelLocation(address), address).toThrow(/Not a valid http\(s\) address/);
      await expect(openDocument(address), address).rejects.toThrow(/Not a valid http\(s\) address/);
    }
  });

  it("does not save what validation refuses", async () => {
    const doc = await openDocument(file);
    doc.validationOptions = new ValidationOptions({ rejectSaveWithErrors: true });
    const before = text();
    const send = customer(doc).createBaseBehavior("SBD").createState("Send", StateKind.SEND);
    send.isEndState = true;   // a send state must not be an end state
    await expect(doc.save()).rejects.toThrow(/validation found/);
    expect(text()).toBe(before);
    expect(doc.hasUnsavedChanges).toBe(true);
  });

  it("keeps strict handling for merges", async () => {
    // Loaded strictly, then given a location: a merge refuses invalid IRIs of the stored model as well
    const doc = await loadDocument(file, { iriHandling: IriHandling.STRICT });
    const owl = join(dir, "model.owl");
    await doc.saveAs(fileLocation(owl));
    const changed = text(owl).replaceAll('#Customer"', '#My Customer"');
    expect(changed).not.toBe(text(owl));
    writeFileSync(owl, changed);
    await expect(doc.mergeWithStored()).rejects.toThrow(InvalidIriError);
    expect((await openDocument(owl)).loadIssues.length, "repaired by default").toBeGreaterThan(0);
  });

  it("refuses a location that gives no revision", async () => {
    for (const none of ["", undefined, null] as string[]) {
      const memory = new Memory();
      const doc = await openDocument(file);
      await doc.saveAs(memory);
      const read = memory.read.bind(memory);
      memory.read = async () => ({ ...await read(), revision: none });
      await expect(PassDocument.open(memory)).rejects.toThrow(/gave no revision: memory/);
      await expect(doc.mergeWithStored()).rejects.toThrow(/gave no revision: memory/);
      memory.write = async () => none;
      customer(doc).setLabel("Client", "en");
      await expect(doc.save()).rejects.toThrow(/gave no revision: memory/);
      expect(doc.hasUnsavedChanges).toBe(true);
    }
  });

  it("resolves a relative path when the location is created", async () => {
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    let location: ModelLocation;
    try {
      location = fileLocation("model.ttl");
    } finally {
      cwd.mockRestore();
    }
    expect(location.name, "the name stays as given").toBe("model.ttl");
    const doc = await openDocument(location);
    customer(doc).setLabel("Client", "en");
    await doc.save();
    expect(text()).toContain("Client");
  });

  it("works with own kinds of storage", async () => {
    const memory = new Memory();
    const doc = await openDocument(file);
    const hash = doc.contentHash();
    await doc.saveAs(memory);
    expect(["{", "["]).toContain(new TextDecoder().decode(memory.content).trim()[0]);
    const a = await PassDocument.open(memory);
    expect(a.contentHash(), "the same model, wherever it is stored").toBe(hash);
    customer(a).setLabel("Client", "en");
    await a.save();
    customer(doc).setLabel("Kunde", "de");
    await expect(doc.save()).rejects.toThrow(ConcurrentChangeError);
    await (await doc.mergeWithStored()).merged.save();
    const labels = customer(await PassDocument.open(memory)).labels;
    expect(labels.get("en")).toBe("Client");
    expect(labels.get("de")).toBe("Kunde");
  });
});

describe("direct edits of rawGraph", () => {
  /** Replaces the object of the only statement with this one: the number of statements stays the same. */
  function replaceObject(doc: PassDocument, from: string, to: string): void {
    const quads = doc.rawGraph.getQuads(null, null, null, null).filter((q) => q.object.value === from
      && q.predicate.value.endsWith("hasModelComponentLabel"));
    expect(quads).toHaveLength(1);
    const [q] = quads;
    doc.rawGraph.removeQuad(q);
    doc.rawGraph.addQuad(DataFactory.quad(q.subject, q.predicate, DataFactory.literal(to, "en")));
  }

  it("saves a statement replaced by another one", async () => {
    const doc = await openDocument(file);
    replaceObject(doc, "Customer", "Client");
    expect(doc.hasUnsavedChanges).toBe(true);
    await doc.save();
    expect(doc.hasUnsavedChanges).toBe(false);
    expect(customer(await openDocument(file)).label).toBe("Client");
    replaceObject(doc, "Client", "Buyer");       // also after a save, and without asking hasUnsavedChanges
    await doc.save();
    expect(customer(await openDocument(file)).label).toBe("Buyer");
    // and while a save is running
    customer(doc).setLabel("Kunde", "de");
    const saving = doc.save();
    replaceObject(doc, "Buyer", "Purchaser");
    await saving;
    expect(customer(await openDocument(file)).labels.get("en")).toBe("Buyer");
    expect(doc.hasUnsavedChanges).toBe(true);
    await doc.save();
    expect(customer(await openDocument(file)).labels.get("en")).toBe("Purchaser");
  });

  it("validates the statements as they are before saving", async () => {
    const doc = await openDocument(file);
    const sbd = customer(doc).createBaseBehavior("SBD");
    const done = sbd.createState("Done", StateKind.DO);
    done.isEndState = true;
    await doc.save();
    doc.validationOptions = new ValidationOptions({ rejectSaveWithErrors: true });
    expect(doc.validate().conforms).toBe(true);
    // the end state becomes a send state, which must not be an end state
    const q = doc.rawGraph.getQuads(done.iri, null, null, null).find((s) => s.object.value === StandardPass.DoState)!;
    doc.rawGraph.removeQuad(q);
    doc.rawGraph.addQuad(DataFactory.quad(q.subject, q.predicate, DataFactory.namedNode(StandardPass.SendState)));
    await expect(doc.save()).rejects.toThrow(/validation found/);
  });

  it.skipIf(!SUITE)("finds no changes in a model just opened", async () => {
    let opened = 0;
    for (const path of readdirSync(join(SUITE!, "models"), { recursive: true, encoding: "utf8" })) {
      if (!/\.(owl|ttl|nt|jsonld|json|rdf|xml)$/.test(path)) continue;
      let doc: PassDocument;
      try {
        doc = await openDocument(join(SUITE!, "models", path));
      } catch (e) {
        if (e instanceof UnreadableDocumentError) continue;
        throw e;
      }
      opened++;
      expect(doc.hasUnsavedChanges, path).toBe(false);
    }
    expect(opened).toBeGreaterThan(20);
  });
});

describe("asynchronous saving", () => {
  it.each(Object.values(RdfFormat))("counts edits made while saving as unsaved (%s)", async (format) => {
    const memory = new Memory();
    Object.assign(memory, { format });
    const doc = await openDocument(file);
    await doc.saveAs(memory);
    customer(doc).setLabel("Client", "en");
    let open = () => {};
    memory.gate = new Promise((resolve) => { open = resolve; });
    const saving = doc.save();
    customer(doc).setLabel("Kunde", "de");       // while it is being serialized
    while (memory.writes < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    customer(doc).setLabel("Cliente", "es");     // while it is being written
    open();
    await saving;
    expect(doc.hasUnsavedChanges).toBe(true);
    const labels = customer(await PassDocument.open(memory)).labels;
    expect([...labels.keys()], "one consistent state: the one when save was called").toEqual(["en"]);
    expect(labels.get("en")).toBe("Client");
    await doc.save();
    expect(doc.hasUnsavedChanges).toBe(false);
    expect((await PassDocument.open(memory)).contentHash()).toBe(doc.contentHash());
  });

  it("runs overlapping saves of a document one after the other", async () => {
    const doc = await openDocument(file);
    customer(doc).setLabel("Client", "en");
    const first = doc.save();
    customer(doc).setLabel("Kunde", "de");
    await Promise.all([first, doc.save(), doc.save()]);
    expect(doc.hasUnsavedChanges).toBe(false);
    expect((await openDocument(file)).contentHash()).toBe(doc.contentHash());
  });

  it("notices the change when two documents save to one file at the same time", async () => {
    const docs = [await openDocument(file), await openDocument(file)];
    customer(docs[0]).setLabel("Client", "en");
    customer(docs[1]).setLabel("Kunde", "de");
    const results = await Promise.allSettled(docs.map((d) => d.save()));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentChangeError);
    expect((await openDocument(file)).contentHash()).toBe(docs[0].contentHash());
  });

  it("merges with the document's options, without telling listeners", async () => {
    const issues: LoadIssue[] = [];
    const reports: unknown[] = [];
    const validation = new ValidationOptions({ validateOnLoad: true, onReport: (r) => reports.push(r) });
    const owl = join(dir, "bad.owl");
    const doc = await loadDocument(file);
    await saveDocument(doc, owl);
    const bad = text(owl).replace("</rdf:RDF>", '<rdf:Description rdf:about="http://example.org/m#a b">'
      + '<rdf:type rdf:resource="http://example.org/m#T"/></rdf:Description></rdf:RDF>');

    writeFileSync(owl, bad);
    const repairing = await openDocument(owl, { onIssue: (i) => issues.push(i), validation });
    expect([issues.length, reports.length]).toEqual([1, 1]);
    const r = await repairing.mergeWithStored();
    expect([issues.length, reports.length]).toEqual([1, 1]);
    expect(r.merged.validationOptions).toBe(validation);
    expect(r.merged.location).toBe(repairing.location);

    await saveDocument(doc, owl);
    const strict = await openDocument(owl, { iriHandling: IriHandling.STRICT });
    writeFileSync(owl, bad);
    await expect(strict.mergeWithStored()).rejects.toThrow(InvalidIriError);
  });

  it("refuses file: URIs that do not name a file", () => {
    for (const uri of ["file:model.ttl", pathToFileURL(file).href + "#x", pathToFileURL(file).href + "?x"]) {
      expect(() => modelLocation(uri), uri).toThrow(/Not the URI of a file/);
    }
  });
});
