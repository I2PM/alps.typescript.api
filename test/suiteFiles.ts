// The conformance suite's files (FORMAT.md in alps.conformance) for a loaded document. Free of Node APIs, so the
// browser test (browser-test/) produces them with the same code as the Node tests.

import { PassDocument, PassElement, PassMerge, RdfFormat, sisi, type MergeResult, type ProcessModel } from "../src/index.js";

/** The suite's files for a loaded document, by relative path (FORMAT.md in alps.conformance). */
export async function documentFiles(doc: PassDocument): Promise<Map<string, string>> {
  const files = new Map([
    ["load-issues.txt", text(doc.loadIssues.map((i) => `${i.kind} ${i.line} ${i.occurrences} | ${oneLine(i.message)}`))],
    ["reading.txt", text(reading(doc))],
    ["snapshot.txt", text(doc.processModels.flatMap(snapshot))],
    ["validation.txt", text(doc.validate().issues.map((i) => `${i.severity} ${i.rule} ${i.elementIri} | ${oneLine(i.message)}`))],
  ]);
  const models = doc.processModels;      // in the library's order (by IRI), which the suite checks
  for (const m of models) {
    const folder = models.length === 1 ? "sisi" : "sisi-" + local(m.id || m.iri).replace(/[^A-Za-z0-9_-]/g, "_");
    const result = sisi.runSisi(m);
    files.set(`${folder}/subjects.csv`, sisi.subjectsCsv(result));
    files.set(`${folder}/end-states.csv`, sisi.endStatesCsv(result));
    files.set(`${folder}/findings.csv`, sisi.findingsCsv(result));
    files.set(`${folder}/model-check.json`, sisi.modelCheck(m).toJson());
    // validation.txt above validated the unchanged document already: the model check reuses that result
    files.set(`${folder}/model-check-validated.json`,
      sisi.modelCheck(m, sisi.ModelCheckOptions.defaults().withValidation()).toJson());
  }
  // the canonical form, or "refused" without canonical.ttl for blank nodes that are not trees
  let hash: string;
  try {
    hash = doc.contentHash();
  } catch {
    hash = "refused";
  }
  if (hash !== "refused") files.set("canonical.ttl", await doc.serialize(RdfFormat.CANONICAL_TURTLE));
  files.set("content-hash.txt", hash + "\n");
  return files;
}

/**
 * The suite's files for a merge case (FORMAT.md, merges): `merged.ttl` and `conflicts.txt`, or only `conflicts.txt`
 * with `refused`. `undefined` stands for an empty file, an empty document.
 */
export async function mergeFiles(base: PassDocument | undefined, ours: PassDocument | undefined,
                                 theirs: PassDocument | undefined): Promise<Map<string, string>> {
  // an empty file is an empty document, without any statement: empty N-Triples
  const empty = () => PassDocument._parseNTriples("", "http://example.org/empty");
  let result: MergeResult;
  try {
    result = PassMerge.threeWay(base ?? empty(), ours ?? empty(), theirs ?? empty());
  } catch (e) {
    if (String((e as Error)?.message).startsWith("Cannot write canonical Turtle")) return new Map([["conflicts.txt", "refused\n"]]);
    throw e;
  }
  return new Map([
    ["merged.ttl", await result.merged.serialize(RdfFormat.CANONICAL_TURTLE)],
    ["conflicts.txt", text(result.conflicts.map((c) => c.text))],
  ]);
}

/** What an unreadable file gives. */
export const UNREADABLE = new Map([["reading.txt", "unreadable\n"]]);

function local(name: string): string {
  return name.slice(Math.max(name.lastIndexOf("#"), name.lastIndexOf("/")) + 1);
}

export function reading(doc: PassDocument): string[] {
  const out: string[] = [];
  for (const m of doc.processModels) {
    out.push(`model ${m.iri}${label(m)}`);
    for (const l of m.layers) {
      out.push(`  layer ${l.iri} kind=${l.kind} priority=${num(l.priority)} extends=${iris(l.extendedLayers)}`);
    }
    for (const s of m.subjects) {
      out.push(`  subject ${s.iri}${label(s)} kind=${s.kind} start=${s.isStartSubject} extends=${iri(s.extendedSubject)}`
        + ` max=${num(s.maximumInstances)}`);
      for (const b of s.behaviors) {
        out.push(`    behavior ${b.iri} kind=${b.kind} initial=${iri(b.initialState)} ends=${iris(b.endStates)}`);
        for (const st of b.states) {
          out.push(`      state ${st.iri}${label(st)} kind=${st.kind} initial=${st.isInitialState} end=${st.isEndState}`
            + ` out=${iris(st.outgoingTransitions)}`);
        }
        for (const t of b.transitions) {
          out.push(`      transition ${t.iri} kind=${t.kind} alps=${t.alpsType} source=${iri(t.source)} target=${iri(t.target)}`
            + ` condition=${t.condition?.kind ?? "-"} message=${iri(t.messageType)} partner=${iri(t.partner)}`
            + ` timeout=${t.timeout ?? "-"}`);
        }
      }
    }
    for (const ms of m.messageSpecifications) out.push(`  message ${ms.iri}${label(ms)}`);
    for (const x of m.messageExchanges) {
      out.push(`  exchange ${x.iri} sender=${iri(x.sender)} receiver=${iri(x.receiver)} message=${iri(x.messageType)}`);
    }
  }
  return out;
}

export function snapshot(model: ProcessModel): string[] {
  const snap = model.snapshot();
  const out = [`snapshot ${model.iri} size=${snap.size} start=${iris(snap.startSubjects)}`];
  for (const s of snap.subjects) {
    out.push(`  subject ${s.iri} kind=${s.kind} base=${iri(s.baseBehavior)} behaviors=${iris(s.behaviors)}`
      + ` in=${iris(s.incomingMessageExchanges)} out=${iris(s.outgoingMessageExchanges)} refs=${iri(s.referencedSubject)}`);
    for (const b of s.behaviors) {
      out.push(`    behavior ${b.iri} initial=${iri(b.initialState)} ends=${iris(b.endStates)}`
        + ` states=${b.states.length} transitions=${b.transitions.length}`);
      for (const st of b.states) {
        out.push(`      state ${st.iri} containing=${iri(st.containingState)} inner=${iris(st.innerStates)}`
          + ` initialInner=${iri(st.initialInnerState)} out=${iris(st.outgoingTransitions)} in=${iris(st.incomingTransitions)}`);
      }
      for (const t of b.transitions) {
        out.push(`      transition ${t.iri} source=${iri(t.source)} target=${iri(t.target)} message=${iri(t.messageType)}`
          + ` partner=${iri(t.partner)} exchange=${iri(t.messageExchange)} duration=${t.timeoutDuration?.toString() ?? "-"}`);
        if (t.isSend) out.push(`        receives=${iris(snap.matchingReceives(t))}`);
        if (t.isReceive) out.push(`        sends=${iris(snap.matchingSends(t))}`);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- helpers

function text(lines: string[]): string {
  return lines.length ? lines.join("\n") + "\n" : "";
}

function oneLine(s: string): string {
  return s.replaceAll("\r", " ").replaceAll("\n", " ");
}

function label(e: PassElement): string {
  const l = e.label;
  return l === undefined ? "" : ` "${oneLine(l)}"`;
}

function iri(e: { iri: string } | undefined): string {
  return e?.iri ?? "-";
}

function iris(list: readonly { iri: string }[]): string {
  return "[" + list.map((e) => e.iri).join(",") + "]";      // in the library's order, which the suite checks
}

function num(n: number | undefined): string {
  return n === undefined ? "-" : String(n);
}
