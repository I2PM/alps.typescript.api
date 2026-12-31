import {
  BehaviorKind, type ProcessModel, type State, StateKind, type Subject, type SubjectBehavior, SubjectKind,
} from "../elements.js";
import { StandardPass } from "../generated/vocab.js";
import { BehaviorCheck } from "./behaviorCheck.js";

/** Whether a guard can interrupt the normal behavior of its subject at all (B27). */
export enum GuardStatus { ACTIVE, DEACTIVATED, UNCLEAR }

/** A guard of a subject, seen from the behavior it guards (rules B20 to B23). */
export class Guard {
  constructor(
    /** What the guard does. */
    readonly behavior: SubjectBehavior,
    /** The state it starts in. */
    readonly first: State,
    /** The states it guards; empty if it guards the whole behavior. */
    readonly states: readonly State[],
    /** Whether it guards the whole behavior. */
    readonly whole: boolean,
    /** Whether it can return to the interrupted state. */
    readonly returns: boolean,
    /** The states of the guarded behavior where it can continue instead. */
    readonly jumps: ReadonlySet<State>,
    /** Whether the process can end inside the guard. */
    readonly ends: boolean,
  ) {}

  static isGuard(b: SubjectBehavior): boolean {
    return b.kind === BehaviorKind.GUARD || b.subject?.kind === SubjectKind.GUARD_EXTENSION;
  }

  /**
   * Rule B27: a guard on a layer with a lower priority (a greater number) than the normal behavior is deactivated. With
   * extension layers the normal behavior can lie on several layers. If a priority is missing, the guard is active.
   */
  static status(guard: SubjectBehavior, subject: Subject, model: ProcessModel): GuardStatus {
    const layers = model.layers;
    const holder = guard.subject;
    const normal = layers.filter((l) => l.subjects.includes(subject));
    const own = holder && holder !== subject ? layers.filter((l) => l.subjects.includes(holder)) : [];
    if (own.some((l) => normal.includes(l))) return GuardStatus.ACTIVE;
    const priority = lowest(own.map((l) => l.priority));
    const others = normal.map((l) => l.priority).filter((p) => p !== undefined);
    if (priority === undefined || others.every((p) => priority < p)) return GuardStatus.ACTIVE;
    return others.every((p) => priority > p) ? GuardStatus.DEACTIVATED : GuardStatus.UNCLEAR;
  }

  /** The guard behaviors of a subject that can become active: its own and those of its guard extensions. */
  static of(subject: Subject, model: ProcessModel): SubjectBehavior[] {
    return Guard.all(subject, model).filter((b) => Guard.status(b, subject, model) !== GuardStatus.DEACTIVATED);
  }

  /** The guard behaviors of a subject, including deactivated ones. */
  static all(subject: Subject, model: ProcessModel): SubjectBehavior[] {
    const result = new Set(subject.behaviors);
    for (const s of model.subjects) {
      if (s.extendedSubject === subject) for (const b of s.behaviors) result.add(b);
    }
    return [...result].filter((b) => Guard.isGuard(b) && b.states.length > 0);
  }

  /** A behavior and all macros it calls, directly or through other macros. */
  static withMacros(behavior: SubjectBehavior): Set<SubjectBehavior> {
    const result = new Set([behavior]);
    // what is added is looked at as well
    for (const b of result) {
      for (const s of BehaviorCheck.states(b)) {
        const macro = s.macroBehavior;
        if (macro) result.add(macro);
      }
    }
    return result;
  }

  /** Whether it is limited to certain states and one of them is in this behavior or a macro it calls. */
  isLimitedTo(behavior: SubjectBehavior): boolean {
    return !this.whole && [...Guard.withMacros(behavior)].some((b) => BehaviorCheck.states(b).some((s) => this.states.includes(s)));
  }

  /** The first state of a guard: its initial state, or its only guard receive state. */
  static first(guard: SubjectBehavior): State | undefined {
    const initial = guard.initialState;
    if (initial) return initial;
    const receives = guard.states.filter((s) => [...s.typeIris].some((t) => t.endsWith("#GuardReceiveState")));
    return receives.length === 1 ? receives[0] : undefined;
  }

  /** Reads a guard whose elements are all supported. */
  static read(guard: SubjectBehavior): Guard {
    let returns = false;
    let ends = false;
    const jumps = new Set<State>();
    const first = Guard.first(guard)!;
    const seen = new Set([first]);
    // what is added is looked at as well
    for (const s of seen) {
      const next = s.outgoingTransitions.filter(BehaviorCheck.isFlow).map((t) => t.target).filter((t) => t !== undefined);
      const kind = s.kind;
      if (kind === StateKind.RETURN_TO_ORIGIN) returns = true;
      else if (kind === StateKind.REFERENCE) {
        const to = s.referencedState;
        if (to) jumps.add(to);
      } else if (s.isEndState || next.length === 0) ends = true;
      for (const n of next) seen.add(n);
    }
    return new Guard(guard, first, guard.guardedStates, guard.related(StandardPass.guardsState).length === 0, returns, jumps, ends);
  }

  /**
   * Rule B24: whether this guard is on a layer with a higher priority (a smaller number) than the other one, so that it
   * can interrupt it. Undefined if the model does not say.
   */
  isAbove(other: Guard, model: ProcessModel): boolean | undefined {
    const own = this.layer(model);
    const theirs = other.layer(model);
    return own === undefined || theirs === undefined ? undefined : own < theirs;
  }

  private layer(model: ProcessModel): number | undefined {
    const subject = this.behavior.subject;
    return subject && lowest(model.layers.filter((l) => l.subjects.includes(subject)).map((l) => l.priority));
  }

  /** Whether the interrupted state is always resumed, so that the guard changes nothing. */
  alwaysReturns(): boolean {
    return this.returns && !this.ends && this.jumps.size === 0;
  }
}

/** The smallest of the numbers that are there. */
function lowest(numbers: readonly (number | undefined)[]): number | undefined {
  let result: number | undefined;
  for (const n of numbers) if (n !== undefined && (result === undefined || n < result)) result = n;
  return result;
}
