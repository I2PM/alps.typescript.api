// Writes the conformance suite's files (FORMAT.md in alps.conformance) with this library, and runs its editing
// scenarios. Used by conformance.test.ts.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BehaviorKind,
  LayerKind,
  PassDocument,
  PassElement,
  StateKind,
  SubjectKind,
  TransitionKind,
  UnreadableDocumentError,
  sisi,
  type InteractionContainer,
  type MessageExchange,
  type MessageSpecification,
  type ModelLayer,
  type ProcessModel,
  type State,
  type Subject,
  type SubjectBehavior,
  type Transition,
} from "../src/index.js";
import { loadDocument } from "../src/node.js";

const PREFIXES: Record<string, string> = {
  "pass:": "http://www.i2pm.net/standard-pass-ont#",
  "alps:": "http://www.imi.kit.edu/abstract-pass-ont#",
  "xsd:": "http://www.w3.org/2001/XMLSchema#",
  "rdf:": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "rdfs:": "http://www.w3.org/2000/01/rdf-schema#",
  "owl:": "http://www.w3.org/2002/07/owl#",
};

/** The suite's files for one model file, by relative path (the parts this library implements so far). */
export async function modelFiles(path: string): Promise<Map<string, string>> {
  let doc: PassDocument;
  try {
    doc = await loadDocument(path);
  } catch (e) {
    if (e instanceof UnreadableDocumentError) return new Map([["reading.txt", "unreadable\n"]]);
    throw e;
  }
  const files = new Map([
    ["load-issues.txt", text(doc.loadIssues.map((i) => `${i.kind} ${i.line} ${i.occurrences} | ${oneLine(i.message)}`))],
    ["reading.txt", text(reading(doc))],
    ["snapshot.txt", text(doc.processModels.flatMap(snapshot))],
    ["validation.txt", text(doc.validate().issues.map((i) => `${i.severity} ${i.rule} ${i.elementIri} | ${oneLine(i.message)}`))],
  ]);
  const models = [...doc.processModels].sort((a, b) => (a.iri < b.iri ? -1 : a.iri > b.iri ? 1 : 0));
  for (const m of models) {
    const folder = models.length === 1 ? "sisi" : "sisi-" + local(m.id || m.iri).replace(/[^A-Za-z0-9_-]/g, "_");
    const result = sisi.runSisi(m);
    files.set(`${folder}/subjects.csv`, sisi.subjectsCsv(result));
    files.set(`${folder}/end-states.csv`, sisi.endStatesCsv(result));
    files.set(`${folder}/findings.csv`, sisi.findingsCsv(result));
  }
  return files;
}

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

// ---------------------------------------------------------------- editing scenarios

interface Step { op: string; [key: string]: unknown }

export async function runScenario(suite: string, scenarioFile: string): Promise<PassDocument> {
  const steps: Step[] = JSON.parse(readFileSync(scenarioFile, "utf8")).steps;
  let doc: PassDocument | undefined;
  for (const step of steps) {
    const s = (key: string) => step[key] as string;
    if (step.op === "create_document") { doc = PassDocument.create(s("base")); continue; }
    if (step.op === "load") { doc = await loadDocument(join(suite, s("file"))); continue; }
    const d = doc!;
    const el = <E extends PassElement>(key: string): E => {
      const found = d.elementById(s(key));
      if (!found) throw new Error(`${step.op}: no element with ID ${s(key)}`);
      return found as E;
    };
    switch (step.op) {
      case "create_process_model": d.createProcessModel(s("id")); break;
      case "create_layer": el<ProcessModel>("in").createLayer(s("id"), (step.kind as LayerKind) ?? LayerKind.STANDARD); break;
      case "create_subject": el<InteractionContainer>("in").createSubject(s("id"), (step.kind as SubjectKind) ?? SubjectKind.FULLY_SPECIFIED); break;
      case "create_message_specification": el<InteractionContainer>("in").createMessageSpecification(s("id")); break;
      case "create_message_exchange":
        el<InteractionContainer>("in").createMessageExchange(s("id"), el<Subject>("sender"), el<Subject>("receiver"), el<MessageSpecification>("message"));
        break;
      case "create_base_behavior": el<Subject>("subject").createBaseBehavior(s("id")); break;
      case "create_behavior": el<Subject>("subject").createBehavior(s("id"), step.kind as BehaviorKind); break;
      case "create_state": el<SubjectBehavior>("behavior").createState(s("id"), step.kind as StateKind); break;
      case "create_transition":
        el<SubjectBehavior>("behavior").createTransition(s("id"), el<State>("source"), el<State>("target"), step.kind as TransitionKind | undefined);
        break;
      case "set_priority": el<ModelLayer>("element").priority = step.value as number; break;
      case "set_start_subject": el<Subject>("element").isStartSubject = step.value as boolean; break;
      case "set_maximum_instances": el<Subject>("element").maximumInstances = step.value as number; break;
      case "set_extended_subject": el<Subject>("element").extendedSubject = el<Subject>("target"); break;
      case "set_referenced_subject": el<Subject>("element").referencedSubject = el<Subject>("target"); break;
      case "set_initial_state": el<State>("element").isInitialState = step.value as boolean; break;
      case "set_end_state": el<State>("element").isEndState = step.value as boolean; break;
      case "set_source": el<Transition>("element").source = el<State>("target"); break;
      case "set_target": el<Transition>("element").target = el<State>("target"); break;
      case "set_message": el<Transition>("transition").setMessage(el<Subject>("partner"), el<MessageSpecification>("message")); break;
      case "set_timeout": el<Transition>("transition").setTimeout(s("duration")); break;
      case "set_sender": el<MessageExchange>("element").sender = el<Subject>("target"); break;
      case "set_receiver": el<MessageExchange>("element").receiver = el<Subject>("target"); break;
      case "set_message_type": el<MessageExchange>("element").messageType = el<MessageSpecification>("target"); break;
      case "set_id": el("element").id = s("value"); break;
      case "set_label": el("element").setLabel(s("text"), (step.language as string) ?? ""); break;
      case "set_comment": el("element").comment = s("text"); break;
      case "set_value":
        el("element").setValue(expand(s("property")), s("value"), step.datatype ? expand(s("datatype")) : undefined);
        break;
      case "add_related": el("element").addRelated(expand(s("property")), el("target")); break;
      case "remove_related": el("element").removeRelated(expand(s("property")), el("target")); break;
      case "add_type": el("element").addType(expand(s("type"))); break;
      case "remove_type": el("element").removeType(expand(s("type"))); break;
      case "delete": el("element").delete(); break;
      default: throw new Error(`unknown operation ${step.op}`);
    }
  }
  return doc!;
}

function expand(text: string): string {
  for (const [prefix, ns] of Object.entries(PREFIXES)) if (text.startsWith(prefix)) return ns + text.slice(prefix.length);
  return text;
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
  return "[" + list.map((e) => e.iri).sort().join(",") + "]";
}

function num(n: number | undefined): string {
  return n === undefined ? "-" : String(n);
}
