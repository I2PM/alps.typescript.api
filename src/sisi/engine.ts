/**
 * The SiSi engine: path trees, subject runs, response paths and the simulation (port of the Java SiSi's PathTree,
 * SubjectRun, MacroRun, ResponsePath, ResponseObject and Simulation, which port the Visio add-in's VBA).
 *
 * The structure and the order of all calculations follow the Java and Python ports, so all give the same numbers.
 */

import { BehaviorKind, StateKind, SubjectKind, TransitionKind } from "../elements.js";
import type {
  ElementSnapshot,
  MessageSpecificationSnapshot,
  ProcessSnapshot,
  StateSnapshot,
  SubjectBehaviorSnapshot,
  SubjectSnapshot,
  TransitionSnapshot,
} from "../snapshot.js";
import { debugEnabled, log } from "../logging.js";
import * as data from "./data.js";
import { CostDistribution, Distribution } from "./distribution.js";
import { cmp, collapseWhitespace, doubleToString, fixed, jmax, jmin, jround, parseDouble, streamSum, trim } from "./java.js";
import {
  CategoryTime,
  CostStats,
  Finding,
  Section,
  type MessageCategoryTime,
  Severity,
  SimulationResult,
  type SiSiSettings,
  type SubjectResult,
  TimeStats,
  type ValueStreamSummary,
} from "./results.js";
import { elementsOf, localName, parseXml, textOf } from "./xml.js";

/** How many earlier messages to the same subject are tried when looking for the one a message answers. */
const MAXIMUM_RESPONSE_CONTEXT_SKIPS = 5;
const NANOS_PER_DAY = 24.0 * 60 * 60 * 1_000_000_000;

/** SiSi's name of a subject or message: its label (whitespace collapsed), else its ID. */
export function nameOf(e: ElementSnapshot | undefined): string {
  if (e === undefined) return "";
  const label = e.label;
  return trim(collapseWhitespace(label !== undefined ? label : e.name));
}

function describeState(s: StateSnapshot): string {
  const label = s.label;
  return "state: " + s.name + (label !== undefined ? ` - (Label: ${collapseWhitespace(label)})` : "");
}

function describeTransition(t: TransitionSnapshot): string {
  const label = t.label;
  return t.name + (label !== undefined ? ` - (Label: ${collapseWhitespace(label)})` : "");
}

/** Gets a value of a map, adding a new one first if there is none (Python's dict.setdefault). */
function getOrAdd<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let found = map.get(key);
  if (found === undefined) {
    found = create();
    map.set(key, found);
  }
  return found;
}

// ====================================================================== response paths and objects

/**
 * One path through a behavior that ends in sending a message: from receiving an inquiry to sending the response
 * (response path), from the start to a first send, or from receiving a message to sending to a third subject (trigger
 * path). The nodes run backwards: the sending state first, the start of the path last.
 */
class ResponsePath {
  pathDuration = new Distribution();
  chance = 1.0;
  correspondenceSubject = "";
  triggeredSubject = "";
  inquiryMessage = "";
  responseMessage = "";
  nodes: PathTree[] = [];

  copy(): ResponsePath {
    const r = new ResponsePath();
    r.correspondenceSubject = this.correspondenceSubject;
    r.inquiryMessage = this.inquiryMessage;
    r.responseMessage = this.responseMessage;
    r.triggeredSubject = this.triggeredSubject;
    r.chance = this.chance;
    r.pathDuration = this.pathDuration.copy();
    r.pathDuration.known = false; // a cloned path is used in a new context and recalculated
    r.nodes.push(...this.nodes);
    return r;
  }

  /** Whether, before its last node, the path receives from the subject without sending to it afterwards. */
  containsReceiveFrom(subject: string): boolean {
    let result = false;
    for (const p of this.nodes.slice(0, -1)) {
      if (!result) {
        if (p.isReceivePath() && subject === p.responseContextSubject) result = true;
      } else if (p.isSendPath() && subject === p.inquiryContextSubject) {
        result = false;
      }
    }
    return result;
  }

  containsSendTo(subject: string): boolean {
    return this.nodes.slice(0, -1).some((p) => p.isSendPath() && subject === p.inquiryContextSubject);
  }

  /** Same correspondence, messages, chance and the same states reached by the same transitions. */
  sameAs(other: ResponsePath): boolean {
    if (this.correspondenceSubject !== other.correspondenceSubject || this.inquiryMessage !== other.inquiryMessage
      || this.responseMessage !== other.responseMessage || this.chance !== other.chance
      || this.nodes.length !== other.nodes.length) {
      return false;
    }
    for (const p of this.nodes) {
      let found = false;
      for (const o of other.nodes) {
        if (p.state === o.state) {
          if (p.input === undefined && o.input === undefined) {
            found = true;
            break;
          }
          if (p.input !== undefined && o.input !== undefined && p.input === o.input) {
            found = true;
            break;
          }
        }
      }
      if (!found) return false;
    }
    return true;
  }

  /** The product of the chances of all nodes but the last (the start of the path). */
  recalculateChance(): void {
    this.chance = 1.0;
    for (const p of this.nodes.slice(0, -1)) this.chance *= p.chance;
  }

  calculateTimeAndChance(): void {
    this.pathDuration = Distribution.knownZero();
    this.chance = 1.0;
    let knownBeforeLast = true;
    const lastIndex = this.nodes.length - 1;
    this.nodes.forEach((p, i) => {
      const last = i === lastIndex;
      if (!last) {
        if (!p.internalDuration.known && p.isReceivePath() && p.usedTriggerPath) p.tryToDetermineDuration();
        this.chance *= p.chance;
        if (this.pathDuration.known) this.pathDuration.known = p.resultingWaitingTime.known;
      } else {
        knownBeforeLast = this.pathDuration.known;
      }
      this.pathDuration.add(p.internalDuration);
      if (last && !p.internalDuration.known && this.correspondenceSubject !== "") {
        this.pathDuration.known = knownBeforeLast;
      }
      const subjectOfReceive = p.isReceivePath() ? p.responseContextSubject : "-1";
      if (this.correspondenceSubject !== subjectOfReceive) {
        this.pathDuration.add(p.resultingWaitingTime);
        if (this.pathDuration.known) this.pathDuration.known = p.resultingWaitingTime.known;
      }
    });
  }
}

enum ResponseType {
  RESPONSE,
  FIRST_SEND,
  TRIGGER,
}

/** All paths of a subject that lead to one kind of answer, with their combined time and chance. */
class ResponseObject {
  paths: ResponsePath[] = [];
  averageDuration = new Distribution();
  chance = 0.0;
  correspondenceSubject = "";
  targetSubject = "";
  inquiryMessage = "";
  responseMessage = "";
  private alternatives: ResponseObject[] | undefined;
  private sequenceParts: ResponseObject[] | undefined;
  uncappedChanceSum = 0.0;
  readonly settings: SiSiSettings;

  constructor(readonly type: ResponseType, readonly simulation: Simulation) {
    this.settings = simulation.settings;
  }

  /** Adds another object in sequence: chances multiply, times add up. */
  integrateInSequence(other: ResponseObject): void {
    if (this.alternatives !== undefined) {
      if (this.sequenceParts === undefined) this.sequenceParts = [];
      this.sequenceParts.push(other);
      this.recalculateFromIntegrated();
      return;
    }
    this.averageDuration.add(other.averageDuration);
    this.chance *= other.chance;
  }

  /** Adds another object as an alternative: chances add up (at most 100%), times are mixed. */
  integrateAsAlternative(other: ResponseObject): void {
    if (this.alternatives === undefined) this.alternatives = [];
    this.alternatives.push(other);
    this.recalculateFromIntegrated();
  }

  private recalculateFromIntegrated(): void {
    let total = 0.0;
    let weightedMean = 0.0;
    let weightedSecondMoment = 0.0;
    let weightedMin = 0.0;
    let weightedMax = 0.0;
    let absoluteMin = 0.0;
    let absoluteMax = 0.0;
    let first = true;
    let allKnown = true;
    if (this.alternatives !== undefined) {
      for (const a of this.alternatives) {
        const p = a.chance;
        const d = a.averageDuration;
        total += p;
        weightedMean += p * d.mean;
        weightedSecondMoment += p * (d.standardDeviation * d.standardDeviation + d.mean * d.mean);
        weightedMin += p * d.min;
        weightedMax += p * d.max;
        if (first) {
          absoluteMin = d.min;
          absoluteMax = d.max;
          first = false;
        } else {
          absoluteMin = jmin(absoluteMin, d.min);
          absoluteMax = jmax(absoluteMax, d.max);
        }
        if (!d.known) allKnown = false;
      }
    }
    this.uncappedChanceSum = total;
    const result = new Distribution();
    if (total > 0) {
      result.mean = weightedMean / total;
      result.standardDeviation = Math.sqrt(jmax(0, weightedSecondMoment / total - result.mean * result.mean));
      if (this.settings.useAbsoluteMinMax) {
        result.min = absoluteMin;
        result.max = absoluteMax;
      } else {
        result.min = weightedMin / total;
        result.max = weightedMax / total;
      }
    }
    let resultingChance = jmin(1, total);
    if (this.sequenceParts !== undefined) {
      for (const s of this.sequenceParts) {
        result.add(s.averageDuration);
        resultingChance *= s.chance;
        if (!s.averageDuration.known) allKnown = false;
      }
    }
    result.known = allKnown;
    this.averageDuration = result;
    this.chance = resultingChance;
  }

  addPathIfNew(path: ResponsePath): void {
    for (const p of this.paths) if (p.sameAs(path)) return;
    this.paths.push(path);
  }

  tryToCalculateChanceAndTime(): void {
    if (this.paths.length === 0 && this.alternatives !== undefined) {
      this.recalculateFromIntegrated();
      return;
    }
    this.averageDuration = Distribution.knownZero();
    if (this.paths.length === 0) return;
    let weightSum = 0.0;
    this.chance = 0.0;
    for (const p of this.paths) {
      p.recalculateChance();
      weightSum += p.chance;
    }
    let first = true;
    let minMin = 0.0;
    let maxMax = 0.0;
    const absolute = this.settings.useAbsoluteMinMax;
    for (const p of this.paths) {
      if (!p.pathDuration.known) p.calculateTimeAndChance();
      if (this.averageDuration.known) this.averageDuration.known = p.pathDuration.known;
      if (weightSum > 0) {
        this.averageDuration.addWeighted(p.pathDuration, p.chance / weightSum);
      } else {
        this.averageDuration.addWeighted(p.pathDuration, 0);
        if (this.simulation.errorReportRun) this.reportZeroChance(p);
      }
      if (absolute) {
        if (first) {
          minMin = p.pathDuration.min;
          maxMax = p.pathDuration.max;
          first = false;
        } else {
          minMin = jmin(minMin, p.pathDuration.min);
          maxMax = jmax(maxMax, p.pathDuration.max);
        }
      }
      this.chance += p.chance;
    }
    if (absolute) {
      this.averageDuration.min = minMin;
      this.averageDuration.max = maxMax;
    }
  }

  private reportZeroChance(p: ResponsePath): void {
    let message: string;
    if (this.type === ResponseType.RESPONSE) {
      message = `Warning: 0 Chance Paths in Standard ResponseObject conttacting: ${p.correspondenceSubject}`
        + ` asking for message: ${p.inquiryMessage}`;
    } else if (this.type === ResponseType.TRIGGER) {
      message = `Warning: 0 Chance for path to trigger subject: ${p.triggeredSubject}  - with message: `
        + `${p.responseMessage} - Correspondent: ${p.correspondenceSubject} - Inquirey Message: ${p.inquiryMessage}`;
    } else {
      message = `Warning: 0 Chance for path to first-send trigger subject: ${p.triggeredSubject}`
        + `  - with message: ${p.responseMessage}`;
    }
    this.simulation.report(Severity.WARNING, "", "", message);
  }

  refreshChanceFromPaths(): void {
    if (this.paths.length === 0) return; // summing objects and interface definitions have no paths
    let total = 0.0;
    for (const p of this.paths) {
      p.recalculateChance();
      total += p.chance;
    }
    this.chance = total;
  }

  setAllPathsToUnknownDuration(): void {
    for (const p of this.paths) p.pathDuration.known = false;
  }
}

// ====================================================================== the path tree

/**
 * One node of SiSi's path tree: a state as reached along one path through a behavior, with the chance of taking this
 * path from the parent, and the times of the state and of everything after it. The tree is unrolled, so a state on a
 * loop occurs once per visit, up to the recursion depth.
 */
class PathTree {
  responseContextSubject = "";
  responseContextMessage = "";
  inquiryContextSubject = "";
  inquiryContextMessage = "";
  inputReceiveCorrespondence: SubjectRun | undefined;
  inputReceiveTimeoutChance = 0.0;
  inputReceiveUserCancelChance = 0.0;
  originalReceiveChance = 1.0;
  receiveResponseObject: ResponseObject | undefined;
  private receiveUsesFirstSend = false;
  private receiveCorrespondence: SubjectRun | undefined;
  usedTriggerPath = false;
  children = new Map<string, PathTree>();
  terminal = false;
  cutOffByRecursionDepth = false;
  checkOnly = false;
  endState = false;
  internalDuration = new Distribution();
  internalWaitingTime = new Distribution();
  resultingWaitingTime = new Distribution();
  overall = new Distribution();
  overallWaiting = new Distribution();
  overallBilled = new Distribution();
  internalBilled = new Distribution();
  overallCost = new CostDistribution();
  internalCost = 0.0;
  vsmType = 0;
  vsmMain = new Distribution();
  vsmSecondary = new Distribution();
  vsmWaiting = new Distribution();
  categoryKey = "";
  categoryDurations = new Map<string, Distribution>();
  private ownCategoryDuration: Distribution | undefined;
  private macroRun: SubjectRun | undefined;
  private macroCalled = false;
  /** The number of steps from the start of the path to this one, including those of the calling macro states. */
  readonly length: number;

  constructor(
    readonly run: SubjectRun,
    readonly parent: PathTree | undefined,
    // undefined only for terminal nodes
    readonly state: StateSnapshot,
    readonly input: TransitionSnapshot | undefined,
    public chance: number,
  ) {
    this.length = (parent === undefined ? run.simulation.callerPathLength : parent.length) + 1;
  }

  static newRoot(run: SubjectRun, start: StateSnapshot): PathTree {
    return new PathTree(run, undefined, start, undefined, 1.0);
  }

  static terminalOf(run: SubjectRun, parent: PathTree, chance: number): PathTree {
    const t = new PathTree(run, parent, undefined as unknown as StateSnapshot, undefined, chance);
    t.terminal = true;
    t.overall = Distribution.knownZero();
    t.overallWaiting = Distribution.knownZero();
    t.vsmMain = Distribution.knownZero();
    t.vsmSecondary = Distribution.knownZero();
    t.vsmWaiting = Distribution.knownZero();
    return t;
  }

  sim(): Simulation {
    return this.run.simulation;
  }

  isReceivePath(): boolean {
    return this.input !== undefined && this.input.kind === TransitionKind.RECEIVE;
  }

  isSendPath(): boolean {
    return this.input !== undefined && this.input.kind === TransitionKind.SEND;
  }

  // ------------------------------------------------------------------ building

  /** Builds this path and everything after it; false if it leads nowhere. */
  initialize(): boolean {
    this.sim().countPathStep(this.length);
    if (this.occurrences(this.state) > this.run.settings.maxRecursionDepth) {
      // visited too often on this branch without reaching an end: the branch ends here
      this.cutOffByRecursionDepth = true;
      this.endState = false;
      this.internalDuration.known = false;
      this.tryToDetermineDuration();
      return true;
    }
    this.endState = this.state.isEndState || this.state.kind === StateKind.REFERENCE;
    const valid = this.createFollowUpPaths();
    this.internalDuration.known = false;
    this.tryToDetermineDuration();
    return valid;
  }

  private occurrences(s: StateSnapshot): number {
    let n = 0;
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) if (s === p.state) n++;
    return n;
  }

  private createFollowUpPaths(): boolean {
    const run = this.run;
    const state = this.state;
    const outgoing = state.outgoingTransitions;
    let sumOfChildChances = 0.0;
    let timeoutChance = 0.0;
    let durationTimeout: TransitionSnapshot | undefined;
    let sumOfUserCancels = 0.0;
    let numberOfUserCancels = 0;
    let numberOfStandardChoicePaths = 0;
    const receiveState = state.kind === StateKind.RECEIVE;

    for (const t of outgoing) {
      const choiceChance = this.choiceChance(t);
      sumOfChildChances += choiceChance;
      if (t.kind === TransitionKind.TIME && data.isDurationTimeout(t)) {
        if (durationTimeout === undefined) {
          durationTimeout = t;
          timeoutChance = receiveState ? 0.0 : this.timeoutChanceForFunctionState(t);
          sumOfChildChances -= choiceChance;
        } else {
          run.finding(Severity.WARNING, state, describeState(state)
            + " - Note: for usefull simulation only duration based timeOut Transition possible ");
        }
      }
      if (t.kind === TransitionKind.USER_CANCEL) {
        sumOfUserCancels += choiceChance;
        numberOfUserCancels += 1;
      }
      if (t.kind !== TransitionKind.RECEIVE && t.kind !== TransitionKind.TIME
        && !(t.kind === TransitionKind.USER_CANCEL && receiveState)) {
        numberOfStandardChoicePaths += 1;
      }
    }
    if (this.endState && !receiveState) sumOfChildChances += this.endStayChance();

    let equalSplitReported = false;
    const doTransitionLabels = new Set<string>();
    const receivedFrom = new Map<string, Set<string>>();
    for (const t of outgoing) {
      let target = t.target;
      if (target === undefined) {
        run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " has no target state");
        continue;
      }
      // choice segments: their paths run one after the other, then the segment's follow-up state
      const surroundingPath = choicePathOf(state);
      if (surroundingPath !== undefined && target.kind !== StateKind.CHOICE_SEGMENT_PATH
        && surroundingPath !== choicePathOf(target)) {
        run.finding(Severity.ERROR, state, `Error in State: ${state.name} - State is in choice segement path,`
          + ` but target state ${target.name} is not in the same choice segment path. This is not allowed!`);
      }
      if (target.kind === StateKind.CHOICE_SEGMENT) {
        const paths = choicePaths(target);
        const firstPath = paths.length ? paths[0] : undefined;
        target = firstPath === undefined ? undefined : this.initialStateOfPath(firstPath);
        if (target === undefined) {
          run.finding(Severity.WARNING, state, describeState(state) + ". Warning! Found a choice segement"
            + " but could not find any initial states in any choice segement path");
          return false;
        }
      } else if (target.kind === StateKind.CHOICE_SEGMENT_PATH) {
        const next = nextChoicePath(target);
        target = next === undefined ? this.followUpStateOfChoiceSegment(target) : this.initialStateOfPath(next);
        if (target === undefined) {
          if (run.firstVisit(t)) {
            run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " has no valid target");
          }
          continue;
        }
      }
      const choiceChance = this.choiceChance(t);
      let newChance = 0.0;
      if (t.kind === TransitionKind.RECEIVE) {
        if (0 <= sumOfUserCancels && sumOfUserCancels <= 1) newChance = (1 - timeoutChance) - sumOfUserCancels;
      } else if (t.kind === TransitionKind.USER_CANCEL && receiveState) {
        if (0 <= choiceChance && choiceChance <= 1) newChance = choiceChance;
      } else if (t.kind === TransitionKind.TIME) {
        newChance = timeoutChance > 0 ? timeoutChance : 0.0;
      } else if (sumOfChildChances > 0) {
        newChance = (choiceChance / sumOfChildChances) * (1 - timeoutChance);
      } else {
        if (numberOfStandardChoicePaths > 0) newChance = (1.0 / numberOfStandardChoicePaths) * (1 - timeoutChance);
        if (!equalSplitReported) {
          run.finding(Severity.WARNING, state, describeState(state) + ". Warning! The choice chances of"
            + " the outgoing transitions sum up to 0 or less. The chances are split equally.");
          equalSplitReported = true;
        }
      }

      const child = new PathTree(run, this, target, t, newChance);
      child.checkOnly = this.checkOnly;
      let receiver = "";
      let sentMessage = "";
      if (t.kind === TransitionKind.RECEIVE) {
        child.responseContextSubject = nameOf(t.partner);
        child.responseContextMessage = nameOf(t.messageType);
        child.inputReceiveTimeoutChance = timeoutChance;
        if (numberOfUserCancels > 0) {
          if (0 <= sumOfUserCancels && sumOfUserCancels <= 1) {
            child.inputReceiveUserCancelChance = sumOfUserCancels;
          } else {
            run.finding(Severity.WARNING, state, describeState(state) + ". Warning! The User Cancel"
              + " Transition Chances add up to more than 100% and cancel any chances of receive.");
          }
        }
        run.messagesReceivedInSbd.add(child.responseContextMessage);
      }
      if (t.kind === TransitionKind.SEND) {
        receiver = nameOf(t.partner);
        sentMessage = nameOf(t.messageType);
        child.inquiryContextSubject = receiver;
        child.inquiryContextMessage = sentMessage;
        run.messagesSentInSbd.add(sentMessage);
      }

      const valid = child.initialize();
      if (valid) this.children.set(t.iri, child);

      // register response, first-send and trigger paths (not for a branch cut off by the recursion depth)
      if (valid && !child.cutOffByRecursionDepth && !this.checkOnly && t.kind === TransitionKind.SEND) {
        if (this.isInADirectResponseContextFrom(receiver)) {
          this.backtraceAndRegisterResponseTime(undefined, receiver, sentMessage);
        } else {
          this.backtraceAndRegisterFirstSendAndTriggerPath(undefined, receiver, sentMessage);
          // several answers to one request: registered as a further answer to the last message received
          if (this.isInAMultiResponseContextForSubject(receiver)) {
            this.backtraceAndRegisterResponseTime(undefined, receiver, sentMessage);
          }
        }
      }

      if (run.firstVisit(t)) this.checkTransition(t, doTransitionLabels, receivedFrom);
    }

    if (this.endState) {
      let newChance: number;
      if (receiveState) {
        newChance = 1 - sumOfChildChances;
      } else {
        const stay = this.endStayChance();
        newChance = stay === 0 ? 0.0 : stay / sumOfChildChances;
      }
      this.children.set(state.iri, PathTree.terminalOf(run, this, newChance));
    }

    this.checkState(outgoing.length);
    if (this.children.size > 0) run.statesInTree.add(state.iri);
    return this.children.size > 0;
  }

  // ------------------------------------------------------------------ choice segments

  private initialStateOfPath(path: StateSnapshot): StateSnapshot | undefined {
    let initial = path.initialInnerState;
    if (initial === undefined) initial = path.innerStates.length ? path.innerStates[0] : undefined;
    if (initial === undefined) {
      this.run.finding(Severity.WARNING, path, `Could not find an Initial State in choice segement path:`
        + ` ${path.name}. Please make sure that the initial Transition is connected`);
    }
    return initial;
  }

  private followUpStateOfChoiceSegment(pathOrSegment: StateSnapshot): StateSnapshot | undefined {
    let segment = pathOrSegment;
    if (pathOrSegment.kind === StateKind.CHOICE_SEGMENT_PATH) segment = pathOrSegment.containingState ?? pathOrSegment;
    let result: StateSnapshot | undefined;
    let found = false;
    for (const t of segment.outgoingTransitions) {
      if (t.kind !== TransitionKind.DO) continue;
      if (found) {
        this.run.finding(Severity.WARNING, segment, "Warning: Found more than one outgoing Do Transition"
          + ` after Choice Segement: ${segment.name}`);
      }
      result = t.target;
      found = result !== undefined;
      this.run.firstVisit(t);
    }
    if (result === undefined) {
      this.run.finding(Severity.ERROR, segment, `Could not find a follow up state after Choice Segement`
        + ` ${segment.name}. Please make sure that at least one Do transistion leads from the`
        + " choice segment to another state");
    } else {
      this.run.statesInTree.add(segment.iri);
    }
    return result;
  }

  private isInOptionalChoiceSegmentPath(): boolean {
    const path = choicePathOf(this.state);
    if (path === undefined) return false;
    const value = path.value(data.OPTIONAL_TO_START);
    return value !== undefined && value.toLowerCase() === "true";
  }

  private choiceChance(t: TransitionSnapshot): number {
    return data.chance(t, data.CHOICE_CHANCE) ?? data.DEFAULT_CHOICE_CHANCE;
  }

  private endStayChance(): number {
    return data.chance(this.state, data.END_STAY_CHANCE) ?? 1.0;
  }

  private checkTransition(t: TransitionSnapshot, doTransitionLabels: Set<string>,
    receivedFrom: Map<string, Set<string>>): void {
    const run = this.run;
    const state = this.state;
    const k = t.kind;
    let invalid: boolean;
    if (state.kind === StateKind.SEND) invalid = k === TransitionKind.RECEIVE || k === TransitionKind.DO;
    else if (state.kind === StateKind.RECEIVE) invalid = k === TransitionKind.SEND || k === TransitionKind.DO;
    else if (state.kind === StateKind.DO) invalid = k === TransitionKind.RECEIVE || k === TransitionKind.SEND;
    else invalid = false;
    if (invalid) {
      run.finding(Severity.ERROR, t, describeState(state) + " has invalid outgoing Transition: " + describeTransition(t));
    }
    if (k === TransitionKind.DO && state.kind === StateKind.DO) {
      const label = t.label ?? "";
      if (doTransitionLabels.has(label)) {
        run.finding(Severity.WARNING, state, "Do-State: " + describeState(state)
          + ` - multiple outgoing Do-Transitions with the same label found (${label})`);
      }
      doTransitionLabels.add(label);
    }
    if (k === TransitionKind.SEND) {
      if (t.partner === undefined) {
        run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " - Missing receiving subject");
      }
      if (t.messageType === undefined) {
        run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " - Missing send message");
      }
    }
    if (k === TransitionKind.RECEIVE) {
      if (t.partner === undefined) {
        run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " - Missing sending subject");
      }
      if (t.messageType === undefined) {
        run.finding(Severity.ERROR, t, "transition: " + describeTransition(t) + " - Missing received message");
      } else if (t.partner !== undefined) {
        const sender = nameOf(t.partner);
        const message = nameOf(t.messageType);
        const seen = getOrAdd(receivedFrom, sender, () => new Set<string>());
        if (seen.has(message)) {
          run.finding(Severity.ERROR, state, "receivestate: " + describeState(state) + "  - two outgoing"
            + ` transitions with the same receiver/message combination found(${sender}/${message})`);
        }
        seen.add(message);
      }
    }
  }

  private checkState(numberOfOutgoing: number): void {
    const run = this.run;
    const state = this.state;
    if (state.kind === StateKind.SEND) {
      const sends = state.outgoingTransitions.filter((t) => t.kind === TransitionKind.SEND).length;
      if (sends > 1) {
        run.finding(Severity.ERROR, state, describeState(state) + " - send states must have only one outgoing send transition!");
      }
      if (sends === 0) {
        run.finding(Severity.ERROR, state, describeState(state)
          + " - send states must have at least one out-going send transition.");
      }
      const failed = state.outgoingTransitions.filter((t) => t.kind === TransitionKind.SENDING_FAILED).length;
      if (failed > 1) {
        run.finding(Severity.WARNING, state, describeState(state)
          + " - send states should have only one outgoing sending failed transition!");
      }
    }
    if (state.kind === StateKind.RECEIVE && numberOfOutgoing === 0) {
      run.finding(Severity.ERROR, state, describeState(state)
        + " - receive states must have at least one out-going receive transition.");
    }
  }

  // ------------------------------------------------------------------ timeouts

  private timeoutChanceForFunctionState(timeout: TransitionSnapshot): number {
    const d = data.stateDuration(this.state, this.run.settings.sigmasForMinMax);
    const timeoutTime = data.timeout(timeout);
    if (d.max < timeoutTime) {
      if (d.mean > 0) {
        this.run.finding(Severity.WARNING, this.state, "Warning! State: " + describeState(this.state)
          + ".  With current Settings Max time Value < timeOutValue! time-out branch will not be counted");
      }
      return 0.0;
    }
    let sigma = d.standardDeviation;
    if (sigma <= 0) sigma = (d.max - d.mean) / this.run.settings.sigmasForMinMax;
    if (timeoutTime === 0) {
      this.run.finding(Severity.WARNING, timeout, "Found Time Transition with 0 Time in State: " + describeState(this.state));
    }
    if (sigma > 0) return normalUpperTailChance((timeoutTime - d.mean) / sigma);
    return d.mean > timeoutTime ? 1.0 : 0.0;
  }

  chanceOfExceeding(duration: Distribution, time: number): number {
    let result = 0.0;
    let sigma = duration.standardDeviation;
    const sigmas = this.run.settings.sigmasForMinMax;
    if (sigma <= 0 && sigmas > 0) {
      if (duration.max > duration.mean) sigma = (duration.max - duration.mean) / sigmas;
      else if (duration.min < duration.mean) sigma = (duration.mean - duration.min) / sigmas;
    }
    if (sigma > 0) result = normalUpperTailChance((time - duration.mean) / sigma);
    else if (duration.mean > time) result = 1.0;
    if (duration.mean <= duration.max && duration.max <= time) result = 0.0;
    if (duration.min <= duration.mean && duration.min > time) result = 1.0;
    return result;
  }

  private isTimeoutPathOfReceiveState(): boolean {
    return this.parent !== undefined && this.parent.parent !== undefined && this.parent.state !== undefined
      && this.parent.state.kind === StateKind.RECEIVE && this.input !== undefined && data.isDurationTimeout(this.input);
  }

  // ------------------------------------------------------------------ the tree's times and chances

  refreshOriginalReceiveChance(): void {
    if (this.receiveResponseObject === undefined) return;
    this.receiveResponseObject.refreshChanceFromPaths();
    this.originalReceiveChance = this.receiveResponseObject.chance;
    if (this.receiveUsesFirstSend && this.receiveCorrespondence !== undefined) {
      this.originalReceiveChance *= this.receiveCorrespondence.activationChanceSeenFrom(this.run.name, undefined);
    }
  }

  tryToDetermineTreeDuration(): void {
    let sumOfReceiveChances = 0.0;
    let receiveTimeoutChance = 0.0;
    let receiveUserCancelChance = 0.0;
    let hasReceiveChild = false;
    let terminalChild: PathTree | undefined;
    let timeoutChild: PathTree | undefined;
    for (const c of [...this.children.values()]) {
      if (!c.overall.known) c.tryToDetermineTreeDuration();
      if (c.isReceivePath()) {
        c.refreshOriginalReceiveChance();
        sumOfReceiveChances += c.originalReceiveChance;
        receiveTimeoutChance = c.inputReceiveTimeoutChance;
        receiveUserCancelChance = c.inputReceiveUserCancelChance;
        hasReceiveChild = true;
      }
      if (c.terminal) terminalChild = c;
      if (timeoutChild === undefined && c.input !== undefined && data.isDurationTimeout(c.input)) timeoutChild = c;
    }
    const useReceiveTimeout = hasReceiveChild && timeoutChild !== undefined && this.parent !== undefined;
    let receiveTimeoutTime = 0.0;
    if (useReceiveTimeout) {
      receiveTimeoutChance = 0.0;
      receiveTimeoutTime = data.timeout(timeoutChild!.input!);
    }
    let remaining = (1 - receiveTimeoutChance) - receiveUserCancelChance;
    if (remaining < 0) {
      remaining = 0.0;
      if (this.sim().errorReportRun) {
        this.run.finding(Severity.WARNING, this.state, "Warning: timeout and user cancel chances of state "
          + this.state.name + " add up to more than 100%");
      }
    }
    let sumInTime = 0.0;
    for (const c of this.children.values()) {
      if (!c.isReceivePath()) continue;
      if (sumOfReceiveChances > 0) {
        if (terminalChild === undefined || sumOfReceiveChances > 1) {
          c.chance = (c.originalReceiveChance / sumOfReceiveChances) * remaining;
        } else {
          c.chance = c.originalReceiveChance * remaining;
        }
      } else {
        c.chance = 0.0;
        if (this.sim().errorReportRun) {
          const label = this.state.label ?? this.state.name;
          this.run.finding(Severity.WARNING, this.state, "Warning: 0% chance for receiving after state: "
            + `${label}(${this.state.name})`);
        }
      }
      if (useReceiveTimeout) {
        c.chance *= 1 - this.chanceOfExceeding(c.resultingWaitingTime, receiveTimeoutTime);
        sumInTime += c.chance;
      }
    }
    if (terminalChild !== undefined && hasReceiveChild) {
      terminalChild.chance = sumOfReceiveChances < 1 ? (1 - sumOfReceiveChances) * remaining : 0.0;
    }
    if (useReceiveTimeout) {
      if (terminalChild !== undefined) terminalChild.chance = 0.0;
      timeoutChild!.chance = jmax(0, remaining - sumInTime);
    }

    if (this.parent === undefined && !this.run.waitingUntilActivation.known) this.determineWaitingUntilActivation();
    this.tryToDetermineDuration();
  }

  /** For the root: how long the subject waits for the message that starts it (a first send of another subject). */
  private determineWaitingUntilActivation(): void {
    const run = this.run;
    if (this.state.kind !== StateKind.RECEIVE) {
      run.waitingUntilActivation.known = true;
      return;
    }
    run.waitingUntilActivation.known = true;
    if (this.children.size === 0) return;
    const absolute = run.settings.useAbsoluteMinMax;
    run.previousSumOfIncomingFirstSendChances = run.sumOfIncomingFirstSendChances;
    run.sumOfIncomingFirstSendChances = 0.0;
    for (const c of this.children.values()) {
      if (c.inputReceiveCorrespondence === undefined && c.isReceivePath()) {
        c.inputReceiveCorrespondence = this.sim().subject(c.responseContextSubject);
      }
      if (c.inputReceiveCorrespondence !== undefined) run.sumOfIncomingFirstSendChances += this.activationFactor(c);
    }
    if (run.sumOfIncomingFirstSendChances !== run.previousSumOfIncomingFirstSendChances) {
      this.invalidateSubjectsActivatedByMe();
    }
    let newSet = false;
    let first = true;
    let minMin = 0.0;
    let maxMax = 0.0;
    for (const c of this.children.values()) {
      const correspondence = c.inputReceiveCorrespondence;
      if (correspondence === undefined) continue;
      const firstSend = correspondence.firstSendObject(run.name, c.responseContextMessage);
      if (!newSet) {
        run.waitingUntilActivationPrevious = run.waitingUntilActivation;
        run.waitingUntilActivation = Distribution.knownZero();
        newSet = true;
      }
      if (firstSend !== undefined) {
        const factor = this.activationFactor(c);
        c.chance = run.sumOfIncomingFirstSendChances === 0 ? 1.0 : factor / run.sumOfIncomingFirstSendChances;
        const d = firstSend.averageDuration.copy();
        const transmission = this.sim().transmissionTime(c.responseContextMessage);
        if (transmission !== undefined) d.add(transmission);
        run.waitingUntilActivation.addAlternative(d, c.chance);
        if (absolute) {
          if (first) {
            minMin = d.min;
            maxMax = d.max;
            first = false;
          } else {
            minMin = jmin(minMin, d.min);
            maxMax = jmax(maxMax, d.max);
          }
        }
      } else {
        run.waitingUntilActivation.known = false;
        if (this.sim().errorReportRun) {
          if (c.responseContextMessage === "") {
            run.finding(Severity.ERROR, this.state, `initial receive state: ${this.state.name}`
              + " - Missing receive Message Name.");
          } else {
            run.finding(Severity.WARNING, this.state, `initial receive state: ${this.state.name}`
              + ` - could not get a first send time from: ${c.responseContextSubject} asking`
              + ` for message: ${c.responseContextMessage} (May not be send?)`);
          }
        }
      }
    }
    if (absolute) {
      run.waitingUntilActivation.min = minMin;
      run.waitingUntilActivation.max = maxMax;
    }
    const changed = run.waitingUntilActivationPrevious === undefined
      || run.waitingUntilActivation.mean !== run.waitingUntilActivationPrevious.mean;
    if (changed) this.invalidateSubjectsActivatedByMe();
    run.waitingUntilActivation.known = this.activationKnownForAllReceivePaths();
  }

  private activationKnownForAllReceivePaths(): boolean {
    let found = false;
    for (const c of this.children.values()) {
      if (!c.isReceivePath()) continue;
      found = true;
      const correspondence = c.inputReceiveCorrespondence;
      if (correspondence === undefined) return false;
      const firstSend = correspondence.firstSendObject(this.run.name, c.responseContextMessage);
      if (firstSend === undefined) return false;
      if (!(correspondence.waitingUntilActivation.known && firstSend.averageDuration.known)) return false;
    }
    return found;
  }

  private activationFactor(c: PathTree): number {
    const correspondence = c.inputReceiveCorrespondence!;
    const firstSend = correspondence.firstSendObject(this.run.name, c.responseContextMessage);
    if (firstSend === undefined) return 0.0;
    if (correspondence.isActivatedBy(this.run.name, undefined)) {
      if (this.sim().errorReportRun) {
        this.run.finding(Severity.NOTE, this.state, `Note: this subject and ${correspondence.name} are`
          + " (possibly indirectly) initializing each other. This may be okay, but could also be"
          + " an untraceable error and it makes tracing activation chances difficult.");
      }
      return correspondence.sumOfIncomingFirstSendChancesWithoutInfluenceFrom(this.run.name, undefined);
    }
    return firstSend.chance * correspondence.sumOfIncomingFirstSendChances;
  }

  private invalidateSubjectsActivatedByMe(): void {
    for (const subjectName of [...this.run.firstSendPaths.keys()]) {
      const other = this.sim().subject(subjectName);
      if (other !== undefined && other.isActivatedBy(this.run.name, undefined)) {
        other.waitingUntilActivation.known = false;
        if (other.root !== undefined) other.root.overall.known = false;
      }
    }
  }

  // ------------------------------------------------------------------ the state's times

  tryToDetermineDuration(): void {
    if (this.overall.known) return;
    const run = this.run;
    const state = this.state;
    if (!this.internalDuration.known) {
      this.internalDuration = data.stateDuration(state, run.settings.sigmasForMinMax);
      this.internalDuration.known = true;
      this.internalCost = data.costPerExecution(state);
      this.vsmType = data.vsmTimeCategory(state);
      this.categoryKey = this.sim().categoryKeyOf(state);
      if (state.macroBehavior !== undefined) {
        this.macroCalled = true;
        this.macroRun = run.macro(state.macroBehavior, state, this.length);
        if (this.macroRun !== undefined) {
          if (this.macroRun.root !== undefined) {
            this.internalDuration.add(this.macroRun.root.overall);
            this.internalDuration.known = this.macroRun.root.overall.known;
          } else {
            this.internalDuration.known = false;
          }
        }
      } else if (state.kind === StateKind.MACRO && !this.macroCalled) {
        run.finding(Severity.NOTE, state, "Note: No corresponding Macro Behavior could be found in this model"
          + " for call in state: " + describeState(state) + " - this is normal for simple model check.");
        this.macroCalled = true;
      }
      // an optional choice segment path may be skipped: mean and max stay, the minimum is 0
      if (this.isInOptionalChoiceSegmentPath()) this.internalDuration.min = 0.0;
    }

    if (this.isReceivePath()) {
      if (!this.resultingWaitingTime.known) this.determineWaitingForMessage();
    } else {
      if (this.isTimeoutPathOfReceiveState()) this.resultingWaitingTime = Distribution.exactly(data.timeout(this.input!));
      this.resultingWaitingTime.known = true;
    }
    this.getDurationIncludingSubtrees();
  }

  /** The waiting time after a receive transition: from the sender's response, trigger or first-send paths. */
  private determineWaitingForMessage(): void {
    const run = this.run;
    const subjectName = this.responseContextSubject;
    const receivedMessage = this.responseContextMessage;
    const correspondence = this.sim().subject(subjectName);
    let lastMessageSent = this.determineLastMessageSentTo(subjectName);
    if (correspondence === undefined) {
      if (this.parent!.parent !== undefined) {
        this.resultingWaitingTime.known = false;
        if (this.sim().errorReportRun) {
          run.finding(Severity.WARNING, this.input, `receive transition: ${this.input!.name}`
            + ` - could not find a corresponiding Subject: ${subjectName}`);
        }
      }
      return;
    }
    let response = correspondence.responseObject(run.name, lastMessageSent, receivedMessage);
    let i = 1;
    while (response === undefined && i <= MAXIMUM_RESPONSE_CONTEXT_SKIPS) {
      lastMessageSent = this.determinePreviousToLastMessageSentTo(subjectName, i, 0);
      response = correspondence.responseObject(run.name, lastMessageSent, receivedMessage);
      i += 1;
    }
    this.usedTriggerPath = false;
    if (response === undefined && this.shouldUseTriggerSearch()) {
      response = correspondence.findTriggerSendObject(run.name, run.name, receivedMessage, undefined);
      if (response !== undefined) {
        this.usedTriggerPath = true;
        run.usingTrigger = true;
        if (response.averageDuration.known && response.averageDuration.mean < response.averageDuration.min) {
          response.averageDuration.known = false;
        }
      }
    }
    let usedFirstSend = false;
    if (response === undefined) {
      response = correspondence.firstSendObject(run.name, receivedMessage);
      usedFirstSend = response !== undefined;
    }
    if (response !== undefined) {
      this.originalReceiveChance = response.chance;
      this.receiveResponseObject = response;
      this.receiveUsesFirstSend = usedFirstSend;
      this.receiveCorrespondence = correspondence;
      if (usedFirstSend) this.originalReceiveChance *= correspondence.activationChanceSeenFrom(run.name, undefined);
      const inquiry = this.sim().transmissionTime(lastMessageSent);
      const incoming = this.sim().transmissionTime(receivedMessage);
      const fromSendToReply = new Distribution();
      fromSendToReply.add(inquiry ?? new Distribution());
      fromSendToReply.add(response.averageDuration);
      fromSendToReply.add(incoming ?? new Distribution());
      const ownTime = this.parent!.determineTimeToGetHere(correspondence, lastMessageSent, this.usedTriggerPath, 0);
      this.resultingWaitingTime = fromSendToReply.minus(ownTime);
      this.resultingWaitingTime.known = response.averageDuration.known && ownTime.known;
    } else {
      this.resultingWaitingTime.known = false;
      if (this.sim().errorReportRun) {
        if (receivedMessage === "") {
          run.finding(Severity.ERROR, this.input, `receive transition: ${this.input!.name} - Missing Message Name.`);
        } else if (this.parent!.state !== run.startState && !isGuardReceiveState(this.parent!.state)) {
          if (lastMessageSent === "") lastMessageSent = this.determineLastMessageSentTo(subjectName);
          run.finding(Severity.WARNING, this.input, `receive transition: ${this.input!.name}`
            + ` - could not get a response from: ${subjectName} asking for message:`
            + ` ${receivedMessage} - in response to message: ${lastMessageSent}`);
        }
      }
    }
  }

  private shouldUseTriggerSearch(): boolean {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.state.kind === StateKind.SEND) return true;
    }
    return false;
  }

  determineTimeToGetHere(correspondence: SubjectRun, lastMessageSent: string, considerTrigger: boolean,
    depth: number): Distribution {
    const result = new Distribution();
    result.add(this.internalDuration);
    result.known = this.internalDuration.known;
    if (considerTrigger) {
      // with a trigger path only the time since the previous send counts (as in SiSi, not added up)
      if (this.parent !== undefined && !this.isSendPath()) {
        this.parent.determineTimeToGetHere(correspondence, lastMessageSent, true, depth + 1);
      }
    } else if (!(this.inquiryContextSubject === correspondence.name && this.inquiryContextMessage === lastMessageSent)) {
      if (this.isReceivePath() && this.responseContextSubject === correspondence.name) {
        result.add(this.resultingWaitingTime);
        if (result.known) result.known = this.resultingWaitingTime.known;
      }
      if (this.parent !== undefined) {
        const before = this.parent.determineTimeToGetHere(correspondence, lastMessageSent, false, depth + 1);
        result.add(before);
        if (result.known) result.known = before.known;
      } else if (depth > 0 && lastMessageSent === "") {
        result.add(this.run.waitingUntilActivation);
        if (result.known) result.known = this.run.waitingUntilActivation.known;
      }
    }
    return result;
  }

  determineLastMessageSentTo(subjectName: string): string {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.inquiryContextSubject === subjectName) return p.inquiryContextMessage;
    }
    return "";
  }

  private determinePreviousToLastMessageSentTo(subjectName: string, toSkip: number, skipped: number): string {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.inquiryContextSubject === subjectName) {
        if (skipped < toSkip) {
          skipped += 1;
          continue;
        }
        return p.inquiryContextMessage;
      }
      if (skipped > 0 && p.isReceivePath() && p.responseContextSubject === subjectName) return "";
    }
    return "";
  }

  // ------------------------------------------------------------------ contexts

  isInADirectResponseContextFrom(subjectName: string): boolean {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.responseContextSubject === subjectName) return true;
      if (p.parent === undefined || p.inquiryContextSubject === subjectName) return false;
    }
    return false;
  }

  isInAMultiResponseContextForSubject(subjectName: string): boolean {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.responseContextSubject === subjectName) return true;
    }
    return false;
  }

  currentlyInInquiryContextFrom(subjectName: string): boolean {
    for (let p: PathTree | undefined = this; p !== undefined; p = p.parent) {
      if (p.parent === undefined) return false;
      if (p.inquiryContextSubject === subjectName) return true;
      if (p.responseContextSubject === subjectName) return false;
    }
    return false;
  }

  // ------------------------------------------------------------------ registering paths

  backtraceAndRegisterResponseTime(path: ResponsePath | undefined, receivingSubject: string,
    responseMessage: string): void {
    // iterative walk up the tree (the Python and Java ports recurse to the parent)
    let node: PathTree | undefined = this;
    let mine: ResponsePath | undefined = path;
    while (node !== undefined) {
      if (mine === undefined) {
        mine = new ResponsePath();
        mine.pathDuration = node.internalDuration.copy();
        mine.pathDuration.known = node.internalDuration.known;
      } else {
        mine.pathDuration.add(node.internalDuration);
        if (node.isSendPath() && receivingSubject === node.responseContextSubject
          && responseMessage === node.inquiryContextMessage) {
          return;
        }
      }
      mine.nodes.push(node);
      mine.chance = node.chance * mine.chance;
      if (!node.resultingWaitingTime.known) mine.pathDuration.known = false;
      if (receivingSubject === node.responseContextSubject) {
        mine.inquiryMessage = node.responseContextMessage;
        mine.correspondenceSubject = node.responseContextSubject;
        mine.responseMessage = responseMessage;
        node.run.addResponsePath(mine);
        return;
      }
      node = node.parent;
    }
  }

  backtraceAndRegisterFirstSendAndTriggerPath(path: ResponsePath | undefined, receivingSubject: string,
    message: string): void {
    // iterative walk up the tree (the Python and Java ports recurse to the parent)
    let node: PathTree = this;
    let mine: ResponsePath | undefined = path;
    for (;;) {
      if (!node.internalDuration.known) {
        node.internalDuration = data.stateDuration(node.state, node.run.settings.sigmasForMinMax);
        node.internalDuration.known = true;
      }
      if (mine === undefined) {
        mine = new ResponsePath();
        mine.pathDuration = node.internalDuration.copy();
        mine.pathDuration.known = node.internalDuration.known;
      } else {
        if (node.isSendPath() && node.inquiryContextSubject === receivingSubject) return;
        mine.pathDuration.add(node.internalDuration);
      }
      mine.nodes.push(node);
      mine.chance = node.chance * mine.chance;
      if (!node.resultingWaitingTime.known) mine.pathDuration.known = false;
      if (node.parent === undefined) {
        mine.triggeredSubject = receivingSubject;
        mine.responseMessage = message;
        node.run.addFirstSendPath(mine);
        return;
      }
      if (node.parent.parent !== undefined && node.isReceivePath()
        && receivingSubject !== node.responseContextSubject
        && !node.currentlyInInquiryContextFrom(node.responseContextSubject)
        && !mine.containsReceiveFrom(node.responseContextSubject)
        && !mine.containsSendTo(node.responseContextSubject)) {
        const trigger = mine.copy();
        trigger.correspondenceSubject = node.responseContextSubject;
        trigger.inquiryMessage = node.responseContextMessage;
        trigger.triggeredSubject = receivingSubject;
        trigger.responseMessage = message;
        node.run.addTriggerPath(trigger);
      }
      node = node.parent;
    }
  }

  /** In the first round, paths that used a trigger time are recalculated. */
  setPathsWithTriggerUsedToUnknown(): boolean {
    let result = false;
    for (const c of this.children.values()) {
      if (!c.terminal && c.setPathsWithTriggerUsedToUnknown()) {
        result = true;
        this.overall.known = false;
      }
    }
    if (this.usedTriggerPath) {
      result = true;
      this.overall.known = false;
      this.resultingWaitingTime.known = false;
      this.internalDuration.known = false;
    }
    return result;
  }

  // ------------------------------------------------------------------ times including the subtrees

  getDurationIncludingSubtrees(): Distribution {
    if (this.overall.known) return this.overall;
    const absolute = this.run.settings.useAbsoluteMinMax;
    const countsWaiting = this.parent !== undefined && this.parent.parent !== undefined;
    const internal = this.internalDuration;

    this.overall = Distribution.knownZero();
    this.overallWaiting = Distribution.knownZero();
    this.overallBilled = Distribution.knownZero();
    this.internalBilled = Distribution.knownZero();
    this.vsmMain = Distribution.knownZero();
    this.vsmSecondary = Distribution.knownZero();
    this.vsmWaiting = Distribution.knownZero();
    this.overall.add(internal);
    if (this.vsmType === data.VSM_MAIN) this.vsmMain.add(internal);
    else if (this.vsmType === data.VSM_SECONDARY) this.vsmSecondary.add(internal);
    else if (this.vsmType === data.VSM_WAITING) this.vsmWaiting.add(internal);
    if (this.parent !== undefined) {
      if (countsWaiting) {
        this.overall.add(this.resultingWaitingTime);
        this.overallWaiting.add(this.resultingWaitingTime);
      }
      this.overall.known = this.overall.known && this.resultingWaitingTime.known;
    }

    // element categories: the time in this state (with its waiting time, as in the overall duration)
    this.categoryDurations = new Map();
    this.ownCategoryDuration = undefined;
    if (this.categoryKey !== "") {
      this.ownCategoryDuration = Distribution.knownZero();
      this.ownCategoryDuration.add(internal);
      if (countsWaiting) this.ownCategoryDuration.add(this.resultingWaitingTime);
      this.categoryDurations.set(this.categoryKey, this.ownCategoryDuration.copy());
    }

    const macroRoot = this.macroRun?.root;
    const kind = this.state.kind;
    if (kind === StateKind.DO || kind === StateKind.SEND || kind === StateKind.MACRO) {
      if (macroRoot === undefined) {
        this.overallBilled.add(internal);
        this.internalBilled.add(internal);
      } else {
        const own = internal.copy();
        own.subtract(macroRoot.overall);
        this.internalBilled.add(macroRoot.overallBilled);
        this.internalBilled.add(own);
        this.overallBilled.add(this.internalBilled);
      }
    } else if (kind === StateKind.RECEIVE) {
      this.determineInternalWaitingTime(absolute);
      const weight = jmax(0, jmin(1, data.chance(this.state, data.BILLED_WAITING_TIME) ?? 0.0));
      if (this.parent !== undefined) {
        this.overallBilled.addWeighted(this.internalWaitingTime, weight);
        this.internalBilled.addWeighted(this.internalWaitingTime, weight);
        this.vsmWaiting.addWeighted(this.internalWaitingTime, weight);
      }
      this.overallBilled.addWeighted(internal, weight);
      this.internalBilled.addWeighted(internal, weight);
    }

    this.overallCost = CostDistribution.of(this.internalCost);
    if (macroRoot !== undefined) this.overallCost.add(macroRoot.overallCost);
    const internalMinCost = this.overallCost.min;
    const internalMaxCost = this.overallCost.max;

    let minMin = 0.0, maxMax = 0.0, minMinWait = 0.0, maxMaxWait = 0.0, minMinBilled = 0.0, maxMaxBilled = 0.0;
    let minMinCost = 0.0, maxMaxCost = 0.0;
    let minMinMain = 0.0, maxMaxMain = 0.0, minMinSecondary = 0.0, maxMaxSecondary = 0.0;
    let minMinVsmWait = 0.0, maxMaxVsmWait = 0.0;
    if (this.children.size > 0) {
      let first = true;
      this.overall.beginAlternatives();
      this.overallWaiting.beginAlternatives();
      this.overallBilled.beginAlternatives();
      this.vsmMain.beginAlternatives();
      this.vsmSecondary.beginAlternatives();
      this.vsmWaiting.beginAlternatives();
      this.overallCost.beginAlternatives();
      for (const category of this.categoryDurations.values()) category.beginAlternatives();
      for (const c of this.children.values()) {
        const d = c.getDurationIncludingSubtrees();
        this.overall.addAlternative(d, c.chance);
        this.overallWaiting.addAlternative(c.overallWaiting, c.chance);
        this.overallBilled.addAlternative(c.overallBilled, c.chance);
        this.vsmMain.addAlternative(c.vsmMain, c.chance);
        this.vsmSecondary.addAlternative(c.vsmSecondary, c.chance);
        this.vsmWaiting.addAlternative(c.vsmWaiting, c.chance);
        this.overallCost.addAlternative(c.overallCost, c.chance);
        this.addCategoryAlternativesOf(c);
        if (absolute) {
          if (first) {
            minMin = d.min; maxMax = d.max;
            minMinWait = c.overallWaiting.min; maxMaxWait = c.overallWaiting.max;
            minMinBilled = c.overallBilled.min; maxMaxBilled = c.overallBilled.max;
            minMinMain = c.vsmMain.min; maxMaxMain = c.vsmMain.max;
            minMinSecondary = c.vsmSecondary.min; maxMaxSecondary = c.vsmSecondary.max;
            minMinVsmWait = c.vsmWaiting.min; maxMaxVsmWait = c.vsmWaiting.max;
            minMinCost = c.overallCost.min; maxMaxCost = c.overallCost.max;
            first = false;
          } else {
            minMin = jmin(minMin, d.min); maxMax = jmax(maxMax, d.max);
            minMinWait = jmin(minMinWait, c.overallWaiting.min);
            maxMaxWait = jmax(maxMaxWait, c.overallWaiting.max);
            minMinBilled = jmin(minMinBilled, c.overallBilled.min);
            maxMaxBilled = jmax(maxMaxBilled, c.overallBilled.max);
            minMinMain = jmin(minMinMain, c.vsmMain.min);
            maxMaxMain = jmax(maxMaxMain, c.vsmMain.max);
            minMinSecondary = jmin(minMinSecondary, c.vsmSecondary.min);
            maxMaxSecondary = jmax(maxMaxSecondary, c.vsmSecondary.max);
            minMinVsmWait = jmin(minMinVsmWait, c.vsmWaiting.min);
            maxMaxVsmWait = jmax(maxMaxVsmWait, c.vsmWaiting.max);
            minMinCost = jmin(minMinCost, c.overallCost.min);
            maxMaxCost = jmax(maxMaxCost, c.overallCost.max);
          }
        }
      }
    }
    if (absolute) {
      const waiting = this.resultingWaitingTime;
      if (countsWaiting) {
        this.overall.min = minMin + internal.min + waiting.min;
        this.overall.max = maxMax + internal.max + waiting.max;
        this.overallWaiting.min = minMinWait + waiting.min;
        this.overallWaiting.max = maxMaxWait + waiting.max;
      } else {
        this.overall.min = minMin + internal.min;
        this.overall.max = maxMax + internal.max;
        this.overallWaiting.min = minMinWait;
        this.overallWaiting.max = maxMaxWait;
      }
      this.overallBilled.min = minMinBilled + this.internalBilled.min;
      this.overallBilled.max = maxMaxBilled + this.internalBilled.max;
      // as in SiSi: only the VSM time of the state's own category gets absolute min/max
      if (this.vsmType === data.VSM_MAIN) {
        this.vsmMain.min = minMinMain + internal.min;
        this.vsmMain.max = maxMaxMain + internal.max;
      } else if (this.vsmType === data.VSM_SECONDARY) {
        this.vsmSecondary.min = minMinSecondary + internal.min;
        this.vsmSecondary.max = maxMaxSecondary + internal.max;
      } else if (this.vsmType === data.VSM_WAITING) {
        this.vsmWaiting.min = minMinVsmWait + internal.min + waiting.min;
        this.vsmWaiting.max = maxMaxVsmWait + internal.max + waiting.max;
      }
      this.overallCost.min = minMinCost + internalMinCost;
      this.overallCost.max = maxMaxCost + internalMaxCost;
      if (this.children.size > 0) this.setAbsoluteCategoryMinMax();
    }
    return this.overall;
  }

  private addCategoryAlternativesOf(child: PathTree): void {
    for (const [key, value] of child.categoryDurations) {
      let mine = this.categoryDurations.get(key);
      if (mine === undefined) {
        mine = Distribution.knownZero();
        mine.beginAlternatives();
        this.categoryDurations.set(key, mine);
      }
      mine.addAlternative(value, child.chance);
    }
  }

  private setAbsoluteCategoryMinMax(): void {
    for (const [key, value] of this.categoryDurations) {
      let first = true;
      let minMin = 0.0;
      let maxMax = 0.0;
      for (const c of this.children.values()) {
        const d = c.categoryDurations.get(key);
        const childMin = d === undefined ? 0.0 : d.min;
        const childMax = d === undefined ? 0.0 : d.max;
        if (first) {
          minMin = childMin;
          maxMax = childMax;
          first = false;
        } else {
          minMin = jmin(minMin, childMin);
          maxMax = jmax(maxMax, childMax);
        }
      }
      if (key === this.categoryKey && this.ownCategoryDuration !== undefined) {
        value.min = minMin + this.ownCategoryDuration.min;
        value.max = maxMax + this.ownCategoryDuration.max;
      } else {
        value.min = minMin;
        value.max = maxMax;
      }
    }
  }

  private determineInternalWaitingTime(absolute: boolean): void {
    this.internalWaitingTime = new Distribution();
    if (this.parent === undefined || this.children.size === 0) return;
    let first = true;
    let minMin = 0.0;
    let maxMax = 0.0;
    for (const c of this.children.values()) {
      this.internalWaitingTime.addAlternative(c.resultingWaitingTime, c.chance);
      if (absolute) {
        if (first) {
          minMin = c.resultingWaitingTime.min;
          maxMax = c.resultingWaitingTime.max;
          first = false;
        } else {
          minMin = jmin(minMin, c.resultingWaitingTime.min);
          maxMax = jmax(maxMax, c.resultingWaitingTime.max);
        }
      }
    }
    if (absolute) {
      this.internalWaitingTime.min = minMin;
      this.internalWaitingTime.max = maxMax;
    }
  }

  // ------------------------------------------------------------------ end state chances

  sumUpChancesForPathsToEndState(chanceSoFar: number, result: Map<StateSnapshot, number>): void {
    if (this.terminal) {
      const key = this.parent!.state;
      const previous = result.get(key);
      result.set(key, previous !== undefined ? previous + chanceSoFar * this.chance : chanceSoFar * this.chance);
      return;
    }
    for (const c of this.children.values()) c.sumUpChancesForPathsToEndState(chanceSoFar * this.chance, result);
  }

  maxDepth(): number {
    if (this.terminal) return 0;
    let deepest = 0;
    for (const c of this.children.values()) deepest = Math.max(deepest, c.maxDepth());
    return 1 + deepest;
  }

  size(): number {
    let n = 1;
    for (const c of this.children.values()) n += c.size();
    return n;
  }
}

/** Upper tail P(Z > x) of the standard normal distribution (Abramowitz/Stegun 26.2.17), as in SiSi. */
export function normalUpperTailChance(x: number): number {
  const absX = Math.abs(x);
  let result = 0.0;
  if (absX < 37) {
    const t = 1 / (1 + 0.2316419 * absX);
    let polynomial = 1.330274429;
    polynomial = -1.821255978 + t * polynomial;
    polynomial = 1.781477937 + t * polynomial;
    polynomial = -0.356563782 + t * polynomial;
    polynomial = 0.31938153 + t * polynomial;
    polynomial = t * polynomial;
    const density = Math.exp(-absX * absX / 2) / Math.sqrt(2 * 3.14159265358979);
    result = density * polynomial;
  }
  return x < 0 ? 1 - result : result;
}

/** The choice segment path a state is directly inside, if any. */
function choicePathOf(s: StateSnapshot): StateSnapshot | undefined {
  const c = s.containingState;
  return c !== undefined && c.kind === StateKind.CHOICE_SEGMENT_PATH ? c : undefined;
}

/** The paths of a choice segment, in IRI order (an export does not keep Visio's list order). */
function choicePaths(segment: StateSnapshot): StateSnapshot[] {
  return segment.innerStates.filter((p) => p.kind === StateKind.CHOICE_SEGMENT_PATH);
}

function nextChoicePath(path: StateSnapshot): StateSnapshot | undefined {
  const segment = path.containingState;
  if (segment === undefined) return undefined;
  const paths = choicePaths(segment);
  const i = paths.indexOf(path);
  return i >= 0 && i < paths.length - 1 ? paths[i + 1] : undefined;
}

/** Guard receive states are not classical waiting states. */
function isGuardReceiveState(s: StateSnapshot): boolean {
  for (const t of s.typeIris) if (t.endsWith("GuardReceiveState")) return true;
  return false;
}

// ====================================================================== subjects

type ByMessage = Map<string, ResponseObject>;

/**
 * SiSi's view of one subject (or macro behavior): its path tree, the response, first-send and trigger paths it offers
 * to the others, its waiting time until it is activated, and its results. Subjects and messages are matched by label,
 * as in SiSi.
 */
class SubjectRun {
  readonly settings: SiSiSettings;
  root: PathTree | undefined;
  rootValid = false;
  /** The paths exceeded the limits (see SiSiSettings.maxPathSteps): not simulated, and reported as such. */
  private tooManyPaths = false;
  startState: StateSnapshot | undefined;
  readonly extendingSubjects: SubjectRun[] = [];
  private readonly entryStateExtensions: StateSnapshot[] = [];
  private readonly additionalEntryPaths: PathTree[] = [];
  readonly responseObjects = new Map<string, Map<string, ByMessage>>();
  readonly firstSendPaths = new Map<string, ByMessage>();
  readonly triggerPaths = new Map<string, Map<string, Map<string, ByMessage>>>();
  waitingUntilActivation = new Distribution();
  waitingUntilActivationPrevious: Distribution | undefined;
  sumOfIncomingFirstSendChances = 1.0;
  previousSumOfIncomingFirstSendChances = 0.0;
  usingTrigger = false;
  private readonly activatedByCache = new Map<string, boolean>();
  runtimeClear = false;
  private responsesClear = false;
  private firstSendsClear = false;
  private triggersClear = false;
  readonly messagesSentInSbd = new Set<string>();
  readonly messagesReceivedInSbd = new Set<string>();
  readonly statesInTree = new Set<string>();
  private readonly visitedTransitions = new Set<string>();
  readonly endStateChances = new Map<StateSnapshot, number>();
  activeDuration = new Distribution();
  inactiveDuration = new Distribution();
  billedDuration = new Distribution();
  costPerExecution = new CostDistribution();

  constructor(
    readonly name: string,
    readonly iri: string,
    readonly subject: SubjectSnapshot | undefined,
    readonly behavior: SubjectBehaviorSnapshot | undefined,
    readonly isInterface: boolean,
    readonly simulation: Simulation,
  ) {
    this.settings = simulation.settings;
  }

  // ------------------------------------------------------------------ setting up

  initializeSubject(): void {
    if (this.behavior === undefined) {
      this.finding(Severity.WARNING, undefined, `Warning! No SBD page found for subject: ${this.name}`);
      return;
    }
    this.startState = this.findStartState();
    if (this.startState === undefined) {
      this.finding(Severity.WARNING, undefined, `Warning! No Start State found in SBD of: ${this.name}`);
      return;
    }
    try {
      this.buildPaths(this.startState);
    } catch (e) {
      if (!(e instanceof TooManyPathsError)) throw e;
      this.tooManyPaths = true;
      this.root = undefined;
      this.rootValid = false;
      this.additionalEntryPaths.length = 0;
      this.responseObjects.clear();
      this.firstSendPaths.clear();
      this.triggerPaths.clear();
      this.finding(Severity.ERROR, undefined, `The behavior of ${this.name} is not simulated: ${e.message}. Fewer`
        + " choices in a row, or a smaller recursion depth, reduce the paths.");
      return;
    }
    this.compareMessagesSentInSidAndSbd();
    this.tryToCalculateAllResponsePaths();
    this.tryToCalculateAllFirstSendPaths();
    this.tryToCalculateAllTriggerPaths(undefined);
  }

  private buildPaths(startState: StateSnapshot): void {
    this.root = PathTree.newRoot(this, startState);
    this.rootValid = this.root.initialize();
    if (!this.rootValid) {
      this.finding(Severity.ERROR, undefined, `Could not find a route to an end state in SBD of: ${this.name}`);
      this.responsesClear = false;
      this.firstSendsClear = false;
      this.triggersClear = false;
      this.runtimeClear = false;
    }
    this.createAdditionalEntryPaths();
  }

  private findStartState(): StateSnapshot | undefined {
    const behavior = this.behavior!;
    const initial = behavior.initialState;
    if (initial !== undefined) return initial;
    if (this.subject !== undefined && this.subject.kind === SubjectKind.EXTENSION) {
      for (const s of behavior.states) {
        if (s.kind === StateKind.REFERENCE && s.outgoingTransitions.length > 0) this.entryStateExtensions.push(s);
      }
      if (this.entryStateExtensions.length > 0) return this.entryStateExtensions[0];
    }
    for (const s of behavior.states) {
      if (s.kind === StateKind.REFERENCE && s.incomingTransitions.length > 0) return s;
    }
    return undefined;
  }

  private createAdditionalEntryPaths(): void {
    for (const entry of this.entryStateExtensions) {
      if (entry !== this.startState) {
        const path = PathTree.newRoot(this, entry);
        path.checkOnly = true;
        path.initialize();
        this.additionalEntryPaths.push(path);
      }
      this.statesInTree.add(entry.iri);
    }
  }

  /** Interface subjects: no behavior; their answers come from the SimpleSim response definitions, if any. */
  initializeInterface(): void {
    this.runtimeClear = true;
    this.responsesClear = true;
    this.firstSendsClear = true;
    this.triggersClear = true;
    if (this.subject === undefined) return;
    const xmlText = this.subject.value(data.INTERFACE_RESPONSES);
    if (xmlText === undefined || xmlText.trim() === "") return;
    let root;
    try {
      if (xmlText.toUpperCase().includes("<!DOCTYPE")) throw new Error("DOCTYPE is disallowed");
      root = parseXml(xmlText);
    } catch (e) {
      this.finding(Severity.WARNING, undefined, `Warning! Interface subject: ${this.name} - its response`
        + ` definition cannot be read: ${(e as Error).message}`);
      return;
    }
    if (localName(root) !== "responseObjects") return;
    for (const entry of elementsOf(root)) {
      const values = elementsOf(entry).map((field) => trim(textOf(field)));
      const complete = values.length >= 8;
      const mean = complete ? numberOf(values[3]) : undefined;
      const deviation = complete ? numberOf(values[4]) : undefined;
      const chance = complete ? numberOf(values[7]) : undefined;
      if (mean === undefined || deviation === undefined || chance === undefined) {
        this.finding(Severity.WARNING, undefined, `Warning! Interface subject: ${this.name} - skipped incomplete`
          + ` or non-numeric response definition: ${values.join(", ")}`);
        continue;
      }
      const d = new Distribution();
      d.mean = jmax(0, mean);
      d.standardDeviation = deviation;
      const min = numberOf(values[5]);
      const max = numberOf(values[6]);
      d.min = min === undefined ? d.mean : jmin(min, d.mean);
      d.max = max === undefined ? d.mean : jmax(max, d.mean);
      d.known = true;
      const byMessage = getOrAdd(getOrAdd(this.responseObjects, values[0], () => new Map<string, ByMessage>()),
        values[1], () => new Map<string, ResponseObject>());
      if (byMessage.has(values[2])) {
        this.finding(Severity.WARNING, undefined, `Warning! Found Double Defintion for Response to: ${values[0]}`
          + `'s message: ${values[1]} with message: ${values[2]}`);
        continue;
      }
      const r = new ResponseObject(ResponseType.RESPONSE, this.simulation);
      r.chance = chance;
      r.averageDuration = d;
      r.correspondenceSubject = values[0];
      r.inquiryMessage = values[1];
      r.responseMessage = values[2];
      byMessage.set(values[2], r);
    }
  }

  private compareMessagesSentInSidAndSbd(): void {
    if (this.subject === undefined) return;
    const sentInSid = new Set(this.subject.outgoingMessageExchanges.filter((x) => x.messageType !== undefined)
      .map((x) => nameOf(x.messageType)));
    const receivedInSid = new Set(this.subject.incomingMessageExchanges.filter((x) => x.messageType !== undefined)
      .map((x) => nameOf(x.messageType)));
    const sentInSbd = new Set(this.messagesSentInSbd);
    const receivedInSbd = new Set(this.messagesReceivedInSbd);
    this.collectMessages(this.behavior, sentInSbd, receivedInSbd, new Set());
    for (const m of sentInSid) {
      if (!sentInSbd.has(m)) {
        this.finding(Severity.WARNING, undefined, `The message > ${m} < is defined to be send in the SID but never`
          + " send in SBD");
      }
    }
    for (const m of receivedInSid) {
      if (!receivedInSbd.has(m)) {
        this.finding(Severity.WARNING, undefined, `The message > ${m} < is defined to be received in the SID but`
          + " never received in SBD");
      }
    }
  }

  /**
   * The messages sent and received in the behaviors of this subject except the simulated one (guards and macros, for
   * example) and in those of the subjects extending it, read from the model: they may not be simulated yet, or never.
   */
  private collectMessages(simulated: SubjectBehaviorSnapshot | undefined, sent: Set<string>, received: Set<string>, seen: Set<SubjectRun>): void {
    if (seen.has(this)) return;
    seen.add(this);
    for (const b of this.subject?.behaviors ?? []) {
      if (b === simulated) continue;
      for (const t of b.transitions) {
        if (t.isSend) sent.add(nameOf(t.messageType));
        if (t.isReceive) received.add(nameOf(t.messageType));
      }
    }
    for (const e of this.extendingSubjects) e.collectMessages(undefined, sent, received, seen);
  }

  // ------------------------------------------------------------------ registering paths

  addResponsePath(p: ResponsePath): void {
    const byMessage = getOrAdd(getOrAdd(this.responseObjects, p.correspondenceSubject, () => new Map<string, ByMessage>()),
      p.inquiryMessage, () => new Map<string, ResponseObject>());
    let r = byMessage.get(p.responseMessage);
    if (r === undefined) {
      r = new ResponseObject(ResponseType.RESPONSE, this.simulation);
      r.correspondenceSubject = p.correspondenceSubject;
      r.inquiryMessage = p.inquiryMessage;
      r.responseMessage = p.responseMessage;
      byMessage.set(p.responseMessage, r);
    }
    r.addPathIfNew(p);
  }

  addFirstSendPath(p: ResponsePath): void {
    const byMessage = getOrAdd(this.firstSendPaths, p.triggeredSubject, () => new Map<string, ResponseObject>());
    let r = byMessage.get(p.responseMessage);
    if (r === undefined) {
      r = new ResponseObject(ResponseType.FIRST_SEND, this.simulation);
      r.targetSubject = p.triggeredSubject;
      r.responseMessage = p.responseMessage;
      byMessage.set(p.responseMessage, r);
    }
    r.addPathIfNew(p);
  }

  addTriggerPath(p: ResponsePath): void {
    const byInquiry = getOrAdd(this.triggerPaths, p.correspondenceSubject, () => new Map<string, Map<string, ByMessage>>());
    const byTriggered = getOrAdd(byInquiry, p.inquiryMessage, () => new Map<string, ByMessage>());
    const byMessage = getOrAdd(byTriggered, p.triggeredSubject, () => new Map<string, ResponseObject>());
    let r = byMessage.get(p.responseMessage);
    if (r === undefined) {
      r = new ResponseObject(ResponseType.TRIGGER, this.simulation);
      r.correspondenceSubject = p.correspondenceSubject;
      r.targetSubject = p.triggeredSubject;
      r.inquiryMessage = p.inquiryMessage;
      r.responseMessage = p.responseMessage;
      byMessage.set(p.responseMessage, r);
    }
    r.addPathIfNew(p);
  }

  // ------------------------------------------------------------------ what this subject answers

  /** `asked`: the subjects asked already, as subjects can extend each other in a circle. */
  responseObject(sender: string, inquiry: string, response: string, asked = new Set<SubjectRun>()): ResponseObject | undefined {
    asked.add(this);
    let found: ResponseObject | undefined;
    const bySubject = this.responseObjects.get(sender);
    if (bySubject !== undefined) {
      const byInquiry = bySubject.get(inquiry);
      if (byInquiry !== undefined) found = byInquiry.get(response);
    } else {
      for (const e of this.extendingSubjects) {
        if (asked.has(e)) continue;
        found = e.responseObject(sender, inquiry, response, asked);
        if (found !== undefined) break;
      }
    }
    if (found !== undefined) found.refreshChanceFromPaths();
    if (found === undefined && this.isInterface) {
      const r = new ResponseObject(ResponseType.RESPONSE, this.simulation);
      r.averageDuration = Distribution.knownZero(); // SiSi's default response time of interfaces: 0
      r.chance = 1.0;
      r.inquiryMessage = inquiry;
      r.responseMessage = response;
      r.correspondenceSubject = sender;
      found = r;
    }
    return found;
  }

  /** `asked`: the subjects asked already, as subjects can extend each other in a circle. */
  firstSendObject(receiver: string, message: string, asked = new Set<SubjectRun>()): ResponseObject | undefined {
    asked.add(this);
    let result: ResponseObject | undefined;
    const byMessage = this.firstSendPaths.get(receiver);
    if (byMessage !== undefined) {
      result = byMessage.get(message);
    } else if (this.isInterface) {
      result = new ResponseObject(ResponseType.FIRST_SEND, this.simulation);
      result.targetSubject = receiver;
      result.responseMessage = message;
    } else {
      for (const e of this.extendingSubjects) {
        if (asked.has(e)) continue;
        result = e.firstSendObject(receiver, message, asked);
        if (result !== undefined) break;
      }
    }
    if (result !== undefined) result.refreshChanceFromPaths();
    return result;
  }

  findTriggerSendObject(originalTrigger: string, subjectAskingMe: string, message: string,
    askedInPath: SubjectRun[] | undefined): ResponseObject | undefined {
    if (askedInPath === undefined) {
      askedInPath = [];
    } else {
      if (originalTrigger === this.name) return undefined;
      if (askedInPath.some((s) => s.name === this.name)) return undefined;
    }
    askedInPath.push(this);
    let own: ResponseObject | undefined;
    let incoming: ResponseObject | undefined;
    for (const [bySubjectKey, bySubject] of this.triggerPaths) {
      for (const [byInquiryKey, byInquiry] of bySubject) {
        const byTriggered = byInquiry.get(subjectAskingMe);
        if (byTriggered === undefined || !byTriggered.has(message)) continue;
        const trigger = byTriggered.get(message)!;
        if (bySubjectKey === originalTrigger) {
          if (own === undefined) own = this.summing();
          trigger.tryToCalculateChanceAndTime();
          own.integrateAsAlternative(trigger);
        } else {
          const other = this.simulation.subject(bySubjectKey);
          if (other === undefined) continue;
          const further = other.findTriggerSendObject(originalTrigger, this.name, byInquiryKey, [...askedInPath]);
          if (further !== undefined) {
            further.setAllPathsToUnknownDuration();
            further.tryToCalculateChanceAndTime();
            if (own === undefined) own = this.summing();
            trigger.tryToCalculateChanceAndTime();
            own.integrateAsAlternative(trigger);
            if (incoming === undefined) incoming = this.summing();
            incoming.integrateAsAlternative(further);
          }
        }
      }
    }
    let result = own;
    if (incoming !== undefined) {
      if (result === undefined) result = incoming;
      else result.integrateInSequence(incoming);
    }
    this.reportTriggerChanceAbove100(own, subjectAskingMe, message);
    this.reportTriggerChanceAbove100(incoming, subjectAskingMe, message);
    return result;
  }

  private summing(): ResponseObject {
    const r = new ResponseObject(ResponseType.TRIGGER, this.simulation);
    r.averageDuration.known = true;
    return r;
  }

  private reportTriggerChanceAbove100(summing: ResponseObject | undefined, receiver: string, message: string): void {
    if (summing === undefined || summing.uncappedChanceSum <= 1.000001) return;
    this.finding(Severity.WARNING, undefined, `Warning: the trigger paths in ${this.name} that lead to the message >`
      + ` ${message} < to ${receiver} add up to ${fixed(summing.uncappedChanceSum * 100, 1)}%. They are`
      + " treated as alternatives and capped at 100% - check whether the paths really exclude each other"
      + " and whether their chances are right.");
  }

  // ------------------------------------------------------------------ activation

  sumOfIncomingFirstSendChancesWithoutInfluenceFrom(subjectName: string, checked: SubjectRun[] | undefined): number {
    if (subjectName === this.name) return 0.0;
    if (checked === undefined) checked = [];
    else if (checked.some((s) => s.name === this.name)) return 0.0;
    checked.push(this);
    let result = 0.0;
    if (this.root !== undefined && this.root.state !== undefined) {
      if (this.root.state.kind === StateKind.RECEIVE) {
        for (const c of this.root.children.values()) {
          if (c.responseContextSubject === subjectName) continue;
          const correspondence = this.simulation.subject(c.responseContextSubject);
          if (correspondence === undefined) continue;
          const firstSend = correspondence.firstSendObject(this.name, c.responseContextMessage);
          if (firstSend !== undefined) {
            result += firstSend.chance
              * correspondence.sumOfIncomingFirstSendChancesWithoutInfluenceFrom(subjectName, checked);
          }
        }
      } else {
        result = 1.0;
      }
    }
    return result;
  }

  /** The chance that this subject is activated at all, seen from a subject waiting for it. */
  activationChanceSeenFrom(waitingSubject: string, checked: SubjectRun[] | undefined): number {
    if (waitingSubject === this.name || this.root === undefined || this.root.state === undefined
      || this.root.state.kind !== StateKind.RECEIVE) {
      return 1.0;
    }
    if (checked === undefined) checked = [];
    else if (checked.some((s) => s.name === this.name)) return 0.0;
    checked.push(this);
    let result = 0.0;
    for (const c of this.root.children.values()) {
      if (!c.isReceivePath()) continue;
      if (c.responseContextSubject === waitingSubject) {
        result += 1;
      } else {
        const sender = this.simulation.subject(c.responseContextSubject);
        if (sender === undefined) continue;
        const firstSend = sender.firstSendObject(this.name, c.responseContextMessage);
        if (firstSend !== undefined) result += firstSend.chance * sender.activationChanceSeenFrom(waitingSubject, [...checked]);
      }
    }
    return jmin(1, result);
  }

  isActivatedBy(subjectName: string, checked: SubjectRun[] | undefined): boolean {
    const cached = this.activatedByCache.get(subjectName);
    if (cached !== undefined) return cached;
    let result = false;
    if (this.root !== undefined && this.root.state !== undefined && this.root.state.kind === StateKind.RECEIVE) {
      let go = true;
      if (checked === undefined) checked = [];
      else if (checked.some((s) => s.name === this.name)) go = false;
      if (go) {
        checked.push(this);
        for (const c of this.root.children.values()) {
          if (!c.isReceivePath()) continue;
          if (c.responseContextSubject === subjectName) {
            result = true;
            if (!this.activatedByCache.has(subjectName)) this.activatedByCache.set(subjectName, true);
            break;
          }
          if (c.inputReceiveCorrespondence !== undefined && c.inputReceiveCorrespondence.isActivatedBy(subjectName, checked)) {
            result = true;
            if (!this.activatedByCache.has(subjectName)) this.activatedByCache.set(subjectName, true);
            break;
          }
        }
      }
    }
    if (!this.activatedByCache.has(subjectName)) this.activatedByCache.set(subjectName, false);
    return result;
  }

  // ------------------------------------------------------------------ calculating

  tryToCalculateAllPaths(): void {
    if (this.root !== undefined) this.root.tryToDetermineTreeDuration();
  }

  tryToCalculateAllResponsePaths(): void {
    for (const bySubject of [...this.responseObjects.values()]) {
      for (const byInquiry of [...bySubject.values()]) {
        for (const r of [...byInquiry.values()]) r.tryToCalculateChanceAndTime();
      }
    }
  }

  tryToCalculateAllFirstSendPaths(): void {
    for (const byReceiver of [...this.firstSendPaths.values()]) {
      for (const r of [...byReceiver.values()]) {
        const previous = r.averageDuration.mean;
        r.tryToCalculateChanceAndTime();
        if (!Object.is(previous, r.averageDuration.mean)) {
          const target = this.simulation.subject(r.targetSubject);
          if (target !== undefined && target !== this) {
            target.waitingUntilActivation.known = false;
            target.tryToCalculateAllFirstSendPaths();
          }
        }
      }
    }
  }

  tryToCalculateAllTriggerPaths(triggeredSubjects: string[] | undefined): void {
    if (triggeredSubjects !== undefined && triggeredSubjects.includes(this.name)) return;
    for (const bySubject of [...this.triggerPaths.values()]) {
      for (const byInquiry of [...bySubject.values()]) {
        for (const byTriggered of [...byInquiry.values()]) {
          for (const r of [...byTriggered.values()]) {
            const previous = r.averageDuration.mean;
            r.tryToCalculateChanceAndTime();
            if (!Object.is(previous, r.averageDuration.mean)) {
              const target = this.simulation.subject(r.targetSubject);
              if (target !== undefined && target.usingTrigger) {
                if (triggeredSubjects === undefined) triggeredSubjects = [];
                triggeredSubjects.push(this.name);
                target.tryToCalculateAllTriggerPaths(triggeredSubjects);
              }
            }
          }
        }
      }
    }
  }

  activeDurationKnown(): boolean {
    if (this.runtimeClear) return true;
    if (this.root !== undefined && this.rootValid) {
      this.runtimeClear = this.root.overall.known;
      return this.runtimeClear;
    }
    return false;
  }

  allTriggerPathsKnown(): boolean {
    if (this.isInterface) this.triggersClear = true;
    if (this.triggersClear) return true;
    for (const bySubject of this.triggerPaths.values()) {
      for (const byInquiry of bySubject.values()) {
        for (const byTriggered of byInquiry.values()) {
          for (const r of byTriggered.values()) {
            if (!r.averageDuration.known) {
              this.triggersClear = false;
              return false;
            }
          }
        }
      }
    }
    this.triggersClear = true;
    return true;
  }

  allResponsePathsKnown(): boolean {
    if (this.isInterface) this.responsesClear = true;
    if (this.responsesClear) return true;
    for (const bySubject of this.responseObjects.values()) {
      for (const byInquiry of bySubject.values()) {
        for (const r of byInquiry.values()) if (!r.averageDuration.known) return false;
      }
    }
    this.responsesClear = true;
    return true;
  }

  allFirstSendPathsKnown(): boolean {
    if (this.firstSendsClear) return true;
    for (const byReceiver of this.firstSendPaths.values()) {
      for (const r of byReceiver.values()) if (!r.averageDuration.known) return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ results and the remaining checks

  calculateActiveDuration(): void {
    if (this.root !== undefined && this.rootValid) {
      this.activeDuration = this.root.getDurationIncludingSubtrees();
      this.inactiveDuration = this.root.overallWaiting;
      this.billedDuration = this.root.overallBilled;
      this.costPerExecution = this.root.overallCost;
      this.root.sumUpChancesForPathsToEndState(1.0, this.endStateChances);
      this.reportEndStateChances();
    }
  }

  private reportEndStateChances(): void {
    let total = 0.0;
    for (const [state, chance] of this.endStateChances) {
      total += chance;
      if (chance <= 0) {
        const label = state.label ?? state.name;
        this.finding(Severity.WARNING, state, `Warning: 0% chance to reach end state: ${label}(ID:`
          + ` ${state.name}). -> Possible errors in process model!`);
      }
    }
    if (total < this.settings.warningLevelForPathChances) {
      this.finding(Severity.NOTE, undefined, `Note: Sum of chances to reach an end states in subject ${this.name}`
        + ` is: ${doubleToString(total)} . -> This could be an indicator for errors if the behavior`
        + " is linear (should be close to 1,0) . However, if your behavior is cyclic, this is"
        + " relatively normal.");
    }
  }

  /** Every state and transition should lie on a valid path; group states are containers and do not count. */
  checkAllStatesAndTransitionsInAPath(): void {
    if (this.behavior === undefined || this.tooManyPaths) return;
    const inTree = new Set<string>([...this.visitedTransitions, ...this.statesInTree]);
    for (const p of this.additionalEntryPaths) collectStates(p, inTree);
    for (const s of this.behavior.states) {
      if (s.kind !== StateKind.GROUP && !inTree.has(s.iri)) {
        this.finding(Severity.WARNING, s, "shape: " + describeState(s).slice("state: ".length) + " not in a valid path ");
      }
    }
    for (const t of this.behavior.transitions) {
      if (!inTree.has(t.iri)) this.finding(Severity.WARNING, t, "shape: " + describeTransition(t) + " not in a valid path ");
    }
  }

  firstVisit(transition: ElementSnapshot): boolean {
    if (this.visitedTransitions.has(transition.iri)) return false;
    this.visitedTransitions.add(transition.iri);
    return true;
  }

  finding(severity: Severity, element: ElementSnapshot | undefined, message: string): void {
    this.simulation.report(severity, this.name, element === undefined ? this.iri : element.iri, message);
  }

  macro(macroBehavior: SubjectBehaviorSnapshot, caller: StateSnapshot, pathLength: number): SubjectRun | undefined {
    return this.simulation.macro(macroBehavior, this, caller, pathLength);
  }

  result(): SubjectResult {
    const chances = new Map<string, number>();
    for (const [state, chance] of this.endStateChances) chances.set(state.name, chance);
    const category = this.subject === undefined ? "" : categoryName(this.simulation.categoryKeyOf(this.subject));
    const vsm = new Map<string, string>();
    if (this.subject !== undefined) {
      for (const [key, iri] of [["subjectType", data.VSM_SUBJECT_TYPE], ["qualityRate", data.VSM_QUALITY_RATE],
        ["processQuantity", data.VSM_PROCESS_QUANTITY], ["availability", data.VSM_AVAILABILITY],
        ["inventory", data.VSM_INVENTORY]]) {
        const value = this.subject.value(iri);
        if (value !== undefined) vsm.set(key, value);
      }
    }
    const zero = TimeStats.ZERO;
    if (this.root === undefined || !this.rootValid) {
      return {
        name: this.name, iri: this.iri, simulated: false, activeDuration: zero, waitingDuration: zero,
        waitingUntilActivation: zero, billedDuration: zero, costs: CostStats.ZERO, vsmMainProcessing: zero,
        vsmSecondaryProcessing: zero, vsmWaiting: zero, category, categoryTimes: [], vsmProperties: vsm,
        responsePathsKnown: this.allResponsePathsKnown(), firstSendPathsKnown: this.allFirstSendPathsKnown(),
        endStateChances: chances, sumOfEndStateChances: 0.0, pathTreeSize: 0, pathTreeDepth: 0,
      };
    }
    const root = this.root;
    const activeDuration = this.activeDuration.toStats();
    const waitingDuration = this.inactiveDuration.toStats();
    const waitingUntilActivation = this.waitingUntilActivation.toStats();
    const billedDuration = this.billedDuration.toStats();
    const costs = this.costPerExecution.toStats();
    const vsmMainProcessing = root.vsmMain.toStats();
    const vsmSecondaryProcessing = root.vsmSecondary.toStats();
    const vsmWaiting = root.vsmWaiting.toStats();
    const categoryTimes = groupCategoryTimes(root.categoryDurations);
    const responsePathsKnown = this.allResponsePathsKnown();
    const firstSendPathsKnown = this.allFirstSendPathsKnown();
    return {
      name: this.name, iri: this.iri, simulated: true, activeDuration, waitingDuration, waitingUntilActivation,
      billedDuration, costs, vsmMainProcessing, vsmSecondaryProcessing, vsmWaiting, category, categoryTimes,
      vsmProperties: vsm, responsePathsKnown, firstSendPathsKnown, endStateChances: chances,
      sumOfEndStateChances: streamSum(chances.values()), pathTreeSize: root.size(), pathTreeDepth: root.maxDepth(),
    };
  }
}

/** The simulation of a macro behavior; macro states add its time to their own. */
class MacroRun extends SubjectRun {
  constructor(macro: SubjectBehaviorSnapshot, simulation: Simulation) {
    super(nameOf(macro), macro.iri, undefined, macro, false, simulation);
  }
}

function isInterfaceKind(kind: SubjectKind): boolean {
  return kind === SubjectKind.INTERFACE || kind === SubjectKind.GROUP;
}

function collectStates(p: PathTree, into: Set<string>): void {
  if (p.state !== undefined && p.children.size > 0) into.add(p.state.iri);
  for (const c of p.children.values()) collectStates(c, into);
}

function numberOf(text: string): number | undefined {
  return parseDouble(text.replaceAll(",", "."));
}

// ====================================================================== the simulation

function categoryName(key: string): string {
  const i = key.indexOf("|");
  return i < 0 ? "" : key.slice(i + 1);
}

/** Category times grouped by category name: total, and do, send and receive states (as SiSi groups them). */
function groupCategoryTimes(byKey: Map<string, Distribution>): CategoryTime[] {
  const groups = new Map<string, Distribution[]>();
  const names = new Map<string, string>();
  for (const [key, time] of byKey) addCategoryTime(groups, names, key, time);
  return [...groups].map(([k, g]) => new CategoryTime(names.get(k)!, g[0].toStats(), g[1].toStats(), g[2].toStats(),
    g[3].toStats()));
}

function addCategoryTime(groups: Map<string, Distribution[]>, names: Map<string, string>, key: string,
  time: Distribution): void {
  const i = key.indexOf("|");
  if (i < 0) return;
  const elementType = key.slice(0, i);
  const name = trim(key.slice(i + 1));
  const groupKey = name.toLowerCase();
  const g = getOrAdd(groups, groupKey, () => [0, 1, 2, 3].map(() => Distribution.knownZero()));
  if (!names.has(groupKey)) names.set(groupKey, name);
  g[0].add(time);
  if (elementType === "DoState") g[1].add(time);
  else if (elementType === "SendState") g[2].add(time);
  else if (elementType === "ReceiveState") g[3].add(time);
}

/** How many steps one path may have; the calculation follows a path recursively. */
const MAXIMUM_PATH_LENGTH = 500;

/** Thrown while building a behavior's paths when they exceed the limits. */
class TooManyPathsError extends Error {}

/** One SiSi run over a process model: sets up the subjects, recalculates them until all times are known, reports. */
export class Simulation {
  errorReportRun = false;
  /** The steps of all paths built so far. */
  private pathSteps = 0;
  /** While a macro is set up: the length of the path to the state calling it. */
  callerPathLength = 0;
  /** The findings, each once (the first time it is found decides its section). */
  private readonly findings = new Map<string, Finding>();
  /** The section findings go to: the phase of the run. */
  private section = Section.CONSTRUCTION;
  /** How often the subjects were worked through to determine the times (for the log). */
  private iterations = 0;
  private readonly internalSubjects = new Map<string, SubjectRun>();
  private readonly interfaceSubjects = new Map<string, SubjectRun>();
  private readonly macroRuns: SubjectRun[] = [];
  private readonly macros = new Map<string, MacroRun>();
  private readonly macrosInProgress = new Set<string>();
  private readonly transmissionTimes = new Map<string, Distribution>();
  private readonly runsByBehavior = new Map<string, SubjectRun>();
  private readonly labelOf: (iri: string) => string | undefined;
  private readonly messageCategories = new Map<string, { name: string; count: number; time: Distribution }>();

  constructor(readonly model: ProcessSnapshot, readonly settings: SiSiSettings,
    labelOf?: (iri: string) => string | undefined) {
    this.labelOf = labelOf ?? (() => undefined);
  }

  /**
   * SiSi's category key of an element, "element type|category name": the ALPS exporter types a categorized element
   * with a class of the model named <ElementType>_Category_<ID>, labelled with the category's name.
   */
  categoryKeyOf(e: ElementSnapshot): string {
    for (const typeIri of [...e.typeIris].sort(cmp)) {
      const local = typeIri.slice(Math.max(typeIri.lastIndexOf("#"), typeIri.lastIndexOf("/")) + 1);
      const i = local.indexOf("_Category_");
      if (i > 0) {
        const label = this.labelOf(typeIri);
        const name = label !== undefined ? label : local.slice(i + "_Category_".length);
        return local.slice(0, i) + "|" + trim(name);
      }
    }
    return "";
  }

  run(): SimulationResult {
    for (const m of this.model.messageSpecifications) this.readTransmissionTime(m);
    // create all runs first, so subjects can find the subjects extending them
    const runs = new Map<SubjectSnapshot, SubjectRun>();
    for (const s of this.model.subjects) {
      const name = nameOf(s);
      const behavior = s.baseBehavior !== undefined ? s.baseBehavior : (s.behaviors.length ? s.behaviors[0] : undefined);
      const isInterface = isInterfaceKind(s.kind);
      runs.set(s, new SubjectRun(name, s.iri, s, isInterface ? undefined : behavior, isInterface, this));
    }
    for (const [s, run] of runs) {
      if (s.extendedSubject !== undefined && runs.has(s.extendedSubject)) {
        runs.get(s.extendedSubject)!.extendingSubjects.push(run);
      }
    }

    const order: SubjectRun[] = [];
    for (const run of runs.values()) {
      if (run.isInterface) {
        run.initializeInterface();
        this.register(this.interfaceSubjects, run);
      } else {
        const asMacro = run.behavior === undefined ? undefined : this.macros.get(run.behavior.iri);
        if (asMacro !== undefined) {
          // the behavior already ran as a called macro: use that run for the subject too
          this.register(this.internalSubjects, asMacro);
          order.push(asMacro);
          continue;
        }
        run.initializeSubject();
        this.register(this.internalSubjects, run);
        order.push(run);
        if (run.behavior !== undefined) this.runsByBehavior.set(run.behavior.iri, run);
      }
    }
    this.section = Section.ADDITIONAL;
    this.reportGuardBehaviors(order);
    this.reiterate();
    const results = order.map((run) => run.result());
    const result = new SimulationResult(results, [...this.findings.values()], this.valueStreamSummary(results),
      this.settings);
    if (debugEnabled()) {
      for (const s of results) {
        log.debug(`SiSi subject ${s.name}: path tree of ${s.pathTreeSize} nodes, ${s.pathTreeDepth} deep; active`
          + ` duration ${s.activeDuration}; end-state chances add up to ${doubleToString(s.sumOfEndStateChances)}`);
      }
      for (const f of result.findings) log.debug(`SiSi finding ${f.section} ${f}`);
    }
    log.debug(`SiSi worked through the subjects ${this.iterations} time(s) to determine the times`);
    return result;
  }

  private reportGuardBehaviors(subjects: SubjectRun[]): void {
    let guardFound = false;
    for (const s of subjects) {
      if (s.subject === undefined) continue;
      if (s.subject.kind === SubjectKind.GUARD_EXTENSION) {
        guardFound = true;
        s.finding(Severity.NOTE, undefined, `Note: ${s.name} is a guard behavior. Its runtime (once it is`
          + " triggered) is listed separately, but it is not part of the runtime of the guarded subject.");
      } else if (s.subject.kind === SubjectKind.EXTENSION) {
        s.finding(Severity.NOTE, undefined, `Note: ${s.name} is an extension behavior. It is checked from all its`
          + " entry points (state extensions with outgoing transitions), but its runtime is not"
          + " meaningful. For a simulation, change the base behavior instead.");
      }
      if (s.subject.kind === SubjectKind.GUARD_EXTENSION) continue;
      for (const b of s.subject.behaviors) {
        // guards of a guard extension are reported there, even if the extended subject lists them too
        if (b.kind !== BehaviorKind.GUARD || b.subject !== s.subject) continue;
        guardFound = true;
        s.finding(Severity.NOTE, undefined, `Note: ${nameOf(b)} is a guard behavior of ${s.name}. Its runtime is not part`
          + " of the runtime of the subject.");
      }
    }
    if (guardFound) {
      this.report(Severity.WARNING, "", "", "Warning: the model contains guard behaviors (interrupts"
        + " at an unknown point in time). SimpleSim does not consider them in the runtimes -"
        + " with guards the calculated runtimes are debatable.");
    }
  }

  private register(into: Map<string, SubjectRun>, run: SubjectRun): void {
    if (into.has(run.name)) {
      this.report(Severity.WARNING, run.name, run.iri, `The subject name "${run.name}" seems to exist`
        + " multiple times within your model.  This does cause problems for model check and simulation.");
      return;
    }
    into.set(run.name, run);
  }

  private reiterate(): void {
    const internal = [...this.internalSubjects.values(), ...this.macroRuns];
    const numberOfSubjects = this.internalSubjects.size + this.interfaceSubjects.size;
    let allKnown = false;
    for (let i = 0; i < numberOfSubjects + 4; i++) {
      this.iterations = i + 1;
      allKnown = true;
      for (const s of internal) {
        if (!s.allResponsePathsKnown()) {
          allKnown = false;
          s.tryToCalculateAllResponsePaths();
        }
        if (!s.allFirstSendPathsKnown()) {
          allKnown = false;
          s.tryToCalculateAllFirstSendPaths();
        }
        if (i === 1 && s.root !== undefined) s.root.setPathsWithTriggerUsedToUnknown();
        if (!s.allTriggerPathsKnown()) {
          s.runtimeClear = false;
          allKnown = false;
          s.tryToCalculateAllTriggerPaths(undefined);
        }
        if (!s.activeDurationKnown() || !s.waitingUntilActivation.known) {
          allKnown = false;
          s.tryToCalculateAllPaths();
        }
      }
      if (allKnown) break;
    }
    this.errorReportRun = true;
    for (const s of internal) {
      s.checkAllStatesAndTransitionsInAPath();
      if (!allKnown) {
        if (!s.allResponsePathsKnown()) {
          s.tryToCalculateAllResponsePaths();
          if (!s.allFirstSendPathsKnown()) allKnown = false;
        }
        if (!s.allFirstSendPathsKnown()) {
          allKnown = false;
          s.tryToCalculateAllFirstSendPaths();
        }
        if (!s.allTriggerPathsKnown()) {
          allKnown = false;
          s.tryToCalculateAllTriggerPaths(undefined);
        }
        if (!s.activeDurationKnown() || !s.waitingUntilActivation.known) {
          allKnown = false;
          s.tryToCalculateAllPaths();
        }
        if (allKnown) break;
      }
    }
    this.section = Section.RUNTIME_CHANCE;
    for (const s of internal) s.calculateActiveDuration();
    this.errorReportRun = false;
  }

  private readTransmissionTime(m: MessageSpecificationSnapshot): void {
    const d = data.transmissionDuration(m, this.settings.sigmasForMinMax);
    const name = nameOf(m);
    const existing = this.transmissionTimes.get(name);
    if (existing === undefined) {
      this.transmissionTimes.set(name, d);
      const key = this.categoryKeyOf(m);
      if (key !== "") {
        const category = categoryName(key);
        const group = getOrAdd(this.messageCategories, category.toLowerCase(),
          () => ({ name: category, count: 0, time: Distribution.knownZero() }));
        group.time.add(d);
        group.count += 1;
      }
    } else if (existing.mean !== d.mean || existing.standardDeviation !== d.standardDeviation
      || existing.min !== d.min || existing.max !== d.max) {
      this.report(Severity.WARNING, "", m.iri, `Warning: the message label > ${name} < exists several`
        + " times with different transmission times. SimpleSim uses the time of the first one"
        + " found for all of them. Rename the messages to distinguish them.");
    }
  }

  private valueStreamSummary(results: SubjectResult[]): ValueStreamSummary {
    let mean = 0.0, min = 0.0, max = 0.0, convIn = 0.0, convEx = 0.0, infoIn = 0.0, infoEx = 0.0;
    for (const m of this.model.messageSpecifications) {
      const d = data.transmissionDuration(m, this.settings.sigmasForMinMax);
      mean += d.mean;
      min += d.min;
      max += d.max;
      const vsmType = trim(m.value(data.VSM_MESSAGE_TYPE) ?? "");
      if (vsmType === "Conveyance Time (internal)") convIn += d.mean;
      else if (vsmType === "Conveyance Time (external)") convEx += d.mean;
      else if (vsmType === "Information Flow (internal)") infoIn += d.mean;
      else if (vsmType === "Information Flow (external)") infoEx += d.mean;
    }
    const main = Distribution.knownZero();
    const secondary = Distribution.knownZero();
    const waiting = Distribution.knownZero();
    for (const r of results) {
      if (!r.simulated) continue;
      addSums(main, r.vsmMainProcessing);
      addSums(secondary, r.vsmSecondaryProcessing);
      addSums(waiting, r.vsmWaiting);
    }
    const process = new Map<string, Distribution[]>();
    const names = new Map<string, string>();
    for (const run of this.internalSubjects.values()) {
      if (run.root === undefined || !run.rootValid) continue;
      for (const [key, time] of run.root.categoryDurations) addCategoryTime(process, names, key, time);
    }
    const processCategories = [...process].map(([k, g]) => new CategoryTime(names.get(k)!, g[0].toStats(),
      g[1].toStats(), g[2].toStats(), g[3].toStats()));
    const messageCategories: MessageCategoryTime[] = [...this.messageCategories.values()]
      .map((g) => Object.freeze({ name: g.name, messages: g.count, time: g.time.toStats() }));
    const transmission = Distribution.knownZero();
    transmission.mean = mean;
    transmission.min = min;
    transmission.max = max;
    return Object.freeze({
      messageTransmission: transmission.toStats(),
      conveyanceInternal: nanosOf(convIn),
      conveyanceExternal: nanosOf(convEx),
      informationFlowInternal: nanosOf(infoIn),
      informationFlowExternal: nanosOf(infoEx),
      mainProcessing: main.toStats(),
      secondaryProcessing: secondary.toStats(),
      waiting: waiting.toStats(),
      messageCategories,
      processCategories,
    });
  }

  /** Counts a step of a path, `length` steps from its start. */
  countPathStep(length: number): void {
    if (length > MAXIMUM_PATH_LENGTH) throw new TooManyPathsError(`a path has more than ${MAXIMUM_PATH_LENGTH} steps`);
    if (this.pathSteps >= this.settings.maxPathSteps) {
      throw new TooManyPathsError(`the paths of the model have more than ${this.settings.maxPathSteps} steps in total`);
    }
    this.pathSteps++;
  }

  transmissionTime(messageName: string): Distribution | undefined {
    return this.transmissionTimes.get(messageName);
  }

  subject(name: string): SubjectRun | undefined {
    return this.internalSubjects.get(name) ?? this.interfaceSubjects.get(name);
  }

  /** Records a finding in the current section, unless the same finding was recorded before. */
  report(severity: Severity, subject: string, elementIri: string, message: string): void {
    const key = JSON.stringify([severity, subject, elementIri, message]);
    if (!this.findings.has(key)) this.findings.set(key, new Finding(this.section, severity, subject, elementIri, message));
  }

  /** The run of a macro behavior, set up once; undefined for a macro that (indirectly) calls itself. */
  macro(macro: SubjectBehaviorSnapshot, caller: SubjectRun, callingState: StateSnapshot,
    pathLength: number): SubjectRun | undefined {
    const done = this.macros.get(macro.iri);
    if (done !== undefined) return done;
    const ofSubject = this.runsByBehavior.get(macro.iri);
    if (ofSubject !== undefined && ofSubject.root !== undefined) return ofSubject;
    if (this.macrosInProgress.has(macro.iri)) {
      caller.finding(Severity.WARNING, callingState, describeState(callingState) + " - the macro "
        + macro.name + " calls itself; its time is not counted again");
      return undefined;
    }
    this.macrosInProgress.add(macro.iri);
    const run = new MacroRun(macro, this);
    const outer = this.callerPathLength;
    this.callerPathLength = pathLength;
    run.initializeSubject();
    this.callerPathLength = outer;
    this.macrosInProgress.delete(macro.iri);
    this.macros.set(macro.iri, run);
    this.macroRuns.push(run);
    return run;
  }
}

/** Adds mean, min and max (SiSi adds up the subjects' values without a deviation). */
function addSums(total: Distribution, t: TimeStats): void {
  total.mean += t.meanNanos / NANOS_PER_DAY;
  total.min += t.minNanos / NANOS_PER_DAY;
  total.max += t.maxNanos / NANOS_PER_DAY;
}

function nanosOf(days: number): number {
  return jround(days * NANOS_PER_DAY);
}
