/**
 * Snapshots: immutable plain copies of a process model for fast runtime use (port of alps.java.api's snapshot layer).
 *
 * A snapshot holds objects that point to each other directly (`state.outgoingTransitions`, `transition.target`,
 * `transition.partner`, ...): no RDF, no inference and no lookups in a graph. That is meant for programs that read a
 * model many times, such as a workflow engine or a simulator.
 *
 * Create one with `model.snapshot()`. It copies subjects, behaviors, states, transitions (with what their conditions
 * say), message specifications and message exchanges, each with its ID, labels, comment, stated types and literal
 * values. It does not change when the document changes afterwards: take a new snapshot then. Lists are sorted by IRI,
 * so the same model always gives the same order. Layers are flattened: the snapshot holds the elements of all layers
 * of the model. Links to elements outside the model are left empty (undefined).
 */

import {
  type AlpsTransitionType,
  type BehaviorKind,
  MessageExchange,
  MessageSpecification,
  type PassElement,
  type ProcessModel,
  State,
  StateKind,
  Subject,
  SubjectBehavior,
  type SubjectKind,
  Transition,
  TransitionKind,
} from "./elements.js";

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- durations

const NANOS = 1_000_000_000n;
const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;

/** The value if it fits a Java long; else a RangeError (where Java's exact arithmetic throws). */
function long(value: bigint): bigint {
  if (value < LONG_MIN || value > LONG_MAX) throw new RangeError("beyond a Java long");
  return value;
}

const floorDiv = (a: bigint, b: bigint) => (a >= 0n ? a / b : -((-a + b - 1n) / b));
const floorMod = (a: bigint, b: bigint) => a - floorDiv(a, b) * b;

/**
 * A day-time duration with nanosecond precision, read like Java's `Duration.parse` and written like
 * `Duration.toString` (PT2H30M, PT48H, PT1.5S), so all libraries agree on timeouts.
 */
export class DayTimeDuration {
  private constructor(
    /** The whole duration in nanoseconds. */
    readonly nanoseconds: bigint,
  ) {}

  /** The duration in milliseconds (fractions of a millisecond kept as decimals). */
  get milliseconds(): number {
    return Number(this.nanoseconds) / 1e6;
  }

  get seconds(): number {
    return Number(this.nanoseconds) / 1e9;
  }

  /**
   * A day-time duration (PT5M, P1DT2H); undefined if it cannot be read that way (year-month durations such as P1M,
   * invalid values, or values Java's `Duration.parse` refuses because a number or a step of its arithmetic leaves
   * the range of a long of seconds: FORMAT.md in alps.conformance).
   */
  static parse(text: string): DayTimeDuration | undefined {
    const m = /^([-+]?)P(?:([-+]?[0-9]+)D)?(T(?:([-+]?[0-9]+)H)?(?:([-+]?[0-9]+)M)?(?:([-+]?[0-9]+)(?:[.,]([0-9]{0,9}))?S)?)?$/i.exec(text);
    if (!m || !(m[2] || m[4] || m[5] || m[6])) return undefined;
    if (m[3] !== undefined && !(m[4] || m[5] || m[6])) return undefined; // "P1DT": a T must be followed by a part
    try {
      const part = (s: string | undefined, unit: bigint) => (s ? long(long(BigInt(s.replace(/^\+/, ""))) * unit) : 0n);
      let seconds = long(part(m[2], 86400n) + long(part(m[4], 3600n) + long(part(m[5], 60n) + part(m[6], 1n))));
      let nanos = m[7] ? BigInt((m[7] + "000000000").slice(0, 9)) : 0n;
      if ((m[6] ?? "").startsWith("-")) nanos = -nanos;
      [seconds, nanos] = [long(seconds + floorDiv(nanos, NANOS)), floorMod(nanos, NANOS)]; // ofSeconds
      if (m[1] === "-") {
        // negated(): exact; the whole seconds, truncated, must fit a long; then ofSeconds
        const total = -(seconds * NANOS + nanos);
        const whole = long(total / NANOS); // bigint division truncates
        const rest = total - whole * NANOS;
        [seconds, nanos] = [long(whole + floorDiv(rest, NANOS)), floorMod(rest, NANOS)];
      }
      return new DayTimeDuration(seconds * NANOS + nanos);
    } catch (e) {
      if (e instanceof RangeError) return undefined;
      throw e;
    }
  }

  toString(): string {
    const n = this.nanoseconds;
    if (n === 0n) return "PT0S";
    const sign = n < 0n ? "-" : "";
    const abs = n < 0n ? -n : n;
    const hours = abs / 3_600_000_000_000n;
    const minutes = (abs / 60_000_000_000n) % 60n;
    const seconds = (abs / 1_000_000_000n) % 60n;
    const fraction = abs % 1_000_000_000n;
    let text = "PT";
    if (hours) text += `${sign}${hours}H`;
    if (minutes) text += `${sign}${minutes}M`;
    if (seconds || fraction) {
      text += `${sign}${seconds}` + (fraction ? "." + fraction.toString().padStart(9, "0").replace(/0+$/, "") : "") + "S";
    }
    return text;
  }
}

// ---------------------------------------------------------------- elements

/** What every element of a snapshot has. */
export class ElementSnapshot {
  readonly iri: string;
  /** The model component ID (hasModelComponentID). */
  readonly id: string | undefined;
  /** The hasModelComponentComment value. */
  readonly comment: string | undefined;
  /** The types stated in the model (not inferred ones). */
  readonly typeIris: ReadonlySet<string>;
  private readonly _labels: ReadonlyMap<string, string>;
  private readonly _literals: ReadonlyMap<string, readonly string[]>;

  /** @internal */
  constructor(source: PassElement) {
    this.iri = source.iri;
    this.id = source.id;
    this.comment = source.comment;
    this.typeIris = source.typeIris;
    this._labels = source.labels;
    this._literals = source.literals();
  }

  /** The label to show: English if present, else untagged, else any (the same rule as PassElement.label). */
  get label(): string | undefined {
    const labels = [...this._labels].sort(([a], [b]) => cmp(a, b));
    const en = labels.find(([lang]) => lang === "en" || lang.startsWith("en-"));
    if (en) return en[1];
    return this._labels.get("") ?? labels[0]?.[1];
  }

  /** All labels by language tag ('' for none); a copy. */
  get labels(): Map<string, string> {
    return new Map(this._labels);
  }

  /** All literal values stated for the element, by property IRI, such as SimpleSim values; a copy. */
  get literals(): Map<string, string[]> {
    return new Map([...this._literals].map(([p, v]) => [p, [...v]]));
  }

  /** The first literal value of a property. */
  value(propertyIri: string): string | undefined {
    return this._literals.get(propertyIri)?.[0];
  }

  /** The ID if there is one, else the last part of the IRI: a short name for messages and logs. */
  get name(): string {
    if (this.id !== undefined) return this.id;
    const cut = Math.max(this.iri.lastIndexOf("#"), this.iri.lastIndexOf("/"));
    return cut >= 0 && cut < this.iri.length - 1 ? this.iri.slice(cut + 1) : this.iri;
  }

  toString(): string {
    return `${this.constructor.name.replace(/Snapshot$/, "")} ${this.name}`;
  }
}

export class SubjectSnapshot extends ElementSnapshot {
  readonly kind: SubjectKind;
  readonly isStartSubject: boolean;
  readonly isMultiSubject: boolean;
  readonly isAbstract: boolean;
  /** The maximum number of instances, if the model states one. */
  readonly maximumInstances: number | undefined;
  /** All behaviors of the subject: base, guard, macro and extension behaviors. */
  readonly behaviors: readonly SubjectBehaviorSnapshot[] = [];
  /** The behavior the subject starts in. */
  readonly baseBehavior: SubjectBehaviorSnapshot | undefined;
  /** Message exchanges in which this subject is the receiver. */
  readonly incomingMessageExchanges: readonly MessageExchangeSnapshot[] = [];
  /** Message exchanges in which this subject is the sender. */
  readonly outgoingMessageExchanges: readonly MessageExchangeSnapshot[] = [];
  /** For an interface subject: the fully specified subject it stands for, if it is in the same snapshot. */
  readonly referencedSubject: SubjectSnapshot | undefined;
  /** For a subject extension (ALPS): the subject it extends, if it is in the same snapshot. */
  readonly extendedSubject: SubjectSnapshot | undefined;

  /** @internal */
  constructor(source: Subject) {
    super(source);
    this.kind = source.kind;
    this.isStartSubject = source.isStartSubject;
    this.isMultiSubject = source.isMultiSubject;
    this.isAbstract = source.isAbstract;
    this.maximumInstances = source.maximumInstances;
  }
}

export class SubjectBehaviorSnapshot extends ElementSnapshot {
  readonly kind: BehaviorKind;
  readonly priority: number | undefined;
  /** The subject the behavior belongs to (the extension, if the subject it extends lists the behavior too). */
  readonly subject: SubjectSnapshot | undefined;
  /** @internal All subjects that list the behavior: an extension and the subject it extends may both do. */
  readonly _owners: readonly SubjectSnapshot[] = [];
  readonly states: readonly StateSnapshot[] = [];
  readonly transitions: readonly TransitionSnapshot[] = [];
  /** Where an instance of the behavior starts. */
  readonly initialState: StateSnapshot | undefined;
  readonly endStates: readonly StateSnapshot[] = [];

  /** @internal */
  constructor(source: SubjectBehavior) {
    super(source);
    this.kind = source.kind;
    this.priority = source.priority;
  }

  /** The state with the given ID. */
  state(id: string): StateSnapshot | undefined {
    return this.states.find((s) => s.id === id);
  }
}

export class StateSnapshot extends ElementSnapshot {
  readonly kind: StateKind;
  readonly isInitialState: boolean;
  readonly isEndState: boolean;
  /** The IRI of the state's function specification (what a do state does), if any. */
  readonly functionSpecificationIri: string | undefined;
  readonly behavior: SubjectBehaviorSnapshot | undefined;
  /** Transitions leaving this state: the choices an instance in this state has. */
  readonly outgoingTransitions: readonly TransitionSnapshot[] = [];
  readonly incomingTransitions: readonly TransitionSnapshot[] = [];
  /** For a macro state: the macro behavior it runs, if it is in the same snapshot. */
  readonly macroBehavior: SubjectBehaviorSnapshot | undefined;
  /** States inside this one (the paths of a choice segment, the states of a path or group state). */
  readonly innerStates: readonly StateSnapshot[] = [];
  /** For a choice segment path: the state its inner flow starts in. */
  readonly initialInnerState: StateSnapshot | undefined;
  /** The state this one is inside (a choice segment path, choice segment or group state), if any. */
  readonly containingState: StateSnapshot | undefined;

  /** @internal */
  constructor(source: State) {
    super(source);
    this.kind = source.kind;
    this.isInitialState = source.isInitialState;
    this.isEndState = source.isEndState;
    this.functionSpecificationIri = source.functionSpecification?.iri;
  }

  get isSend(): boolean {
    return this.kind === StateKind.SEND;
  }

  get isReceive(): boolean {
    return this.kind === StateKind.RECEIVE;
  }

  get isDo(): boolean {
    return this.kind === StateKind.DO;
  }
}

export class TransitionSnapshot extends ElementSnapshot {
  readonly kind: TransitionKind;
  readonly alpsType: AlpsTransitionType;
  readonly priority: number | undefined;
  /** For a time transition: the timeout as written in the model (an ISO 8601 duration or a date). */
  readonly timeout: string | undefined;
  readonly behavior: SubjectBehaviorSnapshot | undefined;
  readonly source: StateSnapshot | undefined;
  readonly target: StateSnapshot | undefined;
  /** For a send or receive transition: the message sent or received. */
  readonly messageType: MessageSpecificationSnapshot | undefined;
  /** For a send transition the receiver, for a receive transition the sender. */
  readonly partner: SubjectSnapshot | undefined;
  /** The message exchange the condition refers to, if it states one. */
  readonly messageExchange: MessageExchangeSnapshot | undefined;

  /** @internal */
  constructor(source: Transition) {
    super(source);
    this.kind = source.kind;
    this.alpsType = source.alpsType;
    this.priority = source.priority;
    this.timeout = source.timeout;
  }

  get isSend(): boolean {
    return this.kind === TransitionKind.SEND;
  }

  get isReceive(): boolean {
    return this.kind === TransitionKind.RECEIVE;
  }

  /**
   * The timeout as a duration, if it is a day-time duration (PT5M, P1DT2H); undefined for year-month durations (P1M)
   * and values that are no duration.
   */
  get timeoutDuration(): DayTimeDuration | undefined {
    return this.timeout === undefined ? undefined : DayTimeDuration.parse(this.timeout);
  }
}

export class MessageSpecificationSnapshot extends ElementSnapshot {
  /** The IRIs of the message's payload descriptions. */
  readonly payloadIris: readonly string[];

  /** @internal */
  constructor(source: MessageSpecification) {
    super(source);
    this.payloadIris = Object.freeze(source.payloads.map((p) => p.iri));
  }
}

export class MessageExchangeSnapshot extends ElementSnapshot {
  readonly sender: SubjectSnapshot | undefined;
  readonly receiver: SubjectSnapshot | undefined;
  readonly messageType: MessageSpecificationSnapshot | undefined;
}

// ---------------------------------------------------------------- the snapshot

/** An immutable copy of one process model. Create one with `model.snapshot()`. */
export class ProcessSnapshot {
  readonly iri: string;
  readonly id: string | undefined;
  readonly subjects: readonly SubjectSnapshot[];
  /** The subjects an instance of the process starts with. */
  readonly startSubjects: readonly SubjectSnapshot[];
  readonly messageSpecifications: readonly MessageSpecificationSnapshot[];
  readonly messageExchanges: readonly MessageExchangeSnapshot[];
  private readonly byIri: ReadonlyMap<string, ElementSnapshot>;

  /** @internal */
  constructor(model: ProcessModel) {
    const b = new Builder(model);
    this.iri = model.iri;
    this.id = model.id;
    this.subjects = sorted(b.subjects);
    this.startSubjects = all(model.startSubjects, b.subjects);
    this.messageSpecifications = sorted(b.messages);
    this.messageExchanges = sorted(b.exchanges);
    this.byIri = b.byIri;
    for (const e of b.byIri.values()) Object.freeze(e);
    Object.freeze(this);
  }

  /** How many elements the snapshot holds. */
  get size(): number {
    return this.byIri.size;
  }

  /** Any element of the snapshot by IRI, optionally only of one kind, e.g. element(iri, StateSnapshot). */
  element<T extends ElementSnapshot = ElementSnapshot>(iri: string,
    kind?: abstract new (...args: never[]) => T): T | undefined {
    const found = this.byIri.get(iri);
    return found && (!kind || found instanceof kind) ? found as T : undefined;
  }

  /** The subject with the given ID. */
  subject(id: string): SubjectSnapshot | undefined {
    return this.subjects.find((s) => s.id === id);
  }

  /** The message specification with the given ID. */
  messageSpecification(id: string): MessageSpecificationSnapshot | undefined {
    return this.messageSpecifications.find((m) => m.id === id);
  }

  /**
   * The receive transitions that can take the message a send transition sends: in the behaviors of its receiver,
   * receiving the same message from the sending subject (or from any sender, if they name none).
   */
  matchingReceives(send: TransitionSnapshot): TransitionSnapshot[] {
    return this.counterparts(send, (t) => t.isReceive);
  }

  /** The send transitions whose message a receive transition can take (see matchingReceives). */
  matchingSends(receive: TransitionSnapshot): TransitionSnapshot[] {
    return this.counterparts(receive, (t) => t.isSend);
  }

  private counterparts(t: TransitionSnapshot, kind: (t: TransitionSnapshot) => boolean): TransitionSnapshot[] {
    const own = t.behavior?._owners;
    if (!t.partner || !t.messageType || !own?.length) return [];
    return t.partner.behaviors.flatMap((b) => b.transitions.filter((other) => kind(other)
      && other.messageType === t.messageType && (!other.partner || own.some((s) => same(other.partner!, s)))));
  }

  toString(): string {
    return `ProcessSnapshot ${this.id ?? this.iri} (${this.subjects.length} subjects, ${this.size} elements)`;
  }
}

function same(a: SubjectSnapshot, b: SubjectSnapshot): boolean {
  return a === b || a.referencedSubject === b || b.referencedSubject === a;
}

function sorted<T extends ElementSnapshot>(snaps: Map<string, T>): readonly T[] {
  return Object.freeze([...snaps.values()].sort((a, b) => cmp(a.iri, b.iri)));
}

function all<T extends ElementSnapshot>(views: readonly PassElement[], snaps: Map<string, T>): readonly T[] {
  const found = new Map<string, T>();
  for (const v of views) {
    const s = snaps.get(v.iri);
    if (s) found.set(s.iri, s);
  }
  return sorted(found);
}

function one<T extends ElementSnapshot>(view: PassElement | undefined, snaps: Map<string, T>): T | undefined {
  return view ? snaps.get(view.iri) : undefined;
}

/** Sets a link of a snapshot that is still being built (the fields are read-only to everyone else). */
function link<T extends object>(target: T, values: { [K in keyof T]?: T[K] }): void {
  Object.assign(target, values);
}

/** Copies the model in two passes: first every element, then the links between them. */
class Builder {
  readonly byIri = new Map<string, ElementSnapshot>();
  readonly subjects: Map<string, SubjectSnapshot>;
  readonly behaviors: Map<string, SubjectBehaviorSnapshot>;
  readonly states: Map<string, StateSnapshot>;
  readonly transitions: Map<string, TransitionSnapshot>;
  readonly messages: Map<string, MessageSpecificationSnapshot>;
  readonly exchanges: Map<string, MessageExchangeSnapshot>;

  constructor(model: ProcessModel) {
    const subjectViews = model.elements(Subject);
    const behaviorViews = model.elements(SubjectBehavior);
    const stateViews = model.elements(State);
    const transitionViews = model.elements(Transition);
    const messageViews = model.elements(MessageSpecification);
    const exchangeViews = model.elements(MessageExchange);
    this.subjects = this.copy(subjectViews, (v) => new SubjectSnapshot(v));
    this.behaviors = this.copy(behaviorViews, (v) => new SubjectBehaviorSnapshot(v));
    this.states = this.copy(stateViews, (v) => new StateSnapshot(v));
    this.transitions = this.copy(transitionViews, (v) => new TransitionSnapshot(v));
    this.messages = this.copy(messageViews, (v) => new MessageSpecificationSnapshot(v));
    this.exchanges = this.copy(exchangeViews, (v) => new MessageExchangeSnapshot(v));

    for (const s of subjectViews) {
      const snap = this.subjects.get(s.iri);
      if (!snap) continue;
      link(snap, {
        behaviors: all(s.behaviors, this.behaviors),
        baseBehavior: one(s.baseBehavior, this.behaviors),
        incomingMessageExchanges: all(s.incomingMessageExchanges, this.exchanges),
        outgoingMessageExchanges: all(s.outgoingMessageExchanges, this.exchanges),
        referencedSubject: one(s.referencedSubject, this.subjects),
        extendedSubject: one(s.extendedSubject, this.subjects),
      });
    }
    for (const b of behaviorViews) {
      const snap = this.behaviors.get(b.iri);
      if (!snap) continue;
      link(snap, {
        subject: one(b.subject, this.subjects),
        _owners: all(b._owners(), this.subjects),
        states: all(b.states, this.states),
        transitions: all(b.transitions, this.transitions),
        initialState: one(b.initialState, this.states),
        endStates: all(b.endStates, this.states),
      });
    }
    for (const st of stateViews) {
      const snap = this.states.get(st.iri);
      if (!snap) continue;
      link(snap, {
        behavior: one(st.behavior, this.behaviors),
        outgoingTransitions: all(st.outgoingTransitions, this.transitions),
        incomingTransitions: all(st.incomingTransitions, this.transitions),
        macroBehavior: one(st.macroBehavior, this.behaviors),
        innerStates: all(st.innerStates, this.states),
        initialInnerState: one(st.initialInnerState, this.states),
        containingState: one(st.containers.find((c) => c instanceof State), this.states),
      });
    }
    for (const t of transitionViews) {
      const snap = this.transitions.get(t.iri);
      if (!snap) continue;
      link(snap, {
        behavior: one(t.behavior, this.behaviors),
        source: one(t.source, this.states),
        target: one(t.target, this.states),
        messageType: one(t.messageType, this.messages),
        partner: one(t.partner, this.subjects),
        messageExchange: one(t.condition?.messageExchange, this.exchanges),
      });
    }
    for (const x of exchangeViews) {
      const snap = this.exchanges.get(x.iri);
      if (!snap) continue;
      link(snap, {
        sender: one(x.sender, this.subjects),
        receiver: one(x.receiver, this.subjects),
        messageType: one(x.messageType, this.messages),
      });
    }
  }

  private copy<V extends PassElement, S extends ElementSnapshot>(views: V[], factory: (v: V) => S): Map<string, S> {
    const result = new Map<string, S>();
    for (const v of views) {
      if (this.byIri.has(v.iri)) continue; // an element with two kinds keeps the first
      const snap = factory(v);
      result.set(v.iri, snap);
      this.byIri.set(v.iri, snap);
    }
    return result;
  }
}
