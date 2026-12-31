import { type PassElement, type State, StateKind, type SubjectBehavior, type Transition } from "../elements.js";
import { StandardPass } from "../generated/vocab.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { Guard } from "./guard.js";
import { sameList } from "./java.js";
import { Names } from "./names.js";

/**
 * One path of a choice segment: where it starts, and the states in it, but not what lies in a choice segment among
 * them. A transition to the path itself finishes it.
 */
export class Path {
  constructor(readonly state: State, readonly first: State, readonly inner: readonly State[],
              readonly optionalToStart: boolean, readonly optionalToEnd: boolean) {}

  /** A path that lies in two choice segments is read twice, and is still the same one. */
  equals(other: Path): boolean {
    return this === other || this.state === other.state && this.first === other.first && sameList(this.inner, other.inner)
      && this.optionalToStart === other.optionalToStart && this.optionalToEnd === other.optionalToEnd;
  }

  isIn(paths: readonly Path[]): boolean {
    return paths.some((p) => this.equals(p));
  }

  contains(s: State): boolean {
    return s === this.state || this.inner.includes(s);
  }

  /** The transitions inside the path, with those that finish it, but without the one to its first state. */
  transitions(behavior: SubjectBehavior): Transition[] {
    return behavior.transitions.filter((t) => {
      const source = t.source;
      const target = t.target;
      return source && target && this.inner.includes(source) && this.contains(target);
    });
  }
}

/** Something wrong with a behavior itself, whatever it implements (H6). */
export interface Problem {
  readonly element: PassElement;
  readonly message: string;
  /** Whether something is only missing, which is no mistake in a specification. */
  readonly incomplete: boolean;
}

/** The choice segments of a behavior (rules H1 to H10): groups of paths that run in any sequence, their steps mixed. */
export class Segments {
  private readonly pathsOf = new Map<State, Path[]>();
  private readonly pathByState = new Map<State, Path>();
  readonly problems: Problem[] = [];

  private constructor() {}

  static of(behavior: SubjectBehavior): Segments {
    const result = new Segments();
    const states = BehaviorCheck.states(behavior);
    for (const s of states) if (s.kind === StateKind.CHOICE_SEGMENT) result.read(s, behavior);
    for (const s of states) {
      if (s.kind === StateKind.CHOICE_SEGMENT_PATH && ![...result.pathsOf.values()].flat().some((p) => p.state === s)
        && !result.problems.some((p) => p.element === s)) {
        result.problem(s, `The path ${Names.quoted(s)} lies in no choice segment of its behavior.`);
      }
    }
    for (const [s, own] of result.pathsOf) {
      if (result.pathsAround(s).some((p) => p.isIn(own))) {
        result.problem(s, `The choice segment ${Names.quoted(s)} lies in itself.`);
        return result;
      }
    }
    if (!result.isEmpty()) result.check(behavior);
    return result;
  }

  private problem(element: PassElement, message: string, incomplete = false): void {
    this.problems.push({ element, message, incomplete });
  }

  private read(segment: State, behavior: SubjectBehavior): void {
    const own: Path[] = [];
    for (const p of segment.innerStates) {
      if (p.kind !== StateKind.CHOICE_SEGMENT_PATH) {
        this.problem(p, `${Names.quoted(p)} lies in the choice segment ${Names.quoted(segment)}, but in none of its paths.`);
        continue;
      }
      const inner = new Set<State>();
      const deeper = new Set<State>(); // some tools list these in the outer path too
      const todo = p.innerStates;
      while (todo.length) {
        const s = todo.shift()!;
        if (inner.has(s)) continue;
        inner.add(s);
        if (s.kind === StateKind.CHOICE_SEGMENT) for (const d of Segments.within(s)) deeper.add(d);
        else todo.push(...s.innerStates);
      }
      for (const d of deeper) inner.delete(d);
      const first = p.initialInnerState
        ?? behavior.transitions.filter((t) => t.source === p).map((t) => t.target).find((t) => t !== undefined);
      if (!first || !inner.has(first)) {
        this.problem(p, `The path ${Names.quoted(p)} has no first state.`);
        continue;
      }
      const path = new Path(p, first, [...inner],
        isTrue(p, StandardPass.isOptionalToStartChoiceSegmentPath, StandardPass.OptionalToStartChoiceSegmentPath),
        isTrue(p, StandardPass.isOptionalToEndChoiceSegmentPath, StandardPass.OptionalToEndChoiceSegmentPath));
      own.push(path);
      this.pathByState.set(p, path);
      for (const s of inner) {
        const other = this.pathByState.get(s);
        this.pathByState.set(s, path);
        if (other) this.problem(s, `${Names.quoted(s)} lies in the paths ${Names.quoted(other.state)} and ${Names.quoted(p)}.`);
      }
    }
    this.pathsOf.set(segment, own);
  }

  /** Everything in a state, on all levels. */
  static within(s: State): Set<State> {
    const result = new Set(s.innerStates);
    // what is added is looked at as well
    for (const inner of result) for (const i of inner.innerStates) result.add(i);
    return result;
  }

  private check(behavior: SubjectBehavior): void {
    for (const t of behavior.transitions) {
      const source = t.source;
      const target = t.target;
      if (!BehaviorCheck.isFlow(t) || !source || !target) continue;
      const from = this.pathByState.get(source);
      const to = this.pathByState.get(target);
      if (from === to) continue;
      this.problem(t, `The transition ${Names.quoted(t)}${from ? ` leaves the path ${Names.quoted(from.state)}`
        : ` leads into the path ${Names.quoted(to!.state)}`}. Only the whole choice segment can be entered and left.`);
    }
    for (const [s, path] of this.pathByState) {
      if (s.isEndState || s.kind === StateKind.RETURN_TO_ORIGIN) {
        this.problem(s, `${Names.quoted(s)} ends the behavior inside the path ${Names.quoted(path.state)}.`);
      }
    }
    for (const segment of this.pathsOf.keys()) {
      if (!this.pathByState.has(segment) && !segment.isEndState && !segment.outgoingTransitions.some(BehaviorCheck.isFlow)) {
        this.problem(segment, `No transition leaves the choice segment ${Names.quoted(segment)}.`, true);
      }
    }
  }

  isEmpty(): boolean {
    return this.pathsOf.size === 0;
  }

  segments(): State[] {
    return [...this.pathsOf.keys()];
  }

  paths(segment: State): readonly Path[] {
    return this.pathsOf.get(segment) ?? [];
  }

  /** The paths around a state, from the inside to the outside; more than one if choice segments are nested. */
  pathsAround(s: State): Path[] {
    const result: Path[] = [];
    let p = this.pathByState.get(s);
    while (p && !p.isIn(result)) {
      result.push(p);
      p = this.pathByState.get(this.segmentOf(p));
    }
    return result;
  }

  segmentOf(path: Path): State {
    for (const [segment, own] of this.pathsOf) if (path.isIn(own)) return segment;
    throw new Error(`${path.state} is in no choice segment`);
  }

  /** The path a state lies in or is; undefined for all others. If segments are nested, it is the innermost one. */
  pathOf(s: State): Path | undefined {
    return this.pathByState.get(s);
  }

  /**
   * Rule H7: a guard guards a choice segment as a whole or not at all. Returns the guard with the segments and all
   * states in them, or undefined after adding what is wrong to `wrong`.
   */
  withInside(guard: Guard, wrong: string[]): Guard | undefined {
    const states = new Set(guard.states);
    for (const segment of this.pathsOf.keys()) {
      if (this.pathByState.has(segment)) continue; // guarded with the segment around it
      const inside = Segments.within(segment);
      // A path or segment that is named stands for all states in it.
      const named = new Set<State>();
      for (const s of inside) {
        if (!guard.states.includes(s)) continue;
        named.add(s);
        if (s.kind !== StateKind.GROUP) for (const i of Segments.within(s)) named.add(i);
      }
      if (!guard.states.includes(segment)) {
        if (named.size === 0) continue;
        if ([...inside].some((s) => !named.has(s) && s.kind !== StateKind.GROUP && s.kind !== StateKind.CHOICE_SEGMENT
          && s.kind !== StateKind.CHOICE_SEGMENT_PATH)) {
          wrong.push(`guards only a part of the choice segment ${Names.quoted(segment)}. It must guard all of it or nothing`);
        }
      }
      states.add(segment);
      for (const s of inside) states.add(s);
    }
    return wrong.length ? undefined
      : new Guard(guard.behavior, guard.first, [...states], guard.whole, guard.returns, guard.jumps, guard.ends);
  }

  isInside(t: Transition): boolean {
    const source = t.source;
    const target = t.target;
    return !!source && this.pathByState.has(source) || !!target && this.pathByState.has(target);
  }
}

function isTrue(path: State, property: string, type: string): boolean {
  return path.hasType(type) || path.values(property).some((v) => v.toLowerCase() === "true" || v === "1");
}
