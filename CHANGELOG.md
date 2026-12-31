# Changelog

## Unreleased

Added:

- `verification` (experimental, like the Java module alps-verification 0.1.0-SNAPSHOT it follows): checks whether a model
  keeps the rules of the abstract model it implements. `verification.verify`, `verifyAll` and `choose`, in open world or
  strict mode, with a report as text and JSON. Results and texts are those of Java.
- The ALPS ontology has the property `additionalGuardsAllowed` (true or false, default true) for states, behaviors and
  subjects: with false, a specification forbids an implementing model to add guards that can interrupt them. The
  constant is `Alps.additionalGuardsAllowed`.
- The bundled ALPS ontology is version 0.9.1 (so far 0.9.0): `implements` also for messages, POL states and POL
  transitions; deadline timer transitions and time values determined at runtime; `hasInactiveGuardTriggerHandling` for guards of
  individual states. The new terms are constants; there are no typed accessors for them yet.
- Validation rule `ignored-number`: a warning when a priority number, a maximum number of instances or a bound of a multi
  send or receive has a value that is not read as a number (such as `1.0` or `many`), so that it does not get lost
  unnoticed. `*` for an unlimited maximum or upper bound is fine.

Changed:

- The descriptions of the trigger transitions in the ALPS ontology no longer say that the origin must come before the
  target; that is the meaning of the precedence transitions, which are no longer called weaker than a trigger.
- The rules for reading models with mistakes are written down (FORMAT.md of alps.conformance, "Faulty elements") and hold in
  all PASS libraries now. This library already followed them:
  - An element with two unrelated types is read as the one that contains the other: process model, layer, subject, behavior,
    state, transition, condition, message exchange, message, in this order.
  - Of several values of a property only literals count, and the smallest text wins.
  - A number is an optional sign and the digits 0-9, within 32 bits.

Fixed:

- A behavior that is listed both in an extension and in the subject it extends (as the Visio add-in writes it, for tools
  that only know standard PASS) belongs to the extension. So far `behavior.subject` gave whichever subject came first by
  IRI. The extended subject still lists the behavior; validation, `matchingSends`/`matchingReceives` and `setMessage`
  accept both subjects.
- SiSi notes guard behaviors that belong to a subject directly, as in standard PASS without layers, and warns that the
  calculated times are debatable then, as it does for guard extensions.
- SiSi no longer reports a message as never sent or received in the SBD if an extension sorted after its subject, or a
  guard, a macro or a further behavior of the subject itself sends or receives it.

## 1.2.0 (2026-12-27)

Working together on models: `openDocument` and `doc.save()` work with files and with models on a server and never
overwrite the changes of others, a three-way merge combines both versions, and canonical Turtle makes models readable
in git. Three tutorials show it step by step. As in 1.1.1, the results are those of alps.java.api of the same version.

New:

- Three tutorials, with programs and output that a test keeps up to date:
  [Getting started](https://github.com/I2PM/alps.typescript.api/blob/main/docs/GETTING_STARTED.md),
  [Working together on a model](https://github.com/I2PM/alps.typescript.api/blob/main/docs/WORKING_TOGETHER.md) and
  [Checking and simulating a model](https://github.com/I2PM/alps.typescript.api/blob/main/docs/CHECK_AND_SIMULATE.md).
- `openDocument(location)` (Node.js) and `PassDocument.open(location)` open a model from where it is stored, and
  `doc.save()` writes it back, but never over a change by someone else (`ConcurrentChangeError`);
  `doc.mergeWithStored()` combines both versions. `doc.saveAs(location)` stores it elsewhere, `doc.hasUnsavedChanges`
  tells whether there is something to save. `ModelLocation` stands for the place: files (`fileLocation`), servers, or
  own kinds of storage by implementing it.
- Models on a server, in Node.js and browsers: `openDocument("https://...")` and
  `PassDocument.open(HttpLocation.at("https://..."))` work with triple stores that speak the SPARQL 1.1 Graph Store
  Protocol (tested with Apache Jena Fuseki and Oxigraph) and with model files at any web address. `HttpLocation` takes
  `Credentials` for servers with a login.
- `PassMerge.threeWay(base, ours, theirs)`, a three-way merge of PASS models with conflicts (`VALUE`, `DELETED`,
  `INVALID`), synchronous and in browsers too.
- `RdfFormat.CANONICAL_TURTLE`, a Turtle form that every PASS library writes byte for byte the same (one statement per
  line, sorted, fixed prefixes, blank node names from their content), for git diffs and merges; and
  `doc.contentHash()`, the SHA-256 of that form, synchronous and in browsers too. `saveDocument(doc, path, { format })`
  saves to a file in it, `doc.serialize(RdfFormat.CANONICAL_TURTLE)` gives the text. Refused (an error) for blank
  nodes that do not form trees and for language tags Turtle cannot write (such as `en_US`).
- The `alps` command line (package.json `bin`, Node.js only): `convert` between all formats including the canonical
  one, `hash`, and `merge`, usable as git's merge driver (see the README).
- `doc.elementById(id, Subject)` finds an element of a given kind by its ID, typed, without `as Subject`.
- `priority` can be set on behaviors and transitions.

Changed:

- New layers and behaviors get a priority number, as the PASS tools write it: layers 1, 2, ... in the order they are
  created in a process model (the highest existing number + 1), behaviors 1. Validation no longer reports
  `layer-priority` and `behavior-priority` for models built with the library.
- Saving in RDF/XML is refused, as by Jena, if an IRI or a literal contains a character XML 1.0 does not allow
  (U+0000–U+0008, U+000B, U+000C, U+000E–U+001F, U+FFFE, U+FFFF); it was written into a file no XML parser reads.

Fixed:

- `labels` was ordered by label text; it is ordered by language tag, as in Java and the other PASS libraries
  (snapshots too). Which label `label` returns does not change.
- Language tags keep their case where Jena keeps it: a tag Jena can neither parse nor format (such as `en_US`)
  was lowercase; the parsers now get a data factory that keeps tags as written, and every tag is put in Jena's case
  on loading (in `rawGraph`, `labels` and every format written).
- From JSON-LD, values whose language tag is not well-formed BCP 47 (such as `x`, `i-klingon` or
  `toolongprimarysubtag`) are dropped, as Jena's JSON-LD processor does; they were kept.
- XML literals (`rdf:parseType="Literal"`) are read as Jena reads them: taken from the source text (comments
  and processing instructions kept), each element declaring only the namespaces it uses, never `xmlns=""`, attributes
  sorted, escaped as Jena escapes them. They were kept as the RDF/XML parser wrote them.
- In RDF/XML, a text with a CDATA section lost everything but its last part.
- RDF/XML that is cut off, or that has a `&` without a name and `;`, is refused as unreadable. It was read as far as it
  went, without a message.

Security (see [SECURITY.md](https://github.com/I2PM/alps.typescript.api/blob/main/SECURITY.md); the same in all
PASS libraries):

- JSON-LD that refers to an external context is refused by default, because loading it contacts an address the document
  chooses. The load option `allowRemoteContexts: true` allows it.
- Limits for files made to do harm: how much XML entities may add, how deep a document may be nested, and how many path
  steps SiSi calculates (`SiSiSettings.maxPathSteps`). References to external or undefined XML entities make a document
  unreadable. Before, a small file with entities in entities could use up the memory, and a deeply nested one could
  take minutes.
- The canonical form and the content hash ran out of stack for blank nodes nested thousands of levels deep.
- SiSi ran out of stack for subjects that extend each other in a circle.
- SiSi's CSV files: texts that a spreadsheet would run as a formula start with an apostrophe.

## 1.1.1 (2026-12-16)

The first release: the TypeScript counterpart of alps.java.api 1.1.1, built on N3.js, for Node.js and browsers. Its
version follows the Java library, and through it Standard PASS 1.1.0.

- Load and save RDF/XML, JSON-LD, Turtle and N-Triples; RDF/XML and JSON-LD are told apart by content. In a browser
  (or anywhere without files) `PassDocument.parse` and `doc.serialize` work on text and bytes; `alps-typescript-api/node`
  adds `loadDocument` and `saveDocument` for files. Loading is asynchronous, everything after it synchronous.
- Typed views of process models, layers, subjects, behaviors, states, transitions, conditions, message
  specifications and message exchanges, with kinds (enums) for their variants.
- Reading through inference over the bundled Standard PASS 1.1.0 and ALPS 0.9.0 ontologies (class and property
  hierarchies, inverse properties), so links read from both ends. What the library needs from the ontologies is
  generated into the package, so nothing is parsed at startup.
- Editing that keeps the model consistent, and cascading delete. The inferences are kept up to date edit by edit,
  so building or changing large models stays fast (1,000 states in about 0.15 s, 1,000 deletions in 0.3 s).
- Saving writes links in both directions by default (`Links.AS_STATED` for exact output).
- Tolerant loading: invalid IRIs are repaired and reported (or refused with `IriHandling.STRICT`); values that do
  not match their datatype are kept and reported, at the line Jena names.
- Validation (`doc.validate()`): structure (the bundled SHACL shapes, evaluated directly, so no SHACL engine is
  needed and validation is synchronous), contradictions, link types, behaviors and interaction; switchable, and
  optionally run on load or before saving. `doc.revision` and `doc.currentValidation`; `validate()` reuses its last
  report while the document is unchanged.
- Snapshots (`model.snapshot()`): frozen copies whose objects point to each other directly, with timeouts as
  durations read like Java's `Duration.parse`.
- SiSi (`sisi`, experimental, like its Java port): the model check and simulation of the ALPS Visio add-in, with
  reports as text and CSV, and `sisi.modelCheck` with the Model Check button's settings, sections, advice and JSON.
- `setLogger` for the library's messages; `StandardPass` and `Alps`: the IRIs of all ontology terms.

Reading, load issues, validation, snapshots and SiSi give alps.java.api 1.1.1's results on every model of the shared
conformance suite, [alps.conformance](https://github.com/I2PM/alps.conformance), in Node and in a browser, and on 30
real models; editing writes the same statements in every scenario of the suite. The suite found these differences,
fixed before the release:

- RDF/XML is decoded as Java decodes it. TextDecoder follows the WHATWG mappings: it read ISO-8859-1 and US-ASCII as
  windows-1252, ISO-8859-9 as windows-1254, UTF-16 without a byte order mark as little-endian, and the unassigned
  bytes of windows-1250 and windows-1252 as C1 controls. ISO-8859-x, windows-125x, KOI8 and the IBM code pages now
  use Java's tables (unassigned bytes become U+FFFD).
- JSON-LD: only the default graph is read, as in Java; named graphs were merged in.
- The line of an invalid literal is the one Java names: in Turtle where the literal starts, in RDF/XML where its
  element is closed; in repaired JSON-LD it was line 1.
- Durations as Java: duration literals with more than 2,147,483,647 years, months, days, hours or minutes are
  invalid, and a timeout gives no duration where Java's `Duration.parse` leaves the range of a long of seconds.
- Validation findings that tie in severity, rule and element are ordered by message. IRIs are split into namespace
  and local name as Jena splits them (`...#1Subject` is not in the Standard PASS namespace, and invalid-literal
  messages name the property `#1value` as `value`). An element counts as
  part of the document when it appears in any position of its statements, also as a predicate.
- RDF/XML is written with property names split as Jena splits them; a property IRI that does not end in an XML
  name (such as `.../9`) is refused, as by Jena, instead of being written as XML that cannot be read back.
- All 48 single-byte charsets that the other PASS libraries decode with Java's tables (ISO-8859-x, windows-125x and
  874, TIS-620, KOI8, IBM and Mac code pages), with all of Java's names and aliases, generated by
  `tools/JavaCharsets.java`. 19 of them (IBM775, IBM855, x-MacCyrillic, TIS-620 ...) were read differently before.
- Language tags in Jena's case (`EN-us` is `en-US`, `zh-hant-tw` `zh-Hant-TW`, `DE-A-XYZ` `de-a-xyz`): the
  JavaScript parsers lowercase them, which decided which label was shown. Any tag stays readable.
- JSON-LD is written from the statements directly: a language tag that is not BCP 47 (such as `en_US`) made saving
  fail.
