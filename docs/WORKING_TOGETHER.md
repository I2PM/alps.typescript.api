# Working together on a model

This tutorial shows how several people, or several programs, work on one PASS model without losing each other's
changes: with files, with git, and with a model on a server. It takes about 10 minutes and builds on
[Getting started](GETTING_STARTED.md). The complete program is
[working-together.ts](../examples/working-together.ts); a test runs it on every build.

The same tutorial exists for the other PASS libraries, with the same model and the same output:
[Java](https://github.com/I2PM/alps.java.api/blob/master/docs/WORKING_TOGETHER.md),
[Python](https://github.com/I2PM/alps.python.api/blob/main/docs/WORKING_TOGETHER.md),
[C#](https://github.com/I2PM/alps.net.api/blob/main/v2/docs/WORKING_TOGETHER.md) and
[Rust](https://github.com/I2PM/alps.rust.api/blob/main/docs/WORKING_TOGETHER.md).

To run the program, install the library as in [Getting started](GETTING_STARTED.md#1-get-the-library), save the program
as `working-together.ts` in the same folder, and start it there:

```sh
node working-together.ts
```

It writes its files into the current folder. In the code below, `folder` is this folder and `file` is the path of
`order-process.ttl` in it. Everything is imported from `alps-typescript-api/node`.

## 1. A model to share

A customer sends an order and is done. `saveAs` stores the document at a **location**, here a file:

<!-- snippet: setup -->
```ts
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
```

A `.ttl` file is written in *canonical Turtle*: one statement per line, sorted. Every PASS library writes exactly the
same text for the same model, so changes stay small and easy to compare.

## 2. Two people open it

Anna and Ben open the same file. Ben adds a German label and saves; `save()` writes the model back to where it was
opened:

<!-- snippet: open -->
```ts
let anna = await openDocument(file);
let ben = await openDocument(file);

ben.elementById("Customer", Subject)!.setLabel("Kunde", "de");
await ben.save();
console.log("Ben: saved");
```

```text
Ben: saved
```

## 3. Nobody's work is overwritten

Anna doesn't know about Ben's change. She adds a state *Pay* between sending the order and the end, and saves too:

<!-- snippet: conflict -->
```ts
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
```

```text
Anna: not saved, someone else was faster
```

`save()` noticed that the file is no longer the one Anna opened. It wrote nothing, and Anna's document still has her
changes. The line with `throw e` passes on every other error, such as a full disk.

## 4. Merge both changes

`mergeWithStored()` combines Anna's changes with what is stored now. What either of them added or removed is added or
removed. There is no conflict, because they changed different things, so Anna can save the merged document:

<!-- snippet: merge -->
```ts
let merge = await anna.mergeWithStored();
console.log(`Anna: merged, conflicts: ${merge.conflicts.length}`);
anna = merge.merged;
await anna.save();

const now = await openDocument(file);
const labels = [...now.elementById("Customer", Subject)!.labels.values()];
console.log(`labels: [${labels.join(", ")}]`);
const states = now.elementById("SBD_Customer", SubjectBehavior)!.states;
console.log(`states: [${states.map((s) => s.id).join(", ")}]`);
```

```text
Anna: merged, conflicts: 0
labels: [Kunde, Customer]
states: [Done, Pay, SendOrder]
```

Continue with the merged document afterwards: it knows the state that is stored now.

## 5. When both change the same thing

Now both change the English label, each in their own way. That needs a decision:

<!-- snippet: collision -->
```ts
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
```

```text
VALUE: base: "Customer"@en | ours: "Client"@en | theirs: "Buyer"@en
now: Client
```

The conflict shows what the label was before (`base`), what Anna made of it (`ours`) and what is stored (`theirs`).
The merged document holds both labels until someone decides; setting the label replaces them.

There are three kinds of conflicts:

- `VALUE`: both changed something that can only have one value: a label in one language, the target of a transition,
  the initial state of a behavior, a duration.
- `DELETED`: one deleted an element that the other changed.
- `INVALID`: the merged model breaks a rule of PASS that neither version broke.

## 6. The same model in another format

A model keeps its **content hash**, whatever format it is saved in. Two files with the same hash hold the same model:

<!-- snippet: hash -->
```ts
await saveDocument(anna, join(folder, "order-process.owl"));
const copy = await loadDocument(join(folder, "order-process.owl"));
console.log(`same content: ${copy.contentHash() === anna.contentHash()}`);
```

```text
same content: true
```

`saveDocument` writes a copy: Anna's document still belongs to the `.ttl` file.

## 7. With git

Keep the model as a `.ttl` file in a git repository: then you have its whole history, and every change is a few
readable lines. The library is also git's merge driver for PASS models. Add this line to the file `.gitattributes`
in the repository:

```text
*.ttl text eol=lf merge=pass
```

The library has a command line, `alps`. Install it once on each computer, so that git finds it in every folder, and
tell git how to merge:

```sh
npm install -g https://github.com/I2PM/alps.typescript.api/releases/download/v1.2.0/alps-typescript-api-1.2.0.tgz
git config --global merge.pass.driver "alps merge %O %A %B --path %P"
```

From then on, `git merge` and `git pull` merge models as in steps 4 and 5. If there is a conflict, git marks the file
as usual; the conflicts are listed in comments at its top. Fix the model in any tool, save it, and `git add` it. The
merge button on GitHub or GitLab does not use merge drivers, so merge such branches on your computer.

The same command converts models that are not in Turtle yet:

```sh
alps convert model.owl model.ttl --format canonical
```

In a folder where the library is installed without `-g`, write `npx alps` instead of `alps`.

## 8. On a server

A model can also live on a server that everyone works with: a *triple store* such as
[Apache Jena Fuseki](https://jena.apache.org/documentation/fuseki2/) or
[Oxigraph](https://github.com/oxigraph/oxigraph). Only the location changes; opening, saving, noticing changes and
merging work as with the file above:

<!-- snippet: server -->
```ts
const location = HttpLocation.graph("https://example.org/models/data", "http://example.org/order")
  .withCredentials(Credentials.basic(user, password));
await doc.saveAs(location);                         // put the model there
const shared = await openDocument(location);        // and from now on work as with a file
await shared.save();
```

Without a login, the address alone is enough, for example from a configuration file:
`await openDocument("https://example.org/models/data?graph=http%3A%2F%2Fexample.org%2Forder")`. To try it on your own
computer, start Oxigraph with `oxigraph serve` and use `http://localhost:7878/store`.

This works in a browser too: import from `alps-typescript-api` and open the model with `PassDocument.open(location)`.
What the server must allow for that is in the [README](../README.md#on-a-server).

## The complete output

<!-- output -->
```text
Ben: saved
Anna: not saved, someone else was faster
Anna: merged, conflicts: 0
labels: [Kunde, Customer]
states: [Done, Pay, SendOrder]
VALUE: base: "Customer"@en | ours: "Client"@en | theirs: "Buyer"@en
now: Client
same content: true
```

## Where to go next

- [Checking and simulating a model](CHECK_AND_SIMULATE.md): find the mistakes in a model from another tool, and how long
  the process takes.
- The README on [files and servers](../README.md#files-and-other-places) and on
  [merging](../README.md#merging-models-and-git).
