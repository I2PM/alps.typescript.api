/**
 * The model check: SiSi run with the settings of the Visio add-in's Model Check button (recursion depth 2), reporting
 * only its findings, sorted into the add-in's sections. Optionally the library's ontology validation runs first.
 *
 * ```ts
 * const check = sisi.modelCheck(model);                                         // SiSi's findings, depth 2
 * check.constructionProblems;                                                   // fix these first
 * check.findingsIn(sisi.Section.RUNTIME_CHANCE);                                // one section, or check.findings for all
 * sisi.modelCheck(model, sisi.ModelCheckOptions.defaults().withValidation());   // validation (or its current result) + SiSi
 * doc.validate();                                                               // the ontology validation alone
 * console.log(check.toString());                                                // text for people; check.toJson() for agents
 * ```
 *
 * The three checks build on each other: SiSi's results are only meaningful for a model without validation errors; a
 * validation made after the document's last change is reused (see PassDocument.currentValidation).
 */

import type { ProcessModel } from "../elements.js";
import { log } from "../logging.js";
import { ProcessSnapshot } from "../snapshot.js";
import type { ValidationReport } from "../validation.js";
import { Finding, Section, SiSiSettings } from "./results.js";
import { runSisi } from "./run.js";

/**
 * What modelCheck does: the recursion depth of its SiSi run, and whether the library's ontology validation runs first.
 * Immutable.
 *
 * ```ts
 * ModelCheckOptions.defaults()                              // SiSi only, depth 2 (the Model Check button)
 * ModelCheckOptions.defaults().withDepth(1)                 // faster: enough for construction problems
 * ModelCheckOptions.defaults().withValidation()             // validation first (or its still current result), then SiSi
 * ModelCheckOptions.defaults().withValidation().simulatingDespiteValidationErrors()
 * ```
 */
export class ModelCheckOptions {
  private constructor(
    /** The recursion depth of the SiSi run, 1 to 5. */
    readonly depth: number,
    /** Whether the ontology validation runs before SiSi. */
    readonly validates: boolean,
    /** Whether SiSi runs even if the validation found errors. */
    readonly simulatesDespiteValidationErrors: boolean,
  ) {
    Object.freeze(this);
  }

  /** The Visio add-in's Model Check button: SiSi with recursion depth 2, without the ontology validation. */
  static defaults(): ModelCheckOptions {
    return new ModelCheckOptions(2, false, false);
  }

  /**
   * The recursion depth of the SiSi run, 1 to 5 (else a RangeError): 1 already reaches every element (enough for
   * construction problems), 2 or 3 give reliable runtime chances; time and memory grow exponentially with it.
   */
  withDepth(depth: number): ModelCheckOptions {
    if (!Number.isInteger(depth) || depth < 1 || depth > 5) {
      throw new RangeError(`The model check's depth must be 1 to 5, not ${depth}`);
    }
    return new ModelCheckOptions(depth, this.validates, this.simulatesDespiteValidationErrors);
  }

  /**
   * Runs the library's ontology validation before SiSi, with the document's validation options. If the document was
   * validated after its last change, that result is used instead of validating again. With validation errors SiSi
   * does not run, as its results would not be meaningful (see simulatingDespiteValidationErrors).
   */
  withValidation(): ModelCheckOptions {
    return new ModelCheckOptions(this.depth, true, this.simulatesDespiteValidationErrors);
  }

  /** Runs SiSi even if the validation found errors. */
  simulatingDespiteValidationErrors(): ModelCheckOptions {
    return new ModelCheckOptions(this.depth, this.validates, true);
  }

  toString(): string {
    return `ModelCheckOptions[depth=${this.depth}, validation=${this.validates}, simulateDespiteValidationErrors=`
      + `${this.simulatesDespiteValidationErrors}]`;
  }
}

/**
 * What modelCheck found: SiSi's findings in the Visio add-in's sections, the ontology validation if it ran, and advice
 * what to do next. toString() is a text report for people, toJson() the same for programs and agents (its format is
 * fixed: see FORMAT.md of alps.conformance).
 */
export class ModelCheckReport {
  /** All of SiSi's findings, section by section in the order SiSi found them. */
  readonly findings: readonly Finding[];

  /** @internal */
  constructor(
    /** The IRI of the checked process model. */
    readonly modelIri: string,
    /** The recursion depth of the SiSi run. */
    readonly depth: number,
    /** The ontology validation, if the check included it. */
    readonly validation: ValidationReport | undefined,
    /** Whether the validation was taken from an earlier validation of the unchanged document. */
    readonly validationReused: boolean,
    /** Whether SiSi ran; it does not if the validation found errors (unless the options say otherwise). */
    readonly simulated: boolean,
    findings: readonly Finding[] | undefined,
  ) {
    this.findings = Object.freeze([...(findings ?? [])]);
    Object.freeze(this);
  }

  /** The findings of one section. */
  findingsIn(section: Section): Finding[] {
    return this.findings.filter((f) => f.section === section);
  }

  /** The findings to fix first: the structure of the model is broken. */
  get constructionProblems(): Finding[] {
    return this.findingsIn(Section.CONSTRUCTION);
  }

  get additionalProblems(): Finding[] {
    return this.findingsIn(Section.ADDITIONAL);
  }

  get runtimeChanceProblems(): Finding[] {
    return this.findingsIn(Section.RUNTIME_CHANCE);
  }

  /** Whether nothing was found: no validation errors and no SiSi findings. Validation warnings do not count. */
  get isClean(): boolean {
    return (this.validation === undefined || this.validation.conforms) && this.simulated && this.findings.length === 0;
  }

  /** What to do next, as the Visio add-in tells its agents. */
  get advice(): string {
    const validation = this.validation;
    if (validation !== undefined && !validation.conforms && !this.simulated) {
      return `The ontology validation found ${validation.errors.length} error(s), so SiSi did not run: its`
        + " results would not be meaningful. Fix the validation errors first, then check again.";
    }
    const prefix = validation !== undefined && !validation.conforms
      ? `The ontology validation found ${validation.errors.length} error(s): fix them first. ` : "";
    if (this.constructionProblems.length) {
      return prefix + "Fix the construction problems first (structure: messages of the SID that a behavior never"
        + " sends or receives, missing start states, transitions without partner or message), then check"
        + " again. The other findings are often consequences of them: ignore them until there are no"
        + " construction problems.";
    }
    const depth = this.depth;
    if (this.findings.length) {
      return prefix + "No construction problems. The other findings are hints of the simulation (responses that"
        + " never come, chances of paths and end states)"
        + (depth < 3 ? "; for more reliable runtime chances check again with depth " + (depth < 2 ? "2 or 3" : "3")
          + " (slower)" : "") + ". Fix those that point to a real modelling error (e.g. subjects waiting for each"
        + " other). A sum of chances to reach an end state of 0 is normal for a behavior that runs in a cycle.";
    }
    if (depth < 2) {
      return prefix + "The simulation found no problems at depth 1. For the runtime chances check again with depth"
        + " 2 or 3 (slower).";
    }
    return prefix + "The simulation found no problems.";
  }

  /** A text report: the validation if it ran, then SiSi's findings section by section, then the advice. */
  toString(): string {
    let out = `Model check of ${this.modelIri} (depth ${this.depth})\n`;
    const validation = this.validation;
    if (validation !== undefined) {
      out += `#### Ontology validation${this.validationReused ? " (reused)" : ""}: ${validation.errors.length}`
        + ` error(s), ${validation.warnings.length} warning(s)\n`;
      for (const i of validation.issues) out += `  ${i}\n`;
    }
    if (!this.simulated) {
      out += "#### SiSi did not run\n";
    } else {
      for (const [title, section] of [["Construction Problems", Section.CONSTRUCTION],
        ["Additional Problems", Section.ADDITIONAL], ["Runtime Chance Problems", Section.RUNTIME_CHANCE]] as const) {
        const list = this.findingsIn(section);
        out += `#### ${title} (${list.length})\n`;
        for (const f of list) out += `  ${f}\n`;
      }
    }
    return out + `Advice: ${this.advice}\n`;
  }

  /** The report as JSON, in the format all PASS libraries write (FORMAT.md of alps.conformance). */
  toJson(): string {
    let out = "{\n";
    out += `  "model": ${jsonString(this.modelIri)},\n`;
    out += `  "depth": ${this.depth},\n`;
    const validation = this.validation;
    if (validation === undefined) {
      out += '  "validation": null,\n';
    } else {
      out += `  "validation": {"reused": ${this.validationReused}, "errors": ${validation.errors.length}, "warnings": `
        + `${validation.warnings.length}, "issues": [`;
      const issues = validation.issues;
      issues.forEach((v, i) => {
        out += `\n    {"severity": ${jsonString(v.severity)}, "rule": ${jsonString(v.rule)}, "check": `
          + `${jsonString(v.check)}, "element": ${jsonString(v.elementIri)}, "message": ${jsonString(v.message)}}`
          + (i < issues.length - 1 ? "," : "\n  ");
      });
      out += "]},\n";
    }
    out += `  "simulated": ${this.simulated},\n`;
    out += `  "counts": {"construction": ${this.constructionProblems.length}, "additional": `
      + `${this.additionalProblems.length}, "runtimeChance": ${this.runtimeChanceProblems.length}},\n`;
    out += `  "advice": ${jsonString(this.advice)},\n`;
    out += '  "findings": [';
    const findings = this.findings;
    findings.forEach((f, i) => {
      out += `\n    {"section": ${jsonString(f.section)}, "severity": ${jsonString(f.severity)}, "subject": `
        + `${jsonString(f.subject)}, "element": ${jsonString(f.elementIri)}, "message": ${jsonString(f.message)}}`
        + (i < findings.length - 1 ? "," : "\n  ");
    });
    return out + "]\n}\n";
  }
}

/**
 * Runs the model check on a process model of a document, or on a snapshot (SiSi only: a snapshot cannot be validated,
 * so options with withValidation() throw an Error for it).
 */
export function modelCheck(model: ProcessModel | ProcessSnapshot,
  options: ModelCheckOptions = ModelCheckOptions.defaults()): ModelCheckReport {
  const settings = SiSiSettings.modelCheck().withMaxRecursionDepth(options.depth);
  if (model instanceof ProcessSnapshot) {
    if (options.validates) throw new Error("A snapshot cannot be validated: check the process model instead");
    return new ModelCheckReport(model.iri, options.depth, undefined, false, true, runSisi(model, settings).findings);
  }
  let validation: ValidationReport | undefined;
  let reused = false;
  if (options.validates) {
    const doc = model.document;
    const current = doc.currentValidation;
    reused = current !== undefined;
    validation = current ?? doc.validate();
    log.info(`Model check of ${model.iri}: validation ${reused ? "reused (the document has not changed since)" : "run"}:`
      + ` ${validation.errors.length} error(s), ${validation.warnings.length} warning(s)`);
    if (!validation.conforms && !options.simulatesDespiteValidationErrors) {
      log.info(`Model check of ${model.iri}: SiSi not run because of the validation errors`);
      return new ModelCheckReport(model.iri, options.depth, validation, reused, false, undefined);
    }
  }
  return new ModelCheckReport(model.iri, options.depth, validation, reused, true, runSisi(model, settings).findings);
}

/** @internal A JSON string, escaped as Java's Json.string of alps-sisi (and JSON.stringify for strings without lone surrogates). */
export function jsonString(s: string): string {
  let out = '"';
  for (const c of s) {
    switch (c) {
      case '"': out += '\\"'; break;
      case "\\": out += "\\\\"; break;
      case "\b": out += "\\b"; break;
      case "\f": out += "\\f"; break;
      case "\n": out += "\\n"; break;
      case "\r": out += "\\r"; break;
      case "\t": out += "\\t"; break;
      default: {
        const code = c.charCodeAt(0);
        out += code < 0x20 ? "\\u" + code.toString(16).padStart(4, "0") : c;
      }
    }
  }
  return out + '"';
}
