import type { Finding, FindingElement } from "./finding.js";
import { Mode } from "./mode.js";
import { Severity } from "./severity.js";

/** The overall result of a verification. The values are the names used in reports. */
export enum Result {
  VALID = "valid",
  NOT_VALID = "not valid",
  NOT_FULLY_CHECKED = "not fully checked",
}

const SEVERITIES = Object.values(Severity);

/** The result of a verification. */
export class VerificationReport {
  /** All findings, most serious first. */
  readonly findings: readonly Finding[];

  constructor(
    /** The specification. */
    readonly specification: FindingElement,
    /** The implementing model. */
    readonly implementation: FindingElement,
    /** How unknown things were treated. */
    readonly mode: Mode,
    findings: readonly Finding[],
  ) {
    this.findings = [...findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  }

  /** Never VALID if something was skipped or the specification contradicts itself. */
  get result(): Result {
    if (this.has(Severity.ERROR)) return Result.NOT_VALID;
    return this.has(Severity.SPECIFICATION_ERROR) || this.has(Severity.NOT_CHECKED) ? Result.NOT_FULLY_CHECKED : Result.VALID;
  }

  /** The findings of one severity. */
  findingsOf(severity: Severity): Finding[] {
    return this.findings.filter((f) => f.severity === severity);
  }

  private has(severity: Severity): boolean {
    return this.findings.some((f) => f.severity === severity);
  }

  /** The report as text. */
  toString(): string {
    return `"${this.implementation.name}" implements "${this.specification.name}": ${this.result}`
      + (this.mode === Mode.STRICT ? " (strict)\n" : " (open world)\n") + this.findings.map((f) => `  ${f}\n`).join("");
  }

  /** The report as JSON text, the same as in the other PASS libraries. */
  toJson(): string {
    const findings = this.findings.map((f) => `    {"rule": ${text(f.rule)}, "severity": ${text(f.severity)}`
      + `, "inSpecification": ${element(f.inSpecification)}, "inImplementation": ${element(f.inImplementation)}`
      + `, "message": ${text(f.message)}, "path": [${f.path.map(text).join(", ")}]}`);
    return `{\n  "specification": ${element(this.specification)},\n  "implementation": ${element(this.implementation)}`
      + `,\n  "mode": ${text(this.mode === Mode.STRICT ? "strict" : "open world")},\n  "result": ${text(this.result)}`
      + `,\n  "findings": [${findings.length ? `\n${findings.join(",\n")}\n  ` : ""}]\n}\n`;
  }
}

function element(e: FindingElement | undefined): string {
  return e ? `{"name": ${text(e.name)}, "iri": ${text(e.iri)}}` : "null";
}

/** A JSON string, escaped as in Java: JSON.stringify would write some characters in another way. */
function text(s: string): string {
  return `"${s.replace(/["\\]/g, "\\$&").replace(/[\0-\x1f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}"`;
}
