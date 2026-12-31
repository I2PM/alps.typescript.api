import {
  BehaviorKind, type ModelLayer, type PassElement, type ProcessModel, State, StateKind, Subject, SubjectBehavior, SubjectKind,
} from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { AdditionalGuards } from "./additionalGuards.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { Context } from "./context.js";
import { type CompleteExchange, Exchange, ExchangeType } from "./exchange.js";
import { Groups } from "./groups.js";
import { Guard, GuardStatus } from "./guard.js";
import { KeyedSet, cmp, computeIfAbsent } from "./java.js";
import { Match } from "./messages.js";
import { Mode } from "./mode.js";
import { Names } from "./names.js";
import { Severity } from "./severity.js";

/** A communication channel or restriction between two subjects. */
class Pair {
  constructor(readonly element: PassElement, readonly one: string, readonly other: string) {}

  connects(a: string, b: string): boolean {
    return this.one === a && this.other === b || this.one === b && this.other === a;
  }
}

/** The subject level: which subject implements which, and the messages between them (rules M2, M6, S1 to S8). */
export class SubjectCheck {
  private readonly xSubjects = new Map<string, Subject>();
  private readonly ySubjects: Subject[] = [];
  /** IRI of a subject of X to the subjects of Y that implement it. */
  private readonly implementers = new Map<string, Subject[]>();
  /** IRI of a subject of Y to the subjects of X it implements. */
  private readonly implemented = new Map<string, Subject[]>();
  private groups!: Groups;
  /** IRIs of the subjects of X that several subjects of Y share (rule S10). */
  private readonly split = new Set<string>();
  private xExchanges: CompleteExchange[] = [];
  private yExchanges: CompleteExchange[] = [];
  private restrictions: Pair[] = [];
  private channels: Pair[] = [];

  constructor(private readonly context: Context) {}

  run(): void {
    const { context } = this;
    context.checkSupport(context.x);
    context.checkSupport(context.y);
    context.checkLinks();
    context.checkCalls();
    context.checkProvidedLinks();
    this.checkPriorities(context.x, true);
    this.checkPriorities(context.y, false);
    this.checkDeactivated(context.x, true);
    this.checkDeactivated(context.y, false);
    context.messages.checkParents();
    for (const s of subjectsOf(context.x)) if (this.isSupported(s, true)) this.xSubjects.set(s.iri, s);
    for (const s of subjectsOf(context.y)) if (this.isSupported(s, false)) this.ySubjects.push(s);
    for (const iri of this.xSubjects.keys()) this.implementers.set(iri, []);
    for (const y of this.ySubjects) {
      const targets = [...Context.implemented(y)].map((iri) => this.xSubjects.get(iri)).filter((s) => s !== undefined);
      this.implemented.set(y.iri, targets);
      for (const x of targets) this.implementers.get(x.iri)!.push(y);
    }
    this.xExchanges = this.complete(Exchange.of(context.x), true);
    this.yExchanges = Groups.expand(this.complete(Exchange.of(context.y), false));
    for (const x of this.xSubjects.values()) if (this.isSplit(x)) this.split.add(x.iri);
    this.groups = new Groups(this.xSubjects.values(), this.ySubjects, this.implementers, this.implemented, this.split);
    this.restrictions = this.pairs(Alps.CommunicationRestriction);
    this.channels = this.pairs(Alps.CommunicationChannel);

    this.checkSpecification();
    if ([...this.implementers.values()].every((ys) => ys.length === 0)) {
      if (context.x.subjects.length === 0) {
        context.notSupported(true, context.x, `The specification ${Names.quoted(context.x)} has no subjects.`);
      } else if (this.xSubjects.size) {
        context.error("M1", context.x, context.y, `No subject of ${Names.quoted(context.y)} implements a subject of ${Names.quoted(context.x)}.`);
      }
      return;
    }
    for (const x of this.xSubjects.values()) this.checkSubject(x);
    for (const y of this.ySubjects) this.checkMerging(y);
    for (const e of this.xExchanges) this.checkRequired(e);
    this.checkAdditionalMessages();
    this.checkRestrictions();
    this.checkChannels();
    this.checkBehaviors();
  }

  private isSupported(s: Subject, spec: boolean): boolean {
    const extended = s.extendedSubject;
    if (SubjectCheck.isProvider(s)) {
      const behaviors = s.behaviors;
      const guard = behaviors.length === 0 || behaviors.some(Guard.isGuard);
      if (guard && (!extended || SubjectCheck.isProvider(extended))) {
        this.context.notSupported(spec, s, `The guard extension ${Names.quoted(s)}${
          extended ? " extends another extension, which is not supported yet." : " extends no available subject."}`);
      }
      return false; // what counts is who calls the macro or is guarded
    }
    if (s.kind === SubjectKind.EXTENSION) return false; // could not be combined with its subject, which is reported (E1)
    if (s.hasType(Alps.SystemInterfaceSubject)) {
      const m = s.members.find((member) => member.kind !== SubjectKind.INTERFACE);
      if (m) {
        this.context.add("S9", spec ? Severity.SPECIFICATION_ERROR : Severity.ERROR, spec ? s : undefined, spec ? undefined : s,
          `The system interface ${Names.quoted(s)} contains ${Names.quoted(m)}, which is not an interface subject. Only a subject group`
          + " may contain it.");
      }
    }
    return true;
  }

  /** Whether a subject only provides a macro or guard. Visio writes such extensions as plain extensions. */
  static isProvider(s: Subject): boolean {
    const kind = s.kind;
    if (kind === SubjectKind.MACRO_EXTENSION || kind === SubjectKind.STAND_ALONE_MACRO || kind === SubjectKind.GUARD_EXTENSION) return true;
    if (kind !== SubjectKind.EXTENSION) return false;
    const behaviors = s.behaviors;
    return behaviors.length > 0 && behaviors.every(Context.isProvided);
  }

  private complete(all: readonly Exchange[], spec: boolean): CompleteExchange[] {
    for (const e of all) {
      if (!e.isComplete()) {
        this.context.notSupported(spec, e.element, `The message exchange ${Names.quoted(e.element)} has no sender or no receiver.`);
      }
    }
    return all.filter((e) => e.isComplete())
      .map((e) => new Exchange(e.element, e.type, ownerOf(e.sender), ownerOf(e.receiver), e.message) as CompleteExchange);
  }

  private pairs(type: string): Pair[] {
    const result: Pair[] = [];
    for (const e of this.context.x.elements()) {
      if (!e.hasType(type)) continue;
      const ends = [...new Set([StandardPass.hasCorrespondent, StandardPass.hasSender, StandardPass.hasReceiver]
        .flatMap((p) => e.related(p).map((s) => s.iri)))];
      if (ends.length === 2) result.push(new Pair(e, ends[0], ends[1]));
      else this.context.notSupported(true, e, `${Names.quoted(e)} does not connect exactly two subjects.`);
    }
    return result;
  }

  private checkSpecification(): void {
    for (const r of this.restrictions) {
      const channel = this.channels.some((c) => c.connects(r.one, r.other));
      if (channel || Groups.expand(this.xExchanges).some((e) => e.connects(r.one, r.other))) {
        this.context.add("S6", Severity.SPECIFICATION_ERROR, r.element, undefined, `The communication restriction ${
          Names.quoted(r.element)} forbids what a ${channel ? "communication channel" : "message exchange"} between the same subjects describes.`);
      }
    }
  }

  // ---------------------------------------------------------------- subjects

  /**
   * Whether several subjects of Y share a subject of X (rule S10). An interface subject may always be shared. An
   * abstract one with a behavior is shared if its implementers do not all implement the same states of it; otherwise
   * each of them is a complete implementation of its own.
   */
  private isSplit(x: Subject): boolean {
    if (x.kind === SubjectKind.INTERFACE) return true;
    const ys = this.implementers.get(x.iri)!;
    if (!x.isAbstract) return false;
    if (ys.some((y) => Groups.content(y).size > 0)) return true;
    if (ys.length < 2) return false;
    const all = new Set(mainStates(x).map((s) => s.iri));
    if (all.size === 0) return true;
    const parts = new KeyedSet<string[]>((part) => part.join(" "));
    for (const y of ys) {
      if (!isDescribed(y)) continue;
      const part = new Set(mainStates(y).flatMap((s) => [...Context.implemented(s)]).filter((iri) => all.has(iri)));
      parts.add([...part].sort(cmp));
    }
    const othersElsewhere = ys.some((y) => !isDescribed(y));
    return parts.size > 1 || parts.size === 1 && othersElsewhere && !parts.has([...all].sort(cmp));
  }

  /** Rule S10: a normal subject must not be split up over the subjects of a group. */
  private checkSplitting(x: Subject, group: Subject): void {
    const inside = [...Groups.content(group)].filter((s) => !Groups.isGroup(s)).length;
    if (x.kind === SubjectKind.INTERFACE || x.isAbstract || inside < 2) return;
    this.context.error("S10", x, group, `The group ${Names.quoted(group)} with ${inside} subjects implements ${Names.quoted(x)}. Only`
      + " interface and abstract subjects may be split up.");
  }

  private described(x: PassElement): Subject[] {
    return [...this.groups.implementers(x)].filter(isDescribed);
  }

  private checkSubject(x: Subject): void {
    const { context } = this;
    const ys = this.implementers.get(x.iri)!;
    const content = Groups.content(x);
    if (this.groups.implementers(x).size === 0) {
      const needed = this.xExchanges.find((e) => e.sender.iri === x.iri && this.described(e.receiver).length > 0
        || e.receiver.iri === x.iri && this.described(e.sender).length > 0);
      if (needed) {
        context.error("M6", x, undefined, `No subject implements ${Names.quoted(x)}, although it exchanges ${needed.messageName} with a`
          + " subject whose behavior is described.");
      } else if (content.size === 0) {
        context.add("M6", Severity.NOTE, x, undefined, `The subject ${Names.quoted(x)} is not covered.`);
      }
      return;
    }
    if (Groups.isGroup(x)) {
      if (x.isFinalized && content.size) this.checkContent(x, content, ys);
      return;
    }
    for (const y of ys) {
      if (Groups.isGroup(y)) this.checkSplitting(x, y);
      else this.checkImplementer(x, y, ys);
    }
  }

  private checkImplementer(x: Subject, y: Subject, ys: readonly Subject[]): void {
    const { context } = this;
    const described = isDescribed(y);
    if (x.kind === SubjectKind.FULLY_SPECIFIED && !x.isAbstract && described && y.isAbstract) {
      context.error("S1", x, y, `The abstract subject ${Names.quoted(y)} cannot implement the fully specified subject ${Names.quoted(x)}.`);
    }
    if (isSingle(x) && isMulti(y)) {
      context.error("S1", x, y, `${Names.quoted(y)} may have several instances, but ${Names.quoted(x)} is a single subject.`);
    }
    if (isMulti(x) && !isMulti(y) && !this.implemented.get(y.iri)!.some(isSingle)) {
      context.error("S1", x, y, `${Names.quoted(y)} is not a multi-subject, but ${Names.quoted(x)} is one.`);
    }
    const most = x.maximumInstances;
    const own = y.maximumInstances;
    if (isMulti(x) && isMulti(y) && most !== undefined && (own === undefined || own > most)) {
      context.add("S1", Severity.WARNING, x, y, `${Names.quoted(y)} may have more instances than ${Names.quoted(x)} (at most ${most}).`);
    }
    if (x.isStartSubject && described) {
      // If the subject is split up, one part that can start is enough.
      const anotherStarts = this.split.has(x.iri) && ys.some((other) => !beginsWithReceive(other));
      const s = anotherStarts ? undefined : beginsWithReceive(y);
      if (s) context.error("S1", x, y, `The start subject ${Names.quoted(y)} begins with the receive state ${Names.quoted(s)}.`);
    }
  }

  /** Rule S9: a finalized group gets no additional subjects. */
  private checkContent(x: Subject, content: ReadonlySet<Subject>, ys: readonly Subject[]): void {
    for (const y of new Set([...ys, ...ys.flatMap((g) => [...Groups.content(g)])])) {
      if (Groups.isGroup(y) || this.implemented.get(y.iri)?.some((s) => content.has(s))) continue;
      this.context.error("S9", x, y, `The group ${Names.quoted(x)} is finalized, but ${Names.quoted(y)} is an additional subject in it.`);
    }
  }

  private checkMerging(y: Subject): void {
    const { context } = this;
    const all = this.implemented.get(y.iri)!;
    // A group together with a subject in it is no merging.
    const xs = all.filter((x) => ![...Groups.content(x)].some((s) => all.includes(s)));
    if (xs.length < 2) return;
    const start = `${Names.quoted(y)} implements several subjects, but `;
    for (const x of xs) {
      if (x.isFinalized) {
        context.error("S5", x, y, `${start}${Names.quoted(x)} is finalized.`);
      } else if (!x.isAbstract && x.kind !== SubjectKind.INTERFACE) {
        context.error("S7", x, y, `${start}${Names.quoted(x)} is neither abstract nor an interface subject.`);
      }
    }
    for (let i = 0; i < xs.length; i++) {
      for (let j = i + 1; j < xs.length; j++) {
        const a = xs[i];
        const b = xs[j];
        const both = `${Names.quoted(a)} and ${Names.quoted(b)}`;
        for (const e of this.xExchanges) {
          if (e.type !== ExchangeType.ABSTRACT && e.connects(a.iri, b.iri)) {
            context.error("S7", e.element, y, `${start}the exchange of ${e.messageName} between ${both} is not abstract, so they must stay separate.`);
          }
        }
        for (const r of this.restrictions) {
          if (this.isIn(a, r.one) && this.isIn(b, r.other) || this.isIn(b, r.one) && this.isIn(a, r.other)) {
            context.error("S7", r.element, y, `${start}a communication restriction keeps ${both} apart.`);
          }
        }
      }
    }
  }

  /** Whether a subject of X is the given one or inside it. */
  private isIn(x: Subject, iri: string): boolean {
    const around = this.xSubjects.get(iri);
    return x.iri === iri || !!around && Groups.content(around).has(x);
  }

  // ---------------------------------------------------------------- messages

  /** Rules S2 to S4: the exchange must exist, for every described subject that takes part in it. */
  private checkRequired(x: CompleteExchange): void {
    const senders = this.groups.implementers(x.sender);
    const receivers = this.groups.implementers(x.receiver);
    if (!senders.size || !receivers.size) return; // reported with the subject
    if (![...senders, ...receivers].some(isDescribed)) {
      if (!this.yExchanges.some((e) => this.matches(e, x, senders, receivers) === Match.YES)) {
        this.context.add("M6", Severity.NOTE, x.element, undefined, `The exchange of ${x.messageName} from ${Names.quoted(x.sender)} to ${
          Names.quoted(x.receiver)} is not covered.`);
      }
      return;
    }
    for (const unit of this.groups.units(x.sender)) this.checkRequiredOf(x, unit, true, senders, receivers);
    for (const unit of this.groups.units(x.receiver)) this.checkRequiredOf(x, unit, false, senders, receivers);
  }

  /** One of the subjects in `unit` must take part in the exchange. */
  private checkRequiredOf(x: CompleteExchange, unit: ReadonlySet<Subject>, sends: boolean, senders: ReadonlySet<Subject>,
                          receivers: ReadonlySet<Subject>): void {
    const described = [...unit].filter(isDescribed);
    if (!described.length) return;
    // Merged: nothing to send if the exchange is abstract; otherwise checkMerging reports it. With a group on the other
    // side, the rest of the group still has to take part.
    if ([...unit].some((y) => {
      if (!(sends ? receivers : senders).has(y)) return false;
      if (x.type === ExchangeType.ABSTRACT) return true;
      const own = this.implemented.get(y.iri)!;
      return contains(own, x.sender) && contains(own, x.receiver);
    })) return;
    let best = Match.NO;
    for (const e of this.yExchanges) {
      if (!contains(unit, sends ? e.sender : e.receiver)) continue;
      const m = this.matches(e, x, senders, receivers);
      if (m === Match.YES || best === Match.NO) best = m;
    }
    if (best === Match.YES) return;
    const rule = x.type === ExchangeType.STANDARD ? "S2" : x.type === ExchangeType.ABSTRACT ? "S3" : "S4";
    const who = described.length === 1 ? `${Names.quoted(described[0])} does not ` : `None of ${described.map(Names.quoted).join(", ")} can `;
    const message = `${who}${sends ? "send" : "receive"} ${x.messageName}${sends ? ` to the subject that implements ${Names.quoted(x.receiver)}`
      : ` from the subject that implements ${Names.quoted(x.sender)}`}.`;
    this.missing(rule, x.element, described[0], message, best);
  }

  /** Reports a missing message; in open world mode not as an error if a message with an unknown parent may be it. */
  private missing(rule: string, x: PassElement, y: PassElement, message: string, match: Match): void {
    if (match === Match.UNKNOWN && this.context.mode === Mode.OPEN_WORLD) {
      this.context.add(rule, Severity.NOT_CHECKED, x, y, `${message} A message whose parent is in neither model may stand for it.`);
    } else {
      this.context.error(rule, x, y, message);
    }
  }

  private matches(y: CompleteExchange, x: CompleteExchange, senders: ReadonlySet<Subject>, receivers: ReadonlySet<Subject>): Match {
    if (!contains(senders, y.sender) || !contains(receivers, y.receiver)) return Match.NO;
    return this.context.messages.match(y.message, x.message);
  }

  /** Rules S4 and S5: no additional messages for finalized exchanges and finalized subjects. */
  private checkAdditionalMessages(): void {
    for (const y of this.yExchanges) {
      const from = this.groups.covered(y.sender);
      const to = this.groups.covered(y.receiver);
      const between = this.xExchanges.filter((x) => contains(from, x.sender) && contains(to, x.receiver));
      const closed = between.find((x) => x.type === ExchangeType.FINALIZED)?.element;
      const finalized = [...from, ...to].find((s) => s.isFinalized && Groups.content(s).size === 0 && !(from.includes(s) && to.includes(s)));
      const reason = closed ?? finalized;
      if (!reason) continue;
      let best = Match.NO;
      for (const x of between) {
        const m = this.context.messages.match(y.message, x.message);
        if (m === Match.YES || best === Match.NO) best = m;
      }
      if (best === Match.YES) continue;
      const message = `The message ${y.messageName} from ${Names.quoted(y.sender)} to ${Names.quoted(y.receiver)} is additional, but ${
        closed ? "the exchange " : ""}${Names.quoted(reason)} is finalized.`;
      this.missing(closed ? "S4" : "S5", reason, y.element, message, best);
    }
  }

  private checkRestrictions(): void {
    for (const r of this.restrictions) {
      for (const e of this.yExchanges) {
        if (this.implementsBoth(e, r)) {
          this.context.error("S6", r.element, e.element, `A communication restriction forbids the message ${e.messageName} from ${
            Names.quoted(e.sender)} to ${Names.quoted(e.receiver)}.`);
        }
      }
    }
  }

  private checkChannels(): void {
    for (const c of this.channels) {
      const one = this.xSubjects.get(c.one);
      const other = this.xSubjects.get(c.other);
      if (!one || !other) continue;
      const ones = this.groups.implementers(one);
      const others = this.groups.implementers(other);
      if (!ones.size || !others.size || [...ones].some((s) => others.has(s))) continue;
      if (!this.yExchanges.some((e) => this.implementsBoth(e, c))) {
        this.context.add("S8", Severity.NOTE, c.element, undefined, `The communication channel ${Names.quoted(c.element)} is not used.`);
      }
    }
  }

  private implementsBoth(e: CompleteExchange, p: Pair): boolean {
    const receivers = this.groups.covered(e.receiver);
    return this.groups.covered(e.sender).some((a) => receivers.some((b) => p.connects(a.iri, b.iri)));
  }

  // ---------------------------------------------------------------- behaviors

  private checkBehaviors(): void {
    const { context } = this;
    const subjects = [...this.xSubjects.values()];
    const partners = this.groups.partners(subjects);
    const exchanges = Groups.expand(this.xExchanges);
    for (const y of this.ySubjects) {
      const owned = new Set(this.groups.covered(y).flatMap((x) => x.behaviors.map((b) => b.iri)));
      for (const b of y.behaviors) if (!Context.isProvided(b)) this.checkStateLinks(b, owned);
    }
    const called = new Set(subjects.flatMap((x) => [...withMacros(x.behaviors), ...withMacros(Guard.all(x, context.x))]));
    for (const b of context.x.elements(SubjectBehavior)) {
      if (b.kind === BehaviorKind.MACRO && !called.has(b)) {
        context.add("B18", Severity.NOTE, b, undefined, `The macro ${Names.quoted(b)} is never called, so nothing follows from it.`);
      }
    }
    AdditionalGuards.checkPlaces(context, this.xSubjects,
      new Set(subjects.map((x) => SubjectCheck.mainBehavior(x)).filter((b) => b !== undefined)));
    for (const x of subjects) {
      for (const b of x.behaviors) this.reportOther(b, x, true);
      for (const y of this.implementers.get(x.iri)!) this.checkBehavior(x, y, partners, exchanges);
    }
  }

  private checkBehavior(x: Subject, y: Subject, partners: Map<string, Subject[]>, exchanges: readonly CompleteExchange[]): void {
    const { context } = this;
    const content = Groups.content(y);
    const xb = describedBehavior(x);
    if (!xb) {
      AdditionalGuards.checkWithoutBehavior(context, x, y);
      for (const inner of content) AdditionalGuards.checkWithoutBehavior(context, x, inner);
      if (Guard.of(x, context.x).length) {
        context.notSupported(true, x, `${Names.quoted(x)} has a guard, but no behavior that it could guard.`);
      }
      return;
    }
    const ys = this.implementers.get(x.iri)!;
    if (this.split.has(x.iri) && (ys.length > 1 || content.size)) {
      if (y === ys[0]) this.checkTogether(x, xb, partners, exchanges);
      return;
    }
    if (content.size) {
      if (content.size < 2) {
        context.notSupported(false, y, `The behavior of ${Names.quoted(x)} was not compared, because the group ${Names.quoted(y)}`
          + " implements it, not the subject inside.");
      }
      return; // otherwise reported by checkSplitting
    }
    if (!isDescribed(y)) {
      context.add("M6", Severity.NOTE, x, y, `The behavior of ${Names.quoted(x)} is not covered, because ${Names.quoted(y)} is an interface`
        + " subject.");
      return;
    }
    for (const b of y.behaviors) this.reportOther(b, y, false);
    const yb = describedBehavior(y);
    if (!yb) {
      context.error("M2", x, y, `${Names.quoted(y)} has no behavior, but ${Names.quoted(x)} has one.`);
      return;
    }
    new BehaviorCheck(context, partners, exchanges, x, [y], xb, [yb]).run();
  }

  /** Rule S11: several subjects of Y share the behavior of an abstract subject. */
  private checkTogether(x: Subject, xb: SubjectBehavior, partners: Map<string, Subject[]>, exchanges: readonly CompleteExchange[]): void {
    const { context } = this;
    const parts = [...this.groups.implementers(x)].filter((y) => Groups.content(y).size === 0);
    const who = parts.map(Names.quoted).join(", ");
    if (parts.length > 1 && Guard.of(x, context.x).length) {
      context.error("S10", x, parts[0], `${Names.quoted(x)} has a guard, so it must not be split up over ${who}.`);
      return;
    }
    if (!parts.some(isDescribed)) {
      context.add("M6", Severity.NOTE, x, parts[0], `The behavior of ${Names.quoted(x)} is not covered, because ${who} are interface subjects.`);
      return;
    }
    const behaviors: SubjectBehavior[] = [];
    for (const y of parts) {
      for (const b of y.behaviors) this.reportOther(b, y, false);
      const yb = isDescribed(y) ? describedBehavior(y) : undefined;
      if (!yb) {
        context.notSupported(false, y, `The behavior of ${Names.quoted(x)} is split up over ${who}, but ${Names.quoted(y)} has no behavior`
          + " here. So it was not checked.");
        return;
      }
      behaviors.push(yb);
    }
    new BehaviorCheck(context, partners, exchanges, x, parts, xb, behaviors).runTogether(this.yExchanges);
  }

  /** A state may only implement states of the subjects its own subject implements. */
  private checkStateLinks(behavior: SubjectBehavior, owned: ReadonlySet<string>): void {
    for (const s of BehaviorCheck.states(behavior)) {
      for (const iri of Context.implemented(s)) {
        const target = this.context.inX(iri);
        const home = target instanceof State ? target.behavior : undefined;
        if (home && !Context.isProvided(home) && !owned.has(home.iri)) {
          this.context.error("M5", target, s, `The state ${Names.quoted(s)} implements ${Names.quoted(target!)}, but its subject does not`
            + " implement the subject that one belongs to.");
        }
      }
    }
  }

  private reportOther(b: SubjectBehavior, s: Subject, spec: boolean): void {
    if (b.kind !== BehaviorKind.EXTENSION) return;
    this.context.notSupported(spec, b, `The extension behavior ${Names.quoted(b)} of ${Names.quoted(s)} is not supported yet.`);
  }

  /** Rule B27: reports guards that never become active because of their priority. */
  private checkDeactivated(model: ProcessModel, spec: boolean): void {
    for (const s of model.subjects) {
      if (s.extendedSubject) continue;
      for (const b of Guard.all(s, model)) {
        const status = Guard.status(b, s, model);
        if (status === GuardStatus.DEACTIVATED) {
          this.context.add("B27", Severity.WARNING, spec ? b : undefined, spec ? undefined : b, `The guard ${Names.quoted(b)} is deactivated,`
            + ` because its layer has a lower priority (a greater number) than the normal behavior of ${Names.quoted(s)}. ${
              spec ? "So nothing follows from it." : "So it was ignored."}`);
        } else if (status === GuardStatus.UNCLEAR) {
          this.context.notSupported(spec, b, `Whether the guard ${Names.quoted(b)} can interrupt the normal behavior of ${Names.quoted(s)}`
            + " everywhere is not clear, because its layer does not have a higher priority than all layers of that behavior.");
        }
      }
    }
  }

  /** Two layers with the same priority: which one comes first is not clear (B24). */
  private checkPriorities(model: ProcessModel, spec: boolean): void {
    const layers = new Map<number, ModelLayer[]>();
    for (const l of model.layers) {
      const priority = l.priority;
      if (priority !== undefined) computeIfAbsent(layers, priority, () => []).push(l);
    }
    for (const [p, same] of [...layers].sort(([a], [b]) => a - b)) {
      if (same.length < 2) continue;
      this.context.add("B24", Severity.WARNING, spec ? same[0] : undefined, spec ? undefined : same[0], `The layers ${
        same.map(Names.quoted).join(", ")} have the same priority number ${p}. Every layer of a model should have its own.`);
    }
  }

  static mainBehavior(s: Subject): SubjectBehavior | undefined {
    return s.baseBehavior ?? s.behaviors.find((b) => {
      const kind = b.kind;
      return kind === BehaviorKind.BASE || kind === BehaviorKind.OTHER;
    });
  }
}

/** The subjects of a model, also those that are only listed in a group. */
function subjectsOf(model: ProcessModel): Set<Subject> {
  const subjects = model.subjects;
  return new Set([...subjects, ...subjects.flatMap((s) => [...Groups.content(s)])]);
}

/** The subject an exchange belongs to: for a macro or guard extension the one it extends. */
function ownerOf(e: PassElement): PassElement {
  return e instanceof Subject && SubjectCheck.isProvider(e) ? e.extendedSubject ?? e : e;
}

/** Whether Y describes what this subject does; an interface subject says it does not (M6). */
function isDescribed(y: Subject): boolean {
  return y.kind !== SubjectKind.INTERFACE && !Groups.isGroup(y);
}

/** The main behavior of a subject if there is something in it. */
function describedBehavior(s: Subject): SubjectBehavior | undefined {
  const b = SubjectCheck.mainBehavior(s);
  return b && BehaviorCheck.states(b).length ? b : undefined;
}

function mainStates(s: Subject): readonly State[] {
  const b = SubjectCheck.mainBehavior(s);
  return b ? BehaviorCheck.states(b) : [];
}

function isMulti(s: Subject): boolean {
  return s.isMultiSubject || (s.maximumInstances ?? 0) > 1;
}

function isSingle(s: Subject): boolean {
  return !isMulti(s) && (s.hasType(StandardPass.SingleSubject) || s.maximumInstances === 1);
}

function beginsWithReceive(y: Subject): State | undefined {
  const s = SubjectCheck.mainBehavior(y)?.initialState;
  return s?.kind === StateKind.RECEIVE ? s : undefined;
}

function contains(subjects: Iterable<Subject>, e: PassElement): boolean {
  for (const s of subjects) if (s.iri === e.iri) return true;
  return false;
}

/** The behaviors and all macros they call, directly or through other macros. */
function withMacros(behaviors: readonly SubjectBehavior[]): Set<SubjectBehavior> {
  // A macro counts only if it is called.
  return new Set(behaviors.filter((b) => b.kind !== BehaviorKind.MACRO).flatMap((b) => [...Guard.withMacros(b)]));
}
