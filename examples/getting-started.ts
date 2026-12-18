// The program of docs/GETTING_STARTED.md, complete. Run it with a folder for its files (default: the current folder):
//   node examples/getting-started.ts [folder]
// The parts between the "// [name]" and "// [/name]" lines are shown in the tutorial; a test checks that they match.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadDocument, saveDocument, PassDocument, State, StateKind, Subject, SubjectBehavior, Transition,
} from "alps-typescript-api/node";

export async function main(folder: string): Promise<void> {
  // [create]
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
  // [/create]

  // [behaviors]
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
  // [/behaviors]

  // [save]
  await saveDocument(doc, join(folder, "order-process.owl"));     // RDF/XML, as the PASS tools write it
  await saveDocument(doc, join(folder, "order-process.ttl"));     // the same model in Turtle
  // [/save]

  // [read]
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
  // [/read]

  // [find]
  const found = loaded.elementById("Customer") as Subject;
  for (const [language, text] of found.labels) console.log(`${language}: ${text}`);
  for (const exchange of loaded.processModels[0].messageExchanges) {
    console.log(`${exchange.messageType?.label ?? "?"} from ${exchange.sender?.label ?? "?"}`
      + ` to ${exchange.receiver?.label ?? "?"}`);
  }
  // [/find]

  // [validate]
  const shopSbd = loaded.elementById("SBD_Shop") as SubjectBehavior;
  const checkStock = shopSbd.createState("CheckStock", StateKind.DO);   // not connected yet
  let report = loaded.validate();
  console.log(`conforms: ${report.conforms}`);
  for (const issue of report.issues) {
    console.log(`${issue.severity} ${issue.rule}: ${issue.message}`);
  }
  // [/validate]

  // [fix]
  const orderReceived = loaded.elementById("OrderReceived") as Transition;
  const sendDeliveryState = orderReceived.target as State;
  orderReceived.target = checkStock;
  shopSbd.createTransition("StockChecked", checkStock, sendDeliveryState);
  report = loaded.validate();
  console.log(`conforms: ${report.conforms}, issues: ${report.issues.length}`);
  await saveDocument(loaded, join(folder, "order-process.owl"));
  // [/fix]

  // [snapshot]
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
  // [/snapshot]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? ".");
}
