import {
  AlpsTransitionType as AlpsType, type PassElement, type State, StateKind, type Subject, SubjectBehavior, type Transition, TransitionKind,
} from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { AdditionalGuards } from "./additionalGuards.js";
import { Context } from "./context.js";
import { type CompleteExchange, ExchangeType } from "./exchange.js";
import { type Failure, FailureKind, Flow, type FlowStep, type Remember, type StepPredicate } from "./flow.js";
import { Groups } from "./groups.js";
import { Guard } from "./guard.js";
import { IntSet, cmp, computeIfAbsent, distinct, sameList, strip } from "./java.js";
import { JointCheck } from "./jointCheck.js";
import { Match } from "./messages.js";
import { Mode } from "./mode.js";
import { Names } from "./names.js";
import { type Path, type Problem, Segments } from "./segments.js";
import { Severity } from "./severity.js";
import { type Place, type Situation, Situations } from "./situations.js";

/** Groups larger than this would take too long to check. */
const MAX_GROUP = 12;
/** More situations in one choice segment are not checked. */
const MAX_SITUATIONS = 100_000;

const NOTHING: Remember = () => 0;
const NEVER: StepPredicate = () => false;

/** A rule drawn in X as a transition. Origins or targets are several states if they are a group. */
export class Edge {
  constructor(readonly transition: Transition, readonly type: AlpsType, readonly origins: readonly State[],
              readonly targets: readonly State[], readonly fromGroup: boolean, readonly toGroup: boolean) {}

  /** Whether B must come after A. */
  triggers(): boolean {
    return this.type === AlpsType.NONE || this.type === AlpsType.TRIGGER || this.type === AlpsType.FINALIZED;
  }

  /** Whether B may only come after A. */
  precedes(): boolean {
    return this.type === AlpsType.NONE || this.type === AlpsType.PRECEDENCE || this.type === AlpsType.FINALIZED;
  }

  rule(): string {
    if (this.fromGroup) return "B13";
    if (this.toGroup) return "B12";
    switch (this.type) {
      case AlpsType.TRIGGER: return "B5";
      case AlpsType.PRECEDENCE: return "B6";
      case AlpsType.FINALIZED: return "B9";
      case AlpsType.FLOW_RESTRICTOR: return "B10";
      case AlpsType.ADVICE: return "B15";
      case AlpsType.NONE: return "B7";
    }
  }
}

/** What has to come: all targets of one of the demands. */
export class Goal {
  private constructor(readonly targets: readonly State[], private readonly enough: readonly number[]) {}

  static of(demands: readonly Edge[]): Goal {
    const targets = distinct(demands.flatMap((e) => e.targets));
    return new Goal(targets, demands.map((e) => e.targets.reduce((m, b) => m | 1 << targets.indexOf(b), 0)));
  }

  /** Whether there are more targets than a memory has bits for. */
  isTooLarge(): boolean {
    return this.targets.length > 30;
  }

  isReached(memory: number): boolean {
    return this.enough.some((m) => (memory & m) === m);
  }
}

/**
 * Something that can interrupt this macro or guard (B24): a guard, or a timeout or cancellation of the state that
 * calls the macro.
 */
interface Interrupter {
  readonly name: string;
  /** Whether X allows that too. */
  readonly permitted: boolean;
  /** Whether the macro is always called again afterwards. */
  readonly restarts: boolean;
}

/** A guard that is limited to certain states and may name some inside this macro or guard (B24). */
interface Limited {
  readonly guard: Guard;
  /** The guards of X it implements that can interrupt here. */
  readonly inX: readonly Guard[];
  /** Whether what X allows is not known. */
  readonly permitted: boolean;
  readonly restarts: boolean;
}

/**
 * Compares one behavior of X with the behavior of the subject of Y that implements it, or a macro or guard of
 * X with the one of Y that implements it (rules B1 to B23). What a macro called by Y does inside is a detail of the state that calls it.
 */
export class BehaviorCheck {
  private readonly ySubject: Subject;
  private readonly yBehavior: SubjectBehavior;

  private readonly flow = new Flow();
  private readonly yStates: State[] = [];
  private readonly number = new Map<State, number>();
  /** The number in `parts` of the subject each state of Y belongs to. */
  private readonly partOf = new Map<number, number>();
  /** IRI of a state of X to the numbers of the states of Y that implement it. */
  private readonly implementing = new Map<string, IntSet>();
  readonly xStates = new Map<string, State>();
  /**
   * States of X that mean the same as another one, which stands for all of them: returns to origin (a macro has only
   * one outcome) and references to the same state.
   */
  private readonly standsFor = new Map<State, State>();
  /** The names of the numbers in `flow` that stand for guards. */
  private readonly guardNames = new Map<number, string>();
  /** Whether the behavior of Y is itself only a specification, which leaves something open (C2). */
  private open = false;
  /** The transitions of groups in an abstract behavior of Y, to the gaps in `flow` that stand for them. */
  private readonly gaps = new Map<Transition, number>();
  /** The choice segments of both behaviors. In Y, a state in a path has one number for every situation of the other paths. */
  private xSegments!: Segments;
  private ySegments!: Segments;
  /** Only when a path of X is compared with one of Y: these two (H4). */
  private xPath: Path | undefined;
  private yPath: Path | undefined;
  /** Where a run can be right after a transition that lies in a path. */
  private readonly afterInPath = new Map<Transition, IntSet>();
  /** The flattened choice segments of Y (without those inside others), and the situation each of their numbers stands for. */
  private readonly situations = new Map<State, Situations>();
  private readonly situationOf = new Map<number, Situation>();
  /** Numbers of states in a segment that no run has reached so far. */
  private readonly unreached = new Set<number>();
  /** The guards of Y that do not always return, those of X they implement, and the numbers that stand for them. */
  private readonly yGuards = new Map<Guard, readonly Guard[]>();
  /** Guards that implement one of X that cannot be checked. */
  private readonly unknownGuards = new Set<Guard>();
  private readonly guardOf = new Map<number, Guard>();
  private interrupters: readonly Interrupter[] = [];
  private limited: readonly Limited[] = [];
  /** The numbers that stand for an interruption after which this macro or guard is not continued. */
  private readonly abandoned = new Set<number>();
  /** Only when paths are compared: the check of the whole behavior. */
  private top: BehaviorCheck = this;
  /** Whether something only Y has can end a segment around the compared paths. */
  private interruptedAbove = false;
  /** The states of X that stand for all with the same meaning, by their target ("" for a return). */
  private readonly firstOfItsKind = new Map<string, State>();
  /** Numbers in `flow` for "a path was just finished", where the run is in no state. */
  private readonly between = new Set<number>();
  edges: readonly Edge[] = [];
  /** States of X that Y may leave out and does: optional ones and messages between merged subjects. */
  private readonly leftOut = new Set<string>();
  /** States of X that may come first in Y, because nothing in X has to come before them. */
  private readonly first = new Set<string>();
  /** The exits of the states of Y, by number: asked for again and again. */
  private readonly exitsOf = new Map<State, readonly Transition[]>();

  /**
   * @param implementers IRI of a subject of X to the subjects and groups of Y that may be the partner of a message in its
   *   place
   * @param parts the subjects of Y that share the behavior of X, and their behaviors: normally only one (S11)
   */
  constructor(private readonly context: Context, private readonly implementers: ReadonlyMap<string, readonly Subject[]>,
              private readonly xExchanges: readonly CompleteExchange[], private readonly xSubject: Subject,
              private readonly parts: readonly Subject[], private readonly xBehavior: SubjectBehavior,
              private readonly yBehaviors: readonly SubjectBehavior[]) {
    this.ySubject = parts[0];
    this.yBehavior = yBehaviors[0];
  }

  /** Compares one path of a choice segment of X with the one of Y that implements it. */
  private forPath(xPath: Path, yPath: Path, part: Subject): BehaviorCheck {
    const result = new BehaviorCheck(this.context, this.implementers, this.xExchanges, this.xSubject, [part], this.xBehavior, [this.yBehavior]);
    result.xPath = xPath;
    result.yPath = yPath;
    result.top = this.top;
    return result;
  }

  /** The states of a behavior, including those inside groups and segments. */
  static states(behavior: SubjectBehavior): State[] {
    const result = new Set(behavior.states);
    // what is added is looked at as well
    for (const s of result) for (const inner of s.innerStates) result.add(inner);
    return [...result];
  }

  run(): void {
    const pair = [this.xSubject.iri, this.ySubject.iri, this.xBehavior.iri, this.yBehavior.iri,
      ...this.interrupters.map((i) => `${i.name}${i.permitted}${i.restarts}`),
      ...this.limited.map((l) => `${l.guard.behavior.iri}${l.permitted}${l.restarts}[${l.inX.map((x) => x.behavior.iri).join(", ")}]`)];
    const key = JSON.stringify(pair);
    if (this.context.compared.has(key)) return;
    this.context.compared.add(key);
    const supported = this.isSupported(this.xBehavior, true);
    if (!this.readY() || !supported || !this.readX()) return;
    if (!Context.isProvided(this.xBehavior) && !Context.isProvided(this.yBehavior) && !this.readGuards()) return;
    this.readInterrupters();
    if (this.open) this.readGaps();
    this.checkRules();
    this.checkSegments();
  }

  private checkRules(): void {
    this.checkStates();
    this.checkMergedStates();
    this.contractLeftOut();
    this.checkExits();
    this.checkFinalizedStates();
    this.checkTriggers();
    this.checkPrecedences();
    this.checkGroupOrigins();
    this.checkFinalTransitions();
    this.checkFlowRestrictors();
    this.checkReachability();
    this.checkMacros();
  }

  // ---------------------------------------------------------------- several subjects of Y for one of X

  /** Compares a behavior of X with what several subjects of Y do together (S11). */
  runTogether(yExchanges: readonly CompleteExchange[]): void {
    const { context, parts, yBehaviors, xBehavior } = this;
    const splitUp = `The behavior of ${Names.quoted(this.xSubject)} is split up over ${this.who()}, but `;
    let supported = this.isSupported(xBehavior, true);
    parts.forEach((part, p) => {
      if (!this.isSupportedPart(part, yBehaviors[p])) supported = false;
    });
    for (const b of yBehaviors) {
      if (!this.isOpen(b)) continue;
      context.notSupported(false, b, `${splitUp}${Names.quoted(b)} leaves something open itself. This is not supported yet.`);
      supported = false;
    }
    if (supported) this.checkSegmentsTogether();
    for (const b of [xBehavior, ...yBehaviors]) {
      if (Segments.of(b).isEmpty()) continue;
      context.notSupported(b === xBehavior, b, `${splitUp}${Names.quoted(b)} uses choice segments. This is not supported yet.`);
      supported = false;
    }
    if (!supported || !this.readY() || !this.readX()) return;
    parts.forEach((part, p) => {
      new AdditionalGuards(context, this.xSubject, xBehavior, []).check(yBehaviors[p], this.guards(part, yBehaviors[p], false));
    });
    this.checkStates();
    this.checkMergedStates();
    this.contractLeftOut();
    this.checkExits();
    this.checkFinalizedStates();
    this.checkFinalTransitions();
    this.checkMacros();
    new JointCheck(context, this, {
      subjects: () => parts,
      state: (n) => this.state(n),
      part: (n) => this.partOf.get(n)!,
      initial: (part) => this.number.get(yBehaviors[part].initialState!)!,
      exits: (n) => this.exits(n),
      target: (t) => this.targetOf(t),
      matters: (n) => [...this.implementing.values()].some((ys) => ys.has(n)),
      exchanges: () => yExchanges,
      fits: (sent, expected) => sent === undefined || expected === undefined || context.messages.match(sent, expected) === Match.YES,
      isInSpecification: (receive) => {
        if (xBehavior.transitions.some((x) => BehaviorCheck.implementsTransition(receive, x))) return true;
        const message = receive.messageType;
        return message !== undefined && this.xExchanges.some((e) => e.receiver.iri === this.xSubject.iri && e.message !== undefined
          && context.messages.match(message, e.message) === Match.YES);
      },
    }).run();
  }

  /** Whether everything that the parts tell each other is visible in their behaviors. */
  private isSupportedPart(part: Subject, behavior: SubjectBehavior): boolean {
    const { context } = this;
    const who = `The behavior of ${Names.quoted(this.xSubject)} was not checked: `;
    if (part.related(StandardPass.hasInputPoolConstraint).length) {
      context.notSupported(false, part, `${who}${Names.quoted(part)} limits its input pool.`);
      return false;
    }
    for (const b of Guard.of(part, context.y)) {
      if (this.isSupported(b, false) && Guard.read(b).alwaysReturns() && !this.talksToOthers(b, part)) continue;
      context.notSupported(false, b, `${who}the guard ${Names.quoted(b)} of ${Names.quoted(part)}, which is only a part of it, can change`
        + " what the parts do together.");
      return false;
    }
    for (const s of BehaviorCheck.states(behavior)) {
      const macro = s.macroBehavior;
      if (!macro || !this.talksToOthers(macro, part)) continue;
      context.notSupported(false, s, `${who}the macro that ${Names.quoted(s)} calls exchanges messages with another part of it.`);
      return false;
    }
    return true;
  }

  private talksToOthers(b: SubjectBehavior, part: Subject): boolean {
    const partners = (behavior: SubjectBehavior) => behavior.transitions.map((t) => t.partner).filter((s) => s !== undefined);
    const others = this.parts.filter((p) => p !== part);
    return partners(b).some((s) => others.some((p) => p === s || Groups.content(s).has(p)))
      || BehaviorCheck.states(b).map((s) => s.macroBehavior).filter((m) => m !== undefined && m !== b)
        .some((m) => partners(m!).some((s) => others.includes(s)));
  }

  /** The subjects of Y, for texts. */
  who(): string {
    return this.parts.map(Names.quoted).join(", ");
  }

  numberOf(y: State): number {
    return this.number.get(y)!;
  }

  mayComeFirst(x: State): boolean {
    return this.first.has(x.iri);
  }

  private state(node: number): State {
    return this.yStates[node];
  }

  /** The states of Y with these numbers. */
  private states(ys: Iterable<number>): Set<State> {
    const result = new Set<State>();
    for (const y of ys) result.add(this.state(y));
    return result;
  }

  // ---------------------------------------------------------------- reading

  private isSupported(behavior: SubjectBehavior, spec: boolean): boolean {
    const { context } = this;
    const guard = Guard.isGuard(behavior);
    const kinds = new Set<string>();
    const states = BehaviorCheck.states(behavior);
    for (const s of states) {
      switch (s.kind) {
        case StateKind.CHOICE_SEGMENT: case StateKind.CHOICE_SEGMENT_PATH:
          if (guard) kinds.add("choice segments in a guard");
          break;
        case StateKind.REFERENCE:
          if (!guard) kinds.add("state references");
          else if (!s.referencedState) kinds.add("references to a state that is not available");
          else if (s.outgoingTransitions.length) kinds.add("state references with exits");
          break;
        case StateKind.RETURN_TO_ORIGIN:
          if (!Context.isProvided(behavior)) kinds.add("a return to origin outside of a macro or guard");
          break;
        case StateKind.PLACEHOLDER:
          if (!spec && guard) kinds.add("placeholders in a guard of the implementing model");
      }
    }
    for (const s of states) {
      if (s.kind === StateKind.GROUP && Segments.within(s).has(s)) {
        context.notSupported(spec, s, `The group ${Names.quoted(s)} contains itself.`);
        return false;
      }
    }
    const transitions = new Set(behavior.transitions);
    for (const s of states) {
      for (const t of s.outgoingTransitions) {
        if (t.source !== s) {
          context.notSupported(spec, t, `The transition ${Names.quoted(t)} has more than one origin.`);
          return false;
        }
        transitions.add(t);
      }
    }
    for (const t of transitions) {
      if (!t.source || !t.target) {
        context.notSupported(spec, t, `The transition ${Names.quoted(t)} has no origin or no target.`);
        return false;
      }
      if (!states.includes(t.source) || !states.includes(t.target)) {
        context.notSupported(spec, t, `The transition ${Names.quoted(t)} leaves its behavior.`);
        return false;
      }
      if (!spec && guard && isLoose(t)) kinds.add("trigger, precedence or group transitions in a guard of the implementing model");
    }
    if (!(guard ? Guard.first(behavior) : behavior.initialState) && (guard || !spec && !this.isOpen(behavior))) {
      context.notSupported(spec, behavior, `The behavior ${Names.quoted(behavior)} has no initial state.`);
      return false;
    }
    const segments = Segments.of(behavior);
    const open = !guard && (spec || this.isOpen(behavior));
    if (!spec && open && !segments.isEmpty()) {
      const unclear = states.some((s) => s.kind === StateKind.PLACEHOLDER && segments.pathOf(s))
        || behavior.transitions.filter(isOfGroup).some((t) => [...members(t.source!), ...members(t.target!)]
          .some((s) => s.kind === StateKind.CHOICE_SEGMENT || segments.pathOf(s)));
      if (unclear) kinds.add("choice segments with placeholders or transitions of groups");
    }
    if (spec) {
      for (const t of behavior.transitions) {
        if (t.alpsType === AlpsType.FLOW_RESTRICTOR && segments.isInside(t) && segments.pathOf(t.source!) !== segments.pathOf(t.target!)) {
          kinds.add("flow restrictors between a path of a choice segment and other states");
        }
      }
    }
    const problems: readonly Problem[] = segments.problems.filter((p) => !open || !p.incomplete);
    for (const p of problems) {
      context.add("H6", spec ? Severity.SPECIFICATION_ERROR : Severity.ERROR, spec ? p.element : undefined, spec ? undefined : p.element, p.message);
    }
    if (problems.length) return false;
    if (!kinds.size) return true;
    context.notSupported(spec, behavior, `The behavior ${Names.quoted(behavior)} uses ${[...kinds].sort(cmp).join(", ")}, which are not`
      + " supported yet. Its behavior rules were not checked.");
    return false;
  }

  /** Whether a behavior of Y is only a specification itself. */
  private isOpen(b: SubjectBehavior): boolean {
    return this.parts[this.yBehaviors.indexOf(b)].isAbstract || b.transitions.some(isLoose)
      || BehaviorCheck.states(b).some((s) => s.kind === StateKind.PLACEHOLDER);
  }

  /**
   * Adds what a behavior of Y leaves open: transitions of groups, placeholders, states where it does not say how to go on,
   * and a start that is not given.
   */
  private readGaps(): void {
    const { flow, number } = this;
    const count = this.yStates.length;
    const entered = new Set<number>();
    for (let y = 0; y < count; y++) for (const n of flow.next(y)) entered.add(n);
    for (const t of this.gaps.keys()) {
      const gap = this.addGap(t.source!);
      this.gaps.set(t, gap);
      for (const s of members(t.source!)) flow.addTransition(number.get(s)!, gap);
      for (const target of this.targetsOf(t)) {
        flow.addTransition(gap, target);
        entered.add(target);
      }
    }
    for (let y = 0; y < count; y++) {
      const s = this.state(y);
      if (this.isPartOfSegment(y) || this.guardNames.has(y)) {
        entered.add(y);
        continue;
      }
      if (s.kind === StateKind.PLACEHOLDER
        || !this.exits(y).length && !s.isEndState && !isReturn(s) && s.kind !== StateKind.REFERENCE) flow.setGap(y);
    }
    if (flow.initial < 0) {
      flow.initial = this.addGap(this.state(0));
      for (let y = 0; y < count; y++) if (!entered.has(y)) flow.addTransition(flow.initial, y);
      // A choice segment that nothing leads to can come first too.
      for (const segment of this.situations.keys()) {
        const n = number.get(segment)!;
        let comes = false;
        for (let y = 0; y < count; y++) comes ||= flow.next(y).has(n);
        if (!comes) flow.addTransition(flow.initial, n);
      }
    }
    this.context.add("C2", Severity.NOTE, undefined, this.yBehavior, `The behavior ${Names.quoted(this.yBehavior)} is a specification`
      + ` itself. What it leaves open is no error; the rules of ${Names.quoted(this.context.x)} stay in force for the models that implement it.`);
  }

  private isPartOfSegment(y: number): boolean {
    return this.situationOf.has(y) || this.unreached.has(y);
  }

  private addGap(near: State): number {
    const gap = this.flow.addState(false);
    this.flow.setGap(gap);
    this.yStates.push(near);
    this.guardNames.set(gap, "...");
    return gap;
  }

  /**
   * The two paths are read like small behaviors of their own; reaching the path itself again is their end.
   *
   * @param interrupted whether something only Y has can end the segment before this path is finished
   */
  private readPath(open: boolean, interrupted: boolean): boolean {
    const { flow, number, yStates } = this;
    const yPath = this.yPath!;
    this.open = open;
    this.xSegments = Segments.of(this.xBehavior);
    this.ySegments = Segments.of(this.yBehavior);
    for (const s of [...yPath.inner, yPath.state]) {
      if (s.kind === StateKind.GROUP) continue;
      number.set(s, flow.addState(s === yPath.state));
      this.partOf.set(yStates.length, 0);
      yStates.push(s);
    }
    const count = yStates.length;
    for (let from = 0; from < count; from++) {
      if (this.state(from).kind === StateKind.CHOICE_SEGMENT) {
        if (!this.readSegment(this.state(from), 0)) return false;
        continue;
      }
      for (const t of this.exits(from)) flow.addTransition(from, this.targetOf(t));
    }
    flow.initial = number.get(yPath.first)!;
    this.first.add(this.xPath!.first.iri);
    return this.readJumps(interrupted) && this.readX();
  }

  private liesIn(s: State, path: Path): boolean {
    return this.ySegments.pathsAround(s).some((p) => p.state === path.state);
  }

  /** Adds what the guards of the whole behavior do to this path. */
  private readJumps(interrupted: boolean): boolean {
    const { flow, top } = this;
    const yPath = this.yPath!;
    // Jumps into this path from where none of its states was before.
    const before = new Set<number>();
    const todo = [top.flow.initial];
    while (todo.length) {
      const n = todo.pop()!;
      if (before.has(n) || top.flow.isPermitted(n)
        || !top.guardNames.has(n) && !top.between.has(n) && this.liesIn(top.state(n), yPath)) continue;
      before.add(n);
      todo.push(...top.flow.next(n));
    }
    let root = -1;
    const firstOfTop = top.number.get(yPath.first)!;
    for (const g of top.yGuards.keys()) {
      const jumps = [...g.jumps].filter((s) => this.liesIn(s, yPath));
      if (!jumps.length) continue;
      const name = `guard ${Names.of(g.behavior)}`;
      if ([...before].some((n) => top.guardOf.get(n) === g)) {
        if (root < 0) {
          root = flow.addState(false);
          this.yStates.push(yPath.first);
          this.guardNames.set(root, "...");
          flow.addTransition(root, flow.initial);
          flow.initial = root;
        }
        if (!this.addInterruption(root, name, jumps)) return false;
      }
      if (!top.isGuarded(g, firstOfTop) || top.isPermitted(g, firstOfTop)) continue;
      if (!this.forEveryPlace((y) => this.addInterruption(y, name, jumps))) return false;
    }
    // The segment must be entered again (H10), so the path starts again, unless it need not start.
    if (!interrupted || yPath.optionalToEnd) return true;
    const name = `timeout or guard at ${Names.of(this.ySegments.segmentOf(this.ySegments.pathOf(yPath.state)!))}`;
    return this.forEveryPlace((y) => {
      if (this.state(y) === yPath.state) return true;
      const n = this.yStates.length;
      if (!this.addInterruption(y, name, [yPath.first])) return false;
      if (yPath.optionalToStart) flow.addTransition(n, this.number.get(yPath.state)!);
      return true;
    });
  }

  /** Runs `action` for every number a run can be at, including those it adds, until it returns false. */
  private forEveryPlace(action: (y: number) => boolean): boolean {
    const done = new Set<number>();
    for (let more = true; more;) {
      more = false;
      for (let y = 0; y < this.yStates.length; y++) {
        if (this.guardNames.has(y) || this.unreached.has(y) || done.has(y)) continue;
        done.add(y);
        if (!action(y)) return false;
        more = true;
      }
    }
    return true;
  }

  private addInterruption(y: number, name: string, jumps: readonly State[]): boolean {
    const n = this.flow.addGuard(y, false, false);
    this.yStates.push(this.state(y));
    this.guardNames.set(n, name);
    for (const s of jumps) {
      const to = this.jump(y, s);
      if (to < 0) return false;
      this.flow.addTransition(n, to);
    }
    return true;
  }

  /** The number where a run is after a jump from `y` to a state; -1 if there are too many situations. */
  private jump(y: number, target: State): number {
    let segment: State | undefined;
    for (const p of this.ySegments.pathsAround(target)) {
      if (this.yPath && p.state === this.yPath.state) break;
      segment = this.ySegments.segmentOf(p);
    }
    if (!segment) return this.number.get(target)!;
    const s = this.situations.get(segment)!;
    const now = this.situationOf.get(y);
    const to = this.numberIn(s, s.jump(now && s.known.get(now.key)?.number === y ? now : undefined, target));
    return this.readSituations(s) ? to : -1;
  }

  /**
   * Rule H1: adds all runs through a choice segment of Y. A number stands for the state the run entered last together
   * with where all paths are.
   */
  private readSegment(segment: State, part: number): boolean {
    const s = new Situations(this.ySegments, segment, part);
    this.situations.set(segment, s);
    // A specification need not say what comes after the segment.
    if (this.open && !this.yPath && !Situations.exits(segment).length && !segment.isEndState) s.gap = this.addGap(segment);
    const start = s.start();
    const number = this.number.get(segment)!;
    s.known.set(start.key, { situation: start, number });
    this.situationOf.set(number, start);
    s.todo.push(start);
    if (!this.readSituations(s)) return false;
    for (const inner of Segments.within(segment)) {
      if (inner.kind === StateKind.GROUP || inner.kind === StateKind.CHOICE_SEGMENT_PATH || this.number.has(inner)) continue;
      this.unreached.add(this.yStates.length);
      this.number.set(inner, this.flow.addState(false));
      this.partOf.set(this.yStates.length, part);
      this.yStates.push(inner);
    }
    return true;
  }

  private numberIn(s: Situations, situation: Situation): number {
    const known = s.known.get(situation.key);
    if (known) return known.number;
    const entered = situation.entered;
    const first = entered && this.number.get(entered);
    let result: number;
    if (first !== undefined && this.unreached.delete(first)) {
      result = first;
    } else {
      result = this.flow.addState(false);
      this.yStates.push(entered ?? s.segment);
      this.partOf.set(result, s.part);
      if (!entered) this.between.add(result);
      else if (first === undefined) this.number.set(entered, result);
      if (this.xStates.size) this.addImplementing(result); // X was read before
    }
    s.known.set(situation.key, { situation, number: result });
    this.situationOf.set(result, situation);
    s.todo.push(situation);
    return result;
  }

  private readSituations(s: Situations): boolean {
    const { flow, context } = this;
    const leaving = Situations.exits(s.segment).map((t) => ({ t, target: t.target!, anytime: Situations.isAnytime(t) }));
    const isEnd = s.segment.isEndState || this.yPath !== undefined && !leaving.length;
    for (let i = 0; i < s.todo.length; i++) {
      const now = s.todo[i];
      const from = s.known.get(now.key)!.number;
      if (s.known.size > MAX_SITUATIONS) {
        context.notSupported(false, s.segment, `There are too many ways through the choice segment ${Names.quoted(s.segment)} to check them`
          + ` all. The behavior rules of ${Names.quoted(this.yBehavior)} were not checked.`);
        return false;
      }
      for (const step of s.steps(now)) {
        const to = this.numberIn(s, step.to);
        flow.addTransition(from, to);
        if (step.by) computeIfAbsent(this.afterInPath, step.by, () => new IntSet()).add(to);
      }
      const canLeave = s.canLeave(now);
      if (canLeave && isEnd) flow.setEnd(from);
      if (canLeave && s.gap >= 0) flow.addTransition(from, s.gap);
      for (const { t, target, anytime } of leaving) {
        if (!canLeave && !anytime) continue;
        const to = this.number.get(target);
        if (to === undefined) {
          context.notSupported(false, t, `The transition ${Names.quoted(t)} leaves its behavior.`);
          return false;
        }
        flow.addTransition(from, to);
      }
    }
    s.todo.length = 0;
    return true;
  }

  private readY(): boolean {
    const { flow, number, yStates, context } = this;
    this.ySegments = Segments.of(this.yBehavior);
    this.open = this.yBehaviors.length === 1 && this.isOpen(this.yBehavior);
    for (let p = 0; p < this.parts.length; p++) {
      if (!this.isSupported(this.yBehaviors[p], false)) return false;
      for (const s of BehaviorCheck.states(this.yBehaviors[p])) {
        const kind = s.kind;
        if (kind === StateKind.GROUP || this.ySegments.pathOf(s)) continue;
        number.set(s, flow.addState(s.isEndState && kind !== StateKind.CHOICE_SEGMENT || isReturn(s) || kind === StateKind.REFERENCE));
        this.partOf.set(yStates.length, p);
        yStates.push(s);
      }
    }
    const count = yStates.length;
    for (let from = 0; from < count; from++) {
      if (this.state(from).kind === StateKind.CHOICE_SEGMENT) {
        if (!this.readSegment(this.state(from), this.partOf.get(from)!)) return false;
        continue;
      }
      for (const t of this.exits(from)) {
        if (isOfGroup(t) && [...members(t.source!), ...members(t.target!)].every((s) => number.has(s))) {
          this.gaps.set(t, -1);
          continue;
        }
        const to = isOfGroup(t) ? undefined : number.get(t.target!);
        if (to === undefined) {
          context.notSupported(false, t, `The transition ${Names.quoted(t)} leaves its behavior.`);
          return false;
        }
        flow.addTransition(from, to);
      }
    }
    const first = Guard.isGuard(this.yBehavior) ? Guard.first(this.yBehavior) : this.yBehavior.initialState;
    flow.initial = first ? number.get(first) ?? -1 : -1;
    return flow.initial >= 0 || this.open && yStates.length > 0;
  }

  static isFlow(t: Transition): boolean {
    const type = t.alpsType;
    return type !== AlpsType.ADVICE && type !== AlpsType.FLOW_RESTRICTOR;
  }

  private exits(y: number): readonly Transition[] {
    if (this.guardNames.has(y) || this.between.has(y) || this.yPath && this.state(y) === this.yPath.state) return [];
    return computeIfAbsent(this.exitsOf, this.state(y), () => this.findExits(this.state(y)));
  }

  private findExits(s: State): readonly Transition[] {
    const own = s.outgoingTransitions.filter(BehaviorCheck.isFlow);
    if (!this.open) return own;
    return distinct([...own, ...this.yTransitions().filter((t) => {
      const source = t.source;
      return BehaviorCheck.isFlow(t) && source?.kind === StateKind.GROUP && members(source).includes(s);
    })]);
  }

  private targetsOf(t: Transition): number[] {
    return members(t.target!).map((s) => this.number.get(s)!);
  }

  /** Where a run can be right after a transition of Y: in its target, or in the gap before it. */
  private after(t: Transition): Iterable<number> {
    if (this.isFlattened(t.source!)) return this.afterInPath.get(t) ?? [];
    return [this.gaps.get(t) ?? this.targetOf(t)];
  }

  /** A state and the one that its transition leads to, as an example run. The end of a path has no number. */
  private step(y: number, t: Transition): number[] {
    const target = members(t.target!)[0];
    const to = target && (this.number.get(target) ?? this.numbersOf(new Set([target]))[0]);
    return to === undefined ? [y] : [y, to];
  }

  /** Whether a state lies in a flattened segment, so that it has several numbers. */
  private isFlattened(s: State): boolean {
    const path = this.ySegments.pathOf(s);
    return path !== undefined && path.state !== this.yPath?.state;
  }

  /** One number for each of the states with these numbers. */
  private onePerState(ys: Iterable<number>): number[] {
    const seen = new Set<State>();
    const result: number[] = [];
    for (const y of ys) {
      if (seen.has(this.state(y))) continue;
      seen.add(this.state(y));
      result.push(y);
    }
    return result;
  }

  private isSame(a: number, b: number): boolean {
    return a === b || this.state(a) === this.state(b) && !this.guardNames.has(a) && !this.guardNames.has(b) && !this.between.has(a)
      && !this.between.has(b);
  }

  private targetOf(t: Transition): number {
    return this.number.get(t.target!)!;
  }

  /** The states an end of a transition of X stands for. */
  private ends(s: State): State[] {
    return distinct(members(s).map((m) => this.standsFor.get(m) ?? m));
  }

  /** The numbers of the states that implement a state of X. */
  private implementingOf(x: State): IntSet {
    return this.implementing.get(x.iri)!;
  }

  /** Adds a number to the states of X that its state implements. */
  private addImplementing(y: number): void {
    const s = this.state(y);
    if (this.between.has(y) || this.guardNames.has(y)) return;
    const kinds = this.firstOfItsKind;
    if (isReturn(s)) {
      const x = kinds.get("");
      if (x) this.implementingOf(x).add(y);
    } else if (s.kind === StateKind.REFERENCE) {
      for (const iri of Context.implemented(s.referencedState!)) {
        const x = kinds.get(iri);
        if (x) this.implementingOf(x).add(y);
      }
    } else {
      for (const iri of Context.implemented(s)) {
        const ys = this.implementing.get(iri);
        if (ys && ![...kinds.values()].includes(this.xStates.get(iri)!)) ys.add(y);
      }
    }
  }

  private readX(): boolean {
    const { context, xBehavior, xPath } = this;
    if (!xPath) this.xSegments = Segments.of(xBehavior);
    const { xSegments } = this;
    const own = BehaviorCheck.states(xBehavior).filter((s) => (xPath ? xPath.contains(s) : !xSegments.pathOf(s)));
    for (const s of own) {
      if (isReturn(s) || s.kind === StateKind.REFERENCE) {
        const meaning = isReturn(s) ? "" : s.referencedState!.iri;
        const same = this.firstOfItsKind.get(meaning);
        if (same) {
          this.standsFor.set(s, same);
          continue;
        }
        this.firstOfItsKind.set(meaning, s);
      }
      this.xStates.set(s.iri, s);
      this.implementing.set(s.iri, new IntSet());
    }
    for (let y = 0; y < this.yStates.length; y++) this.addImplementing(y);
    const edges: Edge[] = [];
    this.edges = edges;
    for (const t of xPath ? xPath.transitions(xBehavior) : xBehavior.transitions.filter((e) => !xSegments.isInside(e))) {
      const from = t.source!;
      const to = t.target!;
      const e = new Edge(t, t.alpsType, this.ends(from), this.ends(to), from.kind === StateKind.GROUP, to.kind === StateKind.GROUP);
      if (e.origins.length > MAX_GROUP || e.targets.length > MAX_GROUP) {
        context.notSupported(true, t, `The group at ${Names.quoted(t)} has more than ${MAX_GROUP} states.`);
        return false;
      }
      if (e.type === AlpsType.FINALIZED && (e.fromGroup || e.toGroup)) {
        context.add("B13", Severity.SPECIFICATION_ERROR, t, undefined, `The final transition ${Names.quoted(t)} begins or ends at a group,`
          + " which cannot be fulfilled.");
        continue;
      }
      edges.push(e);
    }
    for (const x of own) if (x.kind === StateKind.PLACEHOLDER && !this.implementingOf(x).size) this.findPlaceholder(x);
    return true;
  }

  /**
   * A placeholder is a state like any other, only that any state can stand for it. So Y need not name it: it is where the
   * transitions of Y begin that implement its exits, and if none of them can be reached, the state that a transition to it leads
   * to. Without any rule for the placeholder itself nothing is looked for, as every way to go on is fine then.
   */
  private findPlaceholder(x: State): void {
    const matters = this.edges.some((e) => e.type !== AlpsType.ADVICE && e.origins.includes(x)
      || e.type === AlpsType.FLOW_RESTRICTOR && e.targets.includes(x));
    if (!matters) return;
    const exits = new Set(this.flowsAt(x, true).flatMap((t) => members(t.source!)));
    const found = new Set(exits);
    for (const t of this.flowsAt(x, false)) {
      for (const target of members(t.target!)) {
        // Several subjects can hand over to each other, so any exit counts there.
        const reached = this.parts.length > 1 ? exits.size > 0
          : [...this.flow.reachable(this.numbersOf(new Set([target])))].some((n) => exits.has(this.state(n)));
        if (!reached) found.add(target);
      }
    }
    this.implementingOf(x).addAll(this.numbersOf(found));
  }

  /** All numbers of these states; inside choice segments a state has several. */
  private numbersOf(ys: ReadonlySet<State>): number[] {
    const result: number[] = [];
    this.yStates.forEach((s, y) => {
      if (ys.has(s) && !this.between.has(y) && !this.guardNames.has(y)) result.push(y);
    });
    return result;
  }

  /** The transitions of Y that implement those of X from or to a state. */
  private flowsAt(x: State, from: boolean): Transition[] {
    const rules = this.edges.filter((e) => BehaviorCheck.isFlow(e.transition) && e.type !== AlpsType.ADVICE
      && (from ? e.origins : e.targets).includes(x)).map((e) => e.transition);
    return this.yTransitions().filter((t) => BehaviorCheck.isFlow(t) && rules.some((r) => BehaviorCheck.implementsTransition(t, r)));
  }

  // ---------------------------------------------------------------- guards

  /** The guards of a subject that can be checked. Those of X are reported here only once, with their subject. */
  private guards(subject: Subject, guarded: SubjectBehavior, spec: boolean): Guard[] {
    const { context } = this;
    const result: Guard[] = [];
    for (const b of Guard.of(subject, spec ? context.x : context.y)) {
      if (!this.isSupported(b, spec)) continue;
      const read = Guard.read(b);
      const behaviors = b.guardedBehaviors;
      if (behaviors.length && !behaviors.includes(guarded) && read.whole) {
        context.notSupported(spec, b, `The guard ${Names.quoted(b)} guards another behavior than ${Names.quoted(guarded)}, which is not`
          + " supported yet.");
        continue;
      }
      const wrong: string[] = [];
      const g = Segments.of(guarded).withInside(read, wrong);
      for (const w of wrong) {
        context.add("H7", spec ? Severity.SPECIFICATION_ERROR : Severity.ERROR, spec ? b : undefined, spec ? undefined : b,
          `The guard ${Names.quoted(b)} ${w}.`);
      }
      if (!g) continue;
      const outside = [...g.jumps].find((s) => s.behavior !== guarded);
      if (outside) {
        context.notSupported(spec, b, `The guard ${Names.quoted(b)} continues in ${Names.quoted(outside)}, which is not a state of ${
          Names.quoted(guarded)}. This is not supported yet.`);
        continue;
      }
      result.push(g);
    }
    return result;
  }

  /** Rules B20 and B22: adds what guards can do to the runs, and compares guards that implement one of X. */
  private readGuards(): boolean {
    const { context, flow } = this;
    const xGuards = this.guards(this.xSubject, this.xBehavior, true);
    const all = this.guards(this.ySubject, this.yBehavior, false);
    const readable = new Set(xGuards.map((g) => g.behavior.iri));
    for (const g of all) {
      if (g.alwaysReturns()) continue;
      const links = context.implementedProvided(g.behavior);
      // What a guard of X that cannot be checked allows is not known; that it is not checked is reported.
      if (Guard.of(this.xSubject, context.x).some((b) => links.has(b.iri) && !readable.has(b.iri))) this.unknownGuards.add(g);
      this.yGuards.set(g, xGuards.filter((x) => links.has(x.behavior.iri)));
    }
    new AdditionalGuards(context, this.xSubject, this.xBehavior, xGuards).check(this.yBehavior, all);
    // A jump into a choice segment can add new situations, which are guarded too.
    const complete = this.forEveryPlace((y) => {
      for (const g of this.yGuards.keys()) {
        if (!this.isGuarded(g, y)) continue;
        const n = flow.addGuard(y, g.ends, this.isPermitted(g, y));
        this.yStates.push(g.first);
        this.guardNames.set(n, `guard ${Names.of(g.behavior)}`);
        this.guardOf.set(n, g);
        for (const t of g.jumps) {
          const to = this.jump(y, t);
          if (to < 0) return false;
          flow.addTransition(n, to);
        }
        if (!g.ends && !g.jumps.size) flow.addTransition(n, n); // it never comes back
      }
      return true;
    });
    if (!complete) return false;
    for (const x of xGuards) this.checkGuard(x, all);
    this.checkOrder(xGuards, all);
    return true;
  }

  /** Rule B24: adds the guards that can interrupt this macro or guard. */
  private readInterrupters(): void {
    if (!this.interrupters.length && !this.limited.length) return;
    const { flow } = this;
    const here: Limited[] = [];
    for (const l of this.limited) {
      const wrong: string[] = [];
      const guard = Segments.of(this.yBehavior).withInside(l.guard, wrong);
      const b = l.guard.behavior;
      for (const w of wrong) this.context.error("H7", undefined, b, `The guard ${Names.quoted(b)} ${w}.`);
      if (guard) here.push({ ...l, guard });
    }
    this.forEveryPlace((y) => {
      const s = this.state(y);
      if (isReturn(s) || s.kind === StateKind.REFERENCE) return true;
      const all = [...this.interrupters];
      for (const l of here) {
        if (!l.guard.states.includes(s)) continue;
        all.push({ name: `guard ${Names.of(l.guard.behavior)}`, permitted: l.permitted || l.inX.some((x) => this.isGuardedInX(x, y)),
          restarts: l.restarts });
      }
      for (const i of all) {
        const n = flow.addGuard(y, !i.restarts, i.permitted);
        this.yStates.push(s);
        this.guardNames.set(n, i.name);
        if (i.restarts) flow.addTransition(n, flow.initial);
        else this.abandoned.add(n);
      }
      return true;
    });
  }

  /** What can interrupt a macro called in a state: every guard that can interrupt this state. */
  private interruptersOf(y: State): Interrupter[] {
    const { flow, guardNames } = this;
    const nodes = new Map<string, number[]>();
    this.yStates.forEach((s, n) => {
      if (s !== y || guardNames.has(n) || this.unreached.has(n)) return;
      for (const next of flow.next(n)) {
        const name = guardNames.get(next);
        if (name !== undefined && !flow.isGap(next)) computeIfAbsent(nodes, name, () => []).push(next);
      }
    });
    return [...nodes].map(([name, all]) => ({ name, permitted: all.every((n) => flow.isPermitted(n)), restarts: this.comesBack(all, y) }));
  }

  /** A timeout or cancellation of the state that calls a macro ends the macro too, unless X has it as well. */
  private timeoutsOf(x: State, y: State): Interrupter[] {
    return Situations.exits(y).filter(Situations.isAnytime).map((t) => ({ name: `transition ${Names.of(t)}`,
      permitted: Situations.exits(x).some((e) => Situations.isAnytime(e) && BehaviorCheck.implementsTransition(t, e)),
      restarts: this.comesBack(this.after(t), y) }));
  }

  /** Whether a run always enters a state again after each of these numbers. */
  private comesBack(from: Iterable<number>, y: State): boolean {
    const again: StepPredicate = (s) => !this.guardNames.has(s.state) && this.state(s.state) === y;
    return [...from].every((n) => !this.flow.obligation(n, 0, NOTHING, (s) => !again(s), again));
  }

  /** The guards that may name states inside a macro called in this state. */
  private limitedIn(y: State): Limited[] {
    if (Context.isProvided(this.yBehavior)) return this.limited.map((l) => ({ ...l, restarts: false }));
    return [...this.yGuards].filter(([g]) => !g.whole).map(([guard, inX]) => ({ guard, inX, permitted: this.unknownGuards.has(guard),
      restarts: !guard.ends && [...guard.jumps].every((t) => {
        const n = this.number.get(t);
        return t === y || n !== undefined && this.comesBack([n], y);
      }) }));
  }

  /** The guards limited to certain states that can interrupt a guard of Y in these states. */
  private limitedInGuard(x: Guard, y: Guard): Limited[] {
    const { context } = this;
    const result: Limited[] = [];
    for (const [other, same] of this.yGuards) {
      if (other === y || !other.isLimitedTo(y.behavior)) continue;
      const above = other.isAbove(y, context.y);
      if (above === false) continue;
      if (above === undefined || same.some((g) => g.isAbove(x, context.x) === undefined)) {
        this.priorityUnknown(other, y);
        continue;
      }
      result.push({ guard: other, inX: same.filter((g) => g.isAbove(x, context.x)), permitted: this.unknownGuards.has(other), restarts: false });
    }
    return result;
  }

  private priorityUnknown(other: Guard, y: Guard): void {
    this.context.notSupported(false, y.behavior, `Whether the guard ${Names.quoted(other.behavior)} can interrupt the guard ${
      Names.quoted(y.behavior)} is not known, because a layer or its priority number is missing.`);
  }

  /** Rule B26: if X gives one guard a higher priority than another, Y must do that too. */
  private checkOrder(xGuards: readonly Guard[], all: readonly Guard[]): void {
    const { context } = this;
    const implementersOf = (x: Guard) => all.filter((g) => context.implementedProvided(g.behavior).has(x.behavior.iri));
    for (const first of xGuards) {
      for (const second of xGuards) {
        if (!first.isAbove(second, context.x)) continue;
        for (const a of implementersOf(first)) {
          for (const b of implementersOf(second)) {
            if (a === b) continue;
            const above = a.isAbove(b, context.y);
            if (above === undefined) {
              context.notSupported(false, a.behavior, `Whether the guard ${Names.quoted(a.behavior)} has a higher priority than ${
                Names.quoted(b.behavior)} is not known, because a layer or its priority number is missing.`);
            } else if (!above) {
              context.error("B26", first.behavior, a.behavior, `The guard ${Names.quoted(a.behavior)} must be on a layer with a higher`
                + ` priority (a smaller number) than ${Names.quoted(b.behavior)}, as ${Names.quoted(first.behavior)} is in the specification.`);
            }
          }
        }
      }
    }
  }

  /** Rule B22 for the states inside macros and other guards that a guard of X covers. */
  private addOpenInside(x: Guard, ys: readonly Guard[], all: readonly Guard[], open: Set<State>): void {
    const { context } = this;
    const isOpen = (s: State) => !ys.some((g) => g.whole || g.states.includes(s));
    const inside = Guard.withMacros(this.yBehavior);
    inside.delete(this.yBehavior);
    for (const host of all) {
      const links = context.implementedProvided(host.behavior);
      for (const b of Guard.withMacros(host.behavior)) inside.add(b);
      const above = x.whole && this.guards(this.xSubject, this.xBehavior, true)
        .some((h) => links.has(h.behavior.iri) && x.isAbove(h, context.x));
      if (!above) continue;
      for (const s of BehaviorCheck.states(host.behavior)) {
        if (!isReturn(s) && s.kind !== StateKind.REFERENCE && isOpen(s)) open.add(s);
      }
    }
    for (const b of inside) {
      for (const s of BehaviorCheck.states(b)) {
        const links = Context.implemented(s);
        if (x.states.some((t) => links.has(t.iri)) && isOpen(s)) open.add(s);
      }
    }
  }

  /** What can interrupt a guard of Y that implements one of X: guards of the whole behavior on a layer above it. */
  private interruptersOfGuard(x: Guard, y: Guard): Interrupter[] {
    const { context } = this;
    const result: Interrupter[] = [];
    for (const [other, inX] of this.yGuards) {
      if (other === y || !other.whole) continue;
      const above = other.isAbove(y, context.y);
      if (above === false) continue;
      const same = inX.filter((g) => g.whole).map((g) => g.isAbove(x, context.x));
      const permitted = this.unknownGuards.has(other) || same.includes(true);
      const unknown = above === undefined || same.includes(undefined);
      if (!permitted && unknown) {
        if (x.behavior.transitions.some(BehaviorCheck.isFlow)) this.priorityUnknown(other, y);
        continue;
      }
      result.push({ name: `guard ${Names.of(other.behavior)}`, permitted, restarts: false });
    }
    return result;
  }

  /** Whether X has the same guard in this place, so that what it skips is allowed. */
  private isPermitted(g: Guard, y: number): boolean {
    return this.unknownGuards.has(g) || this.yGuards.get(g)!.some((x) => this.isGuardedInX(x, y));
  }

  /** Whether a state implements what a guard of X guards; a choice segment stands for everything in it. */
  private isGuardedInX(x: Guard, y: number): boolean {
    if (x.whole) return true;
    const s = this.state(y);
    const places = [y, ...this.ySegments.pathsAround(s).map((p) => this.number.get(this.ySegments.segmentOf(p)))];
    return x.states.some((t) => {
      const ys = this.implementing.get(t.iri);
      return ys !== undefined && (places.some((p) => p !== undefined && ys.has(p)) || this.between.has(y) && ys.has(this.number.get(s)!));
    });
  }

  private isGuarded(g: Guard, y: number): boolean {
    return g.whole || g.states.includes(this.state(y));
  }

  private checkGuard(x: Guard, yGuards: readonly Guard[]): void {
    const { context } = this;
    const xb = x.behavior;
    const implementsIt = (b: SubjectBehavior) => context.implementedProvided(b).has(xb.iri);
    const ys = yGuards.filter((g) => implementsIt(g.behavior));
    if (!ys.length) {
      if (Guard.of(this.ySubject, context.y).some(implementsIt)) return; // unreadable
      const deactivated = Guard.all(this.ySubject, context.y).find(implementsIt);
      if (deactivated) {
        context.error("B22", xb, deactivated, `The guard ${Names.quoted(deactivated)} implements the guard ${Names.quoted(xb)}, but it is`
          + " deactivated: its layer has a lower priority than the normal behavior.");
      } else {
        context.error("B22", xb, this.ySubject, `No guard of ${Names.quoted(this.ySubject)} implements the guard ${Names.quoted(xb)}.`);
      }
      return;
    }
    const open = new Set<State>();
    this.yStates.forEach((s, y) => {
      if (!this.guardNames.has(y) && this.isGuardedInX(x, y) && !ys.some((g) => this.isGuarded(g, y))) open.add(s);
    });
    this.addOpenInside(x, ys, yGuards, open);
    if (open.size) {
      const b = ys[0].behavior;
      context.error("B22", xb, b, `The guard ${Names.quoted(b)} must guard ${x.whole ? "the whole behavior"
        : "every state that implements a guarded one"}, but it does not guard ${distinct([...open].map(Names.quoted)).join(", ")}.`);
    }
    for (const g of ys) {
      const check = new BehaviorCheck(context, this.implementers, this.xExchanges, this.xSubject, [this.ySubject], xb, [g.behavior]);
      check.interrupters = this.interruptersOfGuard(x, g);
      check.limited = this.limitedInGuard(x, g);
      check.run();
      if (!Context.implemented(g.first).has(x.first.iri)) {
        context.error("B22", x.first, g.first, `The guard ${Names.quoted(g.behavior)} starts with ${Names.quoted(g.first)}, which does not`
          + ` implement ${Names.quoted(x.first)}, the first state of ${Names.quoted(xb)}.`);
      }
      this.checkGuardEnds(x, g);
    }
  }

  private checkGuardEnds(x: Guard, y: Guard): void {
    const error = (message: string) => this.context.error("B22", x.behavior, y.behavior, `The guard ${Names.quoted(y.behavior)} ${message}`);
    const other = Names.quoted(x.behavior);
    if (y.returns && !x.returns) error(`can return to the interrupted state, but ${other} cannot.`);
    if (y.ends && !x.ends) error(`can end the process, but ${other} cannot.`);
    if (x.ends && !y.ends) error(`cannot end the process, but ${other} can.`);
    for (const t of y.jumps) {
      const links = Context.implemented(t);
      if (![...x.jumps].some((s) => links.has(s.iri))) {
        error(`can continue in ${Names.quoted(t)}, which implements no state where ${other} can continue.`);
      }
    }
  }

  // ---------------------------------------------------------------- states

  private checkStates(): void {
    const { context, flow } = this;
    for (const x of this.xStates.values()) {
      const kind = x.kind;
      if (kind === StateKind.GROUP) continue;
      const numbers = this.implementingOf(x);
      const ys = this.states(numbers);
      if (isReturn(x) || kind === StateKind.REFERENCE) {
        const guard = Guard.isGuard(this.xBehavior);
        if (!ys.size) {
          context.error(guard ? "B22" : "B19", x, this.yBehavior, `The ${guard ? "guard" : "macro"} ${Names.quoted(this.yBehavior)}${
            isReturn(x) ? " never returns to its origin."
              : ` never continues in a state that implements ${Names.quoted(x.referencedState!)}.`}`);
        }
        continue;
      }
      for (const y of ys) this.checkStateType(x, y);
      if (kind === StateKind.PLACEHOLDER) continue;
      const lower = x.isAbstract ? bound(x, Alps.implementationLowerBound, 1) : 1;
      const upper = x.isAbstract ? bound(x, Alps.implementationUpperBound, 2 ** 31 - 1) : 1;
      if (lower > upper) {
        context.add("B2", Severity.SPECIFICATION_ERROR, x, undefined, `The lower bound of ${Names.quoted(x)} is above its upper bound.`);
        continue;
      }
      if (!ys.size && (lower === 0 || this.isBetweenMerged(x))) {
        this.leftOut.add(x.iri);
      } else if (!ys.size) {
        context.error("M2", x, this.ySubject, `No state of ${this.who()} implements ${Names.quoted(x)}.`);
      } else if (ys.size < lower || ys.size > upper) {
        context.error("B2", x, this.ySubject, `${ys.size} state(s) implement ${Names.quoted(x)}, but ${
          ys.size < lower ? `at least ${lower}` : `at most ${upper}`} may: [${[...ys].map(Names.of).join(", ")}].`);
      }
      if (x.values(Alps.cycleAllowed).some((v) => v === "false" || v === "0")) {
        for (const y of this.onePerState(numbers)) {
          if (flow.isInLoop(y, (n) => this.isSame(n, y))) {
            context.error("B3", x, this.state(y), `The process can come back to ${Names.quoted(this.state(y))}, which ${Names.quoted(x)} does`
              + " not allow.");
          }
        }
      }
    }
  }

  private checkStateType(x: State, y: State): void {
    const wanted = x.kind;
    const kind = y.kind;
    let fits = true;
    switch (wanted) {
      case StateKind.DO:
        fits = kind === StateKind.DO || kind === StateKind.MACRO;
        break;
      case StateKind.SEND: case StateKind.RECEIVE: case StateKind.CHOICE_SEGMENT: case StateKind.CHOICE_SEGMENT_PATH:
        fits = kind === wanted;
    }
    // An abstract state that does not say its type leaves it open.
    if (this.open && y.isAbstract && (kind === StateKind.OTHER || kind === StateKind.PLACEHOLDER)) fits = true;
    if (!fits) {
      this.context.error("B1", x, y, `The ${kindText(kind)} state ${Names.quoted(y)} cannot implement the ${kindText(wanted)} state ${
        Names.quoted(x)}.`);
    }
  }

  /** Whether a state only sends or receives abstract messages between subjects that Y merges (S3). */
  private isBetweenMerged(x: State): boolean {
    if (x.kind !== StateKind.SEND && x.kind !== StateKind.RECEIVE) return false;
    const messages = x.outgoingTransitions.filter((t) => t.kind === TransitionKind.SEND || t.kind === TransitionKind.RECEIVE);
    return messages.length > 0 && messages.every((t) => {
      const partner = t.partner;
      if (!partner || !this.implementers.get(partner.iri)?.some((s) => this.parts.includes(s))) return false;
      const exchanges = this.xExchanges.filter((e) => this.isExchangeOf(e, t, partner));
      return exchanges.length > 0 && exchanges.every((e) => e.type === ExchangeType.ABSTRACT);
    });
  }

  private isExchangeOf(e: CompleteExchange, t: Transition, partner: Subject): boolean {
    const sends = t.kind === TransitionKind.SEND;
    const message = t.messageType;
    return (sends ? e.sender : e.receiver).iri === this.xSubject.iri && (sends ? e.receiver : e.sender).iri === partner.iri
      && (!message || !e.message || e.message.iri === message.iri);
  }

  /** Rule B11: one state of Y for several of X. */
  private checkMergedStates(): void {
    const { context } = this;
    for (const y of new Set(this.yStates)) {
      const xs = [...Context.implemented(y)].map((iri) => this.xStates.get(iri)).filter((s) => s !== undefined);
      if (xs.length < 2) continue;
      for (const x of xs) {
        if (!x.isAbstract && x.kind !== StateKind.PLACEHOLDER || x.isFinalized) {
          context.error("B11", x, y, `${Names.quoted(y)} implements several states, but ${Names.quoted(x)}${
            x.isFinalized ? " is finalized." : " is not abstract."}`);
        }
      }
      for (const e of this.edges) {
        const both = e.origins.some((s) => xs.includes(s)) && e.targets.some((s) => xs.includes(s)) && !sameList(e.origins, e.targets);
        if (both && (e.type === AlpsType.FINALIZED || e.type === AlpsType.FLOW_RESTRICTOR)) {
          context.error("B11", e.transition, y, `${Names.quoted(y)} implements both ends of the ${
            e.type === AlpsType.FINALIZED ? "final transition" : "flow restrictor"} ${BehaviorCheck.describe(e)}.`);
        }
      }
    }
  }

  /**
   * Takes the states Y may leave out away from X: `A -> D -> B` becomes `A -> B`. Without one clear
   * successor of D there is no such rule, and the order around D cannot be checked.
   */
  private contractLeftOut(): void {
    for (const iri of this.leftOut) {
      const d = this.xStates.get(iri)!;
      const flows = this.edges.filter((e) => BehaviorCheck.isFlow(e.transition));
      const out = flows.filter((e) => e.origins.includes(d));
      const into = flows.filter((e) => e.targets.includes(d));
      const result = this.edges.filter((e) => !e.origins.includes(d) && !e.targets.includes(d));
      const simple = out.length <= 1 && ![...into, ...out].some((e) => e.fromGroup || e.toGroup || e.type === AlpsType.FINALIZED);
      if (!simple) {
        this.context.notSupported(true, d, `Y leaves out ${Names.quoted(d)}, which is allowed. The order of the states around it was not`
          + " checked.");
        for (const e of out) for (const t of e.targets) this.first.add(t.iri);
      } else if (out.length === 1) {
        const o = out[0];
        if (d.isInitialState || this.first.has(iri)) for (const t of o.targets) this.first.add(t.iri);
        for (const i of into) {
          if (i.origins.includes(d)) continue; // a loop on D itself
          const type = i.type === o.type || o.type === AlpsType.NONE ? i.type : i.type === AlpsType.NONE ? o.type : undefined;
          if (type) result.push(new Edge(i.transition, type, i.origins, o.targets, false, false));
        }
      }
      this.edges = result;
    }
  }

  // ---------------------------------------------------------------- transitions

  isImplemented(states: readonly State[]): boolean {
    return states.every((s) => this.implementingOf(s).size > 0);
  }

  impl(states: readonly State[]): IntSet {
    return new IntSet(states.flatMap((s) => [...this.implementingOf(s)]));
  }

  static implementsTransition(y: Transition, x: Transition): boolean {
    return Context.implemented(y).has(x.iri);
  }

  /** Whether one state of Y stands for both ends of the rule, which fulfils it (B11). */
  isMerged(y: number, e: Edge): boolean {
    return !e.fromGroup && !sameList(e.origins, e.targets) && e.targets.every((t) => this.implementingOf(t).has(y));
  }

  /** Rule B4: every transition of X exists, at every state that implements its origin. */
  private checkExits(): void {
    const { context } = this;
    const yTransitions = this.yTransitions();
    for (const e of this.edges) {
      if (e.type === AlpsType.FLOW_RESTRICTOR) continue;
      const x = e.transition;
      if (e.type === AlpsType.ADVICE) {
        if (!yTransitions.some((t) => BehaviorCheck.implementsTransition(t, x))) {
          context.add("B15", Severity.NOTE, x, undefined, `The advice ${BehaviorCheck.describe(e)} is not followed.`);
        }
        continue;
      }
      if (!this.isImplemented(e.origins)) continue; // a missing state is reported; a placeholder that nothing leads to demands nothing
      const origins = this.impl(e.origins);
      let any = false;
      for (const y of this.onePerState(origins)) {
        const found = this.exits(y).filter((t) => BehaviorCheck.implementsTransition(t, x));
        any ||= found.length > 0;
        for (const t of found) this.checkTransition(e, t);
        if (!found.length && !e.fromGroup && !this.isMerged(y, e)) {
          context.error("B4", x, this.state(y), `No exit of ${Names.quoted(this.state(y))} implements the transition ${
            BehaviorCheck.describe(e)}.`);
        }
      }
      if (e.fromGroup && !any) {
        context.error("B4", x, this.ySubject, `No exit of the states that implement the group implements the transition ${
          BehaviorCheck.describe(e)}.`);
      }
      const states = this.states(origins);
      for (const t of yTransitions) {
        if (BehaviorCheck.isFlow(t) && BehaviorCheck.implementsTransition(t, x) && !members(t.source!).some((s) => states.has(s))) {
          context.error("B4", x, t, `The transition ${Names.quoted(t)} implements ${BehaviorCheck.describe(e)}, but it starts at ${
            Names.quoted(t.source!)}, which does not implement its origin.`);
        }
      }
    }
  }

  private yTransitions(): Transition[] {
    return this.yPath ? this.yPath.transitions(this.yBehavior) : this.yBehaviors.flatMap((b) => b.transitions);
  }

  private checkTransition(e: Edge, y: Transition): void {
    const { context, open } = this;
    const x = e.transition;
    const wanted = x.kind;
    const kind = y.kind;
    const special = wanted === TransitionKind.TIME || wanted === TransitionKind.USER_CANCEL || wanted === TransitionKind.SENDING_FAILED;
    const openKind = !special && (wanted === TransitionKind.OTHER || open && kind === TransitionKind.OTHER
      || e.origins.some((s) => s.kind === StateKind.OTHER || s.kind === StateKind.PLACEHOLDER));
    if (!openKind && wanted !== kind) {
      context.error("B4", x, y, `The ${kindText(kind)} transition ${Names.quoted(y)} cannot implement the ${kindText(wanted)} transition ${
        BehaviorCheck.describe(e)}.`);
      return;
    }
    const partner = x.partner;
    const allowed = partner && this.implementers.get(partner.iri);
    if (partner && allowed?.length) { // else reported with the subject
      const own = y.partner;
      if (own ? !allowed.includes(own) : !open) {
        context.error("B4", x, y, `${Names.quoted(y)} has ${own ? Names.quoted(own) : "no subject"} as its partner, which does not implement ${
          Names.quoted(partner)}.`);
      }
    }
    const message = x.messageType;
    const own = y.messageType;
    const match = message && (!open || own) ? context.messages.match(own, message) : Match.YES;
    if (message && match !== Match.YES) {
      const unknown = match === Match.UNKNOWN && context.mode === Mode.OPEN_WORLD;
      context.add("N1", unknown ? Severity.NOT_CHECKED : Severity.ERROR, x, y, `${Names.quoted(y)} uses ${
        own ? Names.quoted(own) : "no message"}${unknown ? ", whose parent is in neither model. It may be "
        : ", which neither implements nor is a sub-class of "}${Names.quoted(message)}.`);
    }
    const timeout = x.timeout;
    if (timeout !== undefined && timeout !== y.timeout) {
      context.add("B4", Severity.WARNING, x, y, `The timeout of ${Names.quoted(y)} is ${y.timeout ?? "not set"}, in the specification it is ${
        timeout}.`);
    }
  }

  /** Rule B14: a finalized state has exactly its exits. */
  private checkFinalizedStates(): void {
    const { context } = this;
    for (const x of this.xStates.values()) {
      if (!x.isFinalized) continue;
      for (const y of this.onePerState(this.implementingOf(x))) {
        const s = this.state(y);
        for (const t of this.exits(y)) {
          const known = this.edges.some((e) => e.type !== AlpsType.FLOW_RESTRICTOR && e.origins.includes(x)
            && BehaviorCheck.implementsTransition(t, e.transition));
          if (!known) {
            context.error("B14", x, s, `The state ${Names.quoted(x)} is finalized, but ${Names.quoted(s)} has the additional exit ${
              Names.quoted(t)}.`);
          }
        }
        for (const guard of this.flow.additionalGuards(y)) {
          context.error("B23", x, s, `The state ${Names.quoted(x)} is finalized, but the ${this.guardNames.get(guard)} can interrupt ${
            Names.quoted(s)} without returning to it.`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- what must come after

  /** Rules B5, B7, B8, B12 and B16, from every state that implements the origin. */
  private checkTriggers(): void {
    const { context, flow } = this;
    for (const x of this.xStates.values()) {
      const own = this.edges.filter((e) => !e.fromGroup && e.origins.includes(x));
      const demands = own.filter((e) => e.triggers() && this.isImplemented(e.targets));
      const known = own.filter((e) => BehaviorCheck.isFlow(e.transition));
      if (!demands.length) continue;
      // Additional exits may also lead to what a precedence transition of X leads to. Nothing can be said if an
      // exit of X leads to a placeholder.
      const outcomes = known.filter((e) => this.isImplemented(e.targets));
      const free = outcomes.length < known.length;
      for (const y of this.onePerState(this.implementingOf(x))) {
        const open = demands.filter((e) => !this.isMerged(y, e));
        if (!open.length) continue;
        const strict = !free && open.length === demands.length;
        const s = this.state(y);
        if (strict) {
          if (s.isEndState && !x.isEndState) {
            context.add(open[0].rule(), Severity.ERROR, open[0].transition, s, `The process can end in ${Names.quoted(s)}, but ${
              BehaviorCheck.demanded(outcomes)} must come after it.`, this.names(flow.runTo(y), [y]));
          }
          this.checkAbandoned(s, this.implementingOf(x), outcomes);
          for (const guard of flow.additionalGuards(y)) this.checkAdditionalExit(y, guard, this.interrupting(y, guard), outcomes);
        }
        for (const t of this.exits(y)) {
          const labelled = known.filter((e) => BehaviorCheck.implementsTransition(t, e.transition));
          if (!labelled.length && strict) {
            for (const start of this.after(t)) this.checkAdditionalExit(y, start, this.leaving(y, t), outcomes);
          }
          for (const e of labelled) this.checkKnownExit(y, t, e);
        }
      }
    }
    // Precedence alone demands nothing after A, but its exit must be able to lead to B.
    for (const e of this.edges) {
      if (e.type !== AlpsType.PRECEDENCE || !this.isImplemented(e.targets) || !this.isImplemented(e.origins)) continue;
      for (const y of this.onePerState(this.impl(e.origins))) {
        for (const t of this.exits(y)) {
          if (!BehaviorCheck.implementsTransition(t, e.transition)) continue;
          const reachable = [...flow.reachable(this.after(t))];
          if (!reachable.length) continue; // the state itself is never reached
          if (reachable.some((n) => flow.isGap(n))) continue;
          for (const b of e.targets) {
            const targets = this.implementingOf(b);
            if (!reachable.some((n) => targets.has(n))) {
              context.error("B16", e.transition, this.state(y), `After ${this.leaving(y, t)}, ${Names.quoted(b)} can never be reached.`);
            }
          }
        }
      }
    }
  }

  private checkKnownExit(y: number, t: Transition, e: Edge): void {
    const { flow } = this;
    if (!e.triggers() || !this.isImplemented(e.targets) || this.isMerged(y, e)) return;
    const all = (1 << e.targets.length) - 1;
    const done: StepPredicate = (s) => s.memory === all || flow.isGap(s.state);
    for (const start of this.after(t)) {
      this.report(y, start, this.leaving(y, t), [e], true, flow.obligation(start, 0, this.visiting(e.targets), (s) => !done(s), done));
    }
  }

  /**
   * A state in a path need not be left by its own exits: the path can be given up, or a timeout or a guard can end the
   * whole segment while another path goes on. What must come after this state must come anyway.
   */
  private checkAbandoned(y: State, numbers: IntSet, demands: readonly Edge[]): void {
    const { flow, ySegments, yPath } = this;
    let around = ySegments.pathsAround(y);
    const at = yPath ? around.findIndex((p) => p.state === yPath.state) : -1;
    if (at >= 0) around = around.slice(0, at);
    if (!around.length) return;
    const guarded = [...numbers].some((n) => this.state(n) === y && flow.additionalGuards(n).length > 0);
    const given = around.find((p) => p.optionalToEnd || Situations.exits(ySegments.segmentOf(p)).some(Situations.isAnytime));
    if (!given && !guarded) return;
    const path = given ?? around[0];
    const goal = Goal.of(demands);
    if (goal.isTooLarge()) return; // reported with the exits
    const done: StepPredicate = (s) => goal.isReached(s.memory);
    const leaving = `${path.optionalToEnd ? "giving up" : "interrupting"} the path ${Names.quoted(path.state)} in ${Names.quoted(y)}`;
    for (const n of numbers) {
      if (this.state(n) !== y || this.unreached.has(n)) continue;
      this.report(n, n, leaving, demands, false, flow.obligation(n, 0, this.visiting(goal.targets), (s) => !done(s), done));
    }
  }

  /** An exit only Y has must lead to what one of the exits of X demands, or back to where it started (B8). */
  private checkAdditionalExit(y: number, start: number, leaving: string, demands: readonly Edge[]): void {
    const { flow } = this;
    const goal = Goal.of(demands);
    if (goal.isTooLarge()) {
      this.context.notSupported(true, demands[0].transition, `The origin of ${BehaviorCheck.describe(demands[0])} has too many targets to`
        + " check additional exits.");
      return;
    }
    const done: StepPredicate = (s) => this.isSame(s.state, y) || flow.isGap(s.state) || goal.isReached(s.memory);
    this.report(y, start, leaving, demands, false, flow.obligation(start, 0, this.visiting(goal.targets), (s) => !done(s), done));
  }

  /**
   * Endless loops do not break the specification and only give a note, unless a transition of X (`required`) leads
   * nowhere else: then it is not implemented.
   */
  private report(y: number, start: number, leaving: string, demands: readonly Edge[], required: boolean, failure: Failure | undefined): void {
    if (!failure) return;
    const what = BehaviorCheck.demanded(demands);
    const e = demands[0];
    // In a choice segment the example must also lead to the right situation of the other paths.
    const known = !this.situations.size || !this.isFlattened(this.state(y));
    const before = known ? [...this.flow.runTo(y), y] : this.flow.runTo(start);
    const add = (rule: string, severity: Severity, message: string) => this.context.add(rule, severity, e.transition, this.state(y),
      `After ${leaving}${message}`, this.names(before, failure.run));
    switch (failure.kind) {
      case FailureKind.ENDS:
        add(e.rule(), Severity.ERROR, `${this.abandoned.has(failure.run.at(-1)!) ? ` ${Names.quoted(this.yBehavior)} is given up`
          : " the process can end"} without ${what}.`);
        break;
      case FailureKind.UNREACHABLE:
        add("B16", required ? Severity.ERROR : Severity.NOTE, `, ${what} can never be reached.`);
        break;
      case FailureKind.TRAPPED:
        add("B16", Severity.NOTE, ` the process can get to where ${what} can no longer be reached.`);
    }
  }

  private leaving(y: number, t: Transition): string {
    return `leaving ${Names.quoted(this.state(y))} by ${Names.quoted(t)}`;
  }

  private interrupting(y: number, guard: number): string {
    return `interrupting ${Names.quoted(this.state(y))} by the ${this.guardNames.get(guard)}`;
  }

  static demanded(demands: readonly Edge[]): string {
    return distinct(demands.map((e) => BehaviorCheck.namesOf(e.targets))).join(" or ");
  }

  /** Remembers which of the given states of X the run has visited, one bit each. */
  private visiting(states: readonly State[]): Remember {
    const bits = states.map((s) => this.implementingOf(s));
    return (state, memory) => {
      let m = memory;
      for (let i = 0; i < bits.length; i++) if (bits[i].has(state)) m |= 1 << i;
      return m;
    };
  }

  // ---------------------------------------------------------------- what must come before

  /** Rules B6 and B7: B only after one of its origins in X; for a group after all its members (B13). */
  private checkPrecedences(): void {
    const before = new Map<State, Edge[]>();
    for (const e of this.edges) if (e.precedes()) for (const b of e.targets) computeIfAbsent(before, b, () => []).push(e);
    for (const [b, rules] of before) this.checkPrecedence(b, rules);
  }

  private checkPrecedence(b: State, rules: readonly Edge[]): void {
    const { context, flow } = this;
    const targets = this.implementingOf(b);
    if (!targets.size || b.isInitialState || this.first.has(b.iri)) return;
    if (!rules.every((e) => this.isImplemented(e.origins))) return;
    // Single origins need no memory of their own: one bit for all of them. Groups need one bit per member.
    const groups = rules.filter((e) => e.fromGroup);
    const single = new Set(rules.filter((e) => !e.fromGroup).flatMap((e) => [...this.impl(e.origins)]));
    const members = distinct(groups.flatMap((e) => e.origins));
    if (members.length > MAX_GROUP) {
      context.notSupported(true, b, `The groups before ${Names.quoted(b)} have too many states.`);
      return;
    }
    const enough = groups.map((e) => e.origins.reduce((m, s) => m | 2 << members.indexOf(s), 0));
    const visited = this.visiting(members);
    // Two more bits: in a guard that X has too, and in the state it led to, which may come without its origins.
    const bits = members.length + 1;
    const guard = 1 << bits;
    const excused = 2 << bits;
    const remember: Remember = (state, memory) => {
      const m = memory & (guard - 1);
      if (flow.isPermitted(state)) return m | guard;
      // What is open about B itself comes after it.
      if (flow.isGap(state) && !targets.has(state)) return m | 1;
      return visited(state, m >> 1) << 1 | m & 1 | (single.has(state) ? 1 : 0) | ((memory & guard) !== 0 ? excused : 0);
    };
    const allowed: StepPredicate = (s) => (s.memory & 1) !== 0 || enough.some((m) => (s.memory & m) === m);
    const run = flow.findAll(flow.initial, 0, remember,
      (s) => targets.has(s.state) && !allowed(s) && (s.memory & excused) === 0, allowed);
    if (!run) return;
    const e = rules[0];
    const y = this.state(run.at(-1)!);
    context.add(e.rule(), Severity.ERROR, e.transition, y, `${Names.quoted(y)} can come without ${
      distinct(rules.map((r) => BehaviorCheck.namesOf(r.origins))).join(" or ")} before it.`, this.names(run));
  }

  // ---------------------------------------------------------------- groups as origins

  /** Rule B13: once all members were visited, C must come; and all must be able to happen in one run. */
  private checkGroupOrigins(): void {
    const { context, flow, ySubject } = this;
    for (const e of this.edges) {
      if (!e.fromGroup || !BehaviorCheck.isFlow(e.transition) || !this.isImplemented(e.origins)) continue;
      const all = (1 << e.origins.length) - 1;
      const visited = this.visiting(e.origins);
      const members = this.impl(e.origins);
      const origins = BehaviorCheck.namesOf(e.origins);
      if (!flow.findAll(flow.initial, 0, visited, (s) => s.memory === all, NEVER)) {
        if ([...flow.reachable([flow.initial])].some((n) => flow.isGap(n))) continue;
        context.error("B13", e.transition, ySubject, `No run visits all of ${origins}, but only together they lead to ${
          BehaviorCheck.namesOf(e.targets)}.`);
        continue;
      }
      if (!e.triggers() || !this.isImplemented(e.targets)) continue;
      for (const c of e.targets) {
        const targets = this.implementingOf(c);
        const done = all + 1;
        const remember: Remember = (state, memory) => {
          const m = visited(state, memory & all);
          if (targets.has(state) || flow.isGap(state)) return m === all ? m | done : m;
          return members.has(state) ? m : m | memory & done;
        };
        const failure = flow.obligation(flow.initial, 0, remember, (s) => s.memory === all, NEVER);
        if (!failure) continue;
        const ends = failure.kind === FailureKind.ENDS;
        context.add("B13", ends ? Severity.ERROR : Severity.NOTE, e.transition, ySubject, `After ${origins} the process can ${
          ends ? "end without" : "get to where it can no longer reach"} ${Names.quoted(c)}.`, this.names(failure.run));
      }
    }
  }

  // ---------------------------------------------------------------- final transitions and flow restrictors

  /** Rule B9: a final transition is a standard one (checked with the others) that also leads directly to its target. */
  private checkFinalTransitions(): void {
    for (const e of this.edges) {
      if (e.type !== AlpsType.FINALIZED || !this.isImplemented(e.origins) || !this.isImplemented(e.targets)) continue;
      const targets = this.states(this.impl(e.targets));
      for (const y of this.onePerState(this.impl(e.origins))) {
        for (const t of this.exits(y)) {
          if (BehaviorCheck.implementsTransition(t, e.transition) && !members(t.target!).some((s) => targets.has(s))) {
            this.context.add("B9", Severity.ERROR, e.transition, t, `The final transition ${BehaviorCheck.describe(e)} must lead directly to ${
              BehaviorCheck.namesOf(e.targets)}.`, this.names(this.step(y, t)));
          }
        }
      }
    }
  }

  /** Rule B10. */
  private checkFlowRestrictors(): void {
    for (const e of this.edges) {
      if (e.type !== AlpsType.FLOW_RESTRICTOR) continue;
      this.restrict(e, e.origins, e.targets);
      if (e.transition.values(Alps.isBiDirectional).some((v) => v === "true" || v === "1")) this.restrict(e, e.targets, e.origins);
    }
  }

  private restrict(e: Edge, origins: readonly State[], targets: readonly State[]): void {
    const { flow } = this;
    const forbidden = this.impl(targets);
    const wanted = (s: FlowStep) => forbidden.has(s.state);
    for (const y of this.impl(origins)) {
      for (const next of flow.next(y)) {
        const run = flow.find(next, 0, NOTHING, wanted, NEVER);
        if (!run) continue;
        const s = this.state(y);
        this.context.add("B10", Severity.ERROR, e.transition, s, `${Names.quoted(this.state(run.at(-1)!))} can come after ${
          Names.quoted(s)}, which a flow restrictor forbids.`, this.names(flow.runTo(y), [y], run));
        break;
      }
    }
  }

  private checkReachability(): void {
    if (this.open) return; // how a state is reached may be left open
    const reachable = this.states(this.flow.reachable([this.flow.initial]));
    for (const [iri, ys] of this.implementing) {
      const x = this.xStates.get(iri)!;
      for (const y of this.states(ys)) {
        if (!reachable.has(y)) {
          this.context.add("M2", Severity.WARNING, x, y, `${Names.quoted(y)} implements ${Names.quoted(x)}, but no run ever gets there.`);
        }
      }
    }
  }

  // ---------------------------------------------------------------- choice segments

  /** Rules H4 and H5: a choice segment of X is there in Y with the same paths, and each path is compared on its own. */
  private checkSegments(): void {
    for (const x of this.xSegments.segments()) {
      const ys = this.implementing.get(x.iri);
      if (!ys) continue; // in a path, compared with that
      for (const y of this.states(ys)) if (y.kind === StateKind.CHOICE_SEGMENT) this.checkSegment(x, y);
    }
    if (!this.xSegments.isEmpty() && !this.xPath) this.checkPlaces();
  }

  /** Rule H8: a choice segment is not split up; one of the parts has it as a whole. */
  private checkSegmentsTogether(): void {
    this.xSegments = Segments.of(this.xBehavior);
    const segments = this.yBehaviors.flatMap((b) => BehaviorCheck.states(b)).filter((y) => y.kind === StateKind.CHOICE_SEGMENT);
    for (const x of this.xSegments.segments()) {
      const found = segments.filter((y) => Context.implemented(y).has(x.iri)).length;
      if (found === 1) continue;
      this.context.error("H8", x, this.ySubject, `The choice segment ${Names.quoted(x)} must not be split up: exactly one of ${this.who()}`
        + ` must have it as a whole, but ${found ? "several" : "none"} of them implement it.`);
    }
    if (!this.xSegments.isEmpty()) this.checkPlaces();
  }

  private checkPlaces(): void {
    const { xSegments, xBehavior } = this;
    const inside = new Map<string, Path>();
    for (const s of BehaviorCheck.states(xBehavior)) {
      const path = xSegments.pathOf(s);
      if (path) inside.set(s.iri, path);
    }
    for (const t of xBehavior.transitions) {
      const path = xSegments.isInside(t) ? xSegments.pathOf(t.source!) : undefined;
      if (path) inside.set(t.iri, path);
    }
    for (const b of this.yBehaviors) {
      const segments = Segments.of(b);
      for (const s of BehaviorCheck.states(b)) this.checkPlace(s, segments.pathsAround(s), inside);
      for (const t of b.transitions) {
        const source = t.source;
        if (source) this.checkPlace(t, segments.pathsAround(source), inside);
      }
    }
  }

  /** What implements something in a path of X must lie in the path that implements this one. */
  private checkPlace(y: PassElement, places: readonly Path[], inside: ReadonlyMap<string, Path>): void {
    for (const iri of Context.implemented(y)) {
      const path = inside.get(iri);
      if (!path || places.some((p) => Context.implemented(p.state).has(path.state.iri))) continue;
      const x = this.context.inX(iri)!;
      this.context.error("H4", x, y, `${Names.quoted(y)} implements ${Names.quoted(x)}, but it does not lie in a path that implements ${
        Names.quoted(path.state)}.`);
    }
  }

  /**
   * Rule H10: only what X has too can end a segment of X before its paths are finished. Everything else must come back
   * to the segment. Returns whether there is something that does.
   */
  private checkInterruptions(x: State, y: State): boolean {
    const { flow } = this;
    if (this.xSegments.paths(x).every((p) => p.optionalToStart && p.optionalToEnd)) return false;
    const active = new Map<number, Place>();
    for (const s of this.situations.values()) {
      for (const { situation, number } of s.known.values()) {
        const place = s.find(situation, y);
        if (place) active.set(number, place);
      }
    }
    const allowed = new Set<number>();
    for (const t of Situations.exits(y)) {
      if (Situations.isAnytime(t)
        && Situations.exits(x).some((e) => Situations.isAnytime(e) && BehaviorCheck.implementsTransition(t, e))) {
        for (const n of this.after(t)) allowed.add(n);
      }
    }
    const any: Situations = this.situations.values().next().value!;
    const back: StepPredicate = (s) => active.has(s.state) || flow.isGap(s.state);
    let result = false;
    for (const n of [...active.keys()].sort((a, b) => a - b)) {
      for (const next of flow.next(n)) {
        if (active.has(next) || allowed.has(next) || flow.isPermitted(next) || flow.isGap(next) || any.isFinished(active.get(n)!)) continue;
        result = true;
        const failure = flow.obligation(next, 0, NOTHING, (s) => !back(s), back);
        if (!failure) continue;
        const guard = this.guardNames.get(next);
        this.context.add("H10", Severity.ERROR, x, y, `The choice segment ${Names.quoted(y)} can be left before its paths are finished, ${
          guard !== undefined ? `by the ${guard}` : `to ${Names.quoted(this.state(next))}`}, without coming back to it. ${Names.quoted(x)} does`
          + " not allow that.", this.names(flow.runTo(n), [n], failure.run));
        return false; // said once is enough
      }
    }
    return result;
  }

  private checkSegment(x: State, y: State): void {
    const { context } = this;
    const interrupted = this.checkInterruptions(x, y) || this.interruptedAbove;
    const xPaths = this.xSegments.paths(x);
    const yPaths = this.ySegments.paths(y);
    for (const p of xPaths) {
      const found = yPaths.filter((q) => Context.implemented(q.state).has(p.state.iri));
      if (found.length !== 1) {
        context.error("H4", p.state, y, `${found.length ? "More than one path" : "No path"} of the choice segment ${Names.quoted(y)} implements`
          + ` the path ${Names.quoted(p.state)}.`);
        continue;
      }
      const q = found[0];
      if (p.optionalToStart !== q.optionalToStart) {
        context.error("H4", p.state, q.state, `The path ${Names.quoted(q.state)} is ${q.optionalToStart ? "optional" : "mandatory"} to start,`
          + ` but ${Names.quoted(p.state)} is not.`);
      }
      if (p.optionalToEnd !== q.optionalToEnd) {
        context.error("H4", p.state, q.state, `The path ${Names.quoted(q.state)} is ${q.optionalToEnd ? "optional" : "mandatory"} to end, but`
          + ` ${Names.quoted(p.state)} is not.`);
      }
      const check = this.forPath(p, q, this.partWith(y));
      check.interruptedAbove = interrupted;
      if (check.readPath(this.open, interrupted)) {
        check.checkRules();
        check.checkSegments();
      }
    }
    for (const q of yPaths) {
      const links = Context.implemented(q.state);
      const count = xPaths.filter((p) => links.has(p.state.iri)).length;
      if (count === 1) continue;
      context.error("H4", x, q.state, `The path ${Names.quoted(q.state)} implements ${count ? "several paths" : "no path"} of the choice`
        + ` segment ${Names.quoted(x)}, which must stay as it is.`);
    }
  }

  /** The subject of Y that a state belongs to. */
  private partWith(y: State): Subject {
    return this.parts[this.partOf.get(this.number.get(y)!)!];
  }

  /** Rule B18: where X calls a macro, Y must call the same one, or one that implements it. */
  private checkMacros(): void {
    for (const x of this.xStates.values()) {
      for (const macro of x.related(StandardPass.referencesMacroBehavior)) {
        for (const y of this.states(this.implementingOf(x))) this.checkCall(x, macro, y);
      }
    }
  }

  private checkCall(x: State, macro: PassElement, y: State): void {
    const { context, top } = this;
    const called = y.related(StandardPass.referencesMacroBehavior);
    const inX = context.inX(macro.iri);
    const xMacro = inX instanceof SubjectBehavior ? inX : undefined;
    if (called.some((c) => c.iri === macro.iri)) {
      if (!xMacro?.transitions.some(BehaviorCheck.isFlow)) return;
      const i = [...top.interruptersOf(y), ...this.timeoutsOf(x, y)].find((other) => !other.permitted && !other.restarts);
      if (i) {
        context.notSupported(false, y, `The ${i.name} can interrupt the macro ${Names.quoted(macro)} of the specification, which ${
          Names.quoted(y)} calls directly. Whether its rules still hold then is not checked yet.`);
      }
      return;
    }
    const start = `${Names.quoted(x)} calls the macro ${Names.quoted(macro)}, but ${Names.quoted(y)}`;
    if (!called.length) {
      context.error("B18", x, y, `${start} calls none.`);
      return;
    }
    const own = y.macroBehavior;
    if (!own) {
      if (context.inX(called[0].iri)) {
        context.error("B18", x, y, `${start} calls the macro ${Names.quoted(called[0])}.`);
      } else {
        context.add("M5", context.mode === Mode.STRICT ? Severity.ERROR : Severity.NOT_CHECKED, x, y, `${start} calls the macro <${
          called[0].iri}>, which is not available. It may or may not implement the required one.`);
      }
    } else if (!context.implementedProvided(own).has(macro.iri)) {
      context.error("B18", x, y, `${start} calls the macro ${Names.quoted(own)}, which does not implement it.`);
    } else if (xMacro) {
      const check = new BehaviorCheck(context, this.implementers, this.xExchanges, this.xSubject, [this.partWith(y)], xMacro, [own]);
      check.interrupters = [...top.interruptersOf(y), ...this.timeoutsOf(x, y)];
      check.limited = top.limitedIn(y);
      check.run();
    } else {
      context.notSupported(true, x, `The macro that ${Names.quoted(x)} calls is not available.`);
    }
  }

  // ---------------------------------------------------------------- texts

  static describe(e: Edge): string {
    return `${Names.quoted(e.transition)} (${BehaviorCheck.namesOf(e.origins)} to ${BehaviorCheck.namesOf(e.targets)})`;
  }

  static namesOf(states: readonly State[]): string {
    return states.map(Names.quoted).join(" and ");
  }

  private names(...runs: (readonly number[])[]): string[] {
    return runs.flat().filter((n) => !this.between.has(n)).map((n) => this.guardNames.get(n) ?? Names.of(this.state(n)));
  }
}

/** Whether a transition only says that something comes some time later or before. */
function isLoose(t: Transition): boolean {
  const type = t.alpsType;
  return type === AlpsType.TRIGGER || type === AlpsType.PRECEDENCE || isOfGroup(t);
}

/**
 * Whether a transition begins or ends at a group. It demands all members, so a way through one of them alone is not
 * what Y draws. Every other transition is taken as it is drawn (C2).
 */
function isOfGroup(t: Transition): boolean {
  return BehaviorCheck.isFlow(t) && (t.source?.kind === StateKind.GROUP || t.target?.kind === StateKind.GROUP);
}

function isReturn(s: State): boolean {
  return s.kind === StateKind.RETURN_TO_ORIGIN;
}

function members(s: State): State[] {
  if (s.kind !== StateKind.GROUP) return [s];
  return distinct(s.innerStates.flatMap(members));
}

function bound(x: State, property: string, otherwise: number): number {
  for (const v of x.values(property)) {
    // Not a number: no bound, as for "*".
    const text = strip(v);
    const n = /^[+-]?[0-9]+$/.test(text) ? Number(text) : -1;
    if (n >= 0 && n < 2 ** 31) return n;
  }
  return otherwise;
}

/** The name of a kind of state or transition in a text. */
function kindText(kind: StateKind | TransitionKind): string {
  return kind.toLowerCase().replaceAll("_", " ");
}
