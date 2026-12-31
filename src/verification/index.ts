/**
 * Verification: does a PASS model keep the rules of the abstract model (the specification) it implements? Experimental,
 * like the Java module (alps-verification, 0.1.0-SNAPSHOT) it follows; the results are identical.
 *
 * ```ts
 * import { verification } from "alps-typescript-api";
 *
 * const report = verification.verify(verification.choose(specification), verification.choose(implementation));
 * console.log(report.toString());       // or report.toJson(), report.result, report.findings
 * ```
 *
 * What implements what is taken only from `abstract-pass-ont:implements`, never guessed from names. Every finding names
 * its rule (such as `B5`), the elements in both models and, for behavior, an example run. The result is never VALID if
 * something was skipped.
 */

export { Finding, FindingElement } from "./finding.js";
export { Mode } from "./mode.js";
export { choose, verify, verifyAll } from "./modelVerifier.js";
export { Severity } from "./severity.js";
export { Result, VerificationReport } from "./verificationReport.js";
