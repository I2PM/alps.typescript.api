/** PASS documents: loading, the inferred graph, element lookup, editing internals and saving. */

import { DataFactory, Store, type Literal, type NamedNode, type Quad, type Term } from "n3";
import { VIEW_TYPES, PassElement, ProcessModel } from "./elements.js";
import { canonicalTerms, canonicalTurtle, type CanonicalTerms } from "./canonical.js";
import { detectFormat, parseText, parseTriples, serialize } from "./formats.js";
import { ONTOLOGY_IRIS } from "./generated/schema.js";
import { Alps, StandardPass } from "./generated/vocab.js";
import { hierarchyFor, inferFrom, materialize, withdraw, withInverseLinks, type Hierarchy } from "./inference.js";
import { checkJsonNesting, checkTurtleNesting, checkXmlNesting, expandEntities } from "./documentLimits.js";
import { decode, scanJsonLd, scanRdfXml, type ScanResult } from "./iriRepair.js";
import {
  InvalidIriError,
  IriHandling,
  Links,
  LoadIssue,
  RdfFormat,
  UnreadableDocumentError,
  formatFromFileName,
} from "./issues.js";
import { checkLiterals, invalidValues } from "./literalCheck.js";
import { turtleLiteralLines } from "./turtleScan.js";
import { jenaLangTag, jsonLdKeeps, langLiteral, writtenLanguage } from "./langTag.js";
import { InTurn, type ModelLocation, type StoredModel } from "./location.js";
import { log } from "./logging.js";
import { PassMerge, type MergeResult } from "./merge.js";
import { sha256Hex } from "./sha256.js";
import { ValidationOptions, type ValidationReport } from "./validation.js";
import { validate } from "./validator.js";

const { namedNode, literal, quad } = DataFactory;
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const OWL = "http://www.w3.org/2002/07/owl#";
const HIERARCHY_PROPERTIES = new Set(["http://www.w3.org/2000/01/rdf-schema#subClassOf",
  "http://www.w3.org/2000/01/rdf-schema#subPropertyOf", OWL + "inverseOf"]);
const ELEMENT = StandardPass.PASSProcessModelElement;
const ID = StandardPass.hasModelComponentID;

type Constructor<E> = abstract new (...args: never[]) => E;

/** Options for loading a document. */
export interface LoadOptions {
  /** What to do with invalid IRIs; default REPAIR. */
  iriHandling?: IriHandling;
  /** Told about every load issue as it is found. */
  onIssue?: (issue: LoadIssue) => void;
  /**
   * The document's validation options; with validateOnLoad the document is validated right after loading and the
   * report goes to onReport.
   */
  validation?: ValidationOptions;
  /**
   * Also loads contexts that a JSON-LD document only refers to (`"@context": "https://..."`); default false. Without
   * it, such a document is refused, because loading it would make this computer contact any address the document
   * names. Only for documents from people you trust.
   */
  allowRemoteContexts?: boolean;
}

/** Options for parsing a document from text or bytes. */
interface ParseOptions extends LoadOptions {
  format?: RdfFormat;
  baseIri?: string;
  name?: string;
  /** @internal Does not log load issues: for reading a stored model only to compare it. */
  _quiet?: boolean;
}

/** The stored state a document started from; its content is the base of a merge. */
interface Origin extends StoredModel {
  readonly location: ModelLocation;
}

/**
 * A PASS document: an RDF graph holding process models and their elements.
 *
 * `rawGraph` holds exactly the document's statements; `graph` adds what they entail over the bundled ontologies
 * (class and property hierarchies, inverse properties). Element views read `graph`; changes go to `rawGraph`, and
 * `graph` follows them.
 */
export class PassDocument {
  private inferred: Store | undefined;
  private hierarchyCache: Hierarchy | undefined;
  private readonly views = new Map<string, PassElement>();
  private readonly prefixes: Record<string, string>;
  /** Which checks validate() runs, and whether validation runs on load and save. */
  validationOptions: ValidationOptions = ValidationOptions.defaults();
  /** Counts the changes of the raw statements; see `revision`. */
  private revisionCount = 0;
  /** The size of the raw graph at the last counted change, to notice direct edits of rawGraph. */
  private sizeAtRevision: number;
  /** The last validation, the revision it was made at and its options, for currentValidation. */
  private lastValidation: ValidationReport | undefined;
  private lastValidationRevision = -1;
  private lastValidationOptions: ValidationOptions | undefined;
  /** Where the document was opened or last saved with saveAs, and what is stored there as far as it knows. */
  private origin: Origin | undefined;
  /** The `revision` that is stored at the origin; -1 if the document differs from it from the start. */
  private storedRevision = -1;
  /** The raw statements at `storedRevision`, to notice direct edits of rawGraph that `revision` misses. */
  private storedStatements: readonly Quad[] = [];
  /** Whether the document was loaded with IriHandling.STRICT; a merge then refuses invalid IRIs as well. */
  private strictIris = false;
  /** Whether the document was loaded with allowRemoteContexts; a merge then loads them as well. */
  private remoteContexts = false;
  /** Saves and merges with the stored model run one after the other, so each knows what the one before stored. */
  private readonly storing = new InTurn();

  private constructor(private readonly raw: Store, readonly baseIri: string,
                      readonly loadIssues: readonly LoadIssue[] = [], prefixes: Record<string, string> = {}) {
    this.prefixes = { pass: StandardPass.NS, alps: Alps.NS, owl: OWL, ...prefixes };
    this.sizeAtRevision = raw.size;
  }

  // ---------------------------------------------------------------- creating and loading

  /** An empty document whose new elements get IRIs `<base>#<id>`. It declares the two ontologies as imports. */
  static create(baseIri: string): PassDocument {
    const base = baseIri.replace(/#$/, "");
    const raw = new Store();
    raw.addQuad(quad(namedNode(base), namedNode(RDF_TYPE), namedNode(OWL + "Ontology")));
    for (const imported of ONTOLOGY_IRIS) raw.addQuad(quad(namedNode(base), namedNode(OWL + "imports"), namedNode(imported)));
    return new PassDocument(raw, base, [], { "": base + "#" });
  }

  /**
   * Parses a document from text or bytes. Without a format, it is taken from the content (and the name, if given):
   * Turtle and N-Triples by name, RDF/XML and JSON-LD by content, so an .owl file that Protégé saved as JSON-LD is read
   * correctly. Invalid IRIs are repaired and reported (`loadIssues`), or refused with IriHandling.STRICT.
   */
  static async parse(data: string | Uint8Array, options: ParseOptions = {}):
    Promise<PassDocument> {
    const name = options.name ?? "";
    const baseIri = options.baseIri ?? "urn:alps:document";
    const text = typeof data === "string" ? data : decodeText(data);
    const requested = options.format ?? detectFormat(name, text, formatFromFileName(name));
    // reading the canonical form is reading Turtle
    const format = requested === RdfFormat.CANONICAL_TURTLE ? RdfFormat.TURTLE : requested;
    if (!format) throw new UnreadableDocumentError(`Unknown RDF format: ${name || "(text)"}`);
    const repair = (options.iriHandling ?? IriHandling.REPAIR) === IriHandling.REPAIR;
    const literalLines = new Map<string, number>();
    const issues: LoadIssue[] = [];
    let source = text;
    let quads: Quad[];
    try {
      // files made to do harm are refused before a parser, or the recursive walk through JSON, sees them
      if (format === RdfFormat.JSON_LD) checkJsonNesting(text);
      else if (format !== RdfFormat.RDF_XML) checkTurtleNesting(text);
      let scan: ScanResult | undefined;
      if (format === RdfFormat.RDF_XML) scan = scanRdfXml(typeof data === "string" ? data : decode(data), repair);
      else if (format === RdfFormat.JSON_LD) scan = scanJsonLd(text.replace(/^﻿/, ""), repair);
      if (scan) {
        if (!repair && scan.issues.length) throw new InvalidIriError(scan.issues);
        for (const issue of scan.issues) issues.push(issue);
        source = scan.text;
      }
      if (format === RdfFormat.RDF_XML) {
        source = expandEntities(source);
        checkXmlNesting(source);
        requireQualifiedRoot(source);
      }
      quads = await parseText(source, format, baseIri, literalLines, options.allowRemoteContexts);
    } catch (e) {
      if (e instanceof InvalidIriError) throw e;
      throw new UnreadableDocumentError(`Not a readable ${format} document: ${name}: ${(e as Error).message}`, { cause: e });
    }
    return PassDocument.fromQuads(quads, format, source, text, literalLines, issues, options, name, baseIri);
  }

  /**
   * Opens the model stored at a location; `save()` writes it back there. In Node, `openDocument` of
   * `alps-typescript-api/node` also takes a file path or an address. Rejects with an error whose `code` is "ENOENT" if
   * there is no stored model.
   */
  static async open(location: ModelLocation, options: LoadOptions = {}): Promise<PassDocument> {
    const stored = await location.read();
    const doc = await PassDocument.parse(stored.content,
      { ...options, format: stored.format, baseIri: stored.baseIri, name: location.name });
    doc.origin = originAt(location, stored);
    doc.storedRevision = doc.revision;
    doc.storedStatements = doc.raw.getQuads(null, null, null, null);
    return doc;
  }

  /**
   * @internal Parses N-Triples synchronously (the merge's result): as `parse` with the format N_TRIPLES.
   */
  static _parseNTriples(text: string, baseIri: string): PassDocument {
    let quads: Quad[];
    try {
      quads = parseTriples(text, RdfFormat.N_TRIPLES, baseIri);
    } catch (e) {
      throw new UnreadableDocumentError(`Not a readable ${RdfFormat.N_TRIPLES} document: : ${(e as Error).message}`, { cause: e });
    }
    return PassDocument.fromQuads(quads, RdfFormat.N_TRIPLES, text, text, new Map(), [], {}, "", baseIri);
  }

  /**
   * @internal A document with other statements and the same base IRI, as if they had been written as N-Triples and
   * loaded again, but without logging its load issues (for the verification's combined models).
   */
  _withStatements(statements: Quad[]): PassDocument {
    return PassDocument.fromQuads(statements, RdfFormat.N_TRIPLES, "", "", new Map(), [], { _quiet: true }, "", this.baseIri);
  }

  /** The document of parsed statements; the rest of `parse`. */
  private static fromQuads(quads: Quad[], format: RdfFormat, source: string, text: string,
                           literalLines: Map<string, number>, issues: LoadIssue[], options: ParseOptions, name: string,
                           baseIri: string): PassDocument {
    // as Java: only the default graph (JSON-LD may have named graphs), from JSON-LD only values whose language tag is
    // well-formed BCP 47 (Jena's JSON-LD processor drops the others), and language tags in Jena's case
    const raw = new Store(quads.filter((q) => q.graph.termType === "DefaultGraph"
      && !(format === RdfFormat.JSON_LD && q.object.termType === "Literal" && q.object.language && !jsonLdKeeps(q.object.language)))
      .map((q) => quad(q.subject, q.predicate, jenaCase(q.object))));
    // The line of an invalid literal, as the reference names it: Turtle where the literal starts (the scan), RDF/XML
    // where its element is closed (the parser). N-Triples and JSON-LD have none: the value is searched in the text as
    // written (repaired JSON-LD is written anew); so too if the Turtle scan cannot make sense of the text.
    if (format === RdfFormat.TURTLE) {
      const lines = turtleLiteralLines(source, invalidValues(quads));
      if (lines) for (const [value, line] of lines) literalLines.set(value, line);
    }
    const invalid = checkLiterals(raw.getQuads(null, null, null, null), format === RdfFormat.JSON_LD ? text : source, literalLines);
    for (const issue of invalid) issues.push(issue);
    for (const issue of issues) options.onIssue?.(issue);
    if (issues.length && !options._quiet) log.warn(`Loaded ${name || "a document"} with ${issues.length} issue(s); first: ${issues[0].message}`);
    const declared = raw.getSubjects(namedNode(RDF_TYPE), namedNode(OWL + "Ontology"), null)
      .filter((s) => s.termType === "NamedNode").map((s) => s.value).sort();
    const doc = new PassDocument(raw, declared[0] ?? baseIri, issues);
    doc.strictIris = options.iriHandling === IriHandling.STRICT;
    doc.remoteContexts = options.allowRemoteContexts ?? false;
    if (options.validation) {
      doc.validationOptions = options.validation;
      if (options.validation.validateOnLoad && options.validation.enabled) options.validation.onReport(doc.validate());
    }
    return doc;
  }

  // ---------------------------------------------------------------- reading

  /** The document's own statements, without inferences. Change it only through the element views. */
  get rawGraph(): Store {
    return this.raw;
  }

  /** The document's statements plus inferences over the bundled ontologies (read only). */
  get graph(): Store {
    if (!this.inferred) this.inferred = materialize(this.raw, this.hierarchy);
    return this.inferred;
  }

  /** @internal The class and property hierarchies: the ontologies' plus the document's own hierarchy statements. */
  get hierarchy(): Hierarchy {
    return this.hierarchyCache ??= hierarchyFor(this.raw);
  }

  get processModels(): ProcessModel[] {
    return this.elements(ProcessModel);
  }

  /** All PASS elements of a kind described in this document, e.g. `elements(Subject)`, sorted by IRI. */
  elements<E extends PassElement>(kind: Constructor<E> = PassElement as unknown as Constructor<E>): E[] {
    const result: E[] = [];
    for (const node of new Set(this.graph.getSubjects(namedNode(RDF_TYPE), namedNode(ELEMENT), null))) {
      if (node.termType !== "NamedNode" || !this.raw.countQuads(node, null, null, null)) continue;
      const view = this._view(node.value);
      if (view instanceof kind) result.push(view);
    }
    return result.sort((a, b) => cmp(a.iri, b.iri));
  }

  /** The element with this IRI, if the document has a PASS element there. */
  element(iri: string): PassElement | undefined {
    return this.graph.has(quad(namedNode(iri), namedNode(RDF_TYPE), namedNode(ELEMENT))) ? this._view(iri) : undefined;
  }

  /** The element whose hasModelComponentID equals the id; with several, the one with the smallest IRI. */
  elementById(id: string): PassElement | undefined;
  /**
   * The element of the given kind whose hasModelComponentID equals the id, for example
   * `elementById("Customer", Subject)`; if several have it, the one with the smallest IRI. Undefined if no element of
   * that kind has the ID.
   */
  elementById<E extends PassElement>(id: string, kind: Constructor<E>): E | undefined;
  elementById<E extends PassElement>(id: string, kind: Constructor<E> = PassElement as unknown as Constructor<E>): E | undefined {
    // With several matches (IDs are only unique by convention) the one with the smallest IRI, so the result does not
    // depend on the order of the statements.
    const found = this.raw.getQuads(null, namedNode(ID), null, null)
      .filter((q) => q.subject.termType === "NamedNode" && q.object.termType === "Literal" && q.object.value === id)
      .map((q) => q.subject.value).sort(cmp);
    for (const iri of found) {
      const view = this._view(iri);
      if (view instanceof kind) return view;
    }
    return undefined;
  }

  /** The label of any resource, e.g. a class the model defines (rdfs:label, else hasModelComponentLabel). */
  labelOf(iri: string): string | undefined {
    for (const p of ["http://www.w3.org/2000/01/rdf-schema#label", StandardPass.hasModelComponentLabel]) {
      const labels = this.raw.getObjects(namedNode(iri), namedNode(p), null)
        .filter((o) => o.termType === "Literal").map((o) => o.value).sort(cmp);
      if (labels.length) return labels[0];
    }
    return undefined;
  }

  // ---------------------------------------------------------------- editing

  /** Adds a new, empty process model. New elements get the IRI `<base IRI>#<id>`. */
  createProcessModel(id: string): ProcessModel {
    return this._createElement(id, StandardPass.PASSProcessModel) as ProcessModel;
  }

  // ---------------------------------------------------------------- validation

  /**
   * Checks the document and returns what was found; never changes it. Without options, the document's
   * validationOptions decide which checks run.
   */
  validate(options?: ValidationOptions): ValidationReport {
    const opts = options ?? this.validationOptions;
    const revision = this.revision;
    if (this.lastValidation !== undefined && this.lastValidationRevision === revision
      && sameChecks(opts, this.lastValidationOptions!)) {
      log.debug("Validation reused: the document has not changed since it was validated with these checks");
      return this.lastValidation;
    }
    const started = Date.now();
    const report = validate(this, opts);
    this.lastValidation = report;
    this.lastValidationRevision = revision;
    this.lastValidationOptions = opts;
    log.debug(`Validated in ${Date.now() - started} ms: ${report.errors.length} error(s), ${report.warnings.length}`
      + ` warning(s), ${report.issues.length} finding(s) in all`);
    return report;
  }

  /**
   * A number that grows with every change of the document's statements; equal numbers mean an unchanged document.
   *
   * Changes through the element views always count. An N3 Store tells nobody about changes, so a direct edit of
   * `rawGraph` is noticed only by the number of statements: an edit that changes it counts (when the revision is next
   * read), one that keeps it the same (such as replacing one statement by another) does not.
   */
  get revision(): number {
    if (this.raw.size !== this.sizeAtRevision) {
      this.revisionCount++;
      this.sizeAtRevision = this.raw.size;
    }
    return this.revisionCount;
  }

  /**
   * The report of the last validation, if the document has not changed since (see `revision`); undefined if it was
   * never validated or has changed. Lets a later step (such as SiSi's model check) skip validating again.
   */
  get currentValidation(): ValidationReport | undefined {
    return this.lastValidationRevision === this.revision ? this.lastValidation : undefined;
  }

  // ---------------------------------------------------------------- saving

  /**
   * The document in a format. By default links are written in both directions (see Links); Links.AS_STATED writes
   * exactly the document's statements. RdfFormat.CANONICAL_TURTLE rejects a document whose blank nodes do not form
   * trees (see contentHash).
   */
  async serialize(format: RdfFormat, links: Links = Links.BOTH_DIRECTIONS): Promise<string> {
    const graph = links === Links.BOTH_DIRECTIONS ? withInverseLinks(this.raw, this.hierarchy) : this.raw;
    if (format === RdfFormat.CANONICAL_TURTLE) return this.canonical(graph);
    const text = await serialize(graph, format, this.prefixes);
    if (format === RdfFormat.JSON_LD) {   // lists are written inside each other; what is saved must be readable again
      try {
        checkJsonNesting(text);
      } catch (e) {
        throw new Error(`Could not write the document as ${format}: ${(e as Error).message}`);
      }
    }
    return text;
  }

  /**
   * The content hash: the lowercase hexadecimal SHA-256 of the document in RdfFormat.CANONICAL_TURTLE with links in
   * both directions (the default of saving). Equal documents have equal hashes, in every PASS library, whatever file
   * format and statement order they were loaded from; any change of a statement changes it. Synchronous, in Node and
   * in browsers.
   *
   * @throws Error if the document's blank nodes do not form trees: a blank node is the object of several statements,
   *   or can reach itself (see RdfFormat.CANONICAL_TURTLE)
   */
  contentHash(): string {
    return sha256Hex(this.canonical(withInverseLinks(this.raw, this.hierarchy)));
  }

  /**
   * @internal The statements of the canonical form (the default save statements) as canonical terms; used by the
   * merge. Throws as contentHash.
   */
  _canonicalTerms(): CanonicalTerms[] {
    return canonicalTerms(withInverseLinks(this.raw, this.hierarchy));
  }

  /**
   * @internal Validates if the validationOptions say so, and throws if they refuse to save the document. Every way of
   * saving starts with this.
   */
  _validateBeforeSaving(): void {
    const validation = this.validationOptions;
    if (!validation.validateOnSave || !validation.enabled) return;
    const report = this.validate();
    validation.onReport(report);
    if (validation.rejectSaveWithErrors && !report.conforms) {
      throw new Error(`Not saved: validation found ${report.errors.length} error(s)\n${report}`);
    }
  }

  private canonical(graph: Store): string {
    return canonicalTurtle(graph, this.processModels.map((m) => m.iri));
  }

  // ---------------------------------------------------------------- location

  /**
   * Where the document was opened or last saved with `saveAs`; undefined for documents that were created or loaded
   * with `parse` or `loadDocument`.
   */
  get location(): ModelLocation | undefined {
    return this.origin?.location;
  }

  /**
   * Whether the document has changes that are not stored at its `location`. True for a document without a location.
   * Direct edits of `rawGraph` are noticed too: while `revision` is that of the stored state, the statements
   * themselves are compared with it.
   */
  get hasUnsavedChanges(): boolean {
    if (this.origin === undefined || this.storedRevision !== this.revision) return true;
    // the numbers of statements are equal here, so the statements are the same if every stored one is still there
    if (this.storedStatements.every((q) => this.raw.has(q))) return false;
    // a direct edit that `revision` missed: count it, and drop what was derived from the statements before it, so
    // that validation before saving sees the document as it is
    this.hierarchyCache = undefined;
    this.changed(true);
    return true;
  }

  /**
   * Saves the document back to its `location`. Does nothing without changes (see `hasUnsavedChanges`). Validates
   * first if the validationOptions say so.
   *
   * The document may be edited while it is being saved: what is stored is one state of it, and later edits count as
   * unsaved changes. A save that is called while another one is running waits for it.
   *
   * Rejects with a ConcurrentChangeError if someone else changed the stored model since the document was opened or
   * last saved; nothing is written then, and `mergeWithStored()` helps. Rejects with an Error if the document has no
   * location; use `saveAs`.
   */
  async save(): Promise<void> {
    await this.storing.run(async () => {
      const from = this.requireOrigin();
      if (this.hasUnsavedChanges) await this.store(from.location, from.revision);
    });
  }

  /**
   * Saves the document to a location, replacing what is stored there, and makes it the document's `location`. With
   * the document's own location it overwrites the changes of others. A failure changes nothing.
   */
  async saveAs(location: ModelLocation): Promise<void> {
    await this.storing.run(() => this.store(location, undefined));
  }

  private async store(location: ModelLocation, expectedRevision: string | undefined): Promise<void> {
    const format = location.format;
    this._validateBeforeSaving();
    // serialize reads all statements before it first waits, so the text is the state of exactly this revision
    const revision = this.revision;
    const statements = this.raw.getQuads(null, null, null, null);
    const content = new TextEncoder().encode(await this.serialize(format));
    const stored = await location.write(content, expectedRevision);
    this.origin = originAt(location, { revision: stored, content, format, baseIri: this.baseIri });
    this.storedRevision = revision;
    this.storedStatements = statements;
  }

  /**
   * Merges this document with the model stored at its `location` now, after `save()` failed with a
   * ConcurrentChangeError: `base` is the state that was opened or last saved, `ours` this document, `theirs` the
   * stored one (see PassMerge). This document and the stored model are not changed. The merged document has the same
   * location: look at the conflicts, then `save()` it.
   *
   * Rejects with an Error if the document has no location, or if one of the documents cannot be merged (see
   * PassMerge.threeWay).
   */
  async mergeWithStored(): Promise<MergeResult> {
    return this.storing.run(async () => {
      const from = this.requireOrigin();
      const now = await from.location.read();
      const base = await this.reload(from);
      const theirs = await this.reload(now);
      const result = PassMerge.threeWay(base, this, theirs);
      const merged = result.merged;
      merged.origin = originAt(from.location, now);
      merged.validationOptions = this.validationOptions;
      merged.strictIris = this.strictIris;
      merged.remoteContexts = this.remoteContexts;
      return result;
    });
  }

  /** Reads a stored state for a merge: like the document, but without telling listeners, logging or validating. */
  private reload(stored: StoredModel): Promise<PassDocument> {
    return PassDocument.parse(stored.content, { format: stored.format, baseIri: stored.baseIri, name: stored.baseIri, _quiet: true,
      iriHandling: this.strictIris ? IriHandling.STRICT : IriHandling.REPAIR, allowRemoteContexts: this.remoteContexts });
  }

  private requireOrigin(): Origin {
    if (!this.origin) throw new Error("The document has no location; use saveAs");
    return this.origin;
  }

  // ---------------------------------------------------------------- internals for the views

  /** @internal */
  _view(iri: string): PassElement {
    let view = this.views.get(iri);
    if (!view) this.views.set(iri, view = new (this.selectView(iri))(this, iri));
    return view;
  }

  private selectView(iri: string): new (doc: PassDocument, iri: string) => PassElement {
    const graph = this.graph;
    const node = namedNode(iri);
    const matching = VIEW_TYPES.filter(([type]) => graph.has(quad(node, namedNode(RDF_TYPE), namedNode(type))));
    for (const [type, cls] of matching) {
      if (!matching.some(([other]) => other !== type && this.hierarchy.isSubClassOf(other, type))) return cls;
    }
    return PassElement;
  }

  /**
   * Every change of the raw statements through the views ends here. `keepInferences`: the inferred graph was brought
   * up to date already (an added statement); otherwise it is recomputed when it is next read.
   */
  private changed(typesChanged: boolean, keepInferences = false): void {
    this.revisionCount++;
    this.sizeAtRevision = this.raw.size;
    if (!keepInferences) this.inferred = undefined;
    if (typesChanged) this.views.clear();
  }

  /** @internal */
  _add(subject: NamedNode, predicate: string, object: Term): void {
    const statement = quad(subject, namedNode(predicate), object as NamedNode | Literal);
    if (this.raw.has(statement)) return;
    this.raw.addQuad(statement);
    // An added statement only adds what it entails itself, so the inferences are extended instead of recomputed;
    // hierarchy statements change the hierarchy itself and need the full recomputation.
    const hierarchyChanged = HIERARCHY_PROPERTIES.has(predicate);
    if (hierarchyChanged) this.hierarchyCache = undefined;
    const incremental = this.inferred !== undefined && !hierarchyChanged;
    if (incremental) inferFrom(statement, this.hierarchy, this.inferred!);
    // a new type changes the view of that element only; a hierarchy statement possibly every view
    if (predicate === RDF_TYPE) this.views.delete(subject.value);
    this.changed(hierarchyChanged, incremental);
  }

  /** @internal */
  _remove(subject: NamedNode, predicate: string, object: Term): void {
    const statement = quad(subject, namedNode(predicate), object as NamedNode | Literal);
    if (!this.raw.has(statement)) return;
    this.raw.removeQuad(statement);
    this.withdrawn([statement]);
  }

  /**
   * Every removal of raw statements through the views ends here: the inferences lose what only the removed statements
   * entailed (see inference.withdraw); hierarchy statements change the hierarchy itself and recompute everything.
   */
  private withdrawn(removed: Quad[]): void {
    if (!removed.length) return;
    if (removed.some((q) => HIERARCHY_PROPERTIES.has(q.predicate.value))) {
      this.hierarchyCache = undefined;
      this.changed(true);
      return;
    }
    if (this.inferred) withdraw(removed, this.raw, this.hierarchy, this.inferred);
    for (const q of removed) if (q.predicate.value === RDF_TYPE) this.views.delete(q.subject.value);
    this.changed(false, this.inferred !== undefined);
  }

  /**
   * @internal Removes `subject prop object` (undefined: any) in every form the document states it: directly, with a
   * sub-property, or in the inverse direction. Otherwise the inference would bring it back.
   */
  _removeLinks(subjectIri: string | undefined, prop: string, object: Term | undefined): void {
    const hierarchy = this.hierarchy;
    const subject = subjectIri === undefined ? null : namedNode(subjectIri);
    const obj = object ?? null;
    const predicates = new Set(this.raw.getPredicates(null, null, null).map((p) => p.value));
    const removed: Quad[] = [];
    for (const stated of predicates) {
      for (const [entailed, inverse] of hierarchy.entailed(stated)) {
        if (entailed !== prop) continue;
        const doomed = !inverse ? this.raw.getQuads(subject, namedNode(stated), obj as never, null)
          : obj?.termType !== "Literal" ? this.raw.getQuads(obj as never, namedNode(stated), subject, null) : [];
        this.raw.removeQuads(doomed);
        for (const q of doomed) removed.push(q);
      }
    }
    // nothing removed (such as clearing the source of a new transition): the inferences stay valid
    this.withdrawn(removed);
  }

  /** @internal */
  _newIri(id: string): string {
    const local = [...id].map((c) => (/[\p{L}\p{N}_.-]/u.test(c) ? c : "_")).join("");
    const base = this.baseIri.endsWith("#") || this.baseIri.endsWith("/") ? this.baseIri : this.baseIri + "#";
    return base + local;
  }

  /** @internal `base` itself if no element has its IRI yet, else `base_2`, `base_3` and so on. */
  _freshId(base: string): string {
    let id = base;
    for (let n = 2; this.mentions(this._newIri(id)); n++) id = `${base}_${n}`;
    return id;
  }

  private mentions(iri: string): boolean {
    const node = namedNode(iri);
    return this.raw.countQuads(node, null, null, null) + this.raw.countQuads(null, node, null, null)
      + this.raw.countQuads(null, null, node, null) > 0;
  }

  /** @internal A new element with the given type and hasModelComponentID. */
  _createElement(id: string, typeIri: string): PassElement {
    const node = namedNode(this._newIri(id));
    if (this.raw.countQuads(node, null, null, null)) throw new Error(`An element with IRI ${node.value} already exists`);
    this._add(node, RDF_TYPE, namedNode(OWL + "NamedIndividual"));
    this._add(node, RDF_TYPE, namedNode(typeIri));
    this._add(node, ID, literal(id));
    return this._view(node.value);
  }

  /** @internal Removes an element, the parts only it contains and its dependents, and every statement about them. */
  _delete(element: PassElement): void {
    const outside = new Set(element._ancestors().map((e) => e.iri));
    const doomed = new Map<string, PassElement>([[element.iri, element]]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of [...doomed.values()]) {
        for (const dependent of d._dependents()) {
          if (!doomed.has(dependent.iri)) {
            doomed.set(dependent.iri, dependent);
            changed = true;
          }
        }
        for (const part of d._parts()) {
          if (doomed.has(part.iri) || outside.has(part.iri)) continue;
          if (part.containers.every((c) => doomed.has(c.iri) || outside.has(c.iri))) {
            doomed.set(part.iri, part);
            changed = true;
          }
        }
      }
    }
    const removed: Quad[] = [];
    for (const iri of doomed.keys()) {
      const node = namedNode(iri);
      for (const statements of [this.raw.getQuads(node, null, null, null), this.raw.getQuads(null, null, node, null)]) {
        this.raw.removeQuads(statements);
        for (const q of statements) removed.push(q);
      }
      this.views.delete(iri);
    }
    this.withdrawn(removed);
  }
}

/**
 * RDF/XML needs a namespaced root element (rdf:RDF or a typed node); a parser could otherwise read any other XML file,
 * such as an HTML export, as an empty model. The text has no document type declaration any more.
 */
function requireQualifiedRoot(text: string): void {
  let rest = text.replace(/^﻿/, "");
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("<?")) rest = rest.slice(rest.indexOf("?>") + 2);
    else if (rest.startsWith("<!--")) rest = rest.slice(rest.indexOf("-->") + 3);
    else break;
  }
  const tag = rest.slice(0, rest.indexOf(">") + 1);
  const root = /^<([^\s/>]+)/.exec(tag);
  if (root && !root[1].includes(":") && !/\sxmlns\s*=/.test(tag)) {
    throw new Error(`the root element <${root[1]}> has no namespace`);
  }
}

/** Whether two options make validation report the same: the same checks, rules and minimum severity. */
function sameChecks(a: ValidationOptions, b: ValidationOptions): boolean {
  const same = <T>(x: ReadonlySet<T>, y: ReadonlySet<T>) => x.size === y.size && [...x].every((v) => y.has(v));
  return same(a.checks, b.checks) && same(a.disabledRules, b.disabledRules) && a.minimumSeverity === b.minimumSeverity;
}

function originAt(location: ModelLocation, stored: StoredModel): Origin {
  // Without a revision, the next save would overwrite the changes of others unnoticed.
  if (!stored.revision) throw new Error(`The location gave no revision: ${location.name}`);
  return { location, content: stored.content, format: stored.format, baseIri: stored.baseIri, revision: stored.revision };
}

/** @internal The text of a document's bytes, as UTF-8. */
export function decodeText(data: Uint8Array): string {
  return new TextDecoder("utf-8").decode(data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? data.subarray(3) : data);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A literal with its language tag in Jena's case (the tag as written, formatted as Jena formats it). */
function jenaCase(term: Quad["object"]): Quad["object"] {
  if (term.termType !== "Literal" || !term.language) return term;
  const written = writtenLanguage(term as Literal & { id?: string });
  const tag = jenaLangTag(written);
  return tag === written ? term : langLiteral(term.value, tag, (term as Literal & { direction?: string }).direction ?? "");
}
