import { type PassElement, Subject } from "../elements.js";
import { Alps } from "../generated/vocab.js";
import { type CompleteExchange, Exchange } from "./exchange.js";
import { computeIfAbsent } from "./java.js";

/**
 * Who stands for whom, including subject groups and system interfaces (rule S9). A message of a group counts for every
 * subject in it.
 */
export class Groups {
  private readonly xGroups: Map<string, Set<Subject>>;
  private readonly yGroups: Map<string, Set<Subject>>;

  /**
   * @param links IRI of a subject of X to the subjects of Y that have a link to it
   * @param implemented IRI of a subject of Y to the subjects of X it has a link to
   * @param split IRIs of the subjects of X that several subjects of Y share, so that each does only a part (rule S10)
   */
  constructor(xSubjects: Iterable<Subject>, ySubjects: Iterable<Subject>, private readonly links: Map<string, Subject[]>,
              private readonly implemented: Map<string, Subject[]>, private readonly split: Set<string>) {
    this.xGroups = groupsOf(xSubjects);
    this.yGroups = groupsOf(ySubjects);
  }

  static isGroup(s: PassElement): boolean {
    return s instanceof Subject && (s.hasType(Alps.SubjectGroup) || s.hasType(Alps.SystemInterfaceSubject));
  }

  /** Everything inside a group, also in groups inside it. */
  static content(group: PassElement): Set<Subject> {
    const result = new Set<Subject>();
    if (!(group instanceof Subject && Groups.isGroup(group))) return result;
    const todo = [...group.members];
    while (todo.length) {
      const s = todo.shift()!;
      if (s === group || result.has(s)) continue;
      result.add(s);
      if (Groups.isGroup(s)) todo.push(...s.members);
    }
    return result;
  }

  /** The exchanges with one for every subject that is or is in the sender or receiver. */
  static expand(exchanges: readonly CompleteExchange[]): CompleteExchange[] {
    const result: CompleteExchange[] = [];
    for (const e of exchanges) {
      for (const from of withContent(e.sender)) {
        for (const to of withContent(e.receiver)) {
          if (from !== to || e.sender === e.receiver) {
            result.push(new Exchange(e.element, e.type, from, to, e.message) as CompleteExchange);
          }
        }
      }
    }
    return result;
  }

  /**
   * The subjects of Y that have to do what a subject of X does. In each of the sets one subject is enough: every
   * implementer of a normal subject is a set of its own. All that stand for a group or share a subject are one set.
   */
  units(x: PassElement): Set<Subject>[] {
    const result = (this.links.get(x.iri) ?? []).map((y) => new Set([y, ...Groups.content(y)]));
    if (!Groups.isGroup(x) && !this.split.has(x.iri)) return result;
    const all = new Set(result.flatMap((unit) => [...unit]));
    for (const s of Groups.content(x)) {
      if (!Groups.isGroup(s)) {
        for (const unit of this.units(s)) for (const y of unit) all.add(y);
      } else {
        for (const y of this.links.get(s.iri) ?? []) for (const z of [y, ...Groups.content(y)]) all.add(z);
      }
    }
    return all.size ? [all] : [];
  }

  /** All subjects of Y that stand for a subject or group of X. */
  implementers(x: PassElement): Set<Subject> {
    return new Set(this.units(x).flatMap((unit) => [...unit]));
  }

  /** For every subject of X the subjects and groups of Y that may be the partner of a message in its place. */
  partners(xSubjects: Iterable<Subject>): Map<string, Subject[]> {
    const result = new Map<string, Subject[]>();
    for (const x of xSubjects) {
      const all = this.implementers(x);
      for (const y of [...all]) for (const g of this.yGroups.get(y.iri) ?? []) all.add(g);
      result.set(x.iri, [...all]);
    }
    return result;
  }

  /** What a subject of Y stands for in X: by its links, by those of the groups it is in, and the groups around that. */
  covered(y: PassElement): Subject[] {
    const result = new Set(this.implemented.get(y.iri));
    for (const g of this.yGroups.get(y.iri) ?? []) for (const x of this.implemented.get(g.iri) ?? []) result.add(x);
    for (const x of [...result]) for (const g of this.xGroups.get(x.iri) ?? []) result.add(g);
    return [...result];
  }
}

/** IRI of a subject to the groups it is in. */
function groupsOf(subjects: Iterable<Subject>): Map<string, Set<Subject>> {
  const result = new Map<string, Set<Subject>>();
  for (const g of subjects) {
    for (const s of Groups.content(g)) computeIfAbsent(result, s.iri, () => new Set()).add(g);
  }
  return result;
}

function withContent(s: PassElement): Set<PassElement> {
  return new Set([s, ...Groups.content(s)]);
}
