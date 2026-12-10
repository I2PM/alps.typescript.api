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
 * ```
 *
 * It computes, for each subject, the time of one run of its behavior (including waiting for messages from others),
 * its waiting and billed times, costs, the chances to end in each end state, value stream (VSM) times and the times
 * per element category; and it reports modelling problems it finds while building the paths. The results are
 * identical to the Java port (alps-sisi) and the Python port, which port the Visio add-in's VBA.
 */

import type { ProcessModel } from "../elements.js";
import { ProcessSnapshot } from "../snapshot.js";
import { Simulation } from "./engine.js";
import { SiSiSettings, type SimulationResult } from "./results.js";

export { endStatesCsv, findingsCsv, html, subjectsCsv } from "./reports.js";
export {
  CategoryTime,
  CostStats,
  Finding,
  formatHours,
  type MessageCategoryTime,
  Severity,
  SimulationResult,
  SiSiSettings,
  type SubjectResult,
  TimeStats,
  type ValueStreamSummary,
} from "./results.js";

/**
 * Runs SiSi on a process model of a document, or on a snapshot (element categories are then named by their IDs,
 * because a snapshot does not hold the labels of the category classes).
 */
export function runSisi(model: ProcessModel | ProcessSnapshot, settings: SiSiSettings = new SiSiSettings()): SimulationResult {
  if (model instanceof ProcessSnapshot) return new Simulation(model, settings).run();
  const document = model.document;
  return new Simulation(model.snapshot(), settings, (iri) => document.labelOf(iri)).run();
}
