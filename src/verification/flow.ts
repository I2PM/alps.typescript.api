import { IntSet, KeyedMap, KeyedSet, computeIfAbsent } from "./java.js";

/** A state of the behavior together with what the run remembers (32 bits). */
export interface FlowStep {
  readonly state: number;
  readonly memory: number;
}

export enum FailureKind {
  /** The run can end without it. */
  ENDS,
  /** It can never happen, whatever the run does. */
  UNREACHABLE,
  /** The run can get to where it can never happen any more. */
  TRAPPED,
}

/** Why an obligation can fail, with an example run. */
export interface Failure {
  readonly kind: FailureKind;
  readonly run: readonly number[];
}

/** The memory after a state was entered, from the memory before. */
export type Remember = (state: number, memory: number) => number;
export type StepPredicate = (s: FlowStep) => boolean;

const NOTHING: Remember = () => 0;
const NEVER: StepPredicate = () => false;
const stepKey = (s: FlowStep): number => s.state * 2 ** 32 + (s.memory >>> 0);

/** Steps, each with the step it was first reached from. */
type Steps = KeyedMap<FlowStep, FlowStep | undefined>;

/**
 * The runs through a behavior, as a graph of numbered states. The questions the behavior rules ask are answered by
 * searching pairs of a state and a memory (which of the interesting states the run has visited).
 */
export class Flow {
  private readonly following: IntSet[] = [];
  private readonly ends = new Set<number>();
  /** States that stand for a guard interrupting the state before. */
  private readonly guards = new Set<number>();
  /** Those of them that the specification has too, so that what they skip is allowed. */
  private readonly permitted = new Set<number>();
  /** Places where a more detailed model can still add something, so that nothing is certain about them (C2). */
  private readonly gaps = new Set<number>();
  initial = -1;

  addState(end: boolean): number {
    this.following.push(new IntSet());
    const n = this.following.length - 1;
    if (end) this.ends.add(n);
    return n;
  }

  /** Adds the interruption of `interrupted` by a guard. */
  addGuard(interrupted: number, end: boolean, allowed: boolean): number {
    const guard = this.addState(end);
    this.guards.add(guard);
    if (allowed) this.permitted.add(guard);
    this.addTransition(interrupted, guard);
    return guard;
  }

  setEnd(state: number): void {
    this.ends.add(state);
  }

  setGap(state: number): void {
    this.gaps.add(state);
  }

  isGap(state: number): boolean {
    return this.gaps.has(state);
  }

  isPermitted(state: number): boolean {
    return this.permitted.has(state);
  }

  /** The guards that can interrupt a state without the specification having them. */
  additionalGuards(state: number): number[] {
    return [...this.following[state]].filter((n) => this.guards.has(n) && !this.permitted.has(n));
  }

  next(state: number): IntSet {
    return this.following[state];
  }

  addTransition(from: number, to: number): void {
    this.following[from].add(to);
  }

  canEnd(state: number): boolean {
    // Waiting for a guard is no way on.
    return this.ends.has(state) || !this.guards.has(state) && [...this.following[state]].every((n) => this.guards.has(n));
  }

  /** All states a run can be in after `from`, including the start states themselves. */
  reachable(from: Iterable<number>): Set<number> {
    // a Set gives what is added while going through it as well
    const seen = new Set(from);
    for (const state of seen) for (const n of this.following[state]) seen.add(n);
    return seen;
  }

  /** Whether a run can come back to `state` (all numbers of it are the `same`), other than by a permitted guard. */
  isInLoop(state: number, same: (n: number) => boolean): boolean {
    return [...this.following[state]].some((n) => this.find(n, 0, NOTHING, (s) => same(s.state), NEVER) !== undefined);
  }

  /** The shortest run from the initial state to `state`, without `state` itself; empty if there is none. */
  runTo(state: number): number[] {
    if (this.initial < 0) return [];
    return this.findAll(this.initial, 0, NOTHING, (s) => s.state === state, NEVER)?.slice(0, -1) ?? [];
  }

  /**
   * The shortest run from `start` to a step that `wanted` accepts, if any. The memory of a step follows from the state
   * entered and the memory before; runs are not followed beyond steps that `stop` accepts, nor into permitted guards.
   */
  find(start: number, memory: number, remember: Remember, wanted: StepPredicate, stop: StepPredicate): number[] | undefined {
    return first(this.explore(start, memory, remember, wanted, (s) => stop(s) || this.permitted.has(s.state)),
      (s) => wanted(s) && !this.permitted.has(s.state));
  }

  /** The same, but also through permitted guards. */
  findAll(start: number, memory: number, remember: Remember, wanted: StepPredicate, stop: StepPredicate): number[] | undefined {
    return first(this.explore(start, memory, remember, wanted, stop), wanted);
  }

  /**
   * Whether every run from `start` fulfils an obligation. A step owes something as long as `owing` accepts it;
   * `settling` accepts the steps after which a run need not be followed. A permitted guard settles everything.
   *
   * @return undefined if every run does, else why not
   */
  obligation(start: number, memory: number, remember: Remember, owing: StepPredicate, settling: StepPredicate): Failure | undefined {
    const open: StepPredicate = (s) => owing(s) && !this.permitted.has(s.state);
    const settled: StepPredicate = (s) => settling(s) || this.permitted.has(s.state);
    const from = this.explore(start, memory, remember, NEVER, settled);
    const good = new KeyedSet(stepKey);
    const back = new Map<number, FlowStep[]>();
    for (const s of from.keys()) {
      if (!open(s)) good.add(s);
      if (settled(s)) continue;
      for (const n of this.following[s.state]) {
        computeIfAbsent(back, stepKey({ state: n, memory: remember(n, s.memory) }), () => []).push(s);
      }
    }
    // Everything from which a step that owes nothing can be reached.
    for (const g of good) for (const s of back.get(stepKey(g)) ?? []) good.add(s);
    for (const s of from.keys()) if (open(s) && this.canEnd(s.state)) return { kind: FailureKind.ENDS, run: run(from, s) };
    let isFirst = true;
    for (const s of from.keys()) {
      if (!good.has(s)) return isFirst ? { kind: FailureKind.UNREACHABLE, run: [start] } : { kind: FailureKind.TRAPPED, run: run(from, s) };
      isFirst = false;
    }
    return undefined;
  }

  /** All steps in the order of a breadth-first search, each with the step it was first reached from. */
  private explore(start: number, memory: number, remember: Remember, wanted: StepPredicate, stop: StepPredicate): Steps {
    const from: Steps = new KeyedMap(stepKey);
    from.set({ state: start, memory: remember(start, memory) }, undefined);
    // what is added is searched as well, in this order
    for (const s of from.keys()) {
      if (wanted(s)) return from;
      if (stop(s)) continue;
      for (const n of this.following[s.state]) {
        const t = { state: n, memory: remember(n, s.memory) };
        if (!from.has(t)) from.set(t, s);
      }
    }
    return from;
  }
}

function first(from: Steps, wanted: StepPredicate): number[] | undefined {
  for (const s of from.keys()) if (wanted(s)) return run(from, s);
  return undefined;
}

function run(from: Steps, end: FlowStep): number[] {
  const result: number[] = [];
  for (let s: FlowStep | undefined = end; s; s = from.get(s)) result.push(s.state);
  return result.reverse();
}
