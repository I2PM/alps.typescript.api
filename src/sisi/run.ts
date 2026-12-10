/** Running SiSi, with a summary of every run in the log. */

import type { ProcessModel } from "../elements.js";
import { log } from "../logging.js";
import { ProcessSnapshot } from "../snapshot.js";
import { Simulation } from "./engine.js";
import { Section, SiSiSettings, type SimulationResult } from "./results.js";

/**
 * Runs SiSi on a process model of a document, or on a snapshot (element categories are then named by their IDs,
 * because a snapshot does not hold the labels of the category classes).
 */
export function runSisi(model: ProcessModel | ProcessSnapshot, settings: SiSiSettings = new SiSiSettings()): SimulationResult {
  const started = Date.now();
  let result: SimulationResult;
  if (model instanceof ProcessSnapshot) {
    result = new Simulation(model, settings).run();
  } else {
    const document = model.document;
    result = new Simulation(model.snapshot(), settings, (iri) => document.labelOf(iri)).run();
  }
  log.info(`SiSi on ${model.iri} (depth ${settings.maxRecursionDepth}): ${result.subjects.length} subject(s),`
    + ` ${result.findings.length} finding(s): ${result.findingsIn(Section.CONSTRUCTION).length} construction,`
    + ` ${result.findingsIn(Section.ADDITIONAL).length} additional, ${result.findingsIn(Section.RUNTIME_CHANCE).length}`
    + ` runtime chance; ${Date.now() - started} ms`);
  return result;
}
