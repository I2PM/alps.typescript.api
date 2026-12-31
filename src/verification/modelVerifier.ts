import type { PassDocument } from "../document.js";
import type { ProcessModel } from "../elements.js";
import { Context } from "./context.js";
import { type Combined, Extensions, isNamed } from "./extensions.js";
import { FindingElement } from "./finding.js";
import { computeIfAbsent } from "./java.js";
import { Mode } from "./mode.js";
import { Names } from "./names.js";
import { SubjectCheck } from "./subjectCheck.js";
import { VerificationReport } from "./verificationReport.js";

/**
 * Checks whether a PASS model keeps the rules of the abstract model (specification) it implements. The rules, with
 * examples, are in the design document; every Finding names its rule.
 *
 * What implements what is taken only from `abstract-pass-ont:implements`, messages also from `rdfs:subClassOf`.
 * The models may come from several documents or from the same one. None is changed.
 *
 * @param without the IRI, ID or label of each layer to leave out, in either model. Normally all extension layers of a
 *   model apply together; this is for variants that are never used at the same time.
 * @throws Error if neither model has such a layer
 */
export function verify(specification: ProcessModel, implementation: ProcessModel, mode: Mode = Mode.OPEN_WORLD,
                       without: readonly string[] = []): VerificationReport {
  return verifyAll([specification], implementation, mode, without)[0];
}

/**
 * Checks a model against several specifications, which may implement each other (rule C1). Links count through the
 * models between: if I implements C, and C implements B, then I is checked against B as well.
 *
 * @return the reports of the implementing model, one per specification in the given order, and then those of every
 *   specification that implements another one of them
 */
export function verifyAll(specifications: readonly ProcessModel[], implementation: ProcessModel, mode: Mode = Mode.OPEN_WORLD,
                          without: readonly string[] = []): VerificationReport[] {
  const given = [...specifications, implementation];
  given.forEach((m, i) => {
    if (given.findIndex((other) => other.equals(m)) !== i) throw new Error(`The same model is given twice: ${m.iri}`);
  });
  if (!specifications.length) throw new Error("No specification is given");
  for (const name of without) {
    if (!given.some((m) => m.layers.some((l) => isNamed(l, name)))) throw new Error(`No such layer: ${name}`);
  }
  const documents = new Map<PassDocument, ProcessModel[]>();
  for (const m of given) computeIfAbsent(documents, m.document, () => []).push(m);
  const combined = new Map<PassDocument, Combined>();
  for (const [d, models] of documents) combined.set(d, Extensions.combine(d, models, without, new Map()));
  // Links may lead to elements that extensions of a model in another document have replaced.
  const renamed = new Map(combined);
  for (const [d, models] of documents) {
    const names = new Map([...combined].filter(([other]) => other !== d).flatMap(([, result]) => [...result.names]));
    if (names.size) renamed.set(d, Extensions.combine(d, models, without, names));
  }
  const ready = new Map<PassDocument, PassDocument>();
  for (const [d, result] of renamed) ready.set(d, Extensions.withOpenTargets(result.document, documents.get(d)!, specifications));
  let all = current(given, ready);
  if (specifications.length > 1) {
    const links = linksThroughOthers(all);
    if (links.size) {
      for (const [d, copy] of ready) {
        const own = new Map([...links].filter(([iri]) => copy.element(iri) !== undefined));
        if (own.size) ready.set(d, Extensions.withLinks(copy, own));
      }
      all = current(given, ready);
    }
  }
  const remarks = given.map((m) => {
    const own = new Set(m.elements().map((e) => e.iri));
    return renamed.get(m.document)!.remarks.filter((r) => own.has(r.element.iri));
  });
  const result: VerificationReport[] = [];
  const last = given.length - 1;
  for (let y = last; y >= 0; y--) {
    for (let x = 0; x < last; x++) {
      if (x === y || y !== last && !implementsPartOf(all[y], all[x])) continue;
      const others = all.slice(0, last).filter((m) => m !== all[x] && m !== all[y]);
      const context = new Context(all[x], all[y], mode, others);
      for (const r of remarks[x]) context.addRemark(r, true);
      for (const r of remarks[y]) context.addRemark(r, false);
      context.checkOwnSpecifications();
      new SubjectCheck(context).run();
      result.push(new VerificationReport(FindingElement.of(given[x]), FindingElement.of(given[y]), mode, context.findings));
    }
  }
  return result;
}

/**
 * The model of a document with the given IRI, ID or label. The name can be left out if the document holds only one
 * model.
 *
 * @throws Error if there is no such model, or if the choice is not clear
 */
export function choose(document: PassDocument, name?: string): ProcessModel {
  const all = document.processModels;
  const found = name === undefined ? all : all.filter((m) => isNamed(m, name));
  if (found.length === 1) return found[0];
  throw new Error(`${found.length ? "Several process models, name one" : "No such process model"}; the file holds: [${
    all.map((m) => `${Names.quoted(m)} <${m.iri}>`).join(", ")}]`);
}

function current(given: readonly ProcessModel[], ready: ReadonlyMap<PassDocument, PassDocument>): ProcessModel[] {
  return given.map((m) => Extensions.same(ready.get(m.document)!, [m])[0]);
}

function implementsPartOf(y: ProcessModel, x: ProcessModel): boolean {
  const own = new Set(x.elements().map((e) => e.iri));
  return y.elements().some((e) => [...Context.implemented(e)].some((i) => own.has(i)));
}

/** For every element what it implements only through elements of the other models. */
function linksThroughOthers(all: readonly ProcessModel[]): Map<string, Set<string>> {
  const direct = new Map<string, Set<string>>();
  for (const m of all) {
    for (const e of m.elements()) {
      for (const target of Context.implemented(e)) computeIfAbsent(direct, e.iri, () => new Set()).add(target);
    }
  }
  const result = new Map<string, Set<string>>();
  for (const [iri, targets] of direct) {
    const seen = new Set(targets);
    // what is added is looked at as well
    for (const next of seen) for (const t of direct.get(next) ?? []) seen.add(t);
    for (const t of targets) seen.delete(t);
    seen.delete(iri);
    if (seen.size) result.set(iri, seen);
  }
  return result;
}
