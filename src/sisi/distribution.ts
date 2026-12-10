/**
 * Durations and costs as SiSi describes them (port of Distribution and CostDistribution of the Java SiSi).
 *
 * Durations are in fractions of a day, as in the Visio add-in (1.0 = 24 hours). Mutable: the simulation builds results
 * by adding to them.
 */

import { jmax } from "./java.js";
import { CostStats, TimeStats } from "./results.js";

export class Distribution {
  mean = 0;
  standardDeviation = 0;
  max = 0;
  min = 0;
  known = false;
  private baseVariance = 0;
  private weightedMean = 0;
  private weightedSecondMoment = 0;

  static knownZero(): Distribution {
    const d = new Distribution();
    d.known = true;
    return d;
  }

  static exactly(days: number): Distribution {
    const d = Distribution.knownZero();
    d.mean = days;
    d.min = days;
    d.max = days;
    return d;
  }

  /** Sequence: this, then other. */
  add(other: Distribution): void {
    this.mean += other.mean;
    this.standardDeviation = Math.sqrt(this.standardDeviation * this.standardDeviation
      + other.standardDeviation * other.standardDeviation);
    this.max += other.max;
    this.min += other.min;
    if (this.known) this.known = other.known;
  }

  /** Adds weight times other (e.g. the usable share of a waiting time). */
  addWeighted(other: Distribution, weight: number): void {
    this.mean += other.mean * weight;
    this.standardDeviation = Math.sqrt(this.standardDeviation * this.standardDeviation
      + other.standardDeviation * weight * other.standardDeviation * weight);
    this.max += other.max * weight;
    this.min += other.min * weight;
    if (this.known) this.known = other.known;
  }

  /** Subtracts a duration; no value becomes negative. The deviation stays 0, the result is not known. */
  minus(other: Distribution): Distribution {
    const result = new Distribution();
    result.mean = jmax(0, this.mean - other.mean);
    result.min = jmax(0, this.min - other.min);
    result.max = jmax(0, this.max - other.max);
    return result;
  }

  subtract(other: Distribution): void {
    this.mean = jmax(0, this.mean - other.mean);
    this.min = jmax(0, this.min - other.min);
    this.max = jmax(0, this.max - other.max);
  }

  /** Starts combining alternatives (the child paths of a state); the current deviation is kept as base. */
  beginAlternatives(): void {
    this.baseVariance = this.standardDeviation * this.standardDeviation;
    this.weightedMean = 0;
    this.weightedSecondMoment = 0;
  }

  /** Adds one alternative with its chance (mixture). */
  addAlternative(other: Distribution, chance: number): void {
    this.mean += other.mean * chance;
    this.max += other.max * chance;
    this.min += other.min * chance;
    this.weightedMean += chance * other.mean;
    this.weightedSecondMoment += chance * (other.standardDeviation * other.standardDeviation + other.mean * other.mean);
    const mixtureVariance = jmax(0, this.weightedSecondMoment - this.weightedMean * this.weightedMean);
    this.standardDeviation = Math.sqrt(this.baseVariance + mixtureVariance);
    if (this.known) this.known = other.known;
  }

  copy(): Distribution {
    const d = new Distribution();
    d.mean = this.mean;
    d.standardDeviation = this.standardDeviation;
    d.min = this.min;
    d.max = this.max;
    d.known = this.known;
    return d;
  }

  toStats(): TimeStats {
    return TimeStats.fromDays(this.mean, this.standardDeviation, this.min, this.max, this.known);
  }
}

export class CostDistribution {
  mean = 0;
  standardDeviation = 0;
  max = 0;
  min = 0;
  known = false;
  private baseVariance = 0;
  private weightedMean = 0;
  private weightedSecondMoment = 0;

  static of(costPerExecution: number): CostDistribution {
    const c = new CostDistribution();
    c.mean = costPerExecution;
    c.min = costPerExecution;
    c.max = costPerExecution;
    c.known = true;
    return c;
  }

  add(other: CostDistribution): void {
    this.mean += other.mean;
    this.standardDeviation = Math.sqrt(this.standardDeviation * this.standardDeviation
      + other.standardDeviation * other.standardDeviation);
    this.max += other.max;
    this.min += other.min;
    if (this.known) this.known = other.known;
  }

  beginAlternatives(): void {
    this.baseVariance = this.standardDeviation * this.standardDeviation;
    this.weightedMean = 0;
    this.weightedSecondMoment = 0;
  }

  addAlternative(other: CostDistribution, chance: number): void {
    this.mean += other.mean * chance;
    this.max += other.max * chance;
    this.min += other.min * chance;
    this.weightedMean += chance * other.mean;
    this.weightedSecondMoment += chance * (other.standardDeviation * other.standardDeviation + other.mean * other.mean);
    const mixtureVariance = jmax(0, this.weightedSecondMoment - this.weightedMean * this.weightedMean);
    this.standardDeviation = Math.sqrt(this.baseVariance + mixtureVariance);
    if (this.known) this.known = other.known;
  }

  toStats(): CostStats {
    return new CostStats(this.mean, this.standardDeviation, this.min, this.max);
  }
}
