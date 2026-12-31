import { type State, type Transition, TransitionKind } from "../elements.js";
import { BehaviorCheck } from "./behaviorCheck.js";
import { idOf } from "./java.js";
import type { Segments } from "./segments.js";

/** Where the paths of a choice segment are; undefined for one that has not started. */
export type Places = readonly (Place | undefined)[];

/** Where a path is: the state in it, or the path itself when it is finished. */
export class Place {
  /** Equal places have equal keys. */
  readonly key: string;

  /** @param inner where the paths of the state are if it is a choice segment itself, else empty */
  constructor(readonly state: State, readonly inner: Places) {
    this.key = inner.length ? `${idOf(state)}(${keyOf(inner)})` : String(idOf(state));
  }
}

/** The state the run entered last (undefined if it only finished a path) together with where all paths are. */
export class Situation {
  /** Equal situations have equal keys. */
  readonly key: string;

  constructor(readonly entered: State | undefined, readonly at: Places) {
    this.key = `${idOf(entered)}:${keyOf(at)}`;
  }
}

/** A step to another situation. `by` is undefined for the start of a path. */
export interface SituationStep {
  readonly by: Transition | undefined;
  readonly to: Situation;
}

/**
 * Flattens a choice segment (rule H1): every combination of where its paths are becomes a situation of its own, with
 * steps between them. Segments in a path are flattened in the same way, as a part of the place where that path is.
 */
export class Situations {
  /** The number of each situation, by its key. */
  readonly known = new Map<string, { readonly situation: Situation; readonly number: number }>();
  /** Those whose steps are not known yet. */
  readonly todo: Situation[] = [];
  /** What stands for the time after the segment if an abstract model leaves that open, or -1. */
  gap = -1;
  /** The exits of the states in the segment: asked for in every situation. */
  private readonly exitsOf = new Map<State, readonly { transition: Transition; target: State; anytime: boolean }[]>();

  constructor(private readonly segments: Segments, readonly segment: State, readonly part: number) {}

  start(): Situation {
    return new Situation(this.segment, this.enter(this.segment).inner);
  }

  private enter(s: State): Place {
    return new Place(s, this.segments.paths(s).map(() => undefined));
  }

  steps(now: Situation): SituationStep[] {
    return this.stepsIn(this.segment, now.at);
  }

  private stepsIn(of: State, at: Places): SituationStep[] {
    const result: SituationStep[] = [];
    at.forEach((place, p) => {
      const path = this.segments.paths(of)[p];
      if (!place) {
        result.push({ by: undefined, to: new Situation(path.first, at.with(p, this.enter(path.first))) });
        return;
      }
      if (place.state === path.state) return;
      const finished = this.isFinished(place);
      for (const { transition, target, anytime } of this.exits(place.state)) {
        if (!finished && !anytime) continue;
        result.push({ by: transition, to: new Situation(target === path.state ? undefined : target, at.with(p, this.enter(target))) });
      }
      for (const s of this.stepsIn(place.state, place.inner)) {
        result.push({ by: s.by, to: new Situation(s.to.entered, at.with(p, new Place(place.state, s.to.at))) });
      }
    });
    return result;
  }

  private exits(s: State) {
    let result = this.exitsOf.get(s);
    if (!result) {
      result = Situations.exits(s).map((transition) =>
        ({ transition, target: transition.target!, anytime: Situations.isAnytime(transition) }));
      this.exitsOf.set(s, result);
    }
    return result;
  }

  static exits(s: State): Transition[] {
    return s.outgoingTransitions.filter(BehaviorCheck.isFlow);
  }

  /** A timeout or a cancellation leaves a segment whatever its paths have done. */
  static isAnytime(t: Transition): boolean {
    const kind = t.kind;
    return kind === TransitionKind.TIME || kind === TransitionKind.USER_CANCEL;
  }

  canLeave(now: Situation): boolean {
    return this.isFinished(new Place(this.segment, now.at));
  }

  /** Whether every path of a segment is finished or need not be (H2). Every other state can be left. */
  isFinished(place: Place): boolean {
    return place.inner.every((at, p) => {
      const path = this.segments.paths(place.state)[p];
      if (!at) return path.optionalToStart;
      // A state without an exit finishes its path.
      return at.state === path.state || path.optionalToEnd || this.exits(at.state).length === 0 && this.isFinished(at);
    });
  }

  /**
   * Rule H7: where a guard continues that jumps to a state in a path. The other paths stay where they are; if the
   * segment was not active (`now` is undefined), they have not started.
   */
  jump(now: Situation | undefined, target: State): Situation {
    return new Situation(target, this.jumpFrom(new Place(this.segment, now ? now.at : this.enter(this.segment).inner), target).inner);
  }

  private jumpFrom(from: Place, target: State): Place {
    const paths = this.segments.paths(from.state);
    for (let p = 0; p < paths.length; p++) {
      for (const s of paths[p].inner) {
        if (s === target) return new Place(from.state, from.inner.with(p, this.enter(target)));
        if (!this.segments.pathsAround(target).some((q) => q.isIn(this.segments.paths(s)))) continue;
        const now = from.inner[p];
        return new Place(from.state, from.inner.with(p, this.jumpFrom(now?.state === s ? now : this.enter(s), target)));
      }
    }
    throw new Error(target.iri);
  }

  /** Where the paths of a segment are while it is active in a situation, if it is. */
  find(now: Situation, wanted: State): Place | undefined {
    return find(new Place(this.segment, now.at), wanted);
  }
}

function keyOf(places: Places): string {
  return places.map((p) => p?.key ?? "").join(",");
}

function find(place: Place | undefined, wanted: State): Place | undefined {
  if (!place || place.state === wanted) return place;
  for (const p of place.inner) {
    const found = find(p, wanted);
    if (found) return found;
  }
  return undefined;
}
