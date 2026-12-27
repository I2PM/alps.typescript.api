/** What a SiSi run gives: settings, times, findings and the results per subject. */

import { fixed, jround } from "./java.js";

const NANOS_PER_DAY = 24.0 * 60 * 60 * 1_000_000_000;

/** Settings of a SiSi run, with the defaults of the Visio add-in. */
export class SiSiSettings {
  /** How often one state may occur on one path before the path is cut off (loops). */
  readonly maxRecursionDepth: number;
  /** Without min or max, they are mean -/+ this many standard deviations. */
  readonly sigmasForMinMax: number;
  /** Min and max of a state are those of its shortest and longest path, instead of chance-weighted averages. */
  readonly useAbsoluteMinMax: boolean;
  /** Report a subject whose chances to reach an end state add up to less. */
  readonly warningLevelForPathChances: number;
  /**
   * How many steps (states as visited on one path) all paths of a run may have together. Their number can double with
   * every choice, so without a limit a small model could use up the memory; a behavior beyond the limit is reported
   * and not simulated.
   */
  readonly maxPathSteps: number;

  /** The default of maxPathSteps; the largest real models known need about 16,000 at depth 5. */
  static readonly DEFAULT_MAX_PATH_STEPS = 200_000;

  constructor(values: Partial<Pick<SiSiSettings, "maxRecursionDepth" | "sigmasForMinMax" | "useAbsoluteMinMax"
    | "warningLevelForPathChances" | "maxPathSteps">> = {}) {
    this.maxRecursionDepth = values.maxRecursionDepth ?? 3;
    this.sigmasForMinMax = values.sigmasForMinMax ?? 6;
    this.useAbsoluteMinMax = values.useAbsoluteMinMax ?? true;
    this.warningLevelForPathChances = values.warningLevelForPathChances ?? 0.9;
    this.maxPathSteps = values.maxPathSteps ?? SiSiSettings.DEFAULT_MAX_PATH_STEPS;
    Object.freeze(this);
  }

  /**
   * The settings of the Visio add-in's Model Check button: depth 2, 1 sigma, absolute min/max, warning below 90%.
   * Its times are not meant to be read, only its findings (see modelCheck).
   */
  static modelCheck(): SiSiSettings {
    return new SiSiSettings({ maxRecursionDepth: 2, sigmasForMinMax: 1, useAbsoluteMinMax: true,
      warningLevelForPathChances: 0.9 });
  }

  withMaxRecursionDepth(depth: number): SiSiSettings {
    return new SiSiSettings({ ...this, maxRecursionDepth: depth });
  }

  withAbsoluteMinMax(absolute: boolean): SiSiSettings {
    return new SiSiSettings({ ...this, useAbsoluteMinMax: absolute });
  }

  /** These settings with another limit of path steps; more need more memory. */
  withMaxPathSteps(steps: number): SiSiSettings {
    return new SiSiSettings({ ...this, maxPathSteps: steps });
  }
}

/**
 * A simulated time: mean, standard deviation, minimum and maximum, and whether SiSi could determine it fully (`known`
 * is false while a part, such as the waiting time for an answer, is still unknown).
 *
 * The values are kept in nanoseconds, as in the Java port, so all ports report the same numbers.
 */
export class TimeStats {
  static readonly ZERO = new TimeStats(0, 0, 0, 0, true);

  constructor(
    readonly meanNanos: number,
    readonly standardDeviationNanos: number,
    readonly minNanos: number,
    readonly maxNanos: number,
    readonly known: boolean,
  ) {
    Object.freeze(this);
  }

  static fromDays(mean: number, sd: number, min: number, max: number, known: boolean): TimeStats {
    return new TimeStats(nanos(mean), nanos(sd), nanos(min), nanos(max), known);
  }

  /** The mean in hours, as a number (convenient for reports and comparisons). */
  get meanHours(): number {
    return this.meanNanos / 3_600_000_000_000;
  }

  /** The mean in milliseconds. */
  get meanMilliseconds(): number {
    return this.meanNanos / 1_000_000;
  }

  toString(): string {
    return `mean ${formatHours(this.meanNanos)}, sd ${formatHours(this.standardDeviationNanos)}, min`
      + ` ${formatHours(this.minNanos)}, max ${formatHours(this.maxNanos)}` + (this.known ? "" : " (not fully known)");
  }
}

/** @internal */
export function nanos(days: number): number {
  return jround(days * NANOS_PER_DAY);
}

/** Like SiSi's hour format: hours and minutes, e.g. 26:05 h. */
export function formatHours(nanoseconds: number): string {
  const minutes = jround(nanoseconds / 60_000_000_000);
  const hours = Math.trunc(minutes / 60); // Java's integer division truncates toward zero
  return `${hours === 0 ? 0 : hours}:${String(Math.abs(minutes - hours * 60)).padStart(2, "0")} h`;
}

/** Simulated costs per execution, in the currency of the model. */
export class CostStats {
  static readonly ZERO = new CostStats(0, 0, 0, 0);

  constructor(
    readonly mean: number,
    readonly standardDeviation: number,
    readonly min: number,
    readonly max: number,
  ) {
    Object.freeze(this);
  }
}

/** The simulated time spent in states of one element category, in total and by kind of state. */
export class CategoryTime {
  constructor(
    readonly name: string,
    readonly total: TimeStats,
    readonly doStates: TimeStats,
    readonly sendStates: TimeStats,
    readonly receiveStates: TimeStats,
  ) {
    Object.freeze(this);
  }
}

export enum Severity {
  NOTE = "NOTE",
  WARNING = "WARNING",
  ERROR = "ERROR",
}

/**
 * The sections of the Visio add-in's model check report, in the order of a run. Construction problems come first and
 * should be fixed first: the findings of the later sections are often consequences of them.
 */
export enum Section {
  /** Found while setting up the subjects and building their paths: the structure of the model is broken. */
  CONSTRUCTION = "CONSTRUCTION",
  /** Found while working out the communication between the subjects (responses, triggers, guards). */
  ADDITIONAL = "ADDITIONAL",
  /** Found while calculating each subject's runtime: chances of paths and end states. */
  RUNTIME_CHANCE = "RUNTIME_CHANCE",
}

/** One finding of SiSi's model check, as the Visio add-in reports it while building the paths. */
export class Finding {
  constructor(
    /** Where the Visio add-in lists it: the phase of the run in which SiSi found it. */
    readonly section: Section,
    readonly severity: Severity,
    /** The subject whose behavior the finding is in (its name). */
    readonly subject: string,
    /** The element it is about, or empty. */
    readonly elementIri: string,
    readonly message: string,
  ) {
    Object.freeze(this);
  }

  toString(): string {
    return `${this.severity} [${this.subject}] ${this.message}`;
  }
}

/** What SiSi computed for one subject (what the add-in writes into the subject shape and its Excel report). */
export interface SubjectResult {
  readonly name: string;
  readonly iri: string;
  /** Whether a path tree could be built (a start state exists and a path ends). */
  readonly simulated: boolean;
  /** The time of one run of the subject's behavior, including waiting for messages. */
  readonly activeDuration: TimeStats;
  /** The part of it spent waiting for messages (inactive time). */
  readonly waitingDuration: TimeStats;
  /** For a subject that starts by receiving: the time until its first message arrives. */
  readonly waitingUntilActivation: TimeStats;
  readonly billedDuration: TimeStats;
  readonly costs: CostStats;
  readonly vsmMainProcessing: TimeStats;
  readonly vsmSecondaryProcessing: TimeStats;
  readonly vsmWaiting: TimeStats;
  readonly category: string;
  readonly categoryTimes: readonly CategoryTime[];
  readonly vsmProperties: ReadonlyMap<string, string>;
  readonly responsePathsKnown: boolean;
  readonly firstSendPathsKnown: boolean;
  /** The chance to end in each end state, by state ID. */
  readonly endStateChances: ReadonlyMap<string, number>;
  readonly sumOfEndStateChances: number;
  readonly pathTreeSize: number;
  readonly pathTreeDepth: number;
}

/** Transmission times of the messages of one element category. */
export interface MessageCategoryTime {
  readonly name: string;
  readonly messages: number;
  readonly time: TimeStats;
}

/** SiSi's value stream (VSM) summary of a process model. */
export interface ValueStreamSummary {
  readonly messageTransmission: TimeStats;
  /** Nanoseconds. */
  readonly conveyanceInternal: number;
  readonly conveyanceExternal: number;
  readonly informationFlowInternal: number;
  readonly informationFlowExternal: number;
  readonly mainProcessing: TimeStats;
  readonly secondaryProcessing: TimeStats;
  readonly waiting: TimeStats;
  readonly messageCategories: readonly MessageCategoryTime[];
  readonly processCategories: readonly CategoryTime[];
}

/** The result of a SiSi run: the times and chances per subject and the findings of the model check. */
export class SimulationResult {
  constructor(
    readonly subjects: readonly SubjectResult[],
    readonly findings: readonly Finding[],
    readonly valueStream: ValueStreamSummary | undefined,
    readonly settings: SiSiSettings = new SiSiSettings(),
  ) {
    Object.freeze(this);
  }

  /** The result for a subject, by label or ID. */
  subject(name: string): SubjectResult | undefined {
    return this.subjects.find((s) => s.name === name);
  }

  findingsOf(severity: Severity): Finding[] {
    return this.findings.filter((f) => f.severity === severity);
  }

  /** The findings of one section of the model check, such as the construction problems. */
  findingsIn(section: Section): Finding[] {
    return this.findings.filter((f) => f.section === section);
  }

  /** A plain-text report like SiSi's: results per subject, then the model check. */
  report(): string {
    const lines: string[] = [];
    for (const s of this.subjects) {
      lines.push(`#### ${s.name}`);
      if (!s.simulated) {
        lines.push("  not simulated");
        continue;
      }
      lines.push(`  active duration:  ${s.activeDuration}`);
      lines.push(`  waiting:          ${s.waitingDuration}`);
      lines.push(`  until activation: ${s.waitingUntilActivation}`);
      lines.push(`  billed:           ${s.billedDuration}`);
      lines.push(`  costs:            mean ${fixed(s.costs.mean, 2)}, min ${fixed(s.costs.min, 2)}, max`
        + ` ${fixed(s.costs.max, 2)}`);
      lines.push(`  VSM main/secondary/waiting: ${formatHours(s.vsmMainProcessing.meanNanos)} /`
        + ` ${formatHours(s.vsmSecondaryProcessing.meanNanos)} / ${formatHours(s.vsmWaiting.meanNanos)}`);
      for (const c of s.categoryTimes) lines.push(`  category ${c.name}: ${formatHours(c.total.meanNanos)}`);
      for (const [state, chance] of s.endStateChances) lines.push(`  end state ${state}: ${fixed(chance * 100, 2)}%`);
      lines.push(`  sum of end state chances: ${fixed(s.sumOfEndStateChances * 100, 2)}%`);
    }
    const v = this.valueStream;
    if (v !== undefined) {
      lines.push(`#### Value stream: messages ${formatHours(v.messageTransmission.meanNanos)}, main`
        + ` processing ${formatHours(v.mainProcessing.meanNanos)}, secondary`
        + ` ${formatHours(v.secondaryProcessing.meanNanos)}, waiting ${formatHours(v.waiting.meanNanos)}`);
    }
    lines.push(`#### Model check: ${this.findings.length} finding(s)`);
    return lines.join("\n") + "\n" + this.findings.map((f) => `  ${f}`).join("\n");
  }
}
