/**
 * Validation: which checks run (ValidationOptions), and what they find (ValidationReport, ValidationIssue). The checks,
 * rule names, severities and messages are those of alps.java.api.
 *
 * Validation never changes the model. By default it runs only when `doc.validate()` is called:
 *
 * ```ts
 * // validate every loaded document and log the findings
 * await loadDocument(path, { validation: new ValidationOptions({ validateOnLoad: true, onReport: console.log }) });
 * // refuse to save a document with errors; skip the interaction checks and one rule
 * doc.validationOptions = new ValidationOptions({ rejectSaveWithErrors: true }).without(Check.INTERACTION).disable("behavior-priority");
 * // switch validation off entirely
 * doc.validationOptions = ValidationOptions.off();
 * ```
 */

import type { PassDocument } from "./document.js";
import type { PassElement } from "./elements.js";

/** Groups of checks. Later versions may add groups. */
export enum Check {
  /**
   * What an element must have, and how many: a transition has one source and one target state, a send transition a
   * send condition naming the message, a behavior one initial state, and so on (SHACL shapes derived from the
   * ontologies' restrictions, read strictly). Also: types in the PASS namespaces that the ontologies do not define.
   */
  STRUCTURE = "STRUCTURE",
  /** Types the ontologies declare disjoint on one element, such as a state that is a send and an end state. */
  CONTRADICTIONS = "CONTRADICTIONS",
  /** Links to the wrong kind of element (by the ranges in the ontologies), and links to undescribed elements. */
  LINK_TYPES = "LINK_TYPES",
  /** Inside each behavior: unreachable states, dead ends, transitions that do not fit their source state. */
  BEHAVIOR = "BEHAVIOR",
  /** Between subjects: sends and receives match, message exchanges are used, the model has a start subject. */
  INTERACTION = "INTERACTION",
}

/** How serious a finding is. */
export enum Severity {
  /** The model is unusual, but may well be intended. */
  INFO = "INFO",
  /** Probably a modelling mistake, or the model is incomplete. */
  WARNING = "WARNING",
  /** The model breaks a rule of PASS or ALPS. */
  ERROR = "ERROR",
}

const SEVERITY_ORDER: Record<Severity, number> = { [Severity.INFO]: 0, [Severity.WARNING]: 1, [Severity.ERROR]: 2 };

export function severityAtLeast(severity: Severity, other: Severity): boolean {
  return SEVERITY_ORDER[severity] >= SEVERITY_ORDER[other];
}

/** One finding. Created by the library. */
export class ValidationIssue {
  constructor(
    readonly severity: Severity,
    /** The rule that found it, such as `transition-source`; stable, so it can be used to disable a rule. */
    readonly rule: string,
    readonly check: Check,
    /** The IRI of the element the finding is about. */
    readonly elementIri: string,
    readonly message: string,
  ) {}

  /** The element the finding is about, as a view of `document`. */
  element(document: PassDocument): PassElement | undefined {
    return document.element(this.elementIri);
  }

  /** @internal */
  get key(): string {
    return JSON.stringify([this.severity, this.rule, this.check, this.elementIri, this.message]);
  }

  toString(): string {
    return `${this.severity} [${this.rule}] ${this.message} (${this.elementIri})`;
  }
}

/** All findings, ordered by severity (errors first), rule and element. */
export class ValidationReport {
  constructor(readonly issues: readonly ValidationIssue[]) {}

  /** Whether no rule reported an error. Warnings and information do not count. */
  get conforms(): boolean {
    return this.errors.length === 0;
  }

  get errors(): ValidationIssue[] {
    return this.issues.filter((i) => i.severity === Severity.ERROR);
  }

  get warnings(): ValidationIssue[] {
    return this.issues.filter((i) => i.severity === Severity.WARNING);
  }

  /** The findings about one element. */
  about(element: PassElement): ValidationIssue[] {
    return this.issues.filter((i) => i.elementIri === element.iri);
  }

  ofRule(rule: string): ValidationIssue[] {
    return this.issues.filter((i) => i.rule === rule);
  }

  /** How many findings each rule reported, sorted by rule. */
  countByRule(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const i of this.issues) counts.set(i.rule, (counts.get(i.rule) ?? 0) + 1);
    return new Map([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  toString(): string {
    if (!this.issues.length) return "No findings";
    return [`${this.issues.length} finding(s): ${this.errors.length} error(s), ${this.warnings.length} warning(s)`,
      ...this.issues.map((i) => `  ${i}`)].join("\n");
  }
}

export interface ValidationSettings {
  /** The groups of checks that run; empty switches validation off. Default: all. */
  checks?: Iterable<Check>;
  /** Rules not to run (by ValidationIssue.rule). */
  disabledRules?: Iterable<string>;
  /** Findings below this severity are left out. Default INFO. */
  minimumSeverity?: Severity;
  validateOnLoad?: boolean;
  validateOnSave?: boolean;
  /** Refuse to save (with an error) if validation before saving finds errors; implies validateOnSave. */
  rejectSaveWithErrors?: boolean;
  /** Told about every report produced on load or save. */
  onReport?: (report: ValidationReport) => void;
}

/** Which checks `validate()` runs, and whether validation also runs when a document is loaded or saved. Immutable. */
export class ValidationOptions {
  readonly checks: ReadonlySet<Check>;
  readonly disabledRules: ReadonlySet<string>;
  readonly minimumSeverity: Severity;
  readonly validateOnLoad: boolean;
  readonly validateOnSave: boolean;
  readonly rejectSaveWithErrors: boolean;
  readonly onReport: (report: ValidationReport) => void;

  constructor(settings: ValidationSettings = {}) {
    this.checks = new Set(settings.checks ?? Object.values(Check));
    this.disabledRules = new Set(settings.disabledRules ?? []);
    this.minimumSeverity = settings.minimumSeverity ?? Severity.INFO;
    this.validateOnLoad = settings.validateOnLoad ?? false;
    this.rejectSaveWithErrors = settings.rejectSaveWithErrors ?? false;
    this.validateOnSave = (settings.validateOnSave ?? false) || this.rejectSaveWithErrors;
    this.onReport = settings.onReport ?? (() => undefined);
  }

  /** All checks, all severities, run only when validate() is called. */
  static defaults(): ValidationOptions {
    return new ValidationOptions();
  }

  /** No checks: validate() reports nothing, and nothing runs on load or save. */
  static off(): ValidationOptions {
    return new ValidationOptions({ checks: [] });
  }

  get enabled(): boolean {
    return this.checks.size > 0;
  }

  /** These options, running only the given groups of checks. */
  only(...groups: Check[]): ValidationOptions {
    return this.with({ checks: groups });
  }

  /** These options, without the given groups of checks. */
  without(...groups: Check[]): ValidationOptions {
    return this.with({ checks: [...this.checks].filter((c) => !groups.includes(c)) });
  }

  /** These options, not running the given rules. */
  disable(...rules: string[]): ValidationOptions {
    return this.with({ disabledRules: [...this.disabledRules, ...rules] });
  }

  /** These options with some settings changed. */
  with(settings: ValidationSettings): ValidationOptions {
    return new ValidationOptions({
      checks: this.checks, disabledRules: this.disabledRules, minimumSeverity: this.minimumSeverity,
      validateOnLoad: this.validateOnLoad, validateOnSave: this.validateOnSave,
      rejectSaveWithErrors: this.rejectSaveWithErrors, onReport: this.onReport, ...settings,
    });
  }
}
