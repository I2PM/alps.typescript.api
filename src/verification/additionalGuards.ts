import { type PassElement, State, Subject, SubjectBehavior } from "../elements.js";
import { Alps, StandardPass } from "../generated/vocab.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { Context } from "./context.js";
import { Guard } from "./guard.js";
import { KeyedMap, idOf } from "./java.js";
import { Names } from "./names.js";
import { Segments } from "./segments.js";

/** A guard of Y that X does not have in some place, or for which that is not known. */
interface Intruder {
  readonly guard: Guard;
  readonly known: boolean;
}

interface Conflict {
  readonly intruder: Intruder;
  readonly source: PassElement;
}

/** The guard that the checked states belong to, or none: a guard of X and the one of Y that implements it. */
interface Host {
  readonly x: Guard | undefined;
  readonly y: Guard | undefined;
}

const intruderKey = (i: Intruder): string => `${idOf(i.guard)}${i.known ? "+" : "-"}`;

/**
 * Rule B25: where X says `additionalGuardsAllowed = false` (at a state, behavior or subject), only the guards of X
 * may interrupt. That counts for guards that always return too, and for the macros that a state calls.
 */
export class AdditionalGuards {
  /** IRI of a state of X to the state with the property: itself or one around it. */
  private readonly protectedStates = new Map<string, PassElement>();
  private readonly conflicts = new KeyedMap<Conflict, Set<string>>((c) => `${intruderKey(c.intruder)} ${idOf(c.source)}`);
  private readonly visited = new Set<string>();
  private yGuards: readonly Guard[] = [];

  constructor(private readonly context: Context, private readonly xSubject: Subject, private readonly xBehavior: SubjectBehavior,
              private readonly xGuards: readonly Guard[]) {
    for (const s of context.x.elements(State)) {
      if (!AdditionalGuards.isForbidden(s)) continue;
      this.protectedStates.set(s.iri, s);
      for (const inner of Segments.within(s)) if (!this.protectedStates.has(inner.iri)) this.protectedStates.set(inner.iri, s);
    }
  }

  static isForbidden(e: PassElement): boolean {
    return e.values(Alps.additionalGuardsAllowed).some((v) => v === "false" || v === "0");
  }

  /** Checks a behavior of Y that implements the one of X, with the guards of its subject. */
  check(yBehavior: SubjectBehavior, yGuards: readonly Guard[]): void {
    this.yGuards = yGuards;
    const segments = Segments.of(yBehavior);
    for (const s of BehaviorCheck.states(yBehavior)) {
      const places = [s, ...segments.pathsAround(s).flatMap((p) => [p.state, segments.segmentOf(p)])];
      const links = new Set(places.flatMap((p) => [...linksOf(p)]));
      const intruders = yGuards.filter((g) => (g.whole || g.states.includes(s)) && !this.isUnreadable(g)
        && !this.inX(g).some((x) => isAt(x, links))).map((guard) => ({ guard, known: true }));
      this.checkState(s, links, AdditionalGuards.isForbidden(this.xBehavior) ? this.xBehavior : undefined, intruders,
        { x: undefined, y: undefined });
    }
    for (const g of yGuards) {
      for (const x of this.inX(g)) {
        const host = { x, y: g };
        const intruders = yGuards.filter((o) => o.whole).map((o) => this.intruder(o, host, new Set())).filter((i) => i !== undefined);
        this.checkInside(g.behavior, intruders, host, undefined);
      }
    }
    this.report();
  }

  /**
   * This guard, if it can interrupt states inside a guard or macro (B24) and X does not have it there.
   *
   * @param links what the interrupted state implements, if the guard is limited to certain states
   */
  private intruder(g: Guard, host: Host, links: ReadonlySet<string>): Intruder | undefined {
    if (g === host.y || this.isUnreadable(g)) return undefined;
    const same = this.inX(g).filter((x) => isAt(x, links));
    if (!host.y) return same.length ? undefined : { guard: g, known: true };
    const above = g.isAbove(host.y, this.context.y);
    if (above === false) return undefined;
    const known = same.map((x) => x.isAbove(host.x!, this.context.x));
    if (known.includes(true)) return undefined;
    return { guard: g, known: above !== undefined && !known.includes(undefined) };
  }

  /**
   * A macro or guard: all its states are interrupted by the same guards, and by those that name them.
   *
   * @param around what protects the state that calls the macro, if anything does
   */
  private checkInside(provided: SubjectBehavior, intruders: readonly Intruder[], host: Host, around: PassElement | undefined): void {
    const visit = [idOf(provided), intruders.map(intruderKey).join(","), idOf(host.x), idOf(host.y), idOf(around)].join(" ");
    if (this.visited.has(visit)) return;
    this.visited.add(visit);
    const links = [...this.context.implementedProvided(provided), provided.iri];
    const source = links.map((l) => this.context.inX(l)).find((e) => e !== undefined && AdditionalGuards.isForbidden(e)) ?? around;
    for (const s of BehaviorCheck.states(provided)) {
      const own = linksOf(s);
      const all = [...intruders];
      for (const g of this.yGuards) {
        if (g.whole || !g.states.includes(s)) continue;
        const i = this.intruder(g, host, own);
        if (i && !all.some((other) => intruderKey(other) === intruderKey(i))) all.push(i);
      }
      this.checkState(s, own, source, all, host);
    }
  }

  private checkState(s: State, links: ReadonlySet<string>, behavior: PassElement | undefined, intruders: readonly Intruder[],
                     host: Host): void {
    const source = [...links].map((l) => this.protectedStates.get(l)).find((e) => e !== undefined)
      ?? behavior ?? (AdditionalGuards.isForbidden(this.xSubject) ? this.xSubject : undefined);
    if (source) {
      for (const intruder of intruders) this.conflicts.computeIfAbsent({ intruder, source }, () => new Set()).add(Names.quoted(s));
    }
    const own = s.macroBehavior;
    if (own) this.checkInside(own, intruders, host, source);
    // Y can also call the macro of X itself.
    for (const m of s.related(StandardPass.referencesMacroBehavior)) {
      const macro = this.context.inX(m.iri);
      if (macro instanceof SubjectBehavior) this.checkInside(macro, intruders, host, source);
    }
  }

  private report(): void {
    for (const [{ intruder, source }, states] of this.conflicts.entries()) {
      const guard = intruder.guard.behavior;
      const what = `interrupt ${[...states].join(", ")}`;
      if (intruder.known) {
        this.context.error("B25", source, guard, `The guard ${Names.quoted(guard)} can ${what}, but ${Names.quoted(source)} allows no`
          + " additional guards.");
      } else {
        this.context.notSupported(false, guard, `Whether the guard ${Names.quoted(guard)} can ${what} is not known, because a layer or`
          + ` its priority number is missing. ${Names.quoted(source)} allows no additional guards.`);
      }
    }
  }

  private inX(y: Guard): Guard[] {
    const links = this.context.implementedProvided(y.behavior);
    return this.xGuards.filter((x) => links.has(x.behavior.iri));
  }

  /** Whether it implements a guard of X that cannot be checked, which is reported elsewhere. */
  private isUnreadable(y: Guard): boolean {
    const links = this.context.implementedProvided(y.behavior);
    return Guard.of(this.xSubject, this.context.x).some((b) => links.has(b.iri) && !this.xGuards.some((g) => g.behavior === b));
  }

  /** A subject of X without a behavior can forbid guards as well. */
  static checkWithoutBehavior(context: Context, x: Subject, y: Subject): void {
    if (!AdditionalGuards.isForbidden(x)) return;
    const own = new Set(Guard.of(x, context.x).map((b) => b.iri));
    for (const b of Guard.of(y, context.y)) {
      if ([...context.implementedProvided(b)].some((i) => own.has(i))) continue;
      context.error("B25", x, b, `${Names.quoted(y)} has the guard ${Names.quoted(b)}, but ${Names.quoted(x)} allows no additional guards.`);
    }
  }

  /** Reports where the property stands in X without being understood. */
  static checkPlaces(context: Context, subjects: { has(iri: string): boolean }, behaviors: ReadonlySet<SubjectBehavior>): void {
    for (const e of context.x.elements()) {
      if (!AdditionalGuards.isForbidden(e) || e instanceof State || e instanceof Subject && subjects.has(e.iri)) continue;
      if (e instanceof SubjectBehavior && (Context.isProvided(e) || behaviors.has(e))) continue;
      context.notSupported(true, e, `additionalGuardsAllowed at ${Names.quoted(e)} is not supported. It can stand at a state, a behavior`
        + " or a subject that is not an extension.");
    }
  }
}

/** Whether a guard of X guards the whole behavior or one of these states. */
function isAt(x: Guard, links: ReadonlySet<string>): boolean {
  return x.whole || x.states.some((t) => links.has(t.iri));
}

function linksOf(s: State): Set<string> {
  return Context.implemented(s).add(s.iri);
}
