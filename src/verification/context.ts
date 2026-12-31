import {
  BehaviorKind, MessageSpecification, ModelLayer, PassElement, ProcessModel, State, Subject, SubjectBehavior, Transition,
} from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { Exchange } from "./exchange.js";
import { RemarkKind, type Remark } from "./extensions.js";
import { Finding, FindingElement } from "./finding.js";
import { Guard } from "./guard.js";
import { cmp, computeIfAbsent } from "./java.js";
import { Messages } from "./messages.js";
import { Mode } from "./mode.js";
import { Names } from "./names.js";
import { Severity } from "./severity.js";
import { SubjectCheck } from "./subjectCheck.js";

const KNOWN_TYPES: ReadonlySet<string> = new Set([...Object.values(StandardPass), ...Object.values(Alps)]);

/** The two models, the links between them and the findings so far. X is the specification, Y the implementing model. */
export class Context {
  readonly messages: Messages;
  private readonly xElements = new Map<string, PassElement>();
  private readonly found: Finding[] = [];
  private readonly reported = new Set<string>();
  /** Pairs of behaviors already compared, so that a macro called twice is compared once. */
  readonly compared = new Set<string>();
  /** What implementedProvided has found. */
  private readonly provided = new Map<string, Set<string>>();

  /** @param others further specifications that are checked too, each on its own (C1) */
  constructor(readonly x: ProcessModel, readonly y: ProcessModel, readonly mode: Mode, readonly others: readonly ProcessModel[]) {
    this.xElements.set(x.iri, x);
    for (const e of x.elements()) this.xElements.set(e.iri, e);
    this.messages = new Messages(this);
  }

  // ---------------------------------------------------------------- findings

  add(rule: string, severity: Severity, inX: PassElement | undefined, inY: PassElement | undefined, message: string,
      path: readonly string[] = []): void {
    // Comparing a macro for several callers shows the same problem again.
    const key = JSON.stringify([rule, severity, inX?.iri ?? "", inY?.iri ?? "", message]);
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.found.push(new Finding(rule, severity, inX && FindingElement.of(inX), inY && FindingElement.of(inY), message, path));
  }

  error(rule: string, inX: PassElement | undefined, inY: PassElement | undefined, message: string): void {
    this.add(rule, Severity.ERROR, inX, inY, message);
  }

  addRemark(r: Remark, spec: boolean): void {
    const inX = spec ? r.element : undefined;
    const inY = spec ? undefined : r.element;
    switch (r.kind) {
      case RemarkKind.ERROR:
        this.add(r.rule, spec ? Severity.SPECIFICATION_ERROR : Severity.ERROR, inX, inY, r.message);
        break;
      case RemarkKind.NOT_CHECKED:
        this.notSupported(spec, r.element, r.message);
        break;
      case RemarkKind.NOTE:
        this.add(r.rule, Severity.NOTE, inX, inY, r.message);
    }
  }

  get findings(): Finding[] {
    return [...this.found];
  }

  // ---------------------------------------------------------------- links

  /**
   * The IRIs an element implements. Not Subject.implementedSubjects: that leaves out targets that are not in the same
   * document.
   */
  static implemented(e: PassElement): Set<string> {
    return new Set(e.related(Alps.implements).map((t) => t.iri));
  }

  inX(iri: string): PassElement | undefined {
    return this.xElements.get(iri);
  }

  /** Rule M5 for all links of Y. */
  checkLinks(): void {
    const own = Names.namespace(this.x.iri);
    const foreign = new Map<string, PassElement[]>();
    for (const e of [...this.y.elements(), this.y]) {
      for (const iri of Context.implemented(e)) {
        const target = this.xElements.get(iri);
        if (target) {
          if (sort(e) !== sort(target)) {
            this.error("M5", target, e, `${Names.quoted(e)} (${sort(e)}) cannot implement ${Names.quoted(target)} (${sort(target)}).`);
          }
        } else if (Names.namespace(iri) === own) {
          this.unknown("M5", e, `${Names.quoted(e)} implements <${iri}>, which does not exist in the specification.`);
        } else {
          computeIfAbsent(foreign, Names.namespace(iri), () => []).push(e);
        }
      }
    }
    for (const o of this.others) foreign.delete(Names.namespace(o.iri));
    for (const [namespace, elements] of [...foreign].sort(([a], [b]) => cmp(a, b))) {
      this.unknown("M5", elements[0], `${elements.length} link(s) point to elements of <${namespace}>, which is not available,`
        + ` for example from ${Names.quoted(elements[0])}. They cannot be checked.`);
    }
  }

  /** Rule C1: what X itself implements must be checked as well. */
  checkOwnSpecifications(): void {
    const missing = new Set<string>();
    for (const e of [...this.x.elements(), this.x]) {
      for (const iri of Context.implemented(e)) missing.add(Names.namespace(iri));
    }
    for (const m of [this.x, this.y, ...this.others]) missing.delete(Names.namespace(m.iri));
    for (const namespace of [...missing].sort(cmp)) {
      this.add("C1", this.mode === Mode.STRICT ? Severity.NOT_CHECKED : Severity.WARNING, this.x, undefined,
        `${Names.quoted(this.x)} implements a specification itself, <${namespace}>. Its rules stay in force, but it was not`
        + " given, so they were not checked.");
    }
  }

  private unknown(rule: string, inY: PassElement, message: string): void {
    this.add(rule, this.mode === Mode.STRICT ? Severity.ERROR : Severity.WARNING, undefined, inY, message);
  }

  // ---------------------------------------------------------------- what is not supported

  /** Reports types the ontology does not know. */
  checkSupport(model: ProcessModel): void {
    const spec = model === this.x;
    for (const e of model.elements()) {
      if (Exchange.legacyType(e) !== undefined) continue;
      const pass = [...e.typeIris].filter((t) => t.startsWith(StandardPass.NS) || t.startsWith(Alps.NS));
      if (pass.length && !pass.some((t) => KNOWN_TYPES.has(t))) {
        this.notSupported(spec, e, `${Names.quoted(e)} has the type ${Names.local(pass[0])}, which the ontology does not know.`);
      }
    }
  }

  notSupported(inSpecification: boolean, e: PassElement, message: string): void {
    this.add("-", Severity.NOT_CHECKED, inSpecification ? e : undefined, inSpecification ? undefined : e,
      (inSpecification ? "Specification: " : "Implementing model: ") + message);
  }

  /**
   * The macros or guards of X that a macro or guard of Y implements. The link usually stands at the subject that only
   * holds it (an extension or a stand-alone macro subject), but may also stand at the behavior itself.
   */
  implementedProvided(behavior: SubjectBehavior): Set<string> {
    return computeIfAbsent(this.provided, behavior.iri, () => this.findProvided(behavior));
  }

  private findProvided(behavior: SubjectBehavior): Set<string> {
    const result = Context.implemented(behavior);
    for (const holder of this.y.subjects) {
      if (!SubjectCheck.isProvider(holder)) continue;
      const held = ownBehaviors(holder, this.y);
      if (held.length !== 1 || held[0] !== behavior) continue;
      for (const iri of Context.implemented(holder)) {
        const s = this.inX(iri);
        if (!(s instanceof Subject) || !SubjectCheck.isProvider(s)) continue;
        for (const b of ownBehaviors(s, this.x)) if (Guard.isGuard(b) === Guard.isGuard(behavior)) result.add(b.iri);
      }
    }
    return result;
  }

  /** Rule M5 for macro calls of Y: the macro may be in Y or in X. */
  checkCalls(): void {
    for (const s of this.y.elements(State)) {
      for (const macro of s.related(StandardPass.referencesMacroBehavior)) {
        if (!s.macroBehavior && !this.inX(macro.iri)) {
          this.unknown("M5", s, `${Names.quoted(s)} calls the macro <${macro.iri}>, which is not available.`);
        }
      }
    }
  }

  /**
   * Rules B17 and B21: only a macro or guard that implements one of X may contain something that implements its states
   * and transitions. Reported once for each behavior.
   */
  checkProvidedLinks(): void {
    for (const behavior of this.y.elements(SubjectBehavior)) this.checkProvidedLinksOf(behavior);
  }

  private checkProvidedLinksOf(behavior: SubjectBehavior): void {
    const inside = Context.isProvided(behavior);
    const allowed = inside ? this.implementedProvided(behavior) : new Set<string>();
    for (const e of [...BehaviorCheck.states(behavior), ...behavior.transitions]) {
      for (const iri of Context.implemented(e)) {
        const target = this.xElements.get(iri);
        const home = target instanceof State || target instanceof Transition ? target.behavior : undefined;
        if (!target || !home || allowed.has(home.iri) || !inside && !Context.isProvided(home)) continue;
        const what = Guard.isGuard(inside ? behavior : home) ? "guard" : "macro";
        this.error(what === "guard" ? "B21" : "B17", target, e, inside
          ? `${Names.quoted(e)} is inside the ${what} ${Names.quoted(behavior)}, so it cannot implement ${Names.quoted(target)}.`
            + ` Only a ${what} that implements a ${what} of the specification may do so, for the elements of that ${what}.`
          : `${Names.quoted(e)} implements ${Names.quoted(target)}, which is inside a ${what} of the specification. Only a`
            + ` ${what} that implements that ${what} may contain it.`);
        return;
      }
    }
  }

  /** Whether a behavior is a macro or a guard, which can end by returning to where it came from. */
  static isProvided(b: SubjectBehavior): boolean {
    return b.kind === BehaviorKind.MACRO || Guard.isGuard(b);
  }
}

function sort(e: PassElement): string {
  if (e instanceof Subject) return "subject";
  if (e instanceof State) return "state";
  if (e instanceof Transition) return "transition";
  if (e instanceof SubjectBehavior) return "behavior";
  if (e instanceof MessageSpecification) return "message";
  if (e instanceof ModelLayer || e instanceof ProcessModel) return "model or layer";
  return "other element";
}

/** The behaviors of a subject, without those of its extensions, which Visio lists at the extended subject too. */
function ownBehaviors(holder: Subject, model: ProcessModel): SubjectBehavior[] {
  const extensions = new Set(model.subjects.filter((s) => s.extendedSubject === holder).flatMap((s) => s.behaviors));
  return holder.behaviors.filter((b) => !extensions.has(b));
}
