# Checking and simulating a model

You got a PASS model from someone else, or exported it from a modelling tool. This tutorial finds out what is wrong
with it, repairs it, and calculates how long the process takes. It takes about 10 minutes and builds on
[Getting started](GETTING_STARTED.md). The complete program is
[check-and-simulate.ts](../examples/check-and-simulate.ts); a test runs it on every build.

The same tutorial exists for the other PASS libraries, with the same model and the same output:
[Java](https://github.com/I2PM/alps.java.api/blob/master/docs/CHECK_AND_SIMULATE.md),
[Python](https://github.com/I2PM/alps.python.api/blob/main/docs/CHECK_AND_SIMULATE.md),
[C#](https://github.com/I2PM/alps.net.api/blob/main/v2/docs/CHECK_AND_SIMULATE.md) and
[Rust](https://github.com/I2PM/alps.rust.api/blob/main/docs/CHECK_AND_SIMULATE.md).

## 1. The model

Download [holiday-request.owl](holiday-request.owl) (on GitHub, with the button *Download raw file*). An employee asks
for a holiday; the manager decides and approves or rejects it. The states have durations, and the manager's two
decisions have chances: 80 % yes, 20 % no. These are the *SimpleSim* values that the Visio add-in writes.

The simulation, SiSi, is part of the library. Install the library as in
[Getting started](GETTING_STARTED.md#1-get-the-library), save the program as `check-and-simulate.ts` and the model in
the same folder, and run it there:

```sh
node check-and-simulate.ts holiday-request.owl
```

In the code below, `file` is the path of the model. Everything is imported from `alps-typescript-api/node`; the
functions of SiSi are in `sisi`.

## 2. What the file itself got wrong

Files from other tools often contain small mistakes that a strict reader would refuse. The library reads them, keeps
everything, and tells you what it had to work around:

<!-- snippet: load -->
```ts
const doc = await loadDocument(file);
for (const issue of doc.loadIssues) {
  console.log(`${issue.kind} in line ${issue.line}`);
}
```

```text
IRI_REPAIRED in line 57
LITERAL_INVALID in line 11
```

An address contained a space (`...#Holiday Request`), which the library repaired. And one value is not valid; more
about it in step 4. `issue.message` explains each one in detail.

In the terminal you also see a line that starts with `Loaded holiday-request.owl with 2 issue(s)`. That is the
library's own warning, for programs that do not look at `loadIssues`. With `setLogger`, your program receives such
messages instead.

## 3. What the model got wrong

Validation checks the model against the rules of PASS:

<!-- snippet: validate -->
```ts
for (const issue of doc.validate().issues) {
  console.log(`${issue.severity} ${issue.rule}: ${issue.message}`);
}
```

```text
WARNING send-without-receive: Transition 'RejectionSent': sends MessageSpecification 'Rejection' to Subject 'Employee', whose behaviors never receive it from Subject 'Manager'
```

The manager can send a rejection, but the employee only waits for an approval. Whoever drew this model forgot the
unhappy path: the employee would wait forever.

## 4. Repair both

The invalid value is the time the manager needs: `PT2,5H`, with a decimal comma. The standard wants `PT2H30M`. And the
employee gets the missing path: receive the rejection, and stay at work.

<!-- snippet: repair -->
```ts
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
```

```text
invalid duration: PT2,5H
findings now: 0
```

`Alps` holds the names of all properties of the ALPS ontology; `value` and `setValue` work with any of them.

## 5. How long does it take?

SiSi goes through all paths of all subjects, waits where a subject waits for a message, and calculates times and
chances:

<!-- snippet: simulate -->
```ts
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
```

```text
Employee: mean 3:38 h, sd 0:24 h, min 2:50 h, max 3:50 h
  waiting: mean 2:30 h, sd 0:00 h, min 2:30 h, max 2:30 h
  ends in PlanHoliday: 80 %
  ends in StayAtWork: 20 %
Manager: mean 2:30 h, sd 0:00 h, min 2:30 h, max 2:30 h
  waiting: mean 0:00 h, sd 0:00 h, min 0:00 h, max 0:00 h
  ends in Finished: 100 %
```

A holiday request takes the employee 3 hours and 38 minutes on average, of which 2 and a half are waiting for the
manager. *sd* is the standard deviation, *min* and *max* are the shortest and the longest way through the process. In
one of five cases it ends with staying at work. The chances are weights: SiSi makes them add up to 100 %, so 80 and 20
mean the same as 0.8 and 0.2.

## 6. What if?

What would change if the manager decided faster? Change the value and simulate again:

<!-- snippet: whatif -->
```ts
for (const duration of ["PT4H", "PT1H", "PT15M"]) {
  decide.setValue(Alps.hasSimpleSimDurationMeanValue, duration, DURATION);
  const hours = sisi.runSisi(model).subject("Employee")!.activeDuration.meanHours;
  console.log(`Manager decides in ${duration}: ${hours.toFixed(2)} hours`);
}
```

```text
Manager decides in PT4H: 5.13 hours
Manager decides in PT1H: 2.13 hours
Manager decides in PT15M: 1.38 hours
```

The whole process follows the manager's time: every hour saved there is an hour saved for the employee.

## 7. The model check

Behind the button *Model Check* in the Visio add-in is the same simulation, but it only reports what looks wrong.
Suppose someone deletes the transition with which the manager sends the approval:

<!-- snippet: check -->
```ts
doc.elementById("ApprovalSent", Transition)!.delete();
const check = sisi.modelCheck(model);
for (const finding of check.findings) {
  console.log(`${finding.section} ${finding}`);
}
console.log(check.advice);
```

```text
CONSTRUCTION ERROR [Manager] state: SendApproval - send states must have at least one out-going send transition.
CONSTRUCTION WARNING [Manager] The message > Approval < is defined to be send in the SID but never send in SBD
ADDITIONAL WARNING [Employee] receive transition: ApprovalReceived - could not get a response from: Manager asking for message: Approval - in response to message: Request
ADDITIONAL WARNING [Manager] shape: SendApproval not in a valid path 
RUNTIME_CHANCE NOTE [Manager] Note: Sum of chances to reach an end states in subject Manager is: 0.2 . -> This could be an indicator for errors if the behavior is linear (should be close to 1,0) . However, if your behavior is cyclic, this is relatively normal.
Fix the construction problems first (structure: messages of the SID that a behavior never sends or receives, missing start states, transitions without partner or message), then check again. The other findings are often consequences of them: ignore them until there are no construction problems.
```

One missing arrow causes five findings. They come in sections: *construction* problems are mistakes in the model
itself, the others are often only their consequences. So fix the first ones first and check again, as the advice says.
`check.toJson()` gives the same result to other programs.

## The complete output

<!-- output -->
```text
IRI_REPAIRED in line 57
LITERAL_INVALID in line 11
WARNING send-without-receive: Transition 'RejectionSent': sends MessageSpecification 'Rejection' to Subject 'Employee', whose behaviors never receive it from Subject 'Manager'
invalid duration: PT2,5H
findings now: 0
Employee: mean 3:38 h, sd 0:24 h, min 2:50 h, max 3:50 h
  waiting: mean 2:30 h, sd 0:00 h, min 2:30 h, max 2:30 h
  ends in PlanHoliday: 80 %
  ends in StayAtWork: 20 %
Manager: mean 2:30 h, sd 0:00 h, min 2:30 h, max 2:30 h
  waiting: mean 0:00 h, sd 0:00 h, min 0:00 h, max 0:00 h
  ends in Finished: 100 %
Manager decides in PT4H: 5.13 hours
Manager decides in PT1H: 2.13 hours
Manager decides in PT15M: 1.38 hours
CONSTRUCTION ERROR [Manager] state: SendApproval - send states must have at least one out-going send transition.
CONSTRUCTION WARNING [Manager] The message > Approval < is defined to be send in the SID but never send in SBD
ADDITIONAL WARNING [Employee] receive transition: ApprovalReceived - could not get a response from: Manager asking for message: Approval - in response to message: Request
ADDITIONAL WARNING [Manager] shape: SendApproval not in a valid path 
RUNTIME_CHANCE NOTE [Manager] Note: Sum of chances to reach an end states in subject Manager is: 0.2 . -> This could be an indicator for errors if the behavior is linear (should be close to 1,0) . However, if your behavior is cyclic, this is relatively normal.
Fix the construction problems first (structure: messages of the SID that a behavior never sends or receives, missing start states, transitions without partner or message), then check again. The other findings are often consequences of them: ignore them until there are no construction problems.
```

## Where to go next

- `sisi.html(result, title)` gives the results as a web page, `sisi.subjectsCsv(result)` as a table; both return the
  text, ready to write to a file.
- The README on [validation and SiSi](../README.md#features).
- [Working together on a model](WORKING_TOGETHER.md): several people, git, and servers.
