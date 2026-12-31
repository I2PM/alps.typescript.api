/**
 * Validation of a document (port of alps.java.api's Validator, via alps.python.api; see validation.Check). Works on the
 * graph with inferences, so links count in whichever direction they are stated. Never changes the document.
 *
 * The STRUCTURE checks evaluate the bundled SHACL shapes. They use only a small part of SHACL (target classes, simple
 * paths, sh:minCount, sh:maxCount, sh:class, and qualified value shapes holding a sh:class), which is evaluated here
 * directly, following the SHACL specification, so validation needs no SHACL engine and stays synchronous.
 */

import { DataFactory, Parser, type Quad, type Store, type Term } from "n3";
import type { PassDocument } from "./document.js";
import {
  BehaviorKind,
  ConditionKind,
  MessageExchange,
  MessageSpecification,
  ModelLayer,
  PassElement,
  ProcessModel,
  State,
  StateKind,
  Subject,
  SubjectBehavior,
  SubjectKind,
  Transition,
  TransitionCondition,
  TransitionKind,
} from "./elements.js";
import { SCHEMA } from "./generated/schema.js";
import { SHAPES_TURTLE } from "./generated/shapes.js";
import { Alps, StandardPass } from "./generated/vocab.js";
import { jenaLocalName, jenaNamespace } from "./jenaIri.js";
import { Check, Severity, ValidationIssue, ValidationOptions, ValidationReport, severityAtLeast } from "./validation.js";

const { namedNode, quad } = DataFactory;
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const SH = "http://www.w3.org/ns/shacl#";
const PASS_NAMESPACES: readonly string[] = [StandardPass.NS, Alps.NS];

/** The broad kinds of element a link's range is judged by (within one, any type is accepted). */
const KINDS = ["PASSProcessModel", "ModelLayer", "Subject", "SubjectBehavior", "State", "Transition",
  "TransitionCondition", "MessageSpecification", "MessageExchange", "PayloadDescription", "FunctionSpecification",
  "DataMappingFunction", "DataTypeDefinition", "InputPoolConstraint", "CommunicationChannel", "CommunicationRestriction",
  "SubjectExecutionMapping", "PassiveObjectLifecycle", "POLState", "POLTransition", "POLStateConstraint",
  "AdditionalAttribute", "Simple2DVisualizationPathPoint"];
/** Kinds whose elements a model cannot do without; dangling links to them are warnings. */
const CORE_KINDS = new Set(["State", "Transition", "Subject", "SubjectBehavior", "MessageSpecification",
  "MessageExchange", "TransitionCondition"].map((k) => StandardPass.NS + k));
const SEND_STATE_TRANSITIONS = new Set([TransitionKind.SEND, TransitionKind.SENDING_FAILED, TransitionKind.TIME, TransitionKind.USER_CANCEL]);
const RECEIVE_STATE_TRANSITIONS = new Set([TransitionKind.RECEIVE, TransitionKind.TIME, TransitionKind.USER_CANCEL]);

const DEFINED_CLASSES = new Set(SCHEMA.classes);
const OBJECT_PROPERTIES = new Set(SCHEMA.objectProperties);
const DESCRIBED = new Set(SCHEMA.described);
const RANGES = new Map<string, string[]>();
for (const [p, r] of SCHEMA.range) RANGES.set(p, [...(RANGES.get(p) ?? []), r].sort());
const DISJOINT = [...SCHEMA.disjointWith].sort(([a1, b1], [a2, b2]) => cmp(a1 + " " + b1, a2 + " " + b2));

/** What describe() calls an element, most specific view first. */
const VIEW_NAMES: [abstract new (...args: never[]) => PassElement, string][] = [[ProcessModel, "ProcessModel"],
  [ModelLayer, "ModelLayer"], [Subject, "Subject"], [SubjectBehavior, "SubjectBehavior"], [State, "State"],
  [Transition, "Transition"], [TransitionCondition, "TransitionCondition"], [MessageExchange, "MessageExchange"],
  [MessageSpecification, "MessageSpecification"]];

export function localName(iri: string): string {
  const cut = Math.max(iri.lastIndexOf("#"), iri.lastIndexOf("/"));
  return cut >= 0 && cut < iri.length - 1 ? iri.slice(cut + 1) : iri;
}

function inPassNamespace(term: Term): boolean {
  return term.termType === "NamedNode" && PASS_NAMESPACES.includes(jenaNamespace(term.value));
}

// ---------------------------------------------------------------- the SHACL shapes

interface Shape {
  rule: string;
  targetClass: string;
  path: string;
  minCount?: number;
  maxCount?: number;
  class?: string;
  qualifiedClass?: string;
  qualifiedMin?: number;
  qualifiedMax?: number;
  severity: Severity;
  message: string;
}

let shapes: Shape[] | undefined;

function loadShapes(): Shape[] {
  const quads = new Parser({ format: "text/turtle" }).parse(SHAPES_TURTLE);
  const value = (s: Term, p: string): Term | undefined => quads.find((q) => q.subject.equals(s) && q.predicate.value === SH + p)?.object;
  const number = (s: Term, p: string) => { const v = value(s, p); return v ? Number(v.value) : undefined; };
  const result: Shape[] = [];
  for (const q of quads) {
    if (q.predicate.value !== RDF_TYPE || q.object.value !== SH + "PropertyShape") continue;
    const s = q.subject;
    const qualified = value(s, "qualifiedValueShape");
    const severity = value(s, "severity")?.value ?? SH + "Violation";
    result.push({
      rule: s.termType === "NamedNode" ? localName(s.value) : "shape",
      targetClass: value(s, "targetClass")!.value,
      path: value(s, "path")!.value,
      minCount: number(s, "minCount"),
      maxCount: number(s, "maxCount"),
      class: value(s, "class")?.value,
      qualifiedClass: qualified ? value(qualified, "class")?.value : undefined,
      qualifiedMin: number(s, "qualifiedMinCount"),
      qualifiedMax: number(s, "qualifiedMaxCount"),
      severity: severity.endsWith("#Info") ? Severity.INFO : severity.endsWith("#Warning") ? Severity.WARNING : Severity.ERROR,
      message: value(s, "message")?.value ?? "",
    });
  }
  return result;
}

// ---------------------------------------------------------------- the validator

interface Communication { subject: Subject; partner: Subject; message: MessageSpecification }

export function validate(doc: PassDocument, options: ValidationOptions): ValidationReport {
  const v = new Validator(doc, options);
  if (options.enabled) {
    if (options.checks.has(Check.STRUCTURE)) {
      v.structure();
      v.unknownClasses();
      v.ignoredNumbers();
    }
    if (options.checks.has(Check.CONTRADICTIONS)) v.contradictions();
    if (options.checks.has(Check.LINK_TYPES)) v.linkTypes();
    if (options.checks.has(Check.BEHAVIOR)) v.behavior();
    if (options.checks.has(Check.INTERACTION)) v.interaction();
  }
  const unique = [...new Map(v.issues.map((i) => [i.key, i])).values()];
  const order = { [Severity.ERROR]: 0, [Severity.WARNING]: 1, [Severity.INFO]: 2 };
  unique.sort((a, b) => order[a.severity] - order[b.severity] || cmp(a.rule, b.rule) || cmp(a.elementIri, b.elementIri)
    || cmp(a.message, b.message));
  return new ValidationReport(unique);
}

class Validator {
  readonly issues: ValidationIssue[] = [];
  private readonly graph: Store;
  private readonly raw: Store;

  constructor(private readonly doc: PassDocument, private readonly options: ValidationOptions) {
    this.graph = doc.graph;
    this.raw = doc.rawGraph;
  }

  report(check: Check, rule: string, severity: Severity, element: PassElement | string, message: string): void {
    let iri: string;
    if (element instanceof PassElement) {
      iri = element.iri;
      message = `${describe(element)}: ${message}`;
    } else {
      iri = element;
    }
    if (!this.options.checks.has(check) || this.options.disabledRules.has(rule)
      || !severityAtLeast(severity, this.options.minimumSeverity)) return;
    this.issues.push(new ValidationIssue(severity, rule, check, iri, message));
  }

  describeIri(iri: string): string {
    const element = this.doc.element(iri);
    return element ? describe(element) : `<${iri}>`;
  }

  hasType(node: Term, type: string): boolean {
    return node.termType !== "Literal" && this.graph.has(quad(node as never, namedNode(RDF_TYPE), namedNode(type)));
  }

  // ---------------------------------------------------------------- STRUCTURE

  structure(): void {
    for (const shape of shapes ??= loadShapes()) {
      const focusNodes = new Map<string, Term>();
      for (const f of this.graph.getSubjects(namedNode(RDF_TYPE), namedNode(shape.targetClass), null)) focusNodes.set(f.termType + f.value, f);
      for (const focus of focusNodes.values()) {
        // only elements of this document, not individuals of the ontologies
        if (focus.termType !== "NamedNode") continue;
        if (!this.raw.countQuads(focus, null, null, null) && !this.raw.countQuads(null, focus, null, null)
          && !this.raw.countQuads(null, null, focus, null)) continue;
        const values = unique(this.graph.getObjects(focus, namedNode(shape.path), null));
        const result = (value?: Term) => {
          let message = `${this.describeIri(focus.value)}: ${shape.message}`;
          if (value) message += ` (found ${value.termType === "NamedNode" ? this.describeIri(value.value) : value.value})`;
          this.report(Check.STRUCTURE, shape.rule, shape.severity, focus.value, message);
        };
        if (shape.minCount !== undefined && values.length < shape.minCount) result();
        if (shape.maxCount !== undefined && values.length > shape.maxCount) result();
        if (shape.class) for (const value of values) if (!this.hasType(value, shape.class)) result(value);
        if (shape.qualifiedClass) {
          const conforming = values.filter((value) => this.hasType(value, shape.qualifiedClass!)).length;
          if (shape.qualifiedMin !== undefined && conforming < shape.qualifiedMin) result();
          if (shape.qualifiedMax !== undefined && conforming > shape.qualifiedMax) result();
        }
      }
    }
  }

  /** Types in the Standard PASS or ALPS namespace that the ontologies do not define (a typo, another version). */
  unknownClasses(): void {
    for (const q of this.raw.getQuads(null, namedNode(RDF_TYPE), null, null)) {
      if (q.subject.termType !== "NamedNode" || !inPassNamespace(q.object) || DEFINED_CLASSES.has(q.object.value)) continue;
      this.report(Check.STRUCTURE, "unknown-class", Severity.WARNING, q.subject.value, `${this.describeIri(q.subject.value)}:`
        + ` is typed ${jenaLocalName(q.object.value)}, which Standard PASS 1.1.0 and ALPS 0.9.1 do not define (in the`
        + ` namespace <${jenaNamespace(q.object.value)}>)`);
    }
  }

  /**
   * Values that should be a number but are read as none, so that nobody loses a priority without noticing. The Visio
   * stencils write `*` for "unlimited", which is fine as a maximum or an upper bound.
   */
  ignoredNumbers(): void {
    for (const e of this.doc.elements()) {
      if (e instanceof ModelLayer || e instanceof SubjectBehavior || e instanceof Transition) {
        this.checkNumber(e, StandardPass.hasPriorityNumber, false);
      } else if (e instanceof Subject) {
        this.checkNumber(e, StandardPass.hasMaximumSubjectInstanceRestriction, true);
      } else if (e instanceof TransitionCondition) {
        this.checkNumber(e, StandardPass.hasMultiSendLowerBound, false);
        this.checkNumber(e, StandardPass.hasMultiSendUpperBound, true);
        this.checkNumber(e, StandardPass.hasMultiReceiveLowerBound, false);
        this.checkNumber(e, StandardPass.hasMultiReceiveUpperBound, true);
      }
    }
  }

  private checkNumber(e: PassElement, property: string, unlimitedAllowed: boolean): void {
    if (e._integer(property) !== undefined || (unlimitedAllowed && e._isUnlimited(property))) return;
    const text = e._string(property);
    let value = `"${text}"`;
    if (text === undefined) { // no literal: a link, or nothing at all
      const links = this.graph.getObjects(e.node, namedNode(property), null);
      if (links.length === 0) return;
      const iri = links.filter((o) => o.termType === "NamedNode").map((o) => o.value).sort()[0]; // by UTF-16 code units
      value = iri === undefined ? "a blank node" : `<${iri}>`;
    }
    this.report(Check.STRUCTURE, "ignored-number", Severity.WARNING, e, `${jenaLocalName(property)} is ignored: ${value} is`
      + " not a whole number in the digits 0-9 that fits into 32 bits");
  }

  // ---------------------------------------------------------------- CONTRADICTIONS

  contradictions(): void {
    for (const e of this.doc.elements()) {
      for (const [a, b] of DISJOINT) {
        if (this.hasType(e.node, a) && this.hasType(e.node, b)) {
          this.report(Check.CONTRADICTIONS, "disjoint-types", Severity.ERROR, e,
            `is both ${jenaLocalName(a)} and ${jenaLocalName(b)}, which the ontology declares disjoint`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- LINK_TYPES

  linkTypes(): void {
    for (const q of this.raw.getQuads(null, null, null, null)) {
      const target = q.object;
      const p = q.predicate.value;
      if (target.termType !== "NamedNode" || p === RDF_TYPE || !PASS_NAMESPACES.includes(jenaNamespace(p))) continue;
      if (!OBJECT_PROPERTIES.has(p)) continue;
      const subject = q.subject.termType === "NamedNode" ? this.doc.element(q.subject.value) : undefined;
      if (!subject) continue;
      const ranges = RANGES.get(p) ?? [];
      if (!this.raw.countQuads(target, null, null, null)) {
        // ontology individuals (such as send types) are described in the ontology, not the model
        if (DESCRIBED.has(target.value)) continue;
        // a dangling link to a core element is a broken model; to anything else (Visio's function definitions, for
        // example) it is usually a reference that was never filled in
        const core = ranges.some((r) => CORE_KINDS.has(this.kindOf(r)));
        this.report(Check.LINK_TYPES, "link-target-missing", core ? Severity.WARNING : Severity.INFO, subject,
          `${jenaLocalName(p)} points to <${target.value}>, which is not described in this document`);
        continue;
      }
      const types = this.graph.getObjects(target, namedNode(RDF_TYPE), null);
      const hasPassType = types.some(inPassNamespace);
      if (hasPassType && !types.some((t) => inPassNamespace(t) && DEFINED_CLASSES.has(t.value))) continue; // see unknown-class
      if (!hasPassType) {
        this.report(Check.LINK_TYPES, "link-target-unknown-type", Severity.INFO, subject,
          `${jenaLocalName(p)} points to <${target.value}>, which has no Standard PASS or ALPS type`);
        continue;
      }
      for (const r of ranges) {
        const expected = this.kindOf(r);
        if (!this.hasType(target, expected)) {
          this.report(Check.LINK_TYPES, "link-target-kind", Severity.WARNING, subject,
            `${jenaLocalName(p)} should point to a ${jenaLocalName(expected)}, but points to ${this.describeIri(target.value)}`);
        }
      }
    }
  }

  /** The broad kind a range belongs to (see KINDS), or the range itself. */
  kindOf(range: string): string {
    for (const name of KINDS) {
      for (const ns of PASS_NAMESPACES) {
        const kind = ns + name;
        if (DEFINED_CLASSES.has(kind) && this.doc.hierarchy.isSubClassOf(range, kind)) return kind;
      }
    }
    return range;
  }

  // ---------------------------------------------------------------- BEHAVIOR

  behavior(): void {
    for (const s of this.doc.elements(State)) {
      if (!s.behavior) this.report(Check.BEHAVIOR, "state-without-behavior", Severity.ERROR, s, "belongs to no subject behavior");
    }
    for (const t of this.doc.elements(Transition)) {
      if (!t.behavior) {
        this.report(Check.BEHAVIOR, "transition-without-behavior", Severity.ERROR, t, "belongs to no subject behavior");
      }
      const start = t.source?.behavior;
      const end = t.target?.behavior;
      if (start && end && !start.equals(end)) {
        this.report(Check.BEHAVIOR, "transition-crosses-behaviors", Severity.ERROR, t, "connects states of two different behaviors");
      }
    }
    for (const b of this.doc.elements(SubjectBehavior)) this.checkStates(b);
    for (const s of this.doc.elements(Subject)) {
      const behaviors = s.behaviors;
      if (s.kind === SubjectKind.FULLY_SPECIFIED && !behaviors.length) {
        this.report(Check.BEHAVIOR, "subject-without-behavior", Severity.WARNING, s, "is fully specified but has no behavior");
      }
      const base = behaviors.filter((b) => b.kind === BehaviorKind.BASE).length;
      if (base > 1) {
        this.report(Check.BEHAVIOR, "subject-base-behaviors", Severity.ERROR, s, `has ${base} base behaviors; a subject has at most one`);
      }
    }
  }

  checkStates(b: SubjectBehavior): void {
    const states = b.states.filter((s) => !s.containers.some((c) => c instanceof State));
    if (states.length && !b.endStates.length && b.kind !== BehaviorKind.GUARD) {
      this.report(Check.BEHAVIOR, "behavior-without-end-state", Severity.INFO, b, "has no end state");
    }
    const initial = b.initialState;
    if (!initial && states.length) {
      this.report(Check.BEHAVIOR, "behavior-without-initial-state", Severity.ERROR, b, "has states but no initial state");
    }
    if (initial) {
      const reached = reachable(initial);
      for (const s of states) {
        if (!reached.has(s.iri)) {
          this.report(Check.BEHAVIOR, "state-unreachable", Severity.WARNING, s, "cannot be reached from the initial state of its behavior");
        }
      }
    }
    for (const s of states) {
      const out = s.outgoingTransitions;
      const kind = s.kind;
      if (!out.length && !s.isEndState && kind !== StateKind.RETURN_TO_ORIGIN) {
        this.report(Check.BEHAVIOR, "state-dead-end", Severity.WARNING, s, "has no outgoing transition and is not an end state");
      }
      for (const t of out) {
        const k = t.kind;
        if (kind === StateKind.SEND && !SEND_STATE_TRANSITIONS.has(k)) {
          this.report(Check.BEHAVIOR, "send-state-transition", Severity.WARNING, t, `leaves a send state but is a ${k} transition`);
        }
        if (kind === StateKind.RECEIVE && !RECEIVE_STATE_TRANSITIONS.has(k)) {
          this.report(Check.BEHAVIOR, "receive-state-transition", Severity.WARNING, t, `leaves a receive state but is a ${k} transition`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- INTERACTION

  interaction(): void {
    for (const m of this.doc.elements(ProcessModel)) {
      // info only: the PASS tools do not export start subjects so far
      if (!m.startSubjects.length && m.elements(Subject).length) {
        this.report(Check.INTERACTION, "model-without-start-subject", Severity.INFO, m, "has no start subject");
      }
    }
    const transitions = this.doc.elements(Transition);
    const sends = transitions.filter((t) => t.kind === TransitionKind.SEND);
    const receives = transitions.filter((t) => t.kind === TransitionKind.RECEIVE);
    const sent = sends.flatMap(communications);
    const received = receives.flatMap(communications);

    for (const t of sends) {
      const c = communication(t);
      if (c && c.partner.behaviors.length && !matched(t, received)) {
        this.report(Check.INTERACTION, "send-without-receive", Severity.WARNING, t, `sends ${describe(c.message)} to`
          + ` ${describe(c.partner)}, whose behaviors never receive it from ${describe(c.subject)}`);
      }
    }
    for (const t of receives) {
      const c = communication(t);
      if (c && c.partner.behaviors.length && !matched(t, sent)) {
        this.report(Check.INTERACTION, "receive-without-send", Severity.WARNING, t, `receives ${describe(c.message)} from`
          + ` ${describe(c.partner)}, whose behaviors never send it to ${describe(c.subject)}`);
      }
    }
    for (const x of this.doc.elements(MessageExchange)) {
      const sender = x.sender;
      const receiver = x.receiver;
      const message = x.messageType;
      if (!sender || !receiver || !message) continue;
      const used = sent.some((c) => c.subject.equals(sender) && c.partner.equals(receiver) && c.message.equals(message))
        || received.some((c) => c.subject.equals(receiver) && c.partner.equals(sender) && c.message.equals(message));
      if (!used && (sender.behaviors.length || receiver.behaviors.length)) {
        this.report(Check.INTERACTION, "exchange-unused", Severity.INFO, x, "no send or receive transition exchanges this message");
      }
    }
    for (const condition of this.doc.elements(TransitionCondition)) this.checkConditionExchange(condition);
  }

  checkConditionExchange(condition: TransitionCondition): void {
    const x = condition.messageExchange;
    if (!x) return;
    const problems: string[] = [];
    const message = condition.messageType;
    const xMessage = x.messageType;
    if (message && xMessage && !message.equals(xMessage)) {
      problems.push(`its message is ${describe(message)}, the exchange's ${describe(xMessage)}`);
    }
    const kind = condition.kind;
    const partnerInExchange = kind === ConditionKind.SEND ? x.receiver : kind === ConditionKind.RECEIVE ? x.sender : undefined;
    const partner = condition.partner;
    if (partner && partnerInExchange && !same(partner, partnerInExchange)) {
      problems.push(`its partner is ${describe(partner)}, the exchange's ${describe(partnerInExchange)}`);
    }
    if (problems.length) {
      this.report(Check.INTERACTION, "condition-exchange-mismatch", Severity.ERROR, condition,
        `disagrees with its message exchange ${describe(x)}: ${problems.join("; ")}`);
    }
  }
}

function describe(e: PassElement): string {
  const kind = VIEW_NAMES.find(([cls]) => e instanceof cls)?.[1] ?? "Element";
  return `${kind} '${e.id ?? localName(e.iri)}'`;
}

function reachable(start: State): Set<string> {
  const seen = new Set<string>();
  const todo: State[] = [start];
  while (todo.length) {
    const s = todo.pop()!;
    if (seen.has(s.iri)) continue;
    seen.add(s.iri);
    for (const t of s.outgoingTransitions) if (t.target) todo.push(t.target);
    for (const inner of s.innerStates) todo.push(inner); // entering a state enters the states nested in it
  }
  return seen;
}

function communication(t: Transition): Communication | undefined {
  const subject = t.behavior?.subject;
  const partner = t.partner;
  const message = t.messageType;
  return subject && partner && message ? { subject, partner, message } : undefined;
}

/** The same for every subject that lists the behavior: an extension and the subject it extends may both do. */
function communications(t: Transition): Communication[] {
  const partner = t.partner;
  const message = t.messageType;
  if (!partner || !message) return [];
  return (t.behavior?._owners() ?? []).map((subject) => ({ subject, partner, message }));
}

/** Whether the partner of a transition has a transition for the same message with one of the transition's subjects. */
function matched(t: Transition, list: Communication[]): boolean {
  return communications(t).some((c) => matches(c.partner, c.subject, c.message, list));
}

function matches(subject: Subject, partner: Subject, message: MessageSpecification, communications: Communication[]): boolean {
  return communications.some((c) => c.message.equals(message) && same(c.subject, subject) && same(c.partner, partner));
}

/** The same subject, or one an interface subject stands for. */
function same(a: Subject, b: Subject): boolean {
  return a.equals(b) || (a.referencedSubject?.equals(b) ?? false) || (b.referencedSubject?.equals(a) ?? false);
}

function unique(terms: Term[]): Term[] {
  return [...new Map(terms.map((t) => [t.termType + " " + t.value + " " + (t.termType === "Literal" ? (t as never as { datatype: Term }).datatype.value : ""), t])).values()];
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type { Quad };
