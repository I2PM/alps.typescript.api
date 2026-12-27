// The program of docs/CHECK_AND_SIMULATE.md, complete. Run it with the path of holiday-request.owl (default: in the
// current folder):
//   node examples/check-and-simulate.ts docs/holiday-request.owl
// The parts between the "// [name]" and "// [/name]" lines are shown in the tutorial; a test checks that they match.

import { pathToFileURL } from "node:url";
import {
  loadDocument, sisi, Alps, MessageSpecification, State, StateKind, Subject, SubjectBehavior, Transition,
} from "alps-typescript-api/node";

export async function main(file: string): Promise<void> {
  // [load]
  const doc = await loadDocument(file);
  for (const issue of doc.loadIssues) {
    console.log(`${issue.kind} in line ${issue.line}`);
  }
  // [/load]

  // [validate]
  for (const issue of doc.validate().issues) {
    console.log(`${issue.severity} ${issue.rule}: ${issue.message}`);
  }
  // [/validate]

  // [repair]
  const DURATION = "http://www.w3.org/2001/XMLSchema#dayTimeDuration";
  const decide = doc.elementById("Decide", State)!;
  console.log(`invalid duration: ${decide.value(Alps.hasSimpleSimDurationMeanValue) ?? "none"}`);
  decide.setValue(Alps.hasSimpleSimDurationMeanValue, "PT2H30M", DURATION);

  const employee = doc.elementById("SBD_Employee", SubjectBehavior)!;
  const rejected = employee.createState("StayAtWork", StateKind.DO);
  rejected.isEndState = true;
  employee.createTransition("RejectionReceived", doc.elementById("AwaitAnswer", State)!, rejected)
    .setMessage(doc.elementById("Manager", Subject)!, doc.elementById("Rejection", MessageSpecification)!);
  console.log(`findings now: ${doc.validate().issues.length}`);
  // [/repair]

  // [simulate]
  const model = doc.processModels[0];
  const result = sisi.runSisi(model);
  for (const subject of result.subjects) {
    console.log(`${subject.name}: ${subject.activeDuration}`);
    console.log(`  waiting: ${subject.waitingDuration}`);
    for (const state of [...subject.endStateChances.keys()].sort()) {
      const chance = subject.endStateChances.get(state)!;
      console.log(`  ends in ${state}: ${(chance * 100).toFixed(0)} %`);
    }
  }
  // [/simulate]

  // [whatif]
  for (const duration of ["PT4H", "PT1H", "PT15M"]) {
    decide.setValue(Alps.hasSimpleSimDurationMeanValue, duration, DURATION);
    const hours = sisi.runSisi(model).subject("Employee")!.activeDuration.meanHours;
    console.log(`Manager decides in ${duration}: ${hours.toFixed(2)} hours`);
  }
  // [/whatif]

  // [check]
  doc.elementById("ApprovalSent", Transition)!.delete();
  const check = sisi.modelCheck(model);
  for (const finding of check.findings) {
    console.log(`${finding.section} ${finding}`);
  }
  console.log(check.advice);
  // [/check]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? "holiday-request.owl");
}
