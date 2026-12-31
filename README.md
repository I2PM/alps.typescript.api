# alps.typescript.api

A TypeScript library to load, inspect, edit and save **subject-oriented process models** in the PASS standard: the
[Standard PASS ontology](https://github.com/I2PM/Standard-PASS-Ontology), extended by the
[Abstract Layered PASS ontology (ALPS_ONT)](https://github.com/MatthesElstermann/ALPS_ONT). It is the TypeScript
counterpart of [alps.java.api](https://github.com/I2PM/alps.java.api) and
[alps.python.api](https://github.com/I2PM/alps.python.api), built on [N3.js](https://github.com/rdfjs/N3.js).

> **Version 1.2.0**, the counterpart of alps.java.api 1.2.0 (named after Standard PASS 1.1.0, which it implements
> together with ALPS 0.9.0 (unreleased changes: 0.9.1)). It offers everything the Java library does: loading, inference, typed views, editing,
> saving, merging, models on servers, validation, snapshots, and SiSi with its model check. All give exactly the Java
> library's results, on every model of the shared conformance suite (in Node and in a browser) and on 30 real models,
> and statement for statement when editing. Within version 1, everything except `sisi` and `verification` keeps its compatibility: minor
> versions only add. These two are experimental, like their Java counterparts, and may still change. See
> [CHANGELOG.md](CHANGELOG.md).

**New to the library?** Three tutorials, 10 to 15 minutes each:

- [Getting started](https://github.com/I2PM/alps.typescript.api/blob/main/docs/GETTING_STARTED.md):
  build, save, open, check and walk through a small process model.
- [Working together on a model](https://github.com/I2PM/alps.typescript.api/blob/main/docs/WORKING_TOGETHER.md):
  several people change one model without losing anything, with files, git or a server.
- [Checking and simulating a model](https://github.com/I2PM/alps.typescript.api/blob/main/docs/CHECK_AND_SIMULATE.md):
  find what is wrong with a model from another tool, repair it, and calculate how long the process takes.

## Installing

```sh
npm install https://github.com/I2PM/alps.typescript.api/releases/download/v1.2.0/alps-typescript-api-1.2.0.tgz
```

or, from a clone, `npm install` (which builds `dist/`) and `npm pack`. Node.js 22 or later, or any current browser
through a bundler; the dependencies are N3.js, jsonld, jsonld-streaming-parser and rdfxml-streaming-parser.

## Quick start

Open a model, change it, and save it back:

```ts
import { openDocument, Subject } from "alps-typescript-api/node";

const doc = await openDocument("order-process.owl");     // RDF/XML, JSON-LD, Turtle or N-Triples
doc.elementById("Customer", Subject)?.setLabel("Kunde", "de");
await doc.save();                                        // back to the same file
```

The code uses `import` and `await` at the top level, so it needs `"type": "module"` in your `package.json` (or a file
name that ends in `.mts`). A longer introduction, step by step, is
[Getting started](https://github.com/I2PM/alps.typescript.api/blob/main/docs/GETTING_STARTED.md).

This is an overview of the rest:

```ts
import { openDocument, saveDocument, sisi, Check, StateKind, ValidationOptions } from "alps-typescript-api/node";

const doc = await openDocument("order-process.owl");

for (const model of doc.processModels) {
  for (const subject of model.subjects) {
    console.log(subject.label, subject.kind, subject.isStartSubject);
    for (const state of subject.baseBehavior?.states ?? []) {
      for (const t of state.outgoingTransitions) {
        console.log("  ", state.id, t.kind, "->", t.target?.id, t.messageType?.label, t.partner?.label);
      }
    }
  }
}

// editing: elements are created by what contains them
const layer = doc.processModels[0].createLayer("Extra");
const clerk = layer.createSubject("Clerk");
const sbd = clerk.createBaseBehavior("SBD_Clerk");
const work = sbd.createState("Work", StateKind.DO);         // the first state becomes the initial state
work.isEndState = true;
work.setValue("http://www.imi.kit.edu/abstract-pass-ont#hasSimpleSimDurationMeanValue", "PT10M",
  "http://www.w3.org/2001/XMLSchema#dayTimeDuration");

// validation: the same checks, rules and messages as in Java and Python
const report = doc.validate();
for (const issue of report.issues) console.log(issue.severity, issue.rule, issue.message);
doc.validationOptions = new ValidationOptions({ rejectSaveWithErrors: true }).without(Check.INTERACTION);

// snapshots: immutable plain objects for programs that read a model often (engines, simulators)
const snap = doc.processModels[0].snapshot();
for (const t of snap.subject("Shop")?.baseBehavior?.transitions ?? []) {
  console.log(t.name, t.source?.name, "->", t.target?.name, t.timeoutDuration?.milliseconds);
}

// SiSi (SimpleSim): times, chances, costs and modelling findings, as in the Visio add-in and alps-sisi
const result = sisi.runSisi(doc.processModels[0]);
console.log(result.report());
// the Model Check button: findings in the add-in's sections and advice; withValidation() validates first
const check = sisi.modelCheck(doc.processModels[0], sisi.ModelCheckOptions.defaults().withValidation());
console.log(check.toString(), check.constructionProblems, check.toJson());

await saveDocument(doc, "out.owl");                       // a copy; links in both directions, or { links: Links.AS_STATED }
```

In a browser (or anywhere without files), parse text or bytes: `await PassDocument.parse(text, { name: "model.owl" })`
and write with `await doc.serialize(RdfFormat.TURTLE)`. Bundlers such as esbuild or Vite take the package as it is
(about 200 KB minified and gzipped, most of it the RDF parsers); `alps-typescript-api/node` is for Node only. Opening,
loading and saving are asynchronous; everything else is synchronous.

Names follow TypeScript conventions (getters `subject.baseBehavior`, `state.outgoingTransitions`; setters
`state.isEndState = true`), but the concepts, kinds and rules are those of the Java and Python libraries.

## Features

- Load RDF/XML, JSON-LD, Turtle and N-Triples; RDF/XML and JSON-LD are told apart by content. Save in any of them.
- Typed views for process models, layers, subjects, behaviors, states, transitions, conditions, message
  specifications and message exchanges, with kinds (enums) instead of a class per ontology class.
- Reading through inference over the Standard PASS 1.1.0 and ALPS 0.9.1 ontologies (class and property
  hierarchies, inverse properties), so links read from both ends.
- Editing that keeps the model consistent and writes what the PASS tools write; cascading delete.
- Tolerant loading: invalid IRIs are repaired the same way as in Java and Python and reported, or refused with
  `IriHandling.STRICT`; values that do not match their datatype are kept and reported.
- Safe with models from other people: files made to use up memory or to contact other computers are refused, see
  [SECURITY.md](https://github.com/I2PM/alps.typescript.api/blob/main/SECURITY.md).
- Validation in five groups of checks (structure via the bundled SHACL shapes, contradictions, link types,
  behavior, interaction), with severities and stable rule names; on demand, on load or before saving. The few SHACL
  features the shapes use are evaluated directly, so no SHACL engine is needed and validation is synchronous.
- Snapshots (`model.snapshot()`): frozen copies of a model whose objects point to each other directly, without RDF
  or lookups, with matching sends and receives and timeouts as durations read like Java's `Duration`.
- SiSi (experimental, like its Java and Python ports): the model check and time/chance simulation of the ALPS
  Visio add-in, with reports as text and CSV. Java's number formatting and arithmetic are reproduced, so the numbers
  agree to the last digit. Each finding has a `section` (`CONSTRUCTION`, `ADDITIONAL`, `RUNTIME_CHANCE`: the
  sections of the add-in's model check report). `sisi.modelCheck(model, options)` runs SiSi with the Model Check
  button's settings (depth 2, or 1 to 5 with `withDepth`), optionally after the ontology validation
  (`withValidation()`; with validation errors SiSi does not run unless `simulatingDespiteValidationErrors()`), and
  reports findings by section with advice, as text (`toString()`) or as JSON (`toJson()`, the same text as alps-sisi
  writes, see FORMAT.md of alps.conformance).
- `doc.validate()` reuses its last report while the document is unchanged (same checks, disabled rules and minimum
  severity); `doc.revision` counts the changes and `doc.currentValidation` gives the still current report. Direct
  edits of `rawGraph` are noticed only if they change its number of statements.
- Logging: `setLogger({ debug, info, warn })` receives the library's messages (a summary of every SiSi run and model
  check validation at info, subjects, findings and validation reuse at debug). By default only warnings are shown,
  through `console.warn`.
- Opening a model from where it is stored and saving it back without overwriting the changes of others
  (`openDocument`, `doc.save()`, `doc.mergeWithStored()`), for files, models on a
  server and own kinds of storage (see below).
- Canonical Turtle (`RdfFormat.CANONICAL_TURTLE`), the same text in every PASS library, for git; the content hash
  (`doc.contentHash()`); a three-way merge (`PassMerge.threeWay`); and an `alps` command line to convert, hash and
  merge files, also as git's merge driver (see below).
- `StandardPass` and `Alps`: the IRIs of all ontology terms, named as in Java and Python.
- What the library needs from the ontologies is generated into the package (`npm run generate`), so nothing is
  parsed at startup.

## Canonical Turtle for git, content hash and command line

`RdfFormat.CANONICAL_TURTLE` writes a model as Turtle in a fixed form: one statement per line, sorted, with fixed
prefixes and names for blank nodes computed from their content. Every PASS library writes exactly the same text for
the same model, whatever format and statement order it was loaded from. A change to a model is a change of single
lines, so git shows readable diffs and merges rarely conflict for no reason. The form is ordinary Turtle: every tool
reads it, and so does `loadDocument` (as `.ttl`).

```ts
import { RdfFormat, saveDocument } from "alps-typescript-api/node";

await saveDocument(doc, "order.ttl", { format: RdfFormat.CANONICAL_TURTLE });
const text = await doc.serialize(RdfFormat.CANONICAL_TURTLE);   // in a browser too
doc.contentHash();   // SHA-256 of the canonical form: equal models have equal hashes, in every PASS library
```

`contentHash()` is synchronous and works in browsers too (the library has its own SHA-256). The rules are specified
in alps.conformance's [FORMAT.md](https://github.com/I2PM/alps.conformance/blob/main/FORMAT.md). Blank nodes must
form trees (each is used at most once), as in all models seen so far, and language tags must be ones Turtle can
write (letters, then dash-separated letters and digits; not `en_US`, which RDF/XML allows); otherwise the canonical
form and the hash are refused with an error, as in Java. Saving in RDF/XML is refused, as by Jena, if an IRI or a
literal contains a character XML 1.0 does not allow (control characters other than tab, line feed and carriage
return; U+FFFE, U+FFFF); the other formats write it. The package also installs a command line, `alps` (Node.js only):

```sh
npx alps convert order.owl order.ttl --format canonical
npx alps convert order.ttl order.owl          # format from the extension
npx alps convert order.owl - --format canonical   # to the console
npx alps hash order.owl order.ttl             # the same hash for both
```

`convert IN OUT [--format F] [--links-as-stated]` takes F as `rdfxml`, `turtle`, `canonical`, `ntriples` or
`jsonld`; `hash FILE...` prints each file's hash and name. The exit code is 0 on success, 1 if a file could not be
read or written, 2 for wrong arguments.

## Files, and other places

`openDocument` opens a model from the place where it is stored, and `save()` writes it back there:

```ts
import { openDocument } from "alps-typescript-api/node";

const doc = await openDocument("order.ttl");   // a file path or file: URI, e.g. from a configuration file
// ... edit ...
await doc.save();
```

`save()` never overwrites the work of others. If the stored model has changed since it was opened, it writes nothing
and rejects with a `ConcurrentChangeError`; `mergeWithStored()` then combines both versions (see
[below](#merging-models-and-git)):

```ts
import { ConcurrentChangeError } from "alps-typescript-api/node";

try {
  await doc.save();
} catch (e) {
  if (!(e instanceof ConcurrentChangeError)) throw e;
  const r = await doc.mergeWithStored();       // my changes + what is stored now
  if (r.clean) await r.merged.save();          // otherwise look at r.conflicts first
}
```

Without changes (`doc.hasUnsavedChanges`), `save()` leaves the file alone. The document can be edited while it is
being saved; those edits count as unsaved. `.ttl` files are written in canonical Turtle, the form made for git.
`doc.saveAs(fileLocation(path))` moves a document to another place, replacing what is there; `saveDocument(doc, path)`
writes a copy. `fileLocation(path, format)` is a file in the given format, whatever its extension. For files, the check and the writing are two steps, so a change by another program in the very moment
between them goes unnoticed.

### On a server

The location can also be the address of a model on a server; nothing else in the program changes:

```ts
const doc = await openDocument("https://server/dataset/data?graph=http%3A%2F%2Fexample.org%2Forder");
```

This is a named graph of a triple store that speaks the SPARQL 1.1 Graph Store Protocol, such as
[Apache Jena Fuseki](https://jena.apache.org/documentation/fuseki2/) or [Oxigraph](https://github.com/oxigraph/oxigraph)
(both are tested). `HttpLocation.graph` builds the address, and takes a login if the server wants one. It works in
browsers too, where `PassDocument.open` takes the place of `openDocument`:

```ts
import { Credentials, HttpLocation, PassDocument } from "alps-typescript-api";

const order = HttpLocation.graph("https://server/dataset/data", "http://example.org/order")
  .withCredentials(Credentials.basic(user, password));      // or Credentials.bearer(token)
const doc = await PassDocument.open(order);
```

Any other web address of a model file works too (`HttpLocation.at(address)`); saving needs a server that accepts `PUT`
there. If there is no model, opening rejects with an error whose `code` is `"ENOENT"`, as for files.

- **Changes of others** are noticed as with files: the library compares the model's content before writing. If the
  server sends an `ETag`, the write is bound to exactly that state; Fuseki and Oxigraph send none, so a change in the
  very moment between the check and the writing goes unnoticed.
- **Logins** are sent over HTTPS only, or to your own computer, and never to another address the server points to. They
  do not belong into the address. `Credentials` can also be an own function, asynchronous if needed, to ask the user or
  renew a token.
- **Values** may come back written differently: Fuseki's database and Oxigraph store `007` as `7`; Oxigraph also stores
  `PT0H30M` as `PT30M` and `xsd:positiveInteger` as `xsd:integer`. The library does not take that for a change.
- **In a browser**, a server at another address than the page must allow the page to use it (CORS): the method `PUT` and
  the header `Content-Type` for saving, the header `Authorization` for a login. The browser asks for this permission
  without the login, so a server that wants a login for that question too (Fuseki does) needs a proxy in front of it,
  or the page from the same address. Oxigraph 0.5 does not name `PUT` in its answer, even with `--cors`,
  so saving there from a page needs a proxy as well. An `ETag` is only visible if the server lists it in
  `Access-Control-Expose-Headers` (and must then allow the header `If-Match`); without it, the content is compared.

### Other kinds of storage

Other kinds of storage, such as a database or a browser's storage, are added by implementing `ModelLocation`: a name,
a format, and methods that read and write a model as bytes with a revision. `PassDocument.open(location)` opens a
model from there, in browsers too. The rest of the program stays the same.

## Merging models, and git

`PassMerge.threeWay(base, ours, theirs)` combines two edits of one model: what either side added or removed is added
or removed, compared statement by statement (the direction of a link, the file format and the statement order do not
matter). Where the edits collide, it reports conflicts:

- `VALUE`: both sides changed a value that can only have one, differently (a label in one language, a transition's
  target, a behavior's initial state, a duration, ...);
- `DELETED`: one side deleted an element the other side changed;
- `INVALID`: the merged model has a validation error neither side had.

```ts
import { PassMerge, RdfFormat } from "alps-typescript-api";

const r = PassMerge.threeWay(base, ours, theirs);   // synchronous, in browsers too
for (const c of r.conflicts) console.log(c.text);  // VALUE <...#Customer> <...#hasModelComponentLabel> @en | base: ... | ours: ... | theirs: ...
const text = await r.merged.serialize(RdfFormat.CANONICAL_TURTLE);
```

The command `alps merge BASE OURS THEIRS [--output OUT] [--path P] [--format F]` (Node.js) makes this git's merge
driver for PASS models. It writes the result to OURS (or OUT), lists conflicts on stderr and, in Turtle, as comments
at the top of the file, and exits with 1 when there are conflicts. Keep the models in canonical Turtle (`.ttl`) and
tell git about the driver:

```sh
# .gitattributes in the repository
*.ttl text eol=lf merge=pass

# once per clone (or in ~/.gitconfig); `alps` comes with the package: install the release .tgz with npm install -g,
# or write the path to node_modules/.bin/alps
git config merge.pass.name "PASS model merge"
git config merge.pass.driver "alps merge %O %A %B --path %P"
```

`git merge` and `git pull` then merge models statement by statement. With conflicts, git marks the file as
conflicted; the file holds the merged model with both values and lists the conflicts in comments at the top. Fix it in
any tool, save, and `git add` it. Merge buttons on GitHub or GitLab do not run merge drivers: merge such branches
locally. The rules are specified in alps.conformance's
[FORMAT.md](https://github.com/I2PM/alps.conformance/blob/main/FORMAT.md), the same in every PASS library.

## Verification: does a model keep the rules of its specification?

Experimental, like the Java module it follows (alps-verification, 0.1.0-SNAPSHOT). It checks whether a model keeps the
rules of the abstract model (the specification) it implements:

```ts
import { PassDocument, verification } from "alps-typescript-api";

const spec = verification.choose(await PassDocument.parse(specificationText));   // name the model if there are several
const impl = verification.choose(await PassDocument.parse(implementationText));
const report = verification.verify(spec, impl);          // or with verification.Mode.STRICT
console.log(report.toString());                          // or report.toJson(), report.result, report.findings
```

What implements what is taken only from `abstract-pass-ont:implements` (messages also from `rdfs:subClassOf`), never
guessed from names. Every finding names its rule (such as `B5`), the elements in both models and, for behavior, an
example run. The result is `valid`, `not valid` or `not fully checked`; it is never `valid` if something was skipped.
A link to something that is in neither model gives a warning or "not checked", with `Mode.STRICT` an error.
`verification.verifyAll` checks against several specifications, which may implement each other. All extension layers
apply together; the last argument of both functions names layers to leave out. There is no command line for it.
`test/verification.test.ts` compares results and report texts with Java's on all cases in the folder `verification` of
the conformance suite.

## Same results as the other libraries

`test/conformance.test.ts` checks the library against the shared conformance suite,
[alps.conformance](https://github.com/I2PM/alps.conformance) (found next to this project or through
`ALPS_CONFORMANCE`): how every model reads, its load issues, its validation findings, its snapshot, its SiSi
reports, its canonical Turtle (byte for byte) and content hash, the statements every editing scenario saves, and the
result and conflicts of every merge case. `npm run browser-test` bundles a page that runs the same comparison in a browser (open
http://localhost:8123/, or http://localhost:8123/?server=http://localhost:3030/ds/data to also save to a real server); on 2026-12-25, all 935 checks on the suite's 81 models and 8 merge cases passed in Chromium, including
saving in all five formats (RDF/XML refuses a property IRI that does not end in an XML name and characters XML does
not allow, as Jena does; the canonical form refuses blank nodes that are not trees and tags Turtle cannot write; tags
that are not BCP 47 do not survive Turtle and JSON-LD, with Jena neither). `test/realModels.test.ts` does the same for folders of real models (see the comment in the
file); on 2026-12-24 all 30 real models read, validate, snapshot, simulate and write the canonical form the same as
in Java.

Where JavaScript's own tools differ from Java's, the library does what Java does: RDF/XML is decoded with Java's
single-byte charsets and UTF-16 rules (TextDecoder follows the WHATWG mappings), IRIs are split into namespace and
local name as Jena splits them, strings are ordered by UTF-16 code units, and numbers are formatted, rounded and
summed as in Java. Known differences of the platform:

- Direct changes of `rawGraph` (outside the element views) are noticed by `revision` and `currentValidation` only
  when they change its number of statements; Java notices every change of its raw model.
- RDF/XML in a multi-byte charset other than UTF-8 and UTF-16 (Shift_JIS, GB18030, ...) is decoded by TextDecoder,
  which may treat invalid byte sequences differently from Java. A charset that Java does not know but TextDecoder
  does is decoded with it, where Java falls back to UTF-8.
- Turtle and N-Triples with a language tag of more than 8 characters per subtag (which Jena reads) are refused by
  N3.js.

`test/realServers.test.ts` runs against real triple stores named in `ALPS_SERVERS` (see the comment in the file); it is
skipped without them.

## Development

```sh
npm install
npm test            # vitest
npm run build       # dist/
npm run generate    # after replacing an ontology in resources/
npm run browser-test  # the conformance suite in a browser, at http://localhost:8123/
```

Requires Node.js 22 or later. `.github/workflows/ci.yml` runs the type check and the tests, with the
conformance suite checked out next to this project, on Node.js 22, 24 and 26.

## Related projects

- [alps.java.api](https://github.com/I2PM/alps.java.api), the reference implementation
- [alps.python.api](https://github.com/I2PM/alps.python.api), the Python counterpart
- [alps.net.api](https://github.com/I2PM/alps.net.api/tree/main/v2), the C# counterpart
- [alps.rust.api](https://github.com/I2PM/alps.rust.api), the Rust counterpart
- [Standard PASS ontology](https://github.com/I2PM/Standard-PASS-Ontology),
  [ALPS_ONT](https://github.com/MatthesElstermann/ALPS_ONT)

## License

MIT, see [LICENSE](LICENSE).
