// Writes the conformance suite's files (FORMAT.md in alps.conformance) with this library, and runs its editing
// scenarios. Used by conformance.test.ts.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  BehaviorKind,
  LayerKind,
  ModelLayer,
  PassDocument,
  PassElement,
  StateKind,
  SubjectBehavior,
  SubjectKind,
  Transition,
  TransitionKind,
  UnreadableDocumentError,
  type InteractionContainer,
  type MessageExchange,
  type MessageSpecification,
  type ProcessModel,
  type State,
  type Subject,
} from "../src/index.js";
import { loadDocument } from "../src/node.js";
import { documentFiles, mergeFiles, reading, UNREADABLE } from "./suiteFiles.js";

export { reading };

const PREFIXES: Record<string, string> = {
  "pass:": "http://www.i2pm.net/standard-pass-ont#",
  "alps:": "http://www.imi.kit.edu/abstract-pass-ont#",
  "xsd:": "http://www.w3.org/2001/XMLSchema#",
  "rdf:": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  "rdfs:": "http://www.w3.org/2000/01/rdf-schema#",
  "owl:": "http://www.w3.org/2002/07/owl#",
};

/** The suite's files for one model file, by relative path. */
export async function modelFiles(path: string): Promise<Map<string, string>> {
  try {
    return await documentFiles(await loadDocument(path));
  } catch (e) {
    if (e instanceof UnreadableDocumentError) return new Map(UNREADABLE);
    throw e;
  }
}

/** The suite's files for a merge case folder: base.*, ours.* and theirs.*; an empty file is an empty document. */
export async function mergeCaseFiles(folder: string): Promise<Map<string, string>> {
  const input = async (name: string): Promise<PassDocument | undefined> => {
    const file = readdirSync(folder).find((f) => f.startsWith(name + "."));
    if (!file) throw new Error(`no ${name}.* in ${folder}`);
    return statSync(join(folder, file)).size === 0 ? undefined : loadDocument(join(folder, file));
  };
  return mergeFiles(await input("base"), await input("ours"), await input("theirs"));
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
      case "set_priority": {
        // a layer, a behavior or a transition
        const element = el("element");
        if (element instanceof ModelLayer || element instanceof SubjectBehavior || element instanceof Transition) {
          element.priority = step.value as number;
        } else throw new Error(`set_priority: ${element} has no priority`);
        break;
      }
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

