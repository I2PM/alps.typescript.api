/**
 * Reads the SimpleSim values the ALPS ontology defines from snapshot elements (port of SimpleSimData).
 *
 * Durations become fractions of a day, as in SiSi; chances are fractions (0..1).
 */

import { TransitionKind } from "../elements.js";
import type { ElementSnapshot, TransitionSnapshot } from "../snapshot.js";
import { Distribution } from "./distribution.js";
import { jmax, parseDouble, trim } from "./java.js";

const ALPS = "http://www.imi.kit.edu/abstract-pass-ont#";
export const DURATION_MEAN = ALPS + "hasSimpleSimDurationMeanValue";
export const DURATION_DEVIATION = ALPS + "hasSimpleSimDurationDeviation";
export const DURATION_MIN = ALPS + "hasSimpleSimDurationMinValue";
export const DURATION_MAX = ALPS + "hasSimpleSimDurationMaxValue";
export const TRANSMISSION_MEAN = ALPS + "hasSimpleSimTransmissionDurationMeanValue";
export const TRANSMISSION_DEVIATION = ALPS + "hasSimpleSimTransmissionDurationDeviation";
export const TRANSMISSION_MIN = ALPS + "hasSimpleSimTransmissionDurationMinValue";
export const TRANSMISSION_MAX = ALPS + "hasSimpleSimTransmissionDurationMaxValue";
export const CHOICE_CHANCE = ALPS + "hasSimpleSimChoiceChance";
export const END_STAY_CHANCE = ALPS + "hasSimpleSimEndStayChance";
export const BILLED_WAITING_TIME = ALPS + "hasSimpleSimBilledWaitingTime";
export const COST_PER_EXECUTION = ALPS + "hasSimpleSimCostPerExecution";
export const VSM_TIME_CATEGORY = ALPS + "hasSimpleSimVSMTimeCategory";
export const VSM_MESSAGE_TYPE = ALPS + "hasSimpleSimVSMMessageType";
export const VSM_SUBJECT_TYPE = ALPS + "hasSimpleSimVSMSubjectType";
export const VSM_QUALITY_RATE = ALPS + "hasSimpleSimVSMQualityRate";
export const VSM_PROCESS_QUANTITY = ALPS + "hasSimpleSimVSMProcessQuantity";
export const VSM_AVAILABILITY = ALPS + "hasSimpleSimVSMAvailability";
export const VSM_INVENTORY = ALPS + "hasSimpleSimVSMInventory";
export const OPTIONAL_TO_START = "http://www.i2pm.net/standard-pass-ont#isOptionalToStartChoiceSegmentPath";
export const INTERFACE_RESPONSES = ALPS + "hasSimpleSimInterfaceSubjectResponseDefinition";

export const VSM_STANDARD = 0;
export const VSM_MAIN = 1;
export const VSM_SECONDARY = 2;
export const VSM_WAITING = 3;

/** The chance SiSi uses for a transition without a choice chance: almost 0, to avoid a true 0. */
export const DEFAULT_CHOICE_CHANCE = 0.0000001;

const N = "([0-9]+(?:[.,][0-9]+)?)";
const DAY_TIME = new RegExp(`^(-)?P(?:${N}Y)?(?:${N}M)?(?:${N}D)?(?:T(?:${N}H)?(?:${N}M)?(?:${N}S)?)?$`);

/**
 * The duration of a state as SiSi reads it: mean and deviation; without them but with a max, a uniform distribution
 * between min and max; else min and max default to mean -/+ sigmas deviations (min not below 0).
 */
export function stateDuration(e: ElementSnapshot, sigmas: number): Distribution {
  return duration(e, DURATION_MEAN, DURATION_DEVIATION, DURATION_MIN, DURATION_MAX, sigmas);
}

export function transmissionDuration(e: ElementSnapshot, sigmas: number): Distribution {
  return duration(e, TRANSMISSION_MEAN, TRANSMISSION_DEVIATION, TRANSMISSION_MIN, TRANSMISSION_MAX, sigmas);
}

function duration(e: ElementSnapshot, meanIri: string, deviationIri: string, minIri: string, maxIri: string,
  sigmas: number): Distribution {
  const d = new Distribution();
  d.mean = days(e, meanIri);
  d.standardDeviation = days(e, deviationIri);
  if (d.mean <= 0 && d.standardDeviation <= 0) {
    const uniformMax = days(e, maxIri);
    const uniformMin = jmax(0, days(e, minIri));
    if (uniformMax > 0 && uniformMax >= uniformMin) {
      d.min = uniformMin;
      d.max = uniformMax;
      d.mean = (uniformMin + uniformMax) / 2;
      d.standardDeviation = (uniformMax - uniformMin) / Math.sqrt(12);
      d.known = true;
      return d;
    }
  }
  d.max = days(e, maxIri);
  if (!(d.max > 0)) d.max = d.mean + d.standardDeviation * sigmas;
  d.min = days(e, minIri);
  if (!(d.min > 0)) d.min = jmax(0, d.mean - d.standardDeviation * sigmas);
  d.known = true;
  return d;
}

export function vsmTimeCategory(e: ElementSnapshot): number {
  const value = trim(e.value(VSM_TIME_CATEGORY) ?? "").toLowerCase();
  if (value.startsWith("main")) return VSM_MAIN;
  if (value.startsWith("secondary")) return VSM_SECONDARY;
  if (value.startsWith("waiting") || value.includes("waiting")) return VSM_WAITING;
  if (/^[0-3]$/.test(value)) return Number(value);
  return VSM_STANDARD;
}

/** A chance (0..1) or number stated for the element, if any. */
export function chance(e: ElementSnapshot, propertyIri: string): number | undefined {
  const value = e.value(propertyIri);
  return value !== undefined ? number(value) : undefined;
}

export function costPerExecution(e: ElementSnapshot): number {
  return chance(e, COST_PER_EXECUTION) ?? 0;
}

/** The timeout of a time transition in fractions of a day (0 if it has none or it cannot be read). */
export function timeout(t: TransitionSnapshot): number {
  if (t.timeout === undefined) return 0;
  return parseDays(t.timeout) ?? 0;
}

/** Whether a time transition is a timeout of the duration type, the only type SimpleSim can evaluate. */
export function isDurationTimeout(t: TransitionSnapshot): boolean {
  if (t.kind !== TransitionKind.TIME) return false;
  for (const iri of t.typeIris) if (iri.includes("Reminder")) return false;
  return true;
}

function days(e: ElementSnapshot, propertyIri: string): number {
  const value = e.value(propertyIri);
  return (value !== undefined ? parseDays(value) : undefined) ?? 0;
}

/**
 * Reads an xsd duration into fractions of a day. Lenient like the Visio add-in, whose exports can contain a decimal
 * comma (PT5M2,4S). Years count 365 days and months 30.
 */
export function parseDays(lexical: string): number | undefined {
  const text = trim(lexical);
  const m = DAY_TIME.exec(text);
  if (m === null || text === "P" || text.endsWith("T")) return undefined;
  const result = part(m[2]) * 365 + part(m[3]) * 30 + part(m[4])
    + part(m[5]) / 24 + part(m[6]) / (24 * 60) + part(m[7]) / (24 * 60 * 60);
  return m[1] !== undefined ? -result : result;
}

function part(n: string | undefined): number {
  return n === undefined ? 0 : Number(n.replaceAll(",", "."));
}

function number(lexical: string): number | undefined {
  return parseDouble(trim(lexical).replaceAll(",", "."));
}
