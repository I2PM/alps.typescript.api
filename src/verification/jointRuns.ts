import { type PassElement, type State, type Subject, type Transition, TransitionKind } from "../elements.js";
import type { CompleteExchange } from "./exchange.js";
import { Groups } from "./groups.js";
import { KeyedMap, KeyedSet, computeIfAbsent, distinct, idOf } from "./java.js";

/** More steps than this would take too long. */
const MAX_NODES = 150_000;
/** So many equal messages may wait; see JointRuns.unbounded. */
const MAX_WAITING = 2;

/** What the graph is built from. The states of all parts are numbered together. */
export interface Parts {
  subjects(): readonly Subject[];
  state(number: number): State;
  part(number: number): number;
  initial(part: number): number;
  exits(number: number): readonly Transition[];
  target(t: Transition): number;
  /** Whether a state implements one of X. */
  matters(number: number): boolean;
  /** Whether a message can be received as another one. */
  fits(sent: PassElement | undefined, expected: PassElement | undefined): boolean;
  /** Whether X itself says when this message comes. */
  isInSpecification(receive: Transition): boolean;
  /** Message exchanges of Y, for every subject in a group. */
  exchanges(): readonly CompleteExchange[];
}

/** A step. `left` (-1) and `by` are missing for the start, where every part enters its first state. */
export interface JointNode {
  readonly situation: number;
  readonly entered: readonly number[];
  readonly left: number;
  readonly by: Transition | undefined;
}

export interface JointStep {
  readonly node: number;
  readonly memory: number;
}

export type Memory = (node: JointNode, memory: number) => number;
export type JointSteps = KeyedMap<JointStep, JointStep | undefined>;

/** Messages of one kind from one part to another. */
interface Channel {
  readonly from: number;
  readonly to: number;
  readonly message: PassElement | undefined;
}

/** That a part tells something to a subject outside. */
interface News {
  readonly from: number;
  readonly outsider: string;
}

const stepKey = (s: JointStep): number => s.node * 2 ** 32 + (s.memory >>> 0);

/**
 * The runs of several subjects that work together, as a graph (rule S11). A situation is the state each of them is in
 * and the messages between them that wait in an input pool. A node of the graph is a step that led to a situation: one
 * subject left a state and entered the next one.
 */
export class JointRuns {
  private readonly count: number;
  private readonly channels: Channel[] = [];
  private readonly news: News[] = [];
  private readonly conditions = new Map<Transition, number>();
  private readonly aside = new Map<number, boolean>();
  /** Subjects outside through which one part may have to wait for another. */
  readonly informed = new Set<Subject>();

  /** The number of each situation, by its values. */
  private readonly numbers = new Map<string, number>();
  private readonly situations: (readonly number[])[] = [];
  private readonly following: number[][] = [];
  private readonly ends: boolean[] = [];
  readonly nodes: JointNode[] = [];
  private readonly nodeNumbers = new Map<string, number>();
  private before: JointSteps = new KeyedMap(stepKey);
  /** Whether runs were left out, because too many messages were waiting. */
  incomplete = false;
  tooLarge = false;

  /**
   * @param unbounded if true, two waiting messages stand for two or more. This allows all possible runs and maybe others.
   * @param afterNews if true, what comes from outside may have to wait until another part has sent something there
   */
  constructor(private readonly parts: Parts, private readonly unbounded: boolean, private readonly afterNews: boolean) {
    this.count = parts.subjects().length;
    this.readMessages();
    const first = parts.subjects().map((_, p) => parts.initial(p));
    const start = [...first, ...this.channels.map(() => 0), 0];
    this.nodes.push({ situation: this.situation(start), entered: first, left: -1, by: undefined });
    for (let s = 0; s < this.situations.length && !this.tooLarge; s++) this.expand(s);
    if (!this.tooLarge) this.before = this.explore([0], () => 0, () => false);
  }

  // ---------------------------------------------------------------- messages

  /** The parts a transition can exchange its message with; -1 stands for everybody outside. */
  private partners(t: Transition, self: number): Set<number> {
    const result = new Set<number>();
    const partner = t.partner;
    if (!partner) {
      result.add(-1);
      if (t.kind === TransitionKind.RECEIVE) for (let p = 0; p < this.count; p++) result.add(p);
    } else {
      const content = Groups.content(partner);
      for (const s of content.size ? content : [partner]) {
        if (!Groups.isGroup(s) || s.members.length === 0) result.add(this.parts.subjects().indexOf(s));
      }
    }
    if (result.delete(self)) result.add(-1);
    return result;
  }

  private readMessages(): void {
    const receives: { t: Transition; receiver: number }[] = [];
    const seen = new Set<number>();
    for (let p = 0; p < this.count; p++) seen.add(this.parts.initial(p));
    // what is added is looked at as well
    for (const state of seen) {
      const self = this.parts.part(state);
      for (const t of this.parts.exits(state)) {
        seen.add(this.parts.target(t));
        const kind = t.kind;
        if (kind === TransitionKind.SEND) {
          const message = t.messageType;
          for (const p of this.partners(t, self)) {
            if (p >= 0) {
              if (this.channel(self, p, message) < 0) this.channels.push({ from: self, to: p, message });
            } else {
              for (const outsider of this.outsiders(t)) {
                if (this.newsOf(self, outsider) < 0) this.news.push({ from: self, outsider });
              }
            }
          }
        } else if (kind === TransitionKind.RECEIVE && this.partners(t, self).has(-1)) {
          receives.push({ t, receiver: self });
        }
      }
    }
    if (this.news.length > 31) return; // then everything may come from outside at any time
    for (const { t, receiver } of receives) {
      const partner = t.partner;
      if (!partner || this.parts.isInSpecification(t)) continue;
      let needed = 0;
      this.news.forEach((n, i) => {
        if (n.from === receiver) return;
        const reached = this.reachedFrom(n.outsider);
        if ([...this.outsiders(t)].some((o) => reached.has(o))) needed |= 1 << i;
      });
      if (needed !== 0) {
        this.conditions.set(t, needed);
        this.informed.add(partner);
      }
    }
  }

  private isPart(s: PassElement): boolean {
    return this.parts.subjects().some((p) => p === s);
  }

  private outsiders(t: Transition): Set<string> {
    const partner = t.partner;
    return new Set(partner ? [partner, ...Groups.content(partner)].filter((s) => !this.isPart(s)).map((s) => s.iri) : []);
  }

  /** Everybody outside who may learn of something this subject was told. */
  private reachedFrom(outsider: string): Set<string> {
    const result = new Set([outsider]);
    for (let before = 0; before < result.size;) {
      before = result.size;
      for (const e of this.parts.exchanges()) {
        if (result.has(e.sender.iri) && !this.isPart(e.receiver)) result.add(e.receiver.iri);
      }
    }
    return result;
  }

  private channel(from: number, to: number, message: PassElement | undefined): number {
    return this.channels.findIndex((c) => c.from === from && c.to === to && c.message === message);
  }

  private newsOf(from: number, outsider: string): number {
    return this.news.findIndex((n) => n.from === from && n.outsider === outsider);
  }

  // ---------------------------------------------------------------- building

  private situation(values: readonly number[]): number {
    return computeIfAbsent(this.numbers, values.join(), () => this.situations.push(values) - 1);
  }

  private expand(number: number): void {
    const { parts, count, channels } = this;
    const now = this.situations[number];
    for (let p = 0; p < count; p++) {
      if (!this.isAside(now[p])) continue;
      const t = parts.exits(now[p])[0];
      this.following.push([this.node(this.moved(now, p, t), now[p], t)]);
      this.ends.push(false);
      this.tooLarge ||= this.nodes.length > MAX_NODES;
      return;
    }
    const steps: number[] = [];
    let end = true;
    for (let p = 0; p < count; p++) {
      const state = now[p];
      const before = steps.length;
      let mustGoOn = false; // a message for it is waiting
      let open = false;     // what it waits for may still come, or was left out
      for (const t of parts.exits(state)) {
        const kind = t.kind;
        if (kind === TransitionKind.SEND) {
          for (const partner of this.partners(t, p)) {
            const then = this.moved(now, p, t);
            if (partner >= 0) {
              const c = count + this.channel(p, partner, t.messageType);
              if (then[c] < MAX_WAITING) {
                then[c]++;
              } else if (!this.unbounded) {
                this.incomplete = true;
                open = true;
                continue;
              }
            } else if (this.afterNews && this.news.length <= 31) {
              for (const outsider of this.outsiders(t)) then[then.length - 1] |= 1 << this.newsOf(p, outsider);
            }
            steps.push(this.node(then, state, t));
          }
        } else if (kind === TransitionKind.RECEIVE) {
          const partners = this.partners(t, p);
          channels.forEach((channel, i) => {
            const c = count + i;
            if (channel.to !== p || now[c] === 0 || !partners.has(channel.from) || !parts.fits(channel.message, t.messageType)) return;
            mustGoOn = true;
            const then = this.moved(now, p, t);
            then[c]--;
            steps.push(this.node(then, state, t));
            if (this.unbounded && now[c] === MAX_WAITING) steps.push(this.node(this.moved(now, p, t), state, t));
          });
          if (partners.has(-1)) {
            const needed = this.afterNews ? this.conditions.get(t) ?? 0 : 0;
            if (needed === 0 || (now[now.length - 1] & needed) !== 0) steps.push(this.node(this.moved(now, p, t), state, t));
            else open = true;
          }
        } else {
          steps.push(this.node(this.moved(now, p, t), state, t));
        }
      }
      const stuck = steps.length === before && !open;
      end &&= stuck || parts.state(state).isEndState && !mustGoOn;
    }
    this.following.push(distinct(steps));
    this.ends.push(end);
    this.tooLarge ||= this.nodes.length > MAX_NODES;
  }

  /**
   * Whether a part is in a state where only one thing can happen, which matters neither to X nor to the other parts. Then
   * it makes no difference when it happens, and only the runs where it happens at once are followed.
   */
  private isAside(state: number): boolean {
    return computeIfAbsent(this.aside, state, () => {
      // Not in a circle of such states: the others would never get their turn.
      const seen = new Set<number>();
      for (let now = state; this.isAsideAlone(now); now = this.parts.target(this.parts.exits(now)[0])) {
        if (seen.has(now)) return false;
        seen.add(now);
      }
      return seen.size > 0;
    });
  }

  private isAsideAlone(state: number): boolean {
    const { parts } = this;
    const exits = parts.exits(state);
    if (exits.length !== 1 || parts.state(state).isEndState || parts.matters(state) || parts.matters(parts.target(exits[0]))) return false;
    const t = exits[0];
    const kind = t.kind;
    if (kind !== TransitionKind.SEND && kind !== TransitionKind.RECEIVE) return true;
    // What is told outside, or awaited from there, matters if others may depend on it.
    const partners = this.partners(t, parts.part(state));
    return partners.size === 1 && partners.has(-1) && !(this.afterNews && (kind === TransitionKind.SEND || this.conditions.has(t)));
  }

  private moved(now: readonly number[], part: number, t: Transition): number[] {
    return now.with(part, this.parts.target(t));
  }

  private node(then: readonly number[], left: number, by: Transition): number {
    const situation = this.situation(then);
    return computeIfAbsent(this.nodeNumbers, `${situation} ${idOf(by)}`,
      () => this.nodes.push({ situation, entered: [this.parts.target(by)], left, by }) - 1);
  }

  // ---------------------------------------------------------------- searching

  next(node: number): readonly number[] {
    return this.following[this.nodes[node].situation];
  }

  /** Whether everything can stop here: every part is in an end state or waits for a message that never comes. */
  canEnd(node: number): boolean {
    return this.ends[this.nodes[node].situation];
  }

  /** The parts that are not in an end state after a step. */
  unfinished(node: number): State[] {
    return this.situations[this.nodes[node].situation].slice(0, this.count).map((s) => this.parts.state(s)).filter((s) => !s.isEndState);
  }

  nodesWhere(wanted: (n: JointNode) => boolean): number[] {
    const result: number[] = [];
    this.nodes.forEach((n, i) => {
      if (wanted(n)) result.push(i);
    });
    return result;
  }

  /** All steps from these on, each with the one before it. The memory of the first ones starts with 0. */
  explore(from: Iterable<number>, memory: Memory, stop: (s: JointStep) => boolean): JointSteps {
    const result: JointSteps = new KeyedMap(stepKey);
    for (const node of from) {
      const s = { node, memory: memory(this.nodes[node], 0) };
      if (!result.has(s)) result.set(s, undefined);
    }
    // what is added is searched as well, in this order
    for (const s of result.keys()) {
      if (stop(s)) continue;
      for (const node of this.next(s.node)) {
        const t = { node, memory: memory(this.nodes[node], s.memory) };
        if (!result.has(t)) result.set(t, s);
      }
    }
    return result;
  }

  /** The steps from which a step can be reached that owes nothing. */
  hopeful(steps: JointSteps, memory: Memory, owing: (s: JointStep) => boolean, stop: (s: JointStep) => boolean): KeyedSet<JointStep> {
    const back = new Map<number, JointStep[]>();
    const good = new KeyedSet(stepKey);
    for (const s of steps.keys()) {
      if (!owing(s)) good.add(s);
      if (stop(s)) continue;
      for (const node of this.next(s.node)) {
        computeIfAbsent(back, stepKey({ node, memory: memory(this.nodes[node], s.memory) }), () => []).push(s);
      }
    }
    for (const g of good) for (const s of back.get(stepKey(g)) ?? []) good.add(s);
    return good;
  }

  /** The run from the very start to a step found by explore. */
  run(steps: JointSteps, end: JointStep): number[] {
    const result: number[] = [];
    let first = end;
    for (let s: JointStep | undefined = end; s; s = steps.get(s)) {
      result.push(s.node);
      first = s;
    }
    for (let s = this.before.get({ node: first.node, memory: 0 }); s; s = this.before.get(s)) result.push(s.node);
    return result.reverse();
  }
}
