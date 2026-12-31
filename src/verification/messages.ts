import { MessageSpecification, type PassElement, type ProcessModel } from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { Context } from "./context.js";
import { Names } from "./names.js";
import { Severity } from "./severity.js";

export enum Match { YES, NO, UNKNOWN }

const SUB_CLASS_OF = "http://www.w3.org/2000/01/rdf-schema#subClassOf";

/**
 * Which message counts as which (rules N1 and N2): the same one, one that implements it, or a sub-class of such a
 * message. Sub-classes are stated on the message itself or on its payload definition.
 */
export class Messages {
  /** Payload IRI to the IRI of the message it describes. */
  private readonly payloadOwner = new Map<string, string>();

  constructor(private readonly context: Context) {
    for (const model of this.models()) {
      // also the stubs of messages of other models
      for (const m of model.document.elements(MessageSpecification)) {
        for (const p of m.payloads) if (!this.payloadOwner.has(p.iri)) this.payloadOwner.set(p.iri, m.iri);
      }
    }
  }

  /** All models that can say what a message is derived from. */
  private models(): ProcessModel[] {
    return [this.context.x, this.context.y, ...this.context.others];
  }

  /** Whether a message of Y counts as a message of X. A missing message of X allows every message. */
  match(inY: PassElement | undefined, inX: PassElement | undefined): Match {
    if (inX === undefined) return Match.YES;
    if (inY === undefined) return Match.NO;
    const wanted = withPayloads(inX);
    let unknown = false;
    const seen = new Set<string>();
    const todo = [...withPayloads(inY)];
    while (todo.length) {
      const iri = todo.shift()!;
      if (seen.has(iri)) continue;
      seen.add(iri);
      if (wanted.has(iri)) return Match.YES;
      todo.push(...this.parents(iri));
      // A link to a specification that is not available says nothing about this one, but M5 reports it.
      for (const i of this.implemented(iri)) if (this.isDescribed(i)) todo.push(i);
      if (!this.isDescribed(iri)) unknown = true;
    }
    return unknown ? Match.UNKNOWN : Match.NO;
  }

  /** Rule N2: at most one parent message. */
  checkParents(): void {
    for (const model of [this.context.x, this.context.y]) {
      const spec = model === this.context.x;
      for (const m of model.messageSpecifications) {
        const parents = new Set<string>();
        // The relation between the messages leads; a payload that belongs to no known message adds nothing to it.
        const stated = this.parents(m.iri).size > 0;
        for (const iri of withPayloads(m)) {
          for (const p of this.parents(iri)) {
            if (!stated || iri === m.iri || this.payloadOwner.has(p)) parents.add(this.payloadOwner.get(p) ?? p);
          }
        }
        parents.delete(m.iri);
        // A parent that another parent already has is only a repetition.
        const indirect = new Set<string>();
        for (const p of parents) for (const a of this.ancestors(p)) indirect.add(a);
        for (const p of parents) if (indirect.has(p) && !this.ancestors(p).has(p)) parents.delete(p);
        if (parents.size > 1) {
          this.context.add("N2", spec ? Severity.SPECIFICATION_ERROR : Severity.ERROR, spec ? m : undefined, spec ? undefined : m,
            `Message ${Names.quoted(m)} has several parent messages: ${[...parents].map(Names.local).join(", ")}.`);
        }
      }
    }
  }

  private implemented(iri: string): Set<string> {
    const result = new Set<string>();
    for (const model of this.models()) {
      const e = model.document.element(iri);
      if (e) for (const i of Context.implemented(e)) result.add(i);
    }
    return result;
  }

  private ancestors(message: string): Set<string> {
    const result = new Set<string>();
    const todo = [message];
    while (todo.length) {
      const iri = todo.shift()!;
      const own = new Set([iri]);
      for (const [payload, owner] of this.payloadOwner) if (owner === iri) own.add(payload);
      for (const o of own) {
        for (const p of this.parents(o)) {
          const parent = this.payloadOwner.get(p) ?? p;
          if (result.has(parent)) continue;
          result.add(parent);
          todo.push(parent);
        }
      }
    }
    return result;
  }

  /** The direct parent classes in either model, without the classes of the ontologies and class expressions. */
  private parents(iri: string): Set<string> {
    const result = new Set<string>();
    for (const model of this.models()) {
      for (const { iri: p } of model.document.element(iri)?.related(SUB_CLASS_OF) ?? []) {
        if (p !== iri && !p.startsWith("_:") && !p.startsWith(StandardPass.NS) && !p.startsWith(Alps.NS)
          && !p.startsWith("http://www.w3.org/")) result.add(p);
      }
    }
    return result;
  }

  /**
   * Whether one of the models describes a message, so that all its parents are known. An element of another namespace
   * that no model contains is only a stub, the way Visio writes messages of other models.
   */
  private isDescribed(iri: string): boolean {
    return this.models().some((model) => model.document.element(iri) !== undefined
      && (Names.namespace(iri) === Names.namespace(model.iri) || model.messageSpecifications.some((m) => withPayloads(m).has(iri))));
  }
}

function withPayloads(message: PassElement): Set<string> {
  return new Set([message.iri, ...message.related(StandardPass.containsPayloadDescription).map((p) => p.iri)]);
}
