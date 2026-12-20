/** Formats, options for loading and saving, and what loading reports. */

/** RDF serializations the library reads and writes. */
export enum RdfFormat {
  /** RDF/XML, the format of OWL files written by Protégé and the PASS tools (.owl, .rdf, .xml). */
  RDF_XML = "RDF_XML",
  /** Turtle (.ttl). */
  TURTLE = "TURTLE",
  /** N-Triples (.nt). */
  N_TRIPLES = "N_TRIPLES",
  /** JSON-LD (.jsonld, .json); Protégé can also write it into .owl files. */
  JSON_LD = "JSON_LD",
  /**
   * Turtle in the canonical form shared by all PASS libraries: one statement per line, sorted, with fixed prefixes,
   * so that every library writes the same text for the same model and git can diff and merge it line by line.
   * Reading it is reading Turtle. No file extension selects it; name it when saving.
   */
  CANONICAL_TURTLE = "CANONICAL_TURTLE",
}

/** Guesses the format from a file name's extension alone. Loading also looks at the content. */
export function formatFromFileName(name: string): RdfFormat | undefined {
  const n = name.toLowerCase();
  if (n.endsWith(".owl") || n.endsWith(".rdf") || n.endsWith(".xml")) return RdfFormat.RDF_XML;
  if (n.endsWith(".ttl")) return RdfFormat.TURTLE;
  if (n.endsWith(".nt")) return RdfFormat.N_TRIPLES;
  if (n.endsWith(".jsonld") || n.endsWith(".json")) return RdfFormat.JSON_LD;
  return undefined;
}

/** What to do with IRIs that are not valid, such as `...#[Test]_Model` or `.../SID 18`. */
export enum IriHandling {
  /**
   * Percent-encode the characters that make an IRI invalid (' ' becomes %20, '[' becomes %5B, ...). Valid IRIs are
   * never changed, and the same invalid IRI is always repaired the same way. Each repair is reported.
   */
  REPAIR = "REPAIR",
  /** Refuse to load a document with invalid IRIs; the error lists all of them with their line numbers. */
  STRICT = "STRICT",
}

/** Which directions of a link are written, for links whose property has an inverse in the ontologies. */
export enum Links {
  /**
   * Both directions: for `t hasSourceState s` the file also gets `s hasOutgoingTransition t`, and so on for every
   * owl:inverseOf pair (including inverses of super-properties). Tools that do not apply the ontology then find
   * every link from either end.
   */
  BOTH_DIRECTIONS = "BOTH_DIRECTIONS",
  /** Exactly the statements the document holds: a loaded file saved unchanged is written back unchanged. */
  AS_STATED = "AS_STATED",
}

/** What kind of issue a LoadIssue is. Later versions may add kinds. */
export enum LoadIssueKind {
  /** An invalid IRI was replaced by a valid, percent-encoded one. */
  IRI_REPAIRED = "IRI_REPAIRED",
  /** An invalid IRI was found (reported in strict mode, where nothing is repaired). */
  IRI_INVALID = "IRI_INVALID",
  /** A literal does not match its datatype, e.g. "P1DT"^^xsd:dayTimeDuration. It is kept unchanged. */
  LITERAL_INVALID = "LITERAL_INVALID",
}

/** Something found while loading a document. Created by the library. */
export class LoadIssue {
  constructor(
    readonly kind: LoadIssueKind,
    /** The line of the first occurrence in the source (1-based), or 0 if unknown. */
    readonly line: number,
    /** The text as it was in the source: the IRI, or the literal's lexical form. */
    readonly original: string,
    /** For IRI_REPAIRED the IRI used instead, for IRI_INVALID the IRI a repair would produce; empty for literals. */
    readonly replacement: string = "",
    /** How many times the same issue occurred in the source. */
    readonly occurrences: number = 1,
    /** Where the issue is, e.g. the datatype, property and element of an invalid literal; may be empty. */
    readonly detail: string = "",
  ) {}

  /** A one-line description for logs and user messages. */
  get message(): string {
    const where = this.line > 0 ? `line ${this.line}: ` : "";
    const times = this.occurrences > 1 ? ` (${this.occurrences} occurrences)` : "";
    const about = this.detail ? ` ${this.detail}` : "";
    switch (this.kind) {
      case LoadIssueKind.IRI_REPAIRED:
        return `${where}invalid IRI <${this.original}> repaired to <${this.replacement}>${times}`;
      case LoadIssueKind.IRI_INVALID:
        return `${where}invalid IRI <${this.original}>${times}`;
      default:
        return `${where}invalid value "${this.original}"${about}${times}`;
    }
  }

  toString(): string {
    return `${this.kind}: ${this.message}`;
  }
}

/** Thrown when a file is not a readable RDF document (wrong format, malformed XML or JSON, ...). */
export class UnreadableDocumentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UnreadableDocumentError";
  }
}

/** Thrown in strict mode when a document contains invalid IRIs. */
export class InvalidIriError extends UnreadableDocumentError {
  constructor(readonly issues: readonly LoadIssue[]) {
    super("Invalid IRIs (strict mode):\n" + issues.map((i) => i.message).join("\n"));
    this.name = "InvalidIriError";
  }
}
