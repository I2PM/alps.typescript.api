// The program of docs/WORKING_TOGETHER.md, complete. Run it with a folder for its files (default: the current folder):
//   node examples/working-together.ts [folder]
// The parts between the "// [name]" and "// [/name]" lines are shown in the tutorial; a test checks that they match.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  fileLocation, loadDocument, openDocument, saveDocument, ConcurrentChangeError, Credentials, HttpLocation,
  PassDocument, StateKind, Subject, SubjectBehavior, Transition,
} from "alps-typescript-api/node";

export async function main(folder: string): Promise<void> {
  const file = join(folder, "order-process.ttl");

  // [setup]
  const doc = PassDocument.create("http://example.org/order");
  const layer = doc.createProcessModel("OrderProcess").createLayer("BaseLayer");
  const customer = layer.createSubject("Customer");
  customer.setLabel("Customer", "en");
  const behavior = customer.createBaseBehavior("SBD_Customer");
  const sendOrder = behavior.createState("SendOrder", StateKind.SEND);
  const done = behavior.createState("Done", StateKind.DO);
  done.isEndState = true;
  behavior.createTransition("OrderSent", sendOrder, done)
    .setMessage(layer.createSubject("Shop"), layer.createMessageSpecification("Order"));
  await doc.saveAs(fileLocation(file));
  // [/setup]

  // [open]
  let anna = await openDocument(file);
  let ben = await openDocument(file);

  ben.elementById("Customer", Subject)!.setLabel("Kunde", "de");
  await ben.save();
  console.log("Ben: saved");
  // [/open]

  // [conflict]
  const annasBehavior = anna.elementById("SBD_Customer", SubjectBehavior)!;
  const pay = annasBehavior.createState("Pay", StateKind.DO);
  const orderSent = anna.elementById("OrderSent", Transition)!;
  const end = orderSent.target!;
  orderSent.target = pay;
  annasBehavior.createTransition("Paid", pay, end);
  try {
    await anna.save();
  } catch (e) {
    if (!(e instanceof ConcurrentChangeError)) throw e;
    console.log("Anna: not saved, someone else was faster");
  }
  // [/conflict]

  // [merge]
  let merge = await anna.mergeWithStored();
  console.log(`Anna: merged, conflicts: ${merge.conflicts.length}`);
  anna = merge.merged;
  await anna.save();

  const now = await openDocument(file);
  const labels = [...now.elementById("Customer", Subject)!.labels.values()];
  console.log(`labels: [${labels.join(", ")}]`);
  const states = now.elementById("SBD_Customer", SubjectBehavior)!.states;
  console.log(`states: [${states.map((s) => s.id).join(", ")}]`);
  // [/merge]

  // [collision]
  ben = await openDocument(file);
  ben.elementById("Customer", Subject)!.setLabel("Buyer", "en");
  await ben.save();
  anna.elementById("Customer", Subject)!.setLabel("Client", "en");

  merge = await anna.mergeWithStored();
  for (const conflict of merge.conflicts) {
    console.log(`${conflict.kind}: ${conflict.text.slice(conflict.text.indexOf("base"))}`);
  }
  anna = merge.merged;
  anna.elementById("Customer", Subject)!.setLabel("Client", "en");    // Anna decides
  await anna.save();
  const stored = await openDocument(file);
  console.log(`now: ${stored.elementById("Customer", Subject)!.label}`);
  // [/collision]

  // [hash]
  await saveDocument(anna, join(folder, "order-process.owl"));
  const copy = await loadDocument(join(folder, "order-process.owl"));
  console.log(`same content: ${copy.contentHash() === anna.contentHash()}`);
  // [/hash]
}

/** Shown in the tutorial, but not run: it needs a server. */
export async function onAServer(doc: PassDocument, user: string, password: string): Promise<void> {
  // [server]
  const location = HttpLocation.graph("https://example.org/models/data", "http://example.org/order")
    .withCredentials(Credentials.basic(user, password));
  await doc.saveAs(location);                         // put the model there
  const shared = await openDocument(location);        // and from now on work as with a file
  await shared.save();
  // [/server]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2] ?? ".");
}
