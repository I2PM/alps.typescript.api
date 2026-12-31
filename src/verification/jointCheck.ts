import { AlpsTransitionType, type PassElement, type State, type Transition } from "../elements.js";
import { Alps } from "../generated/vocab.js";
import { BehaviorCheck, type Edge, Goal } from "./behaviorCheck.js";
import type { Context } from "./context.js";
import { IntSet, computeIfAbsent, distinct } from "./java.js";
import { type JointNode, JointRuns, type JointStep, type Memory, type Parts } from "./jointRuns.js";
import { Names } from "./names.js";
import { Severity } from "./severity.js";

interface Violation {
  readonly rule: string;
  readonly severity: Severity;
  readonly x: PassElement;
  readonly y: PassElement;
  readonly message: string;
  readonly run: readonly string[];
}

const NOTHING: Memory = () => 0;
const NEVER = () => false;

/**
 * The rules about order for a behavior of X that several subjects of Y share (rule S11): what must come after, what must
 * come before, and what must not come after a state, in every joint run of them. In contrast to a single subject, others
 * go on while one is in a state. So a state counts as done when it is left, and as started when it is entered.
 */
export class JointCheck {
  private runs!: JointRuns;
  private found = new Map<string, Violation>();

  constructor(private readonly context: Context, private readonly check: BehaviorCheck, private readonly parts: Parts) {}

  run(): void {
    // Every run found here can really happen, if messages from outside may come at any time.
    const possible = this.violations(false, false);
    if (!possible) return;
    const first = this.runs;
    this.checkReachability();
    const waitsForOthers = first.informed.size > 0;
    const certain = waitsForOthers ? this.violations(false, true) : possible;
    const certainIncomplete = this.runs.incomplete;
    // Every possible run is in here, but maybe others too.
    const all = first.incomplete ? this.violations(true, false) : possible;
    const allCertain = waitsForOthers && certainIncomplete ? this.violations(true, true) : certain;
    if (!certain || !all || !allCertain) return;
    let undecided = [...all.keys()].some((k) => !possible.has(k));
    for (const [key, violation] of possible) {
      const v = certain.get(key) ?? violation;
      if (v.severity === Severity.NOTE || certain.has(key)) {
        this.context.add(v.rule, v.severity, v.x, v.y, v.message, v.run);
      } else if (allCertain.has(key)) {
        undecided = true;
      } else {
        this.context.add("S11", Severity.WARNING, v.x, v.y, `${v.message} This cannot happen if ${
          [...first.informed].map(Names.quoted).join(" and ")} always pass(es) things on in the right order and to the right process.`
          + " That is not checked.", v.run);
      }
    }
    if (undecided) {
      this.context.notSupported(false, this.parts.subjects()[0], `More and more messages can wait between ${this.check.who()}, so not`
        + " every rule could be decided for all their runs.");
    }
  }

  private violations(unbounded: boolean, afterNews: boolean): Map<string, Violation> | undefined {
    this.runs = new JointRuns(this.parts, unbounded, afterNews);
    if (this.runs.tooLarge) {
      this.context.notSupported(false, this.parts.subjects()[0], `There are too many ways how ${this.check.who()} can work together. The`
        + " order of their states was not checked.");
      return undefined;
    }
    this.found = new Map();
    this.checkTriggers();
    this.checkPrecedences();
    this.checkGroupOrigins();
    this.checkFlowRestrictors();
    return this.found;
  }

  private add(key: string, rule: string, severity: Severity, x: PassElement, y: PassElement, message: string,
              run: readonly number[]): void {
    if (!this.found.has(key)) this.found.set(key, { rule, severity, x, y, message, run: this.names(run) });
  }

  private names(run: readonly number[]): string[] {
    return run.flatMap((n) => this.runs.nodes[n].entered.map((s) =>
      `${Names.of(this.parts.subjects()[this.parts.part(s)])}: ${Names.of(this.parts.state(s))}`));
  }

  private node(s: JointStep): JointNode {
    return this.runs.nodes[s.node];
  }

  // ---------------------------------------------------------------- what must come after

  private checkTriggers(): void {
    const { check, parts } = this;
    for (const x of check.xStates.values()) {
      const own = check.edges.filter((e) => !e.fromGroup && e.origins.includes(x));
      const demands = own.filter((e) => e.triggers() && check.isImplemented(e.targets));
      const known = own.filter((e) => BehaviorCheck.isFlow(e.transition));
      const outcomes = known.filter((e) => check.isImplemented(e.targets));
      const free = outcomes.length < known.length;
      for (const y of check.impl([x])) {
        const open = demands.filter((e) => !check.isMerged(y, e));
        const strict = !free && open.length > 0 && open.length === demands.length;
        if (strict && !(x.isEndState && parts.state(y).isEndState)) this.checkStaying(y, outcomes);
        for (const t of parts.exits(y)) {
          const labelled = known.filter((e) => BehaviorCheck.implementsTransition(t, e.transition));
          if (!labelled.length && strict) this.checkExit(y, t, outcomes, false);
          for (const e of labelled) {
            if (e.triggers() && check.isImplemented(e.targets) && !check.isMerged(y, e)) this.checkExit(y, t, [e], true);
            if (e.type === AlpsTransitionType.PRECEDENCE && check.isImplemented(e.targets)) this.checkPossible(y, t, e);
          }
        }
      }
    }
  }

  private entering(states: readonly State[]): Memory {
    const bits = states.map((s) => this.check.impl([s]));
    return (node, memory) => memory | bitsOf(bits, node.entered);
  }

  /** That everything ends while one part is still in `y`. */
  private checkStaying(y: number, outcomes: readonly Edge[]): void {
    const { runs, parts } = this;
    const goal = Goal.of(outcomes);
    if (goal.isTooLarge()) return; // reported with its exits
    const stop = (s: JointStep) => goal.isReached(s.memory) || this.node(s).left === y;
    const steps = runs.explore(runs.nodesWhere((n) => n.entered.includes(y)), this.entering(goal.targets), stop);
    for (const s of steps.keys()) {
      if (stop(s) || !runs.canEnd(s.node)) continue;
      const e = outcomes[0];
      this.add(`stay ${e.transition.iri} ${y}`, e.rule(), Severity.ERROR, e.transition, parts.state(y), `The process can end in ${
        Names.quoted(parts.state(y))}, but ${BehaviorCheck.demanded(outcomes)} must come after it.${this.waiting(s.node)}`, runs.run(steps, s));
      return;
    }
  }

  private checkExit(y: number, t: Transition, demands: readonly Edge[], known: boolean): void {
    const { runs, parts } = this;
    const start = runs.nodesWhere((n) => n.left === y && n.by === t);
    if (!start.length) return;
    const e = demands[0];
    const goal = Goal.of(demands);
    if (goal.isTooLarge()) {
      this.context.notSupported(true, e.transition, `The origin of ${BehaviorCheck.describe(e)} has too many targets to check additional exits.`);
      return;
    }
    const memory = this.entering(goal.targets);
    const done = (s: JointStep) => goal.isReached(s.memory) || !known && this.node(s).entered.includes(y);
    const steps = runs.explore(start, memory, done);
    const key = `${t.iri} ${e.transition.iri}`;
    const after = `After leaving ${Names.quoted(parts.state(y))} by ${Names.quoted(t)}`;
    const what = BehaviorCheck.demanded(demands);
    for (const s of steps.keys()) {
      if (done(s) || !runs.canEnd(s.node)) continue;
      this.add(`end ${key}`, e.rule(), Severity.ERROR, e.transition, parts.state(y),
        `${after} the process can end without ${what}.${this.waiting(s.node)}`, runs.run(steps, s));
      return;
    }
    if (runs.incomplete) return; // the way there may be among the runs left out
    const good = runs.hopeful(steps, memory, (s) => !done(s), done);
    const bad = [...steps.keys()].find((s) => !good.has(s));
    if (!bad) return;
    const never = good.size === 0;
    this.add((never ? "never " : "trapped ") + key, "B16", never && known ? Severity.ERROR : Severity.NOTE, e.transition, parts.state(y),
      never ? `${after}, ${what} can never be reached.` : `${after} the process can get to where ${what} can no longer be reached.`,
      runs.run(steps, bad));
  }

  /** Precedence alone demands nothing after A, but its exit must be able to lead to B. */
  private checkPossible(y: number, t: Transition, e: Edge): void {
    const { runs, parts } = this;
    const start = runs.nodesWhere((n) => n.left === y && n.by === t);
    if (!start.length || runs.incomplete) return;
    const steps = [...runs.explore(start, NOTHING, NEVER).keys()];
    for (const b of e.targets) {
      const targets = this.check.impl([b]);
      if (!steps.some((s) => this.node(s).entered.some((n) => targets.has(n)))) {
        this.add(`possible ${t.iri} ${b.iri}`, "B16", Severity.ERROR, e.transition, parts.state(y),
          `After leaving ${Names.quoted(parts.state(y))} by ${Names.quoted(t)}, ${Names.quoted(b)} can never be reached.`, []);
      }
    }
  }

  /** Who waits for a message that never comes. */
  private waiting(node: number): string {
    const all = this.runs.unfinished(node).map((s) =>
      `${Names.quoted(this.parts.subjects()[this.parts.part(this.check.numberOf(s))])} stays in ${Names.quoted(s)}`);
    return all.length ? ` ${all.join(" and ")} forever.` : "";
  }

  // ---------------------------------------------------------------- what must come before

  private checkPrecedences(): void {
    const before = new Map<State, Edge[]>();
    for (const e of this.check.edges) if (e.precedes()) for (const b of e.targets) computeIfAbsent(before, b, () => []).push(e);
    for (const [b, rules] of before) this.checkPrecedence(b, rules);
  }

  private checkPrecedence(b: State, rules: readonly Edge[]): void {
    const { check, runs, parts } = this;
    const targets = check.impl([b]);
    if (targets.size === 0 || b.isInitialState || check.mayComeFirst(b)) return;
    if (!rules.every((e) => check.isImplemented(e.origins))) return;
    const single = new IntSet(rules.filter((e) => !e.fromGroup).flatMap((e) => [...check.impl(e.origins)]));
    const members = distinct(rules.filter((e) => e.fromGroup).flatMap((e) => e.origins));
    if (members.length > 30) {
      this.context.notSupported(true, b, `The groups before ${Names.quoted(b)} have too many states.`);
      return;
    }
    const bits = [single, ...members.map((s) => check.impl([s]))];
    const enough = [1, ...rules.filter((e) => e.fromGroup).map((e) => e.origins.reduce((m, s) => m | 2 << members.indexOf(s), 0))];
    const allowed = (m: number) => enough.some((n) => (m & n) === n);
    const steps = runs.explore([0], (node, m) => (node.left < 0 ? m : m | bitsOf(bits, [node.left])), (s) => allowed(s.memory));
    for (const s of steps.keys()) {
      for (const y of this.node(s).entered) {
        // One state for both, B and what must come before it, is fine (B11).
        if (!targets.has(y) || allowed(s.memory | bitsOf(bits, [y]))) continue;
        const e = rules[0];
        const origins = distinct(rules.map((r) => BehaviorCheck.namesOf(r.origins))).join(" or ");
        this.add(`before ${b.iri}`, e.rule(), Severity.ERROR, e.transition, parts.state(y),
          `${Names.quoted(parts.state(y))} can come before ${origins} is done.`, runs.run(steps, s));
        return;
      }
    }
  }

  // ---------------------------------------------------------------- groups of states, flow restrictors

  private checkGroupOrigins(): void {
    const { check, runs, parts } = this;
    const who = parts.subjects()[0];
    for (const e of check.edges) {
      if (!e.fromGroup || !BehaviorCheck.isFlow(e.transition) || !check.isImplemented(e.origins)) continue;
      const bits = e.origins.map((s) => check.impl([s]));
      const all = (1 << bits.length) - 1;
      // A state without exits is never left.
      const visited: Memory = (node, m) => m | (node.left < 0 ? 0 : bitsOf(bits, [node.left]))
        | bitsOf(bits, node.entered.filter((s) => parts.exits(s).length === 0));
      if (![...runs.explore([0], visited, NEVER).keys()].some((s) => s.memory === all)) {
        if (!runs.incomplete) {
          this.add(`all ${e.transition.iri}`, "B13", Severity.ERROR, e.transition, who, `No run visits all of ${
            BehaviorCheck.namesOf(e.origins)}, but only together they lead to ${BehaviorCheck.namesOf(e.targets)}.`, []);
        }
        continue;
      }
      if (!e.triggers() || !check.isImplemented(e.targets)) continue;
      const members = check.impl(e.origins);
      for (const c of e.targets) {
        const targets = check.impl([c]);
        const done = all + 1;
        const memory: Memory = (node, m) => {
          const now = visited(node, m & all);
          if (now === all && node.entered.some((s) => targets.has(s))) return now | done;
          return node.left >= 0 && members.has(node.left) ? now : now | m & done;
        };
        const after = runs.explore([0], memory, NEVER);
        const owing = (s: JointStep) => s.memory === all;
        const steps = [...after.keys()];
        const end = steps.find((s) => owing(s) && runs.canEnd(s.node));
        if (end) {
          this.add(`group ${e.transition.iri} ${c.iri}`, "B13", Severity.ERROR, e.transition, who, `After ${
            BehaviorCheck.namesOf(e.origins)} the process can end without ${Names.quoted(c)}.${this.waiting(end.node)}`, runs.run(after, end));
        } else if (!runs.incomplete) {
          const good = runs.hopeful(after, memory, owing, NEVER);
          const bad = steps.find((s) => !good.has(s));
          if (bad) {
            this.add(`trapped ${e.transition.iri} ${c.iri}`, "B13", Severity.NOTE, e.transition, who, `After ${
              BehaviorCheck.namesOf(e.origins)} the process can get to where it can no longer reach ${Names.quoted(c)}.`, runs.run(after, bad));
          }
        }
      }
    }
  }

  private checkFlowRestrictors(): void {
    for (const e of this.check.edges) {
      if (e.type !== AlpsTransitionType.FLOW_RESTRICTOR) continue;
      this.restrict(e, e.origins, e.targets);
      if (e.transition.values(Alps.isBiDirectional).some((v) => v === "true" || v === "1")) this.restrict(e, e.targets, e.origins);
    }
  }

  private restrict(e: Edge, origins: readonly State[], targets: readonly State[]): void {
    const { check, runs, parts } = this;
    const forbidden = check.impl(targets);
    for (const y of check.impl(origins)) {
      const add = (b: number, run: readonly number[]) => this.add(`restrict ${e.transition.iri} ${y}`, "B10", Severity.ERROR, e.transition,
        parts.state(y), `${Names.quoted(parts.state(b))} can come after ${Names.quoted(parts.state(y))}, which a flow restrictor forbids.`, run);
      const start = runs.nodesWhere((n) => n.entered.includes(y));
      // At the start all parts begin at once, so any of them may be the later one.
      const atOnce = runs.nodes[0].entered;
      const other = atOnce.includes(y) ? atOnce.find((s) => s !== y && forbidden.has(s)) : undefined;
      if (other !== undefined) {
        add(other, [0]);
        continue;
      }
      const steps = runs.explore(new IntSet(start.flatMap((n) => runs.next(n))), NOTHING, NEVER);
      for (const s of steps.keys()) {
        const b = this.node(s).entered[0];
        if (!forbidden.has(b)) continue;
        const all = runs.explore(start, () => 1, NEVER);
        const last = [...all.keys()].find((x) => x.node === s.node && all.get(x) !== undefined);
        add(b, last ? runs.run(all, last) : runs.run(steps, s));
        break;
      }
    }
  }

  private checkReachability(): void {
    if (this.runs.incomplete) return;
    const reached = new Set(this.runs.nodes.flatMap((n) => n.entered));
    for (const x of this.check.xStates.values()) {
      for (const y of this.check.impl([x])) {
        if (!reached.has(y)) {
          const state = this.parts.state(y);
          this.context.add("M2", Severity.WARNING, x, state, `${Names.quoted(state)} implements ${Names.quoted(x)}, but no run ever gets there.`);
        }
      }
    }
  }
}

function bitsOf(bits: readonly IntSet[], states: readonly number[]): number {
  let m = 0;
  bits.forEach((b, i) => {
    if (states.some((s) => b.has(s))) m |= 1 << i;
  });
  return m;
}
