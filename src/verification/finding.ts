import type { PassElement } from "../elements.js";
import { Names } from "./names.js";
import type { Severity } from "./severity.js";

/** An element of one of the models, as a finding names it. */
export class FindingElement {
  constructor(readonly name: string, readonly iri: string) {}

  /** @internal */
  static of(e: PassElement): FindingElement {
    return new FindingElement(Names.of(e), e.iri);
  }
}

/** One result of a verification. */
export class Finding {
  constructor(
    /** The rule in the design document, e.g. `B5`. */
    readonly rule: string,
    /** How serious it is. */
    readonly severity: Severity,
    /** The element of the specification it is about, if any. */
    readonly inSpecification: FindingElement | undefined,
    /** The element of the implementing model it is about, if any. */
    readonly inImplementation: FindingElement | undefined,
    /** What is wrong, in words. */
    readonly message: string,
    /** An example run through the implementing behavior that shows it (state names), or empty. */
    readonly path: readonly string[],
  ) {}

  toString(): string {
    return `${this.severity} [${this.rule}] ${this.message}`
      + (this.path.length ? ` Example: ${this.path.join(" -> ")}` : "");
  }
}
