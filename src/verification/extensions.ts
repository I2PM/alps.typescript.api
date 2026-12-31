import { DataFactory, type Quad } from "n3";
import type { PassDocument } from "../document.js";
import {
  AlpsTransitionType, LayerKind, MessageExchange, type ModelLayer, type PassElement, type ProcessModel, State, StateKind, Subject,
  type SubjectBehavior, SubjectKind, type Transition, TransitionKind,
} from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { withInverseLinks } from "../inference.js";
import { languageOf } from "../langTag.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { Context } from "./context.js";
import { KeyedSet, cmp, computeIfAbsent, distinct, strip } from "./java.js";
import { Names } from "./names.js";
import { SubjectCheck } from "./subjectCheck.js";

const { literal, namedNode, quad } = DataFactory;

/** The combined models. `names` leads from elements that are gone to those that stand for them. */
export interface Combined {
  readonly document: PassDocument;
  readonly names: ReadonlyMap<string, string>;
  readonly remarks: readonly Remark[];
}

export enum RemarkKind { ERROR, NOT_CHECKED, NOTE }

export interface Remark {
  readonly rule: string;
  readonly kind: RemarkKind;
  readonly element: PassElement;
  readonly message: string;
}

/** One statement of the document. Its terms are compared as texts: `<iri>`, `_:label` or a literal. */
class Triple {
  readonly s: string;
  readonly p: string;
  readonly o: string;

  constructor(readonly statement: Quad) {
    this.s = termText(statement.subject);
    this.p = termText(statement.predicate);
    this.o = termText(statement.object);
  }

  static of(subject: Quad["subject"] | string, predicate: Quad["predicate"] | string, object: Quad["object"] | string): Triple {
    const node = <T>(t: T | string) => (typeof t === "string" ? namedNode(t) : t);
    return new Triple(quad(node(subject) as never, node(predicate) as never, node(object) as never));
  }

  get key(): string {
    return `${this.s} ${this.p} ${this.o}`;
  }
}

type Triples = KeyedSet<Triple>;

/** A transition that leaves a state in the combined behavior, and how deep the extension is that it comes from (base: 0). */
interface Exit {
  readonly transition: Transition;
  readonly from: Subject | undefined;
  readonly depth: number;
}

const TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const LAST_PRIORITY = 2 ** 31 - 1;

/** What an extension hands over to the subject it extends. */
const SUBJECT_KEEPS = [Alps.implements, StandardPass.contains, StandardPass.containsBehavior, StandardPass.hasMessageExchange,
  StandardPass.hasIncomingMessageExchange, StandardPass.hasOutgoingMessageExchange].map(term);
const REFERENCE_KEEPS = [Alps.implements, StandardPass.hasOutgoingTransition, StandardPass.hasIncomingTransition].map(term);
const BEHAVIOR_KEEPS = [StandardPass.contains, StandardPass.hasEndState].map(term);
const BEHAVIOR_ENDS = [StandardPass.hasInitialState, StandardPass.hasEndState].map(term);
const CONTAINMENT = [StandardPass.contains, StandardPass.containsBehavior, StandardPass.containsBaseBehavior].map(term);

/**
 * Combines subjects with their extensions (rules E1 to E5): the result is a copy of the document in which every extended
 * subject has one behavior, with everything its extensions add and replace. The original is not changed.
 */
export class Extensions {
  private readonly names = new Map<string, string>();
  private readonly remarks: Remark[] = [];
  private readonly exitsOf = new Map<string, Exit[]>();
  /** Changes, applied to the statements one after the other. */
  private triples: Triples;

  private constructor(private readonly document: PassDocument, private readonly models: readonly ProcessModel[]) {
    this.triples = read(document);
  }

  /** Whether a subject extends another one with normal behavior or messages, not only with macros and guards. */
  static isExtension(s: Subject): boolean {
    return s.kind === SubjectKind.EXTENSION && !SubjectCheck.isProvider(s);
  }

  /**
   * @param without layers to leave out, by IRI, ID or label
   * @param targets for the targets of `implements`: what stands for elements of the specification that are gone
   */
  static combine(document: PassDocument, models: readonly ProcessModel[], without: readonly string[],
                 targets: ReadonlyMap<string, string>): Combined {
    const left = distinct(models.flatMap((m) => m.layers).filter((l) => without.some((name) => isNamed(l, name))));
    if (left.length) document = withoutLayers(document, left);
    const current = Extensions.same(document, models);
    const extended = current.some((m) => m.subjects.some(Extensions.isExtension));
    const renamed = targets.size > 0
      && current.some((m) => m.elements().some((x) => [...Context.implemented(x)].some((i) => targets.has(i))));
    if (!extended && !renamed) return { document, names: new Map(), remarks: [] };
    const e = new Extensions(document, current);
    if (extended) e.run();
    e.renameImplemented(targets);
    // In one document, Y may link to what the extensions of X replaced.
    e.renameImplemented(e.names);
    return { document: write(document, e.triples), names: e.names, remarks: e.remarks };
  }

  /** A copy of a document with additional `implements` links, by the IRI of the element that gets them. */
  static withLinks(document: PassDocument, links: ReadonlyMap<string, ReadonlySet<string>>): PassDocument {
    const triples = read(document);
    for (const [from, targets] of links) for (const to of targets) triples.add(Triple.of(from, Alps.implements, to));
    return write(document, triples);
  }

  /**
   * A copy of a document in which every transition without a target leads to a placeholder of its own: where it leads is
   * open (rule B28). This holds for all behaviors of a specification, and for those of abstract subjects in other models. A
   * flow restrictor needs its target, and a target that is named but not there is a mistake.
   */
  static withOpenTargets(document: PassDocument, models: readonly ProcessModel[],
                         specifications: readonly ProcessModel[]): PassDocument {
    const open = new Map<Transition, SubjectBehavior>();
    for (const m of Extensions.same(document, models)) {
      const specification = specifications.some((s) => s.iri === m.iri);
      for (const s of m.subjects) {
        if (!specification && !s.isAbstract) continue;
        for (const b of s.behaviors) {
          for (const t of b.transitions) {
            if (t.source && !t.target && t.alpsType !== AlpsTransitionType.FLOW_RESTRICTOR) open.set(t, b);
          }
        }
      }
    }
    if (open.size === 0) return document;
    const triples = read(document);
    const named = new Set<string>();
    for (const x of triples) {
      if (x.p === term(StandardPass.hasTargetState)) named.add(x.s);
      if (x.p === term(StandardPass.hasIncomingTransition)) named.add(x.o);
    }
    for (const [t, b] of open) {
      if (named.has(term(t.iri))) continue;
      const placeholder = t.iri + "-open-target";
      triples.add(Triple.of(placeholder, TYPE, Alps.StatePlaceHolder));
      triples.add(Triple.of(placeholder, StandardPass.hasModelComponentLabel, literal("anywhere")));
      triples.add(Triple.of(t.iri, StandardPass.hasTargetState, placeholder));
      triples.add(Triple.of(b.iri, StandardPass.contains, placeholder));
      // Inside a path of a choice segment, it leads anywhere in this path.
      for (const p of BehaviorCheck.states(b)) {
        if (p.kind === StateKind.CHOICE_SEGMENT_PATH && p.innerStates.includes(t.source!)) {
          triples.add(Triple.of(p.iri, StandardPass.contains, placeholder));
        }
      }
    }
    return write(document, triples);
  }

  /** The models with the same IRIs in a document. */
  static same(document: PassDocument, models: readonly ProcessModel[]): ProcessModel[] {
    const all = document.processModels;
    return models.map((m) => all.find((n) => n.iri === m.iri)!);
  }

  // ---------------------------------------------------------------- statements

  /** Replaces the targets of `implements`. */
  private renameImplemented(map: ReadonlyMap<string, string>): void {
    if (map.size === 0) return;
    const result = newTriples();
    for (const t of this.triples) {
      const { subject, predicate, object } = t.statement;
      const to = t.p === term(Alps.implements) && object.termType === "NamedNode" ? map.get(object.value) : undefined;
      result.add(to === undefined ? t : Triple.of(subject, predicate, resolve(map, to)));
    }
    this.triples = result;
  }

  /** Puts one element in the place of another: of its own statements only `keeps` remain. */
  private replace(old: string, by: string, keeps: readonly string[]): void {
    const result = newTriples();
    for (const t of this.triples) {
      const { subject, predicate, object } = t.statement;
      if (t.s === term(old)) {
        if (keeps.includes(t.p)) result.add(Triple.of(by, predicate, t.o === term(old) ? by : object));
      } else if (t.o === term(old)) {
        if (!BEHAVIOR_ENDS.includes(t.p)) result.add(Triple.of(subject, predicate, by));
      } else {
        result.add(t);
      }
    }
    this.triples = result;
    this.names.set(old, by);
  }

  private remove(iri: string): void {
    this.triples.removeIf((t) => t.s === term(iri) || t.o === term(iri));
  }

  // ---------------------------------------------------------------- combining

  private run(): void {
    const all = distinct(this.models.flatMap((m) => m.subjects).filter(Extensions.isExtension));
    const priorities = new Map<Subject, number>();
    for (const m of this.models) {
      for (const l of m.layers) {
        const priority = l.priority ?? LAST_PRIORITY;
        for (const s of l.subjects) priorities.set(s, Math.min(priorities.get(s) ?? LAST_PRIORITY, priority));
      }
    }
    // First what others extend; of two for the same subject, the one with the smaller number is more important.
    all.sort((a, b) => depth(a) - depth(b) || (priorities.get(a) ?? LAST_PRIORITY) - (priorities.get(b) ?? LAST_PRIORITY)
      || cmp(a.iri, b.iri));
    this.checkNewMessages(all);
    for (const s of all) this.combine(s);
  }

  private combine(extension: Subject): void {
    const who = `The extension ${Names.quoted(extension)}`;
    const notCombined = `${who} could not be combined with the subject it extends: `;
    const extended = extension.extendedSubject;
    const base = extended && this.subject(resolve(this.names, extended.iri));
    if (!base || Extensions.isExtension(base) || !this.models.some((m) => m.subjects.includes(base))) {
      this.remark("E1", RemarkKind.NOT_CHECKED, extension, `${notCombined}that one is not available.`);
      return;
    }
    const own = extension.behaviors.filter((b) => !Context.isProvided(b) && BehaviorCheck.states(b).length > 0);
    let target = SubjectCheck.mainBehavior(base);
    if (target && own.includes(target)) target = undefined;
    if (!target && own.length) {
      this.remark("E1", RemarkKind.NOT_CHECKED, extension, `${notCombined}${Names.quoted(base)} has no behavior.`);
      return;
    }
    const references = new Map<State, State>();
    for (const b of own) {
      for (const s of BehaviorCheck.states(b)) {
        if (s.kind !== StateKind.REFERENCE) continue;
        const iri = (s.referencedState ?? s.related(Alps.extends)[0])?.iri;
        const to = iri === undefined ? undefined : this.document.element(resolve(this.names, iri));
        if (!(to instanceof State)) {
          this.remark("E1", RemarkKind.NOT_CHECKED, extension, `${notCombined}the state that ${Names.quoted(s)} refers to is not available.`);
          return;
        }
        references.set(s, to);
      }
    }
    for (const [s, to] of references) this.connect(extension, s, to);
    for (const [s, to] of references) this.replace(s.iri, to.iri, REFERENCE_KEEPS);
    for (const b of own) this.replace(b.iri, target!.iri, BEHAVIOR_KEEPS);
    this.replace(extension.iri, base.iri, SUBJECT_KEEPS);
    this.remark("E1", RemarkKind.NOTE, extension, `${who} was combined with ${Names.quoted(base)}.`);
  }

  private subject(iri: string): Subject | undefined {
    const s = this.document.element(iri);
    return s instanceof Subject ? s : undefined;
  }

  private remark(rule: string, kind: RemarkKind, element: PassElement, message: string): void {
    this.remarks.push({ rule, kind, element, message });
  }

  private exits(s: State): Exit[] {
    return computeIfAbsent(this.exitsOf, s.iri, () => s.outgoingTransitions.map((transition) => ({ transition, from: undefined, depth: 0 })));
  }

  /** Rules E2, E3 and E5: what the transitions at a reference do to the state it refers to. */
  private connect(extension: Subject, reference: State, state: State): void {
    const added = reference.outgoingTransitions.filter(BehaviorCheck.isFlow);
    const who = `The extension ${Names.quoted(extension)}`;
    if (!added.length) return;
    if (state.isFinalized) {
      this.remark("E5", RemarkKind.ERROR, reference, `${who} changes the exits of ${Names.quoted(state)}, which is finalized.`);
    }
    const exits = this.exits(state);
    const before = [...exits];
    if (added.filter((t) => t.kind === TransitionKind.SEND).length > 1 && state.kind === StateKind.SEND) {
      this.remark("E2", RemarkKind.ERROR, reference, `${who} gives the send state ${Names.quoted(state)} several send transitions,`
        + " but only one is allowed.");
    }
    const deep = depth(extension);
    for (const t of added) {
      const old = before.find((e) => BehaviorCheck.isFlow(e.transition) && this.replaces(t, e.transition, state) && e.from !== extension);
      if (old && old.depth === deep) {
        this.remark("E3", RemarkKind.NOTE, t, `${Names.quoted(t)} of ${Names.quoted(extension)} has no effect, because`
          + ` ${Names.quoted(old.from!)} replaces the same transition and has the higher priority.`);
        this.remove(t.iri);
        continue;
      }
      exits.push({ transition: t, from: extension, depth: deep });
      if (!old) continue;
      if (old.transition.alpsType === AlpsTransitionType.FINALIZED) {
        this.remark("E5", RemarkKind.ERROR, t, `${who} replaces ${Names.quoted(old.transition)}, which is a final transition.`);
      }
      const at = exits.indexOf(old);
      if (at >= 0) exits.splice(at, 1);
      const gone = old.transition.iri;
      if (this.sameCondition(t, old.transition)) {
        // It stands for the old one, so it also implements what that one did.
        for (const l of [...this.triples]) {
          if (l.s === term(gone) && l.p === term(Alps.implements)) this.triples.add(Triple.of(t.iri, Alps.implements, l.statement.object));
        }
        this.names.set(gone, t.iri);
        this.triples.removeIf((l) => l.s === term(gone) || l.o === term(gone) && l.p !== term(Alps.implements));
      } else {
        this.remove(gone);
      }
    }
  }

  /** A send state has only one send transition, so a new one always replaces it. */
  private replaces(t: Transition, old: Transition, state: State): boolean {
    return t.kind === TransitionKind.SEND && old.kind === TransitionKind.SEND && state.kind === StateKind.SEND
      || this.sameCondition(t, old);
  }

  private sameCondition(t: Transition, old: Transition): boolean {
    const kind = t.kind;
    if (kind !== old.kind) return false;
    switch (kind) {
      case TransitionKind.SEND: case TransitionKind.RECEIVE:
        return this.iri(t.messageType) === this.iri(old.messageType) && this.iri(t.partner) === this.iri(old.partner);
      case TransitionKind.TIME: case TransitionKind.USER_CANCEL: case TransitionKind.SENDING_FAILED:
        return true;
      default: {
        const label = t.label;
        const other = old.label;
        return label === undefined || other === undefined ? label === other : strip(label) === strip(other);
      }
    }
  }

  private iri(e: PassElement | undefined): string | undefined {
    return e && resolve(this.names, e.iri);
  }

  // ---------------------------------------------------------------- messages

  /** Rule E5 for messages: nothing new for finalized subjects and exchanges. */
  private checkNewMessages(extensions: readonly Subject[]): void {
    const bases = new Map<string, string>();
    for (const e of extensions) {
      const base = e.extendedSubject;
      if (base) bases.set(e.iri, base.iri);
    }
    const isOfExtension = (s: Subject | undefined) => s !== undefined && extensions.includes(s);
    const end = (s: Subject | undefined) => s && this.subject(resolve(bases, s.iri));
    for (const m of this.models) {
      const onExtensionLayers = new Set<PassElement>();
      const onOthers = new Set<PassElement>();
      for (const l of m.layers) {
        const on = l.kind === LayerKind.EXTENSION || l.subjects.some(isOfExtension) ? onExtensionLayers : onOthers;
        for (const e of l.related(StandardPass.contains)) on.add(e);
      }
      const all = m.elements(MessageExchange);
      const added = all.filter((e) => isOfExtension(e.sender) || isOfExtension(e.receiver) || onExtensionLayers.has(e) && !onOthers.has(e));
      for (const e of added) {
        const from = end(e.sender);
        const to = end(e.receiver);
        if (!from || !to) continue;
        const old = all.filter((o) => !added.includes(o) && o.sender === from && o.receiver === to);
        const message = e.messageType;
        if (old.some((o) => o.messageType === message)) continue;
        const closed = from.isFinalized ? from : to.isFinalized ? to : old.find((o) => o.hasType(Alps.FinalizedMessageExchange));
        if (!closed) continue;
        this.remark("E5", RemarkKind.ERROR, e, `An extension layer adds the message ${message ? Names.quoted(message) : "without a name"}`
          + ` from ${Names.quoted(from)} to ${Names.quoted(to)}, but ${Names.quoted(closed)} is finalized.`);
      }
    }
  }
}

/** Whether a layer or model has this IRI, ID or label. */
export function isNamed(e: PassElement, name: string): boolean {
  return e.iri === name || e.id === name || [...e.labels.values()].includes(name);
}

function depth(s: Subject): number {
  const seen = new Set<Subject>();
  for (let now: Subject | undefined = s; now && Extensions.isExtension(now) && !seen.has(now); now = now.extendedSubject) seen.add(now);
  return seen.size;
}

function newTriples(from: Iterable<Triple> = []): Triples {
  return new KeyedSet<Triple>((t) => t.key, from);
}

/** The statements of a document, with links in both directions, as it is saved. */
function read(document: PassDocument): Triples {
  return newTriples(withInverseLinks(document.rawGraph, document.hierarchy).getQuads(null, null, null, null).map((q) => new Triple(q)));
}

function write(original: PassDocument, triples: Triples): PassDocument {
  return original._withStatements([...triples].map((t) => t.statement));
}

function term(iri: string): string {
  return `<${iri}>`;
}

function termText(t: Quad["object"] | Quad["predicate"]): string {
  switch (t.termType) {
    case "NamedNode": return term(t.value);
    case "BlankNode": return `_:${t.value}`;
    case "Literal": return JSON.stringify([t.value, languageOf(t), t.datatype.value, (t as { direction?: string }).direction]);
    default: return JSON.stringify(t);
  }
}

function resolve(map: ReadonlyMap<string, string>, iri: string): string {
  let now = iri;
  for (let i = 0; i <= map.size && map.has(now); i++) now = map.get(now)!;
  return now;
}

/** Leaves out layers with everything that only they contain. */
function withoutLayers(document: PassDocument, left: readonly ModelLayer[]): PassDocument {
  const triples = read(document);
  const inside = new Map<string, Set<string>>();
  for (const t of triples) if (CONTAINMENT.includes(t.p)) computeIfAbsent(inside, t.s, () => new Set()).add(t.o);
  const layers = left.map((l) => term(l.iri));
  const models = document.processModels;
  const kept = new Set<string>();
  for (const m of models) for (const l of m.layers) if (!layers.includes(term(l.iri))) collect(term(l.iri), inside, kept);
  const gone = new Set<string>();
  for (const l of layers) collect(l, inside, gone);
  // The base subject of an extension also has its behavior; what the layer holds itself goes with it.
  const extensions = new Set<string>();
  for (const m of models) {
    for (const s of m.subjects) if (s.extendedSubject && gone.has(term(s.iri))) collect(term(s.iri), inside, extensions);
  }
  for (const e of extensions) kept.delete(e);
  for (const k of kept) gone.delete(k);
  for (const m of models) gone.delete(term(m.iri));
  triples.removeIf((t) => gone.has(t.s) || gone.has(t.o));
  return write(document, triples);
}

function collect(start: string, inside: ReadonlyMap<string, ReadonlySet<string>>, result: Set<string>): void {
  const todo = [start];
  while (todo.length) {
    const s = todo.pop()!;
    if (result.has(s)) continue;
    result.add(s);
    todo.push(...inside.get(s) ?? []);
  }
}
