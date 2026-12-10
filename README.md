# alps.typescript.api

A TypeScript library to load, inspect, edit and save **subject-oriented process models** in the PASS standard: the
[Standard PASS ontology](https://github.com/I2PM/Standard-PASS-Ontology), extended by the
[Abstract Layered PASS ontology (ALPS_ONT)](https://github.com/MatthesElstermann/ALPS_ONT). It is the TypeScript
counterpart of [alps.java.api](https://github.com/I2PM/alps.java.api) and
[alps.python.api](https://github.com/I2PM/alps.python.api), built on [N3.js](https://github.com/rdfjs/N3.js).

> **Status: in development (0.1.0-dev.0), not released.** Loading, inference, the typed views, editing, saving,
> validation, snapshots and SiSi work, and give exactly the results of the reference on the shared conformance suite
> and on 30 real models. The API may still change.

## Quick start

```ts
import { loadDocument, saveDocument, sisi, Check, StateKind, ValidationOptions } from "alps-typescript-api/node";

const doc = await loadDocument("order-process.owl");     // RDF/XML, JSON-LD, Turtle, N-Triples

for (const model of doc.processModels) {
  for (const subject of model.subjects) {
    console.log(subject.label, subject.kind, subject.isStartSubject);
    for (const state of subject.baseBehavior?.states ?? []) {
      for (const t of state.outgoingTransitions) {
        console.log("  ", state.label, t.kind, "->", t.target?.label, t.messageType?.label, t.partner?.label);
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

await saveDocument(doc, "out.owl");                       // links in both directions; { links: Links.AS_STATED }
```

In a browser (or anywhere without files), parse text or bytes: `await PassDocument.parse(text, { name: "model.owl" })`
and write with `await doc.serialize(RdfFormat.TURTLE)`. Bundlers such as esbuild or Vite take the package as it is
(about 180 KB minified and gzipped, most of it the RDF parsers); `alps-typescript-api/node` is for Node only. Loading is asynchronous because the JavaScript RDF parsers
are; everything after it is synchronous.

Names follow TypeScript conventions (getters `subject.baseBehavior`, `state.outgoingTransitions`; setters
`state.isEndState = true`), but the concepts, kinds and rules are those of the Java and Python libraries.

## Features

- Load RDF/XML, JSON-LD, Turtle and N-Triples; RDF/XML and JSON-LD are told apart by content. Save in any of them.
- Typed views for process models, layers, subjects, behaviors, states, transitions, conditions, message
  specifications and message exchanges, with kinds (enums) instead of a class per ontology class.
- Reading through inference over the Standard PASS 1.1.0 and ALPS 0.9.0 ontologies (class and property
  hierarchies, inverse properties), so links read from both ends.
- Editing that keeps the model consistent and writes what the PASS tools write; cascading delete.
- Tolerant loading: invalid IRIs are repaired the same way as in Java and Python and reported, or refused with
  `IriHandling.STRICT`; values that do not match their datatype are kept and reported.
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
- `StandardPass` and `Alps`: the IRIs of all ontology terms, named as in Java and Python.
- What the library needs from the ontologies is generated into the package (`npm run generate`), so nothing is
  parsed at startup.

## Same results as the other libraries

`test/conformance.test.ts` checks the library against the shared conformance suite,
[alps.conformance](https://github.com/I2PM/alps.conformance) (found next to this project or through
`ALPS_CONFORMANCE`): how every model reads, its load issues, its validation findings, its snapshot, its SiSi
reports, and the statements every editing scenario saves. `npm run browser-test` bundles a page that runs the same comparison in a browser (open http://localhost:8123/); on
2026-12-10 all 308 checks on the suite's 28 models passed in Chromium, including saving in all four formats.
`test/realModels.test.ts` does the same for folders of real models (see the comment in the
file); on 2026-12-10 all 30 real models read, validate, snapshot and simulate the same as in Java.

## Development

```sh
npm install
npm test            # vitest
npm run build       # dist/
npm run generate    # after replacing an ontology in resources/
npm run browser-test  # the conformance suite in a browser, at http://localhost:8123/
```

Requires Node.js 20 or later.

## Related projects

- [alps.java.api](https://github.com/I2PM/alps.java.api), the reference implementation
- [alps.python.api](https://github.com/I2PM/alps.python.api), the Python counterpart
- [Standard PASS ontology](https://github.com/I2PM/Standard-PASS-Ontology),
  [ALPS_ONT](https://github.com/MatthesElstermann/ALPS_ONT)

## License

MIT, see [LICENSE](LICENSE).
