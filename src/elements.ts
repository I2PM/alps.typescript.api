/**
 * Typed views of PASS elements (port of alps.python.api's elements, which follows alps.java.api).
 *
 * An element object is a thin view on the document's graph: every property reads the graph, so changes are visible
 * at once through all views. Reads go through the inferred graph, so links can be read from both ends and types
 * respect the class hierarchy. Lists are new arrays, sorted by IRI; missing values are `undefined`.
 *
 * Kinds (enums) tell variants of an element apart without a class per ontology class. When an element has several
 * of the classes, the first kind in the table's reading order wins.
 */

import { DataFactory, type Literal, type NamedNode, type Term } from "n3";
import { Alps, StandardPass as SP } from "./generated/vocab.js";
import type { PassDocument } from "./document.js";
import { ProcessSnapshot } from "./snapshot.js";
import { jenaLangTag, langLiteral, languageOf } from "./langTag.js";

const { namedNode, literal } = DataFactory;
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const CONTAINMENT = [SP.contains, SP.containsBehavior, SP.containsBaseBehavior];
const TIME_VALUES = [SP.hasDayTimeDurationTimeOutTime, SP.hasYearMonthDurationTimeOutTime,
  SP.hasBusinessDayDurationTimeOutTime, SP.hasDurationTimeOutTime, SP.hasCalendarBasedFrequencyOrDate,
  SP.hasTimeBasedReoccuranceFrequencyOrDate, SP.hasReoccuranceFrequenyOrDate, SP.hasTimeValue];

// ---------------------------------------------------------------- kinds

export enum SubjectKind {
  GUARD_EXTENSION = "GUARD_EXTENSION", MACRO_EXTENSION = "MACRO_EXTENSION", EXTENSION = "EXTENSION",
  INTERFACE = "INTERFACE", GROUP = "GROUP", STAND_ALONE_MACRO = "STAND_ALONE_MACRO",
  FULLY_SPECIFIED = "FULLY_SPECIFIED", OTHER = "OTHER",
}
export enum BehaviorKind { GUARD = "GUARD", MACRO = "MACRO", EXTENSION = "EXTENSION", BASE = "BASE", OTHER = "OTHER" }
export enum StateKind {
  DO = "DO", SEND = "SEND", RECEIVE = "RECEIVE", MACRO = "MACRO", CHOICE_SEGMENT_PATH = "CHOICE_SEGMENT_PATH",
  CHOICE_SEGMENT = "CHOICE_SEGMENT", RETURN_TO_ORIGIN = "RETURN_TO_ORIGIN", REFERENCE = "REFERENCE", GROUP = "GROUP",
  PLACEHOLDER = "PLACEHOLDER", OTHER = "OTHER",
}
export enum TransitionKind {
  SEND = "SEND", RECEIVE = "RECEIVE", DO = "DO", TIME = "TIME", SENDING_FAILED = "SENDING_FAILED",
  USER_CANCEL = "USER_CANCEL", OTHER = "OTHER",
}
export enum AlpsTransitionType {
  ADVICE = "ADVICE", FINALIZED = "FINALIZED", PRECEDENCE = "PRECEDENCE", TRIGGER = "TRIGGER",
  FLOW_RESTRICTOR = "FLOW_RESTRICTOR", NONE = "NONE",
}
export enum ConditionKind {
  SEND = "SEND", RECEIVE = "RECEIVE", DO = "DO", SENDING_FAILED = "SENDING_FAILED", TIME = "TIME", OTHER = "OTHER",
}
export enum LayerKind {
  GUARD = "GUARD", MACRO = "MACRO", EXTENSION = "EXTENSION", ABSTRACT = "ABSTRACT", BASE = "BASE", STANDARD = "STANDARD",
}

/** The ontology class of each kind, in reading order (most specific first). */
export const KIND_CLASSES = {
  subject: [[SubjectKind.GUARD_EXTENSION, Alps.GuardExtension], [SubjectKind.MACRO_EXTENSION, Alps.MacroExtension],
    [SubjectKind.EXTENSION, Alps.SubjectExtension], [SubjectKind.INTERFACE, SP.InterfaceSubject],
    [SubjectKind.GROUP, Alps.SubjectGroup], [SubjectKind.STAND_ALONE_MACRO, Alps.StandAloneMacroSubject],
    [SubjectKind.FULLY_SPECIFIED, SP.FullySpecifiedSubject], [SubjectKind.OTHER, SP.Subject]],
  behavior: [[BehaviorKind.GUARD, SP.GuardBehavior], [BehaviorKind.MACRO, SP.MacroBehavior],
    [BehaviorKind.EXTENSION, Alps.ExtensionBehavior], [BehaviorKind.BASE, SP.SubjectBaseBehavior],
    [BehaviorKind.OTHER, SP.SubjectBehavior]],
  state: [[StateKind.DO, SP.DoState], [StateKind.SEND, SP.SendState], [StateKind.RECEIVE, SP.ReceiveState],
    [StateKind.MACRO, SP.MacroState], [StateKind.CHOICE_SEGMENT_PATH, SP.ChoiceSegmentPath],
    [StateKind.CHOICE_SEGMENT, SP.ChoiceSegment], [StateKind.RETURN_TO_ORIGIN, SP.GenericReturnToOriginReference],
    [StateKind.REFERENCE, SP.StateReference], [StateKind.GROUP, Alps.GroupState],
    [StateKind.PLACEHOLDER, Alps.StatePlaceHolder], [StateKind.OTHER, SP.State]],
  transition: [[TransitionKind.SEND, SP.SendTransition], [TransitionKind.RECEIVE, SP.ReceiveTransition],
    [TransitionKind.DO, SP.DoTransition], [TransitionKind.TIME, SP.TimeTransition],
    [TransitionKind.SENDING_FAILED, SP.SendingFailedTransition], [TransitionKind.USER_CANCEL, SP.UserCancelTransition],
    [TransitionKind.OTHER, SP.Transition]],
  alps: [[AlpsTransitionType.ADVICE, Alps.AdviceTransitionType], [AlpsTransitionType.FINALIZED, Alps.FinalizedTransitionType],
    [AlpsTransitionType.PRECEDENCE, Alps.PrecedenceTransitionType], [AlpsTransitionType.TRIGGER, Alps.TriggerTransitionType],
    [AlpsTransitionType.FLOW_RESTRICTOR, Alps.FlowRestrictor]],
  condition: [[ConditionKind.SEND, SP.SendTransitionCondition], [ConditionKind.RECEIVE, SP.ReceiveTransitionCondition],
    [ConditionKind.DO, SP.DoTransitionCondition], [ConditionKind.SENDING_FAILED, SP.SendingFailedCondition],
    [ConditionKind.TIME, SP.TimeTransitionCondition], [ConditionKind.OTHER, SP.TransitionCondition]],
  layer: [[LayerKind.GUARD, Alps.GuardLayer], [LayerKind.MACRO, Alps.MacroLayer], [LayerKind.EXTENSION, Alps.ExtensionLayer],
    [LayerKind.ABSTRACT, Alps.AbstractLayer], [LayerKind.BASE, Alps.BaseLayer], [LayerKind.STANDARD, Alps.ModelLayer]],
} as const;

type Constructor<E> = abstract new (...args: never[]) => E;

const byIri = (a: PassElement, b: PassElement) => (a.iri < b.iri ? -1 : a.iri > b.iri ? 1 : 0);

// ---------------------------------------------------------------- the generic element

/** Any element of a PASS document. The more specific views below add typed properties. */
export class PassElement {
  /** @internal */
  constructor(readonly document: PassDocument, readonly iri: string) {}

  /** The element's node, for direct work with the graph. */
  get node(): NamedNode {
    return namedNode(this.iri);
  }

  equals(other: unknown): boolean {
    return other instanceof PassElement && other.document === this.document && other.iri === this.iri;
  }

  toString(): string {
    return `${this.constructor.name}(${this.iri})`;
  }

  // basic data

  /** The model component ID (hasModelComponentID). */
  get id(): string | undefined {
    return this._string(SP.hasModelComponentID);
  }

  /** Replaces the model component ID; undefined removes it. The IRI does not change. */
  set id(value: string | undefined) {
    this._setString(SP.hasModelComponentID, value);
  }

  /**
   * All labels (hasModelComponentLabel) by language tag ('' for none), the tags in Jena's case (see jenaLangTag),
   * in the order of the tags (as in Java); with several labels in one language, the smallest text.
   */
  get labels(): Map<string, string> {
    const byLanguage = new Map<string, string>();
    for (const l of this._literalsOf(SP.hasModelComponentLabel)) {
      const language = languageOf(l);
      const known = byLanguage.get(language);
      if (known === undefined || cmp(l.value, known) < 0) byLanguage.set(language, l.value);
    }
    return new Map([...byLanguage].sort(([a], [b]) => cmp(a, b)));
  }

  /** The label to show: English if present, else untagged, else any. */
  get label(): string | undefined {
    const labels = [...this.labels].sort(([a], [b]) => cmp(a, b));
    const en = labels.find(([lang]) => lang === "en" || lang.startsWith("en-"));
    if (en) return en[1];
    const plain = labels.find(([lang]) => lang === "");
    return plain ? plain[1] : labels[0]?.[1];
  }

  /** The hasModelComponentComment value. */
  get comment(): string | undefined {
    return this._string(SP.hasModelComponentComment);
  }

  set comment(value: string | undefined) {
    this._setString(SP.hasModelComponentComment, value);
  }

  /** The IRIs of the types stated for this element in the document (not inferred ones; see hasType). */
  get typeIris(): Set<string> {
    return new Set(this.document.rawGraph.getObjects(this.node, namedNode(RDF_TYPE), null)
      .filter((t) => t.termType === "NamedNode").map((t) => t.value));
  }

  /** Whether the element has this type, directly or through the ontologies' class hierarchy. */
  hasType(typeIri: string): boolean {
    return this.document.graph.has(DataFactory.quad(this.node, namedNode(RDF_TYPE), namedNode(typeIri)));
  }

  /** The elements that contain this one directly (contains, belongsTo, containsBehavior). */
  get containers(): PassElement[] {
    return union(...CONTAINMENT.map((p) => this._subjectsWith(p, PassElement)), this._objects(SP.belongsTo, PassElement));
  }

  // generic property access

  /** The lexical forms of all literal values of a property, e.g. a SimpleSim duration. */
  values(propertyIri: string): string[] {
    return this._literalsOf(propertyIri).map((l) => l.value).sort(cmp);
  }

  value(propertyIri: string): string | undefined {
    return this.values(propertyIri)[0];
  }

  /** All literal values the document states for this element, by property IRI. */
  literals(): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (const q of this.document.rawGraph.getQuads(this.node, null, null, null)) {
      if (q.object.termType !== "Literal") continue;
      let list = result.get(q.predicate.value);
      if (!list) result.set(q.predicate.value, list = []);
      list.push(q.object.value);
    }
    return new Map([...result].sort(([a], [b]) => cmp(a, b)).map(([p, v]) => [p, v.sort(cmp)]));
  }

  /** The elements this element points to with a property (in either stated direction). */
  related(propertyIri: string): PassElement[] {
    return this._objects(propertyIri, PassElement);
  }

  // generic editing

  /** Replaces all values of a property with one literal; undefined removes the values. */
  setValue(propertyIri: string, value: string | undefined, datatypeIri?: string): void {
    this.document._removeLinks(this.iri, propertyIri, undefined);
    if (value !== undefined) {
      this.document._add(this.node, propertyIri, datatypeIri ? literal(value, namedNode(datatypeIri)) : literal(value));
    }
  }

  /** Sets the label for one language ('' for untagged), replacing any previous label in that language. */
  setLabel(text: string | undefined, language = ""): void {
    for (const l of this._rawLiteralsOf(SP.hasModelComponentLabel)) {
      if (l.language.toLowerCase() === language.toLowerCase()) this.document._remove(this.node, SP.hasModelComponentLabel, l);
    }
    if (text !== undefined) {
      this.document._add(this.node, SP.hasModelComponentLabel, language ? langLiteral(text, jenaLangTag(language)) : literal(text));
    }
  }

  /** Adds a link to another element of the same document; the reverse of an inverse property is read automatically. */
  addRelated(propertyIri: string, target: PassElement): void {
    this.document._add(this.node, propertyIri, this._own(target).node);
  }

  /** Removes the link to target, in whichever direction or sub-property the document states it. */
  removeRelated(propertyIri: string, target: PassElement): void {
    this.document._removeLinks(this.iri, propertyIri, this._own(target).node);
  }

  addType(typeIri: string): void {
    this.document._add(this.node, RDF_TYPE, namedNode(typeIri));
  }

  /** Removes a type the document states; inferred types cannot be removed. */
  removeType(typeIri: string): void {
    this.document._remove(this.node, RDF_TYPE, namedNode(typeIri));
  }

  /**
   * Removes this element from the document, with the parts that only exist for it, and every statement that refers to
   * any of them: a subject takes its behaviors and message exchanges, a behavior its states, transitions and
   * conditions, a state its transitions, a message its exchanges and payload descriptions. Views of deleted elements
   * must not be used afterwards.
   */
  delete(): void {
    this.document._delete(this);
  }

  // ---------------------------------------------------------------- helpers for the views (internal)

  /** @internal */
  _is(typeIri: string): boolean {
    return this.hasType(typeIri);
  }

  /** @internal */
  _objects<E extends PassElement>(prop: string, kind: Constructor<E>): E[] {
    const views = this.document.graph.getObjects(this.node, namedNode(prop), null)
      .filter((o) => o.termType === "NamedNode").map((o) => this.document._view(o.value));
    return unique(views.filter((v): v is E => v instanceof kind));
  }

  /** @internal */
  _object<E extends PassElement>(prop: string, kind: Constructor<E>): E | undefined {
    return this._objects(prop, kind)[0];
  }

  /** @internal */
  _subjectsWith<E extends PassElement>(prop: string, kind: Constructor<E>): E[] {
    const views = this.document.graph.getSubjects(namedNode(prop), this.node, null)
      .filter((s) => s.termType === "NamedNode").map((s) => this.document._view(s.value));
    return unique(views.filter((v): v is E => v instanceof kind));
  }

  /** @internal */
  _string(prop: string): string | undefined {
    return this._literalsOf(prop).map((l) => l.value).sort(cmp)[0];
  }

  /** @internal */
  _integer(prop: string): number | undefined {
    const text = this._string(prop);
    if (text === undefined || !/^\s*[+-]?\d+\s*$/.test(text)) return undefined;
    const n = Number.parseInt(text.trim(), 10);
    return Number.isSafeInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 ? n : undefined;
  }

  /** @internal Whether the value is `*`, with white space around it as for a number. */
  _isUnlimited(prop: string): boolean {
    return this._string(prop)?.trim() === "*";
  }

  /** @internal */
  _kind<K>(table: readonly (readonly [K, string])[], fallback: K): K {
    for (const [kind, type] of table) if (this._is(type)) return kind;
    return fallback;
  }

  /** @internal All elements that contain this one, directly or indirectly, nearest first. */
  _ancestors(): PassElement[] {
    const seen = new Map<string, PassElement>();
    const todo = [...this.containers];
    while (todo.length) {
      const e = todo.shift()!;
      if (e.iri === this.iri || seen.has(e.iri)) continue;
      seen.set(e.iri, e);
      for (const c of e.containers) todo.push(c);
    }
    return [...seen.values()];
  }

  /** @internal */
  _enclosing<E extends PassElement>(kind: Constructor<E>): E | undefined {
    return this._ancestors().find((e): e is E => e instanceof kind);
  }

  /** @internal */
  _parts(): PassElement[] {
    return union(...CONTAINMENT.map((p) => this._objects(p, PassElement)), this._subjectsWith(SP.belongsTo, PassElement));
  }

  /** @internal */
  _own<E extends PassElement>(other: E): E {
    if (other.document !== this.document) throw new Error(`${other} belongs to another document`);
    return other;
  }

  /** @internal */
  _link(prop: string, target: PassElement): void {
    this.document._add(this.node, prop, this._own(target).node);
  }

  /** @internal Replaces all links of prop with one to target; undefined only removes them. */
  _setLink(prop: string, target: PassElement | undefined): void {
    if (target) this._own(target);
    this.document._removeLinks(this.iri, prop, undefined);
    if (target) this._link(prop, target);
  }

  /** @internal */
  _removeAll(prop: string): void {
    this.document._removeLinks(this.iri, prop, undefined);
  }

  /** @internal */
  _removeIncoming(prop: string): void {
    this.document._removeLinks(undefined, prop, this.node);
  }

  /** @internal */
  _setString(prop: string, value: string | undefined): void {
    this._removeAll(prop);
    if (value !== undefined) this.document._add(this.node, prop, literal(value));
  }

  /** @internal */
  _setInteger(prop: string, value: number | undefined, datatype: string): void {
    this._removeAll(prop);
    if (value !== undefined) this.document._add(this.node, prop, literal(String(value), namedNode(datatype)));
  }

  /** @internal Elements that must be deleted together with this one, beyond the parts it contains. */
  _dependents(): PassElement[] {
    return [];
  }

  private _literalsOf(prop: string): Literal[] {
    return this.document.graph.getObjects(this.node, namedNode(prop), null)
      .filter((o): o is Literal => o.termType === "Literal");
  }

  private _rawLiteralsOf(prop: string): Literal[] {
    return this.document.rawGraph.getObjects(this.node, namedNode(prop), null)
      .filter((o): o is Literal => o.termType === "Literal");
  }
}

// ---------------------------------------------------------------- containers

/** A process model or a layer: holds subjects, message specifications and message exchanges. */
export class InteractionContainer extends PassElement {
  get contents(): PassElement[] {
    return this._objects(SP.contains, PassElement);
  }

  get subjects(): Subject[] {
    return this._objects(SP.contains, Subject);
  }

  get messageSpecifications(): MessageSpecification[] {
    return this._objects(SP.contains, MessageSpecification);
  }

  get messageExchanges(): MessageExchange[] {
    return this._objects(SP.contains, MessageExchange);
  }

  /** Adds a new subject, by default a fully specified one. */
  createSubject(id: string, kind: SubjectKind = SubjectKind.FULLY_SPECIFIED): Subject {
    return this._createPart(id, classOf(KIND_CLASSES.subject, kind)) as Subject;
  }

  /** Adds a new message specification (a message type). */
  createMessageSpecification(id: string): MessageSpecification {
    return this._createPart(id, SP.MessageSpecification) as MessageSpecification;
  }

  /** Adds a new message exchange: sender may send message to receiver. */
  createMessageExchange(id: string, sender: Subject, receiver: Subject, message: MessageSpecification): MessageExchange {
    const exchange = this._createPart(id, SP.MessageExchange) as MessageExchange;
    exchange.sender = sender;
    exchange.receiver = receiver;
    exchange.messageType = message;
    return exchange;
  }

  /** @internal */
  _createPart(id: string, typeIri: string): PassElement {
    const part = this.document._createElement(id, typeIri);
    this._link(SP.contains, part);
    // PASS tools list an element created in a layer in its process model, too
    for (const model of this._subjectsWith(SP.contains, ProcessModel)) model._link(SP.contains, part);
    return this.document._view(part.iri);
  }
}

/** A PASS process model (PASSProcessModel). */
export class ProcessModel extends InteractionContainer {
  /** All elements of a kind in this model, directly or through layers and behaviors, sorted by IRI. */
  elements<E extends PassElement>(kind: Constructor<E> = PassElement as unknown as Constructor<E>): E[] {
    const seen = new Set<string>([this.iri]);
    const todo: PassElement[] = [this];
    const result: E[] = [];
    while (todo.length) {
      for (const part of todo.pop()!._parts()) {
        if (seen.has(part.iri)) continue;
        seen.add(part.iri);
        todo.push(part);
        if (part instanceof kind) result.push(part);
      }
    }
    return result.sort(byIri);
  }

  get layers(): ModelLayer[] {
    return this._objects(SP.contains, ModelLayer);
  }

  override get subjects(): Subject[] {
    return this.elements(Subject);
  }

  override get messageSpecifications(): MessageSpecification[] {
    return this.elements(MessageSpecification);
  }

  override get messageExchanges(): MessageExchange[] {
    return this.elements(MessageExchange);
  }

  get startSubjects(): Subject[] {
    return union(this._objects(SP.hasStartSubject, Subject), this.subjects.filter((s) => s.isStartSubject));
  }

  /** An immutable plain copy of this model for fast runtime use (see ProcessSnapshot). */
  snapshot(): ProcessSnapshot {
    return new ProcessSnapshot(this);
  }

  /** Adds a new layer to this model. */
  createLayer(id: string, kind: LayerKind = LayerKind.STANDARD): ModelLayer {
    // The PASS tools number the layers of a model 1, 2, ... in the order they are created.
    const priority = Math.max(0, ...this.layers.map((l) => l.priority ?? 0)) + 1;
    const layer = this.document._createElement(id, classOf(KIND_CLASSES.layer, kind));
    this._link(SP.contains, layer);
    const view = this.document._view(layer.iri) as ModelLayer;
    view.priority = priority;
    return view;
  }

  /** @internal Everything inside the model goes with it, even elements another container shares. */
  override _dependents(): PassElement[] {
    return this.elements();
  }
}

/** An ALPS model layer. */
export class ModelLayer extends InteractionContainer {
  get kind(): LayerKind {
    return this._kind(KIND_CLASSES.layer, LayerKind.STANDARD);
  }

  get processModel(): ProcessModel | undefined {
    return this._enclosing(ProcessModel);
  }

  /**
   * The layer's hasPriorityNumber. A new layer gets the next number in its process model (1 for the first), as the
   * PASS tools write it.
   */
  get priority(): number | undefined {
    return this._integer(SP.hasPriorityNumber);
  }

  /** Sets hasPriorityNumber (a positive number), replacing the previous one. */
  set priority(value: number | undefined) {
    this._setInteger(SP.hasPriorityNumber, value, XSD + "positiveInteger");
  }

  get extendedLayers(): ModelLayer[] {
    return this._objects(Alps.extends, ModelLayer);
  }

  get guardedLayers(): ModelLayer[] {
    return this._objects(Alps.guardsLayer, ModelLayer);
  }
}

// ---------------------------------------------------------------- subjects and behaviors

export class Subject extends PassElement {
  get kind(): SubjectKind {
    return this._kind(KIND_CLASSES.subject, SubjectKind.OTHER);
  }

  get isFullySpecified(): boolean {
    return this._is(SP.FullySpecifiedSubject);
  }

  get isStartSubject(): boolean {
    return this._is(SP.StartSubject) || this._subjectsWith(SP.hasStartSubject, ProcessModel).length > 0;
  }

  set isStartSubject(start: boolean) {
    if (start) {
      this.addType(SP.StartSubject);
      this._enclosing(ProcessModel)?._link(SP.hasStartSubject, this);
    } else {
      this.removeType(SP.StartSubject);
      this._removeIncoming(SP.hasStartSubject);
    }
  }

  get isMultiSubject(): boolean {
    return this._is(SP.MultiSubject);
  }

  get isAbstract(): boolean {
    return this._is(Alps.AbstractSubject);
  }

  get isFinalized(): boolean {
    return this._is(Alps.FinalizedSubject);
  }

  get maximumInstances(): number | undefined {
    return this._integer(SP.hasMaximumSubjectInstanceRestriction);
  }

  set maximumInstances(value: number | undefined) {
    this._setInteger(SP.hasMaximumSubjectInstanceRestriction, value, XSD + "nonNegativeInteger");
  }

  get behaviors(): SubjectBehavior[] {
    return union(this._objects(SP.containsBaseBehavior, SubjectBehavior), this._objects(SP.containsBehavior, SubjectBehavior),
      this._subjectsWith(SP.belongsTo, SubjectBehavior));
  }

  get baseBehavior(): SubjectBehavior | undefined {
    return this._object(SP.containsBaseBehavior, SubjectBehavior);
  }

  /** Adds the subject's base behavior. Throws if it already has one. */
  createBaseBehavior(id: string): SubjectBehavior {
    return this.createBehavior(id, BehaviorKind.BASE);
  }

  /** Adds a behavior of the given kind (BASE is the same as createBaseBehavior). */
  createBehavior(id: string, kind: BehaviorKind): SubjectBehavior {
    if (kind === BehaviorKind.BASE && this.baseBehavior) throw new Error(`${this} already has a base behavior`);
    const containers = this.containers.filter((c) => c instanceof InteractionContainer);
    const behavior = this.document._createElement(id, classOf(KIND_CLASSES.behavior, kind));
    this._link(SP.containsBehavior, behavior);
    if (kind === BehaviorKind.BASE) this._link(SP.containsBaseBehavior, behavior);
    // PASS tools also list behaviors in the layers and models that hold the subject
    for (const container of containers) container._link(SP.contains, behavior);
    const view = this.document._view(behavior.iri) as SubjectBehavior;
    view.priority = 1;   // as the PASS tools write it
    return view;
  }

  get incomingMessageExchanges(): MessageExchange[] {
    return union(this._objects(SP.hasIncomingMessageExchange, MessageExchange), this._subjectsWith(SP.hasReceiver, MessageExchange));
  }

  get outgoingMessageExchanges(): MessageExchange[] {
    return union(this._objects(SP.hasOutgoingMessageExchange, MessageExchange), this._subjectsWith(SP.hasSender, MessageExchange));
  }

  get extendedSubject(): Subject | undefined {
    return this._object(Alps.extends, Subject);
  }

  set extendedSubject(extended: Subject | undefined) {
    this._setLink(Alps.extends, extended);
  }

  get implementedSubjects(): Subject[] {
    return this._objects(Alps.implements, Subject);
  }

  get referencedSubject(): Subject | undefined {
    return this._object(SP.references, Subject);
  }

  set referencedSubject(referenced: Subject | undefined) {
    this._setLink(SP.references, referenced);
  }

  /** The member subjects of a subject group. */
  get members(): Subject[] {
    return this._objects(SP.contains, Subject);
  }

  /** @internal */
  override _dependents(): PassElement[] {
    return union(this.incomingMessageExchanges, this.outgoingMessageExchanges);
  }
}

function isExtension(s: Subject): boolean {
  const kind = s.kind;
  return kind === SubjectKind.EXTENSION || kind === SubjectKind.GUARD_EXTENSION || kind === SubjectKind.MACRO_EXTENSION
    || !!s.extendedSubject;
}

export class SubjectBehavior extends PassElement {
  get kind(): BehaviorKind {
    const kind = this._kind(KIND_CLASSES.behavior, BehaviorKind.OTHER);
    if (kind === BehaviorKind.OTHER && this._subjectsWith(SP.containsBaseBehavior, Subject).length) return BehaviorKind.BASE;
    return kind;
  }

  /**
   * The subject this behavior belongs to. Tools also list the behavior of an extension in the subject it extends, for
   * tools that only know standard PASS: it belongs to the extension then.
   */
  get subject(): Subject | undefined {
    const owners = this._owners();
    if (owners.length < 2) return owners[0];
    const extended = owners.map((s) => [s, s.extendedSubject] as const).filter(([s, e]) => e && !e.equals(s)).map(([, e]) => e!);
    let outermost = owners.filter((s) => !extended.some((e) => e.equals(s)));
    if (!outermost.length) outermost = owners; // subjects extending each other
    return outermost.find(isExtension) ?? outermost[0];
  }

  /** @internal All subjects that list this behavior: an extension and the subject it extends may both do. */
  _owners(): Subject[] {
    return union(this._objects(SP.belongsTo, Subject), this._subjectsWith(SP.containsBehavior, Subject),
      this._subjectsWith(SP.containsBaseBehavior, Subject));
  }

  /** hasPriorityNumber. New behaviors get 1, as the PASS tools write it. */
  get priority(): number | undefined {
    return this._integer(SP.hasPriorityNumber);
  }

  /** Sets hasPriorityNumber (a positive number), replacing the previous one. */
  set priority(value: number | undefined) {
    this._setInteger(SP.hasPriorityNumber, value, XSD + "positiveInteger");
  }

  get states(): State[] {
    return union(this._objects(SP.contains, State), this._subjectsWith(SP.belongsTo, State));
  }

  get transitions(): Transition[] {
    return union(this._objects(SP.contains, Transition), this._subjectsWith(SP.belongsTo, Transition));
  }

  get initialState(): State | undefined {
    return this._object(SP.hasInitialState, State) ?? this.states.find((s) => s.isInitialState);
  }

  get endStates(): State[] {
    return union(this._objects(SP.hasEndState, State), this.states.filter((s) => s.isEndState));
  }

  get guardedStates(): State[] {
    return this._objects(SP.guardsState, State);
  }

  get guardedBehaviors(): SubjectBehavior[] {
    return this._objects(SP.guardsBehavior, SubjectBehavior);
  }

  /** Adds a state. The first state of a behavior becomes its initial state. */
  createState(id: string, kind: StateKind): State {
    if (kind === StateKind.OTHER) throw new Error("Choose a specific state kind; OTHER has no ontology class to create");
    const first = this.initialState === undefined;
    const state = this.document._createElement(id, classOf(KIND_CLASSES.state, kind));
    this._link(SP.contains, state);
    const view = this.document._view(state.iri) as State;
    if (first) view.isInitialState = true;
    return view;
  }

  /**
   * Adds a transition. Without a kind, it follows from the source state: send states get send transitions, receive
   * states receive transitions, all others do transitions. TIME creates a day-time timer transition.
   */
  createTransition(id: string, source: State, target: State, kind?: TransitionKind): Transition {
    this._own(source);
    this._own(target);
    kind ??= source.kind === StateKind.SEND ? TransitionKind.SEND
      : source.kind === StateKind.RECEIVE ? TransitionKind.RECEIVE : TransitionKind.DO;
    const type = kind === TransitionKind.TIME ? SP.DayTimeTimerTransition : classOf(KIND_CLASSES.transition, kind);
    const transition = this.document._createElement(id, type);
    this._link(SP.contains, transition);
    const view = this.document._view(transition.iri) as Transition;
    view.source = source;
    view.target = target;
    return view;
  }
}

// ---------------------------------------------------------------- states, transitions, conditions

export class State extends PassElement {
  get kind(): StateKind {
    return this._kind(KIND_CLASSES.state, StateKind.OTHER);
  }

  get behavior(): SubjectBehavior | undefined {
    return this._enclosing(SubjectBehavior);
  }

  get isInitialState(): boolean {
    return this._is(SP.InitialStateOfBehavior) || this._subjectsWith(SP.hasInitialState, SubjectBehavior).length > 0;
  }

  /** Makes this state the initial state of its behavior (replacing the previous one), or removes that role. */
  set isInitialState(initial: boolean) {
    if (initial) {
      const behavior = this.behavior;
      if (!behavior) throw new Error(`${this} belongs to no behavior`);
      for (const s of behavior.states) if (!s.equals(this) && s.isInitialState) s.isInitialState = false;
      behavior._removeAll(SP.hasInitialState);
      this.addType(SP.InitialStateOfBehavior);
      behavior._link(SP.hasInitialState, this);
      this._removeAll(SP.isInitialStateOf);
      this._link(SP.isInitialStateOf, behavior);
    } else {
      this.removeType(SP.InitialStateOfBehavior);
      this._removeIncoming(SP.hasInitialState);
      this._removeAll(SP.isInitialStateOf);
    }
  }

  get isEndState(): boolean {
    return this._is(SP.EndState) || this._subjectsWith(SP.hasEndState, SubjectBehavior).length > 0;
  }

  set isEndState(end: boolean) {
    if (end) {
      const behavior = this.behavior;
      if (!behavior) throw new Error(`${this} belongs to no behavior`);
      this.addType(SP.EndState);
      behavior._link(SP.hasEndState, this);
    } else {
      this.removeType(SP.EndState);
      this._removeIncoming(SP.hasEndState);
      this._removeAll(SP.isEndStateOf);
    }
  }

  get isAbstract(): boolean {
    return this._is(Alps.AbstractState);
  }

  get isFinalized(): boolean {
    return this._is(Alps.FinalizedState);
  }

  get outgoingTransitions(): Transition[] {
    return union(this._objects(SP.hasOutgoingTransition, Transition), this._subjectsWith(SP.hasSourceState, Transition));
  }

  get incomingTransitions(): Transition[] {
    return union(this._objects(SP.hasIncomingTransition, Transition), this._subjectsWith(SP.hasTargetState, Transition));
  }

  get functionSpecification(): PassElement | undefined {
    return this._object(SP.hasFunctionSpecification, PassElement);
  }

  get macroBehavior(): SubjectBehavior | undefined {
    return this._object(SP.referencesMacroBehavior, SubjectBehavior);
  }

  get referencedState(): State | undefined {
    return this._object(SP.references, State);
  }

  /** The states inside a choice segment (path) or group state. */
  get innerStates(): State[] {
    return union(this._objects(SP.contains, State), this._subjectsWith(SP.belongsTo, State));
  }

  get initialInnerState(): State | undefined {
    return this._object(SP.hasInitialState, State);
  }

  /** @internal */
  override _dependents(): PassElement[] {
    const result: PassElement[] = union(this.outgoingTransitions, this.incomingTransitions);
    // an Action groups a state with its outgoing transitions; without the state it is meaningless
    result.push(...this.containers.filter((c) => c._is(SP.Action)));
    return result;
  }
}

export class TransitionCondition extends PassElement {
  get kind(): ConditionKind {
    return this._kind(KIND_CLASSES.condition, ConditionKind.OTHER);
  }

  get transition(): Transition | undefined {
    return this._subjectsWith(SP.hasTransitionCondition, Transition)[0];
  }

  get messageType(): MessageSpecification | undefined {
    return union(this._objects(SP.requiresSendingOfMessage, MessageSpecification),
      this._objects(SP.requiresReceptionOfMessage, MessageSpecification))[0];
  }

  get partner(): Subject | undefined {
    return union(this._objects(SP.requiresMessageSentTo, Subject), this._objects(SP.requiresMessageSentFrom, Subject))[0];
  }

  get messageExchange(): MessageExchange | undefined {
    return this._object(SP.requiresPerformedMessageExchange, MessageExchange);
  }

  get timeout(): string | undefined {
    for (const prop of TIME_VALUES) {
      const value = this._string(prop);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  get multiLowerBound(): number | undefined {
    return this._integer(SP.hasMultiSendLowerBound) ?? this._integer(SP.hasMultiReceiveLowerBound);
  }

  get multiUpperBound(): number | undefined {
    return this._integer(SP.hasMultiSendUpperBound) ?? this._integer(SP.hasMultiReceiveUpperBound);
  }
}

function findExchange(sender: Subject, receiver: Subject, message: MessageSpecification): MessageExchange | undefined {
  return sender.outgoingMessageExchanges.find((e) => e.receiver?.equals(receiver) && e.messageType?.equals(message));
}

export class Transition extends PassElement {
  get kind(): TransitionKind {
    return this._kind(KIND_CLASSES.transition, TransitionKind.OTHER);
  }

  get alpsType(): AlpsTransitionType {
    return this._kind(KIND_CLASSES.alps, AlpsTransitionType.NONE);
  }

  get behavior(): SubjectBehavior | undefined {
    return this._enclosing(SubjectBehavior);
  }

  /** hasPriorityNumber. */
  get priority(): number | undefined {
    return this._integer(SP.hasPriorityNumber);
  }

  /** Sets hasPriorityNumber (a positive number), replacing the previous one. */
  set priority(value: number | undefined) {
    this._setInteger(SP.hasPriorityNumber, value, XSD + "positiveInteger");
  }

  get source(): State | undefined {
    return union(this._objects(SP.hasSourceState, State), this._subjectsWith(SP.hasOutgoingTransition, State))[0];
  }

  set source(source: State | undefined) {
    // remove both directions of the old link, then write the direction PASS tools write
    if (source) this._own(source);
    this._removeAll(SP.hasSourceState);
    this._removeIncoming(SP.hasOutgoingTransition);
    if (source) this._link(SP.hasSourceState, source);
  }

  get target(): State | undefined {
    return union(this._objects(SP.hasTargetState, State), this._subjectsWith(SP.hasIncomingTransition, State))[0];
  }

  set target(target: State | undefined) {
    if (target) this._own(target);
    this._removeAll(SP.hasTargetState);
    this._removeIncoming(SP.hasIncomingTransition);
    if (target) this._link(SP.hasTargetState, target);
  }

  get condition(): TransitionCondition | undefined {
    return this._object(SP.hasTransitionCondition, TransitionCondition);
  }

  get messageType(): MessageSpecification | undefined {
    return this.condition?.messageType;
  }

  get partner(): Subject | undefined {
    return this.condition?.partner;
  }

  get timeout(): string | undefined {
    return this.condition?.timeout;
  }

  /**
   * Sets what a send or receive transition sends or receives, and to or from whom. Writes the transition condition
   * the PASS tools write, and links it to the matching message exchange (created if there is none). Throws for other
   * kinds of transition.
   */
  setMessage(partner: Subject | undefined, message: MessageSpecification | undefined): void {
    const kind = this.kind;
    if (kind !== TransitionKind.SEND && kind !== TransitionKind.RECEIVE) {
      throw new Error(`${this} is a ${kind} transition; only send and receive transitions carry messages`);
    }
    // check both before changing anything, so a rejected call leaves the model as it was
    if (partner) this._own(partner);
    if (message) this._own(message);
    const send = kind === TransitionKind.SEND;
    const condition = this._conditionOfType(send ? SP.SendTransitionCondition : SP.ReceiveTransitionCondition);
    condition._setLink(send ? SP.requiresSendingOfMessage : SP.requiresReceptionOfMessage, message);
    condition._setLink(send ? SP.requiresMessageSentTo : SP.requiresMessageSentFrom, partner);
    const behavior = this.behavior;
    const own = behavior?.subject;
    let exchange: MessageExchange | undefined;
    if (behavior && own && partner && message) {
      // a message exchange of another subject listing the behavior (the extended one) serves as well
      for (const s of [own, ...behavior._owners()]) {
        exchange ??= send ? findExchange(s, partner, message) : findExchange(partner, s, message);
      }
      exchange ??= send ? this._createExchange(own, partner, message) : this._createExchange(partner, own, message);
    }
    condition._setLink(SP.requiresPerformedMessageExchange, exchange);
  }

  /** Sets the timeout of a time transition, as an ISO 8601 day-time duration (e.g. "PT2H30M"). */
  setTimeout(duration: string): void {
    if (this.kind !== TransitionKind.TIME) {
      throw new Error(`${this} is a ${this.kind} transition; only time transitions have timeouts`);
    }
    const condition = this._conditionOfType(SP.DayTimeTimerTransitionCondition);
    condition.setValue(SP.hasDayTimeDurationTimeOutTime, duration, XSD + "dayTimeDuration");
  }

  private _conditionOfType(typeIri: string): PassElement {
    const existing = this.condition;
    if (existing) return existing;
    const base = localName(this.id ?? this.iri) + "_condition";
    const condition = this.document._createElement(this.document._freshId(base), typeIri);
    this._link(SP.hasTransitionCondition, condition);
    this.behavior?._link(SP.contains, condition);
    return this.document._view(condition.iri);
  }

  private _createExchange(sender: Subject, receiver: Subject, message: MessageSpecification): MessageExchange {
    // create it where the sending subject lives, preferring its layer over the whole model
    const containers = [...sender.containers].sort((a, b) => Number(!(a instanceof ModelLayer)) - Number(!(b instanceof ModelLayer)));
    const home = containers.find((c): c is InteractionContainer => c instanceof InteractionContainer);
    if (!home) throw new Error(`${sender} is in no process model or layer`);
    const id = this.document._freshId(`${localName(message.id ?? message.iri)}_from_${localName(sender.id ?? sender.iri)}`
      + `_to_${localName(receiver.id ?? receiver.iri)}`);
    return home.createMessageExchange(id, sender, receiver, message);
  }

  /** @internal Only take the condition along if no other transition uses it. */
  override _dependents(): PassElement[] {
    const condition = this.condition;
    if (condition && condition._subjectsWith(SP.hasTransitionCondition, Transition).length === 1) return [condition];
    return [];
  }
}

// ---------------------------------------------------------------- messages

export class MessageSpecification extends PassElement {
  get payloads(): PassElement[] {
    return this._objects(SP.containsPayloadDescription, PassElement);
  }

  get exchanges(): MessageExchange[] {
    return this._subjectsWith(SP.hasMessageType, MessageExchange);
  }

  /** @internal */
  override _dependents(): PassElement[] {
    return union(this.exchanges, this.payloads);
  }
}

export class MessageExchange extends PassElement {
  get sender(): Subject | undefined {
    return union(this._objects(SP.hasSender, Subject), this._subjectsWith(SP.hasOutgoingMessageExchange, Subject))[0];
  }

  set sender(sender: Subject | undefined) {
    if (sender) this._own(sender);
    this._removeAll(SP.hasSender);
    this._removeIncoming(SP.hasOutgoingMessageExchange);
    if (sender) this._link(SP.hasSender, sender);
  }

  get receiver(): Subject | undefined {
    return union(this._objects(SP.hasReceiver, Subject), this._subjectsWith(SP.hasIncomingMessageExchange, Subject))[0];
  }

  set receiver(receiver: Subject | undefined) {
    if (receiver) this._own(receiver);
    this._removeAll(SP.hasReceiver);
    this._removeIncoming(SP.hasIncomingMessageExchange);
    if (receiver) this._link(SP.hasReceiver, receiver);
  }

  get messageType(): MessageSpecification | undefined {
    return this._object(SP.hasMessageType, MessageSpecification);
  }

  set messageType(message: MessageSpecification | undefined) {
    this._setLink(SP.hasMessageType, message);
  }
}

/** Which view class an element gets: the one registered for its most specific type. */
export const VIEW_TYPES: readonly (readonly [string, new (doc: PassDocument, iri: string) => PassElement])[] = [
  [SP.PASSProcessModel, ProcessModel],
  [Alps.ModelLayer, ModelLayer],
  [SP.Subject, Subject],
  [SP.SubjectBehavior, SubjectBehavior],
  [SP.State, State],
  [SP.Transition, Transition],
  [SP.TransitionCondition, TransitionCondition],
  [SP.MessageExchange, MessageExchange],
  [SP.MessageSpecification, MessageSpecification],
];

// ---------------------------------------------------------------- helpers

function classOf<K>(table: readonly (readonly [K, string])[], kind: K): string {
  return table.find(([k]) => k === kind)![1];
}

function unique<E extends PassElement>(elements: E[]): E[] {
  const map = new Map<string, E>();
  for (const e of elements) if (!map.has(e.iri)) map.set(e.iri, e);
  return [...map.values()].sort(byIri);
}

function union<E extends PassElement>(...lists: E[][]): E[] {
  return unique(lists.flat());
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function localName(text: string): string {
  return text.slice(Math.max(text.lastIndexOf("#"), text.lastIndexOf("/")) + 1);
}

export type { Term };
