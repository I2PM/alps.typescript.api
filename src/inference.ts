/**
 * The inferences every document gets over the bundled ontologies (port of alps.java.api's PassInference): class and
 * property hierarchies (as in RDFS, without domain and range) and the inverse of every owl:inverseOf pair, so a link
 * can be read from either end however the file stated it.
 *
 * Inference is materialized: the inferred graph holds the document's statements plus everything they entail.
 * Hierarchy statements inside the document (a model file may define its own subclasses) take part, too.
 */

import { DataFactory, Store, type Quad, type Term } from "n3";
import { SCHEMA } from "./generated/schema.js";

const { namedNode, quad: makeQuad } = DataFactory;
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const SUB_CLASS = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
const SUB_PROPERTY = "http://www.w3.org/2000/01/rdf-schema#subPropertyOf";
const INVERSE = "http://www.w3.org/2002/07/owl#inverseOf";
const HIERARCHY = new Set([SUB_CLASS, SUB_PROPERTY, INVERSE]);

/** A way a statement of a property holds: with `property`, in the same (false) or the opposite (true) direction. */
export type Entailment = readonly [property: string, inverse: boolean];

/** Class and property hierarchies and inverses, closed transitively, for one set of hierarchy statements. */
export class Hierarchy {
  readonly superClasses: Map<string, Set<string>>;
  readonly superProperties: Map<string, Set<string>>;
  readonly inverses: Map<string, Set<string>>;
  private readonly entailedCache = new Map<string, Entailment[]>();
  private entailersIndex: Map<string, Entailment[]> | undefined;

  constructor(statements: Iterable<readonly [string, string, string]>) {
    const subClass = new Map<string, Set<string>>();
    const subProperty = new Map<string, Set<string>>();
    const inverses = new Map<string, Set<string>>();
    const add = (map: Map<string, Set<string>>, k: string, v: string) => {
      let set = map.get(k);
      if (!set) map.set(k, set = new Set());
      set.add(v);
    };
    for (const [s, p, o] of statements) {
      if (p === SUB_CLASS) add(subClass, s, o);
      else if (p === SUB_PROPERTY) add(subProperty, s, o);
      else if (p === INVERSE) {
        add(inverses, s, o);
        add(inverses, o, s);
      }
    }
    this.superClasses = closure(subClass);
    this.superProperties = closure(subProperty);
    this.inverses = inverses;
  }

  isSubClassOf(sub: string, sup: string): boolean {
    return sub === sup || (this.superClasses.get(sub)?.has(sup) ?? false);
  }

  /** Everything `a prop b` makes true: [q, false] for `a q b`, [q, true] for `b q a`; includes prop itself. */
  entailed(prop: string): Entailment[] {
    let result = this.entailedCache.get(prop);
    if (!result) {
      const seen = new Map<string, Entailment>();
      const todo: Entailment[] = [[prop, false]];
      while (todo.length) {
        const next = todo.pop()!;
        const key = next[0] + (next[1] ? "^" : "");
        if (seen.has(key)) continue;
        seen.set(key, next);
        for (const sup of this.superProperties.get(next[0]) ?? []) todo.push([sup, next[1]]);
        for (const inv of this.inverses.get(next[0]) ?? []) todo.push([inv, !next[1]]);
      }
      result = [...seen.values()];
      this.entailedCache.set(prop, result);
    }
    return result;
  }

  /**
   * The reverse of `entailed`: every way a statement of `prop` can follow from a stated one. [q, false]: `a q b` gives
   * `a prop b`; [q, true]: `b q a` gives it. Includes [prop, false].
   */
  entailers(prop: string): readonly Entailment[] {
    if (!this.entailersIndex) {
      const index = new Map<string, Entailment[]>();
      const known = new Set<string>([...this.superProperties.keys(), ...this.inverses.keys()]);
      for (const sups of this.superProperties.values()) for (const p of sups) known.add(p);
      for (const q of known) {
        for (const [p, inverse] of this.entailed(q)) {
          let list = index.get(p);
          if (!list) index.set(p, list = []);
          list.push([q, inverse]);
        }
      }
      this.entailersIndex = index;
    }
    return this.entailersIndex.get(prop) ?? [[prop, false]];
  }
}

const SCHEMA_STATEMENTS: [string, string, string][] = [
  ...SCHEMA.subClassOf.map(([s, o]) => [s, SUB_CLASS, o] as [string, string, string]),
  ...SCHEMA.subPropertyOf.map(([s, o]) => [s, SUB_PROPERTY, o] as [string, string, string]),
  ...SCHEMA.inverseOf.map(([s, o]) => [s, INVERSE, o] as [string, string, string]),
];
let schemaHierarchy: Hierarchy | undefined;

/** The hierarchy of the ontologies plus the hierarchy statements of a document (if it has any). */
export function hierarchyFor(raw: Store): Hierarchy {
  const own: [string, string, string][] = [];
  for (const p of HIERARCHY) {
    for (const q of raw.getQuads(null, namedNode(p), null, null)) {
      if (q.object.termType === "NamedNode") own.push([q.subject.value, p, q.object.value]);
    }
  }
  if (!own.length) return schemaHierarchy ??= new Hierarchy(SCHEMA_STATEMENTS);
  return new Hierarchy([...SCHEMA_STATEMENTS, ...own]);
}

/** The document's statements plus types from the class hierarchy, super-properties and inverses. */
export function materialize(raw: Store, hierarchy: Hierarchy): Store {
  const inferred = new Store();
  for (const q of raw.getQuads(null, null, null, null)) inferFrom(q, hierarchy, inferred);
  return inferred;
}

/**
 * Adds one statement and everything it entails to an inferred graph. As the hierarchies are closed in advance, what
 * a statement entails does not depend on the other statements, so a graph can be extended statement by statement:
 * materializing is this for every statement, and adding a statement to a document only needs this for it. Not for
 * hierarchy statements (subClassOf, subPropertyOf, inverseOf), which change the hierarchy itself.
 */
export function inferFrom(q: Quad, hierarchy: Hierarchy, inferred: Store): void {
  for (const c of conclusions(q, hierarchy)) inferred.addQuad(c);
}

/** A statement and everything it entails by itself (the statement included). */
export function conclusions(q: Quad, hierarchy: Hierarchy): Quad[] {
  const result: Quad[] = [q];
  const p = q.predicate.value;
  if (p === RDF_TYPE) {
    if (q.object.termType === "NamedNode") {
      for (const sup of hierarchy.superClasses.get(q.object.value) ?? []) {
        result.push(makeQuad(q.subject, namedNode(RDF_TYPE), namedNode(sup)));
      }
    }
    return result;
  }
  for (const [prop, inverse] of hierarchy.entailed(p)) {
    if (!inverse) result.push(makeQuad(q.subject, namedNode(prop), q.object));
    else if (q.object.termType !== "Literal") result.push(makeQuad(q.object as never, namedNode(prop), q.subject as never));
  }
  return result;
}

/**
 * Takes statements that were removed from the document out of an inferred graph, with what they entailed, but keeps
 * every conclusion that a remaining statement still entails (a receive state that stops being the initial state is
 * still a state). As each conclusion follows from a single statement, the statements that could still support it are
 * few and found by index: the other types of the same element, or the same link stated with another property or in
 * the other direction. `raw` is the document after the removal. Not for hierarchy statements.
 */
export function withdraw(removed: Iterable<Quad>, raw: Store, hierarchy: Hierarchy, inferred: Store): void {
  for (const q of removed) {
    for (const c of conclusions(q, hierarchy)) {
      if (!supported(c, raw, hierarchy)) inferred.removeQuad(c);
    }
  }
}

/** Whether a statement of the document entails `c`. */
function supported(c: Quad, raw: Store, hierarchy: Hierarchy): boolean {
  if (c.predicate.value === RDF_TYPE) {
    if (c.object.termType !== "NamedNode") return raw.has(c);
    for (const type of raw.getObjects(c.subject, namedNode(RDF_TYPE), null)) {
      if (type.termType === "NamedNode" && hierarchy.isSubClassOf(type.value, c.object.value)) return true;
    }
    return false;
  }
  for (const [q, inverse] of hierarchy.entailers(c.predicate.value)) {
    if (!inverse) {
      if (raw.has(makeQuad(c.subject, namedNode(q), c.object))) return true;
    } else if (c.object.termType !== "Literal" && raw.has(makeQuad(c.object as never, namedNode(q), c.subject as never))) {
      return true;
    }
  }
  return false;
}

/**
 * A copy of the statements with the reverse direction of links added: for each link, every reverse form it entails
 * whose property has an inverse of its own (for `s containsBehavior b` that is `b belongsTo s`). Iterated to a
 * fixpoint, so saving is stable. Neither types nor generic super-properties are added. The rule of alps.java.api.
 */
export function withInverseLinks(raw: Store, hierarchy: Hierarchy): Store {
  const result = new Store();
  for (const q of raw.getQuads(null, null, null, null)) result.addQuad(q);
  const todo: Quad[] = raw.getQuads(null, null, null, null);
  while (todo.length) {
    const q = todo.pop()!;
    if (q.object.termType === "Literal") continue;
    for (const [prop, inverse] of hierarchy.entailed(q.predicate.value)) {
      if (!inverse || !hierarchy.inverses.has(prop)) continue;
      const reverse = makeQuad(q.object as never, namedNode(prop), q.subject);
      if (!result.has(reverse)) {
        result.addQuad(reverse);
        todo.push(reverse);
      }
    }
  }
  return result;
}

function closure(direct: Map<string, Set<string>>): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const start of direct.keys()) {
    const seen = new Set<string>();
    const todo = [...direct.get(start)!];
    while (todo.length) {
      const next = todo.pop()!;
      if (seen.has(next) || next === start) continue;
      seen.add(next);
      todo.push(...(direct.get(next) ?? []));
    }
    result.set(start, seen);
  }
  return result;
}
