# Getting started with alps.typescript.api

This tutorial builds a small PASS process model in code, saves it, loads it again, reads and changes it, checks it
for mistakes and walks through it the way a workflow engine would. It takes about 15 minutes. The complete program
is [getting-started.ts](../examples/getting-started.ts). A test runs it on every build, so the code and the output
shown here are always up to date.

The same tutorial exists for the other PASS libraries, with the same model and the same output:
[Java](https://github.com/I2PM/alps.java.api/blob/master/docs/GETTING_STARTED.md),
[Python](https://github.com/I2PM/alps.python.api/blob/main/docs/GETTING_STARTED.md),
[C#](https://github.com/I2PM/alps.net.api/blob/main/v2/docs/GETTING_STARTED.md) and
[Rust](https://github.com/I2PM/alps.rust.api/blob/main/docs/GETTING_STARTED.md).

## 1. Get the library

You need Node.js 22.18 or later. Install the package from the
[release](https://github.com/I2PM/alps.typescript.api/releases/tag/v1.1.1), as described in the
[README](../README.md#installing):

```sh
npm install https://github.com/I2PM/alps.typescript.api/releases/download/v1.1.1/alps-typescript-api-1.1.1.tgz
```

Save the program as `getting-started.ts` in the same folder and run it. Node.js runs TypeScript files directly:

```sh
node getting-started.ts
```

Everything below is imported from `alps-typescript-api/node`, the package with the functions for files. The
program starts with:

```ts
import { join } from "node:path";
import {
  loadDocument, saveDocument, PassDocument, State, StateKind, Subject, SubjectBehavior, Transition,
} from "alps-typescript-api/node";
```

and the code below runs in an `async` function with a `folder` for the files. In a browser, import from
`alps-typescript-api` instead (see step 4).

## 2. The parts of a PASS model

A PASS model describes a process as **subjects** (the actors, such as a customer and a shop) that exchange
**messages**. Each subject has a **behavior**: **states** connected by **transitions**. There are three main kinds of
states: in a *send* state the subject sends a message, in a *receive* state it waits for one, and in a *do* state it
does something on its own.

In the library, these parts contain each other:

```
PassDocument                  a file
└─ ProcessModel               a process
   └─ ModelLayer              a layer of the model (ALPS); simple models have one
      ├─ Subject              an actor
      │  └─ SubjectBehavior   what the subject does
      │     ├─ State
      │     └─ Transition     from one state to another
      ├─ MessageSpecification a kind of message
      └─ MessageExchange      who sends which message to whom
```

Every element is created by the element that contains it, and every element has an ID (`hasModelComponentID`)
that you choose when you create it.

## 3. Create a model

A customer orders something from a shop, and the shop delivers it. First the document, the model, its layer, the two
subjects and the two kinds of message:

<!-- snippet: create -->
```ts
const doc = PassDocument.create("http://example.org/order");
const model = doc.createProcessModel("OrderProcess");
const layer = model.createLayer("BaseLayer");
layer.priority = 1;

const customer = layer.createSubject("Customer");
customer.setLabel("Customer", "en");
customer.setLabel("Kunde", "de");
customer.isStartSubject = true;
const shop = layer.createSubject("Shop");
shop.setLabel("Shop", "en");

const order = layer.createMessageSpecification("Order");
order.setLabel("Order", "en");
const delivery = layer.createMessageSpecification("Delivery");
delivery.setLabel("Delivery", "en");
```

The base IRI (`http://example.org/order`) names the model on the web; each element gets an IRI made of it and the ID.
Labels are the names that people see, in as many languages as you like. The start subject is the one that begins
the process. Simple values such as the priority or the start subject are properties: you read and set them directly.

Then the behaviors. The customer sends the order, waits for the delivery and is done; the shop waits for an order,
sends the delivery and is done:

<!-- snippet: behaviors -->
```ts
const customerBehavior = customer.createBaseBehavior("SBD_Customer");
const sendOrder = customerBehavior.createState("SendOrder", StateKind.SEND);    // the first state is the initial state
const awaitDelivery = customerBehavior.createState("AwaitDelivery", StateKind.RECEIVE);
const enjoy = customerBehavior.createState("Enjoy", StateKind.DO);
enjoy.isEndState = true;
customerBehavior.createTransition("OrderSent", sendOrder, awaitDelivery).setMessage(shop, order);
customerBehavior.createTransition("DeliveryReceived", awaitDelivery, enjoy).setMessage(shop, delivery);

const shopBehavior = shop.createBaseBehavior("SBD_Shop");
const awaitOrder = shopBehavior.createState("AwaitOrder", StateKind.RECEIVE);
const sendDelivery = shopBehavior.createState("SendDelivery", StateKind.SEND);
const done = shopBehavior.createState("Done", StateKind.DO);
done.isEndState = true;
shopBehavior.createTransition("OrderReceived", awaitOrder, sendDelivery).setMessage(customer, order);
shopBehavior.createTransition("DeliverySent", sendDelivery, done).setMessage(customer, delivery);
```

A transition gets its kind from its source state: leaving a send state, it is a send transition.
`setMessage(partner, message)` says what is sent or received and with whom. It also creates the matching message
exchange (such as "Customer sends Order to Shop"), so you never write those by hand.

## 4. Save it

<!-- snippet: save -->
```ts
await saveDocument(doc, join(folder, "order-process.owl"));     // RDF/XML, as the PASS tools write it
await saveDocument(doc, join(folder, "order-process.ttl"));     // the same model in Turtle
```

The format is taken from the file extension: `.owl`, `.rdf` and `.xml` for RDF/XML, `.ttl` for Turtle, `.jsonld` for
JSON-LD and `.nt` for N-Triples. The `.owl` file opens in the other PASS tools, such as the
[Visio add-in](https://github.com/I2PM/ALPS-Visio-Add-In).

Saving and loading are asynchronous: `await` them. Everything else (creating, reading, editing, validating) is not.
Without files, for example in a browser, `await doc.serialize(RdfFormat.TURTLE)` gives the text, and
`await PassDocument.parse(text, { name: "model.owl" })` reads it.

## 5. Load a model and read it

Loading works the same for any of the formats. This walks through every subject, its states and their transitions:

<!-- snippet: read -->
```ts
const loaded = await loadDocument(join(folder, "order-process.owl"));
for (const m of loaded.processModels) {
  for (const subject of m.subjects) {
    console.log(`Subject ${subject.label ?? "?"}` + (subject.isStartSubject ? " (start subject)" : ""));
    for (const state of subject.baseBehavior?.states ?? []) {
      console.log(`  ${state.kind} state ${state.id ?? "?"}`
        + (state.isInitialState ? " [initial]" : "")
        + (state.isEndState ? " [end]" : ""));
      for (const t of state.outgoingTransitions) {
        const message = t.messageType?.label;
        const partner = t.partner?.label;
        console.log(`    ${t.kind} -> ${t.target?.id ?? "?"}`
          + (message !== undefined ? `, message ${message}` : "")
          + (partner !== undefined ? `, partner ${partner}` : ""));
      }
    }
  }
}
```

```text
Subject Customer (start subject)
  RECEIVE state AwaitDelivery
    RECEIVE -> Enjoy, message Delivery, partner Shop
  DO state Enjoy [end]
  SEND state SendOrder [initial]
    SEND -> AwaitDelivery, message Order, partner Shop
Subject Shop
  ...
```

Values that a model may lack are `undefined`: a subject without a label, a transition without a target. `?.` and
`??` handle them. `label` gives the English label if there is one, else the label without a language, else the
first one. Kinds are enums whose values are their names, such as `"SEND"`, so they print as they are.

Lists of elements are sorted by IRI, here by ID: the same order every time and in every PASS library, but not the
order of the process. Sort them yourself if you need another order, for example by label. To follow the process,
start at the initial state and follow the transitions, as in step 9.

## 6. Find elements

Every element can be found by its ID. `elementById` returns a `PassElement`, and `as Subject` tells TypeScript
which kind you expect:

<!-- snippet: find -->
```ts
const found = loaded.elementById("Customer") as Subject;
for (const [language, text] of found.labels) console.log(`${language}: ${text}`);
for (const exchange of loaded.processModels[0].messageExchanges) {
  console.log(`${exchange.messageType?.label ?? "?"} from ${exchange.sender?.label ?? "?"}`
    + ` to ${exchange.receiver?.label ?? "?"}`);
}
```

```text
de: Kunde
en: Customer
Delivery from Shop to Customer
Order from Customer to Shop
```

The cast is not checked. The element is of the right class, so if you are not sure what an ID names, check it with
`instanceof Subject` first. The two message exchanges were created by `setMessage` in step 3.
`loaded.elements(Subject)` lists all elements of one kind.

## 7. Check the model for mistakes

Suppose the shop should check its stock before it delivers. Add the new state, but don't connect it yet, and
validate the model:

<!-- snippet: validate -->
```ts
const shopSbd = loaded.elementById("SBD_Shop") as SubjectBehavior;
const checkStock = shopSbd.createState("CheckStock", StateKind.DO);   // not connected yet
let report = loaded.validate();
console.log(`conforms: ${report.conforms}`);
for (const issue of report.issues) {
  console.log(`${issue.severity} ${issue.rule}: ${issue.message}`);
}
```

```text
conforms: true
WARNING state-dead-end: State 'CheckStock': has no outgoing transition and is not an end state
WARNING state-unreachable: State 'CheckStock': cannot be reached from the initial state of its behavior
INFO behavior-priority: SubjectBehavior 'SBD_Customer': A behavior should have exactly one priority number
INFO behavior-priority: SubjectBehavior 'SBD_Shop': A behavior should have exactly one priority number
```

Each finding has a severity, a rule name and a message:

- `ERROR`: the model breaks a rule of PASS, for example a state that is both a send state and an end state. A model
  *conforms* if it has no errors.
- `WARNING`: probably a mistake, or something unfinished, like the new state here.
- `INFO`: unusual, but it may be intended. Here: the behaviors have no priority number, which only matters for models
  with several behaviors per subject.

Validation only reads the model; it never changes it. With `ValidationOptions` you choose checks, switch rules off,
and validate automatically on loading or saving; the [README](../README.md#quick-start) shows an example.

## 8. Change the model

Now connect the new state: the transition `OrderReceived` leads to it instead, and a new transition leads on to
sending the delivery. Then validate again and save:

<!-- snippet: fix -->
```ts
const orderReceived = loaded.elementById("OrderReceived") as Transition;
const sendDeliveryState = orderReceived.target as State;
orderReceived.target = checkStock;
shopSbd.createTransition("StockChecked", checkStock, sendDeliveryState);
report = loaded.validate();
console.log(`conforms: ${report.conforms}, issues: ${report.issues.length}`);
await saveDocument(loaded, join(folder, "order-process.owl"));
```

```text
conforms: true, issues: 2
```

The two warnings are gone; the two `INFO` findings remain. Changes keep the model consistent: setting `target`
replaces the old target in every form the file states it, and `element.delete()` removes an element with everything
that only exists for it (a deleted state takes its transitions along, a deleted subject its behaviors and message
exchanges).

## 9. Walk through the process

A program that reads a model many times, such as a workflow engine or a simulator, takes a **snapshot**: an
immutable copy of the model as plain objects that point to each other directly. This starts each subject at its
initial state and follows the transitions to the end. For each message sent on the way, it also finds where the
message is received:

<!-- snippet: snapshot -->
```ts
const snapshot = loaded.processModels[0].snapshot();
for (const subject of snapshot.subjects) {
  let state = subject.baseBehavior!.initialState!;
  let path = `${subject.name}: ${state.name}`;
  while (!state.isEndState) {
    const t = state.outgoingTransitions[0];
    if (t.isSend) {
      for (const receive of snapshot.matchingReceives(t)) {
        console.log(`${t.messageType!.name} is received by ${receive.behavior!.subject!.name}`
          + ` in ${receive.source!.name}`);
      }
    }
    state = t.target!;
    path += ` -> ${state.name}`;
  }
  console.log(path);
}
```

```text
Order is received by Shop in AwaitOrder
Customer: SendOrder -> AwaitDelivery -> Enjoy
Delivery is received by Customer in AwaitDelivery
Shop: AwaitOrder -> CheckStock -> SendDelivery -> Done
```

`name` is the element's ID. Here every state has one way out, so the walk takes the first transition; a real engine
would choose among them. A snapshot does not follow later changes to the document: take a new one after editing.

## The complete output

<!-- output -->
```text
Subject Customer (start subject)
  RECEIVE state AwaitDelivery
    RECEIVE -> Enjoy, message Delivery, partner Shop
  DO state Enjoy [end]
  SEND state SendOrder [initial]
    SEND -> AwaitDelivery, message Order, partner Shop
Subject Shop
  RECEIVE state AwaitOrder [initial]
    RECEIVE -> SendDelivery, message Order, partner Customer
  DO state Done [end]
  SEND state SendDelivery
    SEND -> Done, message Delivery, partner Customer
de: Kunde
en: Customer
Delivery from Shop to Customer
Order from Customer to Shop
conforms: true
WARNING state-dead-end: State 'CheckStock': has no outgoing transition and is not an end state
WARNING state-unreachable: State 'CheckStock': cannot be reached from the initial state of its behavior
INFO behavior-priority: SubjectBehavior 'SBD_Customer': A behavior should have exactly one priority number
INFO behavior-priority: SubjectBehavior 'SBD_Shop': A behavior should have exactly one priority number
conforms: true, issues: 2
Order is received by Shop in AwaitOrder
Customer: SendOrder -> AwaitDelivery -> Enjoy
Delivery is received by Customer in AwaitDelivery
Shop: AwaitOrder -> CheckStock -> SendDelivery -> Done
```

## Where to go next

- **Your own models.** Load a model from the Visio add-in or another PASS tool with `await loadDocument(path)` and
  print it as in step 5. Models with several layers, extensions and interface subjects are described in the
  [README](../README.md#features).
- **Everything else in a model.** Properties without a typed getter, such as SimpleSim values or the 2D layout, are
  read and written by IRI: `state.value(Alps.hasSimpleSimDurationMeanValue)`, `state.setValue(...)`,
  `subject.related(...)`. See the [README](../README.md#quick-start).
- **Simulation and the model check.** `sisi.runSisi(model)` computes times, chances and costs (SimpleSim), and
  `sisi.modelCheck(model)` runs the model check of the Visio add-in, see the [README](../README.md#features).
- **Files from other tools.** Invalid IRIs and values are repaired or kept and reported, see the
  [README](../README.md#features).
