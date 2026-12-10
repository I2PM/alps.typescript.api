/**
 * SiSi (SimpleSim) for TypeScript: the model check and time/chance simulation of the ALPS Visio add-in, working on
 * alps-typescript-api models instead of Visio drawings. Experimental, like the Java and Python ports it follows.
 *
 * ```ts
 * import { sisi } from "alps-typescript-api";
 *
 * const result = sisi.runSisi(doc.processModels[0]);
 * console.log(result.report());
 * console.log(sisi.subjectsCsv(result));
 *
 * const check = sisi.modelCheck(doc.processModels[0]);   // the Model Check button: findings by section, advice
 * console.log(check.toString());                          // or check.toJson()
 * ```
 *
 * It computes, for each subject, the time of one run of its behavior (including waiting for messages from others),
 * its waiting and billed times, costs, the chances to end in each end state, value stream (VSM) times and the times
 * per element category; and it reports modelling problems it finds while building the paths, in the sections of the
 * add-in's model check report. The results are identical to the Java port (alps-sisi) and the Python port, which port
 * the Visio add-in's VBA.
 */

export { modelCheck, ModelCheckOptions, ModelCheckReport } from "./modelCheck.js";
export { endStatesCsv, findingsCsv, html, subjectsCsv } from "./reports.js";
export {
  CategoryTime,
  CostStats,
  Finding,
  formatHours,
  type MessageCategoryTime,
  Section,
  Severity,
  SimulationResult,
  SiSiSettings,
  type SubjectResult,
  TimeStats,
  type ValueStreamSummary,
} from "./results.js";
export { runSisi } from "./run.js";
