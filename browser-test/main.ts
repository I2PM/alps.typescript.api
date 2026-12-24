// Runs the library in a browser on the conformance suite's models and compares every file with the suite's expected
// results, as test/conformance.test.ts does in Node. Bundled by `npm run browser-test`; served by tools/serve.mjs.
// With ?server=<Graph Store Protocol address>, such as http://localhost:8123/?server=http://localhost:3030/ds/data, it also
// opens, edits and saves a model on that server, in a new graph urn:uuid:...; the server must allow this page (CORS).

import { ConcurrentChangeError, HttpLocation, Links, PassDocument, RdfFormat, UnreadableDocumentError } from "../src/index.js";
import { documentFiles, mergeFiles, UNREADABLE } from "../test/suiteFiles.js";

interface Model { path: string; baseIri: string }
interface MergeCase { name: string; files: Record<"base" | "ours" | "theirs", Model> }
interface Outcome { model: string; file: string; ok: boolean; detail?: string }

const log = document.getElementById("log")!;
const summary = document.getElementById("summary")!;

function row(o: Outcome): void {
  const tr = document.createElement("tr");
  tr.className = o.ok ? "ok" : "fail";
  for (const cell of [o.ok ? "✓" : "✗", o.model, o.file, o.detail ?? ""]) {
    const td = document.createElement("td");
    td.textContent = cell;
    tr.append(td);
  }
  log.append(tr);
}

function firstDifference(actual: string, expected: string): string {
  const a = actual.split("\n");
  const e = expected.split("\n");
  for (let i = 0; i < Math.max(a.length, e.length); i++) {
    if (a[i] !== e[i]) return `line ${i + 1}: got ${JSON.stringify(a[i] ?? null)}, expected ${JSON.stringify(e[i] ?? null)}`;
  }
  return "";
}

/** Whether a document has language tags that Turtle (as N3.js reads it) or BCP 47 do not allow, such as en_US. */
function hasOddLanguageTags(doc: PassDocument): boolean {
  return doc.rawGraph.getQuads(null, null, null, null).some((q) => q.object.termType === "Literal" && q.object.language
    && !/^[a-z]{1,8}(-[a-z0-9]{1,8})*$/i.test(q.object.language));
}

async function check(model: Model): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const data = new Uint8Array(await (await fetch(`/suite/models/${model.path}`)).arrayBuffer());
  const name = model.path.split("/").pop()!;
  let files: Map<string, string>;
  let doc: PassDocument | undefined;
  try {
    doc = await PassDocument.parse(data, { name, baseIri: model.baseIri });
    files = await documentFiles(doc);
  } catch (e) {
    if (!(e instanceof UnreadableDocumentError)) throw e;
    files = new Map(UNREADABLE);
  }
  for (const [file, actual] of files) {
    const response = await fetch(`/suite/expected/${model.path}/${file}`);
    if (!response.ok) {
      outcomes.push({ model: model.path, file, ok: false, detail: "not in the expected results" });
      continue;
    }
    const expected = await response.text();
    outcomes.push({ model: model.path, file, ok: actual === expected, detail: firstDifference(actual, expected) });
  }
  // saving: every format must read back to the same statements
  if (doc) {
    for (const format of Object.values(RdfFormat)) {
      let text: string;
      try {
        text = await doc.serialize(format, Links.AS_STATED);
      } catch (e) {
        // RDF/XML refuses a property IRI that does not end in an XML name and characters XML does not allow
        // (canonical-edge-cases.ttl); the canonical form refuses blank nodes that do not form trees
        // (canonical-refused.ttl) and language tags Turtle cannot write (language-tags.owl); all as Java does
        const refused = format === RdfFormat.RDF_XML && String((e as Error)?.message).includes("cannot be written in RDF/XML")
          || format === RdfFormat.CANONICAL_TURTLE && String((e as Error)?.message).startsWith("Cannot write canonical Turtle");
        outcomes.push({ model: model.path, file: `save ${format}`, ok: refused,
          detail: refused ? "refused, as by Java" : String((e as Error)?.stack ?? e) });
        continue;
      }
      let again: PassDocument;
      try {
        again = await PassDocument.parse(text, { format, baseIri: model.baseIri });
      } catch (e) {
        // Turtle and N-Triples allow only language tags of letters, digits and dashes, subtags of 1 to 8 characters
        // (N3.js); a document with other tags (language-tags.*) is written, but cannot be read back, as with Jena
        const unwritable = (format === RdfFormat.TURTLE || format === RdfFormat.N_TRIPLES) && hasOddLanguageTags(doc);
        outcomes.push({ model: model.path, file: `save ${format}`, ok: unwritable && e instanceof UnreadableDocumentError,
          detail: unwritable ? "not readable back: language tags Turtle does not allow" : String((e as Error)?.stack ?? e) });
        continue;
      }
      let ok = again.rawGraph.size === doc.rawGraph.size;
      let detail = ok ? "" : `${again.rawGraph.size} statements read back, ${doc.rawGraph.size} saved`;
      if (!ok && format === RdfFormat.JSON_LD && again.rawGraph.size < doc.rawGraph.size && hasOddLanguageTags(doc)) {
        // JSON-LD readers skip values whose language tag is not well-formed BCP 47 (Jena's too)
        ok = true;
        detail = `${detail}: values with language tags that are not BCP 47 are skipped, as by Jena`;
      }
      outcomes.push({ model: model.path, file: `save ${format}`, ok, detail });
    }
  }
  return outcomes;
}

/** A merge case: merged.ttl and conflicts.txt as in Node (an empty file is an empty document). */
async function checkMerge(merge: MergeCase): Promise<Outcome[]> {
  const load = async (side: "base" | "ours" | "theirs"): Promise<PassDocument | undefined> => {
    const { path, baseIri } = merge.files[side];
    const data = new Uint8Array(await (await fetch(`/suite/${path}`)).arrayBuffer());
    return data.length ? PassDocument.parse(data, { name: path.split("/").pop()!, baseIri }) : undefined;
  };
  const files = await mergeFiles(await load("base"), await load("ours"), await load("theirs"));
  const outcomes: Outcome[] = [];
  const model = `merges/${merge.name}`;
  for (const [file, actual] of files) {
    const response = await fetch(`/suite/expected/merges/${merge.name}/${file}`);
    const expected = response.ok ? await response.text() : undefined;
    outcomes.push(expected === undefined ? { model, file, ok: false, detail: "not in the expected results" }
      : { model, file, ok: actual === expected, detail: firstDifference(actual, expected) });
  }
  return outcomes;
}

/** A model on a real server: missing, saved, opened, edited, changed by someone else, and merged. */
async function checkServer(store: string): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const graph = HttpLocation.graph(store, `urn:uuid:${crypto.randomUUID()}`);
  const step = async (file: string, action: () => Promise<boolean>): Promise<void> => {
    let ok = false;
    let detail = "";
    try {
      ok = await action();
    } catch (e) {
      detail = String((e as Error)?.stack ?? e);
    }
    outcomes.push({ model: graph.name, file, ok, detail });
  };
  const failsWith = (promise: Promise<unknown>, expected: (e: unknown) => boolean): Promise<boolean> =>
    promise.then(() => false, (e) => {
      if (expected(e)) return true;
      throw e;
    });
  const labels = async () => (await PassDocument.open(graph)).processModels[0].labels;

  await step("missing model", () => failsWith(PassDocument.open(graph), (e) => (e as { code?: string }).code === "ENOENT"));
  await step("save as", async () => {
    const data = new Uint8Array(await (await fetch("/suite/models/basic/order-process.ttl")).arrayBuffer());
    const model = await PassDocument.parse(data, { name: "order-process.ttl" });
    await model.saveAs(graph);
    return (await PassDocument.open(graph)).elements().length === model.elements().length;
  });
  await step("edit and save twice", async () => {
    const doc = await PassDocument.open(graph);
    for (const label of ["läbel €😀", "Order"]) {
      doc.processModels[0].setLabel(label, "nl");
      await doc.save();
      if ((await labels()).get("nl") !== label) return false;
    }
    return !doc.hasUnsavedChanges;
  });
  await step("concurrent change and merge", async () => {
    const mine = await PassDocument.open(graph);
    const other = await PassDocument.open(graph);
    other.processModels[0].setLabel("Other", "fr");
    await other.save();
    mine.processModels[0].setLabel("Mine", "es");
    if (!await failsWith(mine.save(), (e) => e instanceof ConcurrentChangeError)) return false;
    if ((await labels()).has("es")) return false;
    const merge = await mine.mergeWithStored();
    await merge.merged.save();
    const end = await labels();
    return merge.clean && end.get("fr") === "Other" && end.get("es") === "Mine";
  });
  return outcomes;
}

async function main(): Promise<void> {
  const started = performance.now();
  const models: Model[] = await (await fetch("/suite-index.json")).json();
  const all: Outcome[] = [];
  for (const model of models) {
    try {
      for (const o of await check(model)) {
        all.push(o);
        row(o);
      }
    } catch (e) {
      const o = { model: model.path, file: "(run)", ok: false, detail: String((e as Error)?.stack ?? e) };
      all.push(o);
      row(o);
    }
  }
  const merges: MergeCase[] = await (await fetch("/suite-merges.json")).json();
  for (const merge of merges) {
    try {
      for (const o of await checkMerge(merge)) {
        all.push(o);
        row(o);
      }
    } catch (e) {
      const o = { model: `merges/${merge.name}`, file: "(run)", ok: false, detail: String((e as Error)?.stack ?? e) };
      all.push(o);
      row(o);
    }
  }
  const server = new URLSearchParams(location.search).get("server");
  if (server) {
    for (const o of await checkServer(server)) {
      all.push(o);
      row(o);
    }
  }
  const failed = all.filter((o) => !o.ok);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  summary.textContent = `${all.length - failed.length} of ${all.length} checks passed on ${models.length} models and ${merges.length} merges`
    + (server ? ` and on ${server}` : "")
    + ` in ${seconds} s (${navigator.userAgent})`;
  summary.className = failed.length ? "fail" : "ok";
  (window as unknown as { browserTestResult: unknown }).browserTestResult = {
    models: models.length, merges: merges.length, checks: all.length, server, failed, seconds, userAgent: navigator.userAgent,
  };
}

main().catch((e) => {
  summary.textContent = `Crashed: ${(e as Error)?.stack ?? e}`;
  summary.className = "fail";
  (window as unknown as { browserTestResult: unknown }).browserTestResult = { crashed: String((e as Error)?.stack ?? e) };
});
