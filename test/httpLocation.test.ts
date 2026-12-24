// Models on a server, as alps.java.api's HttpLocationTest: against a small imitation of a triple store (Graph Store
// Protocol) that can misbehave. The last part is particular to fetch and to browsers.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Alps,
  ConcurrentChangeError,
  Credentials,
  HttpLocation,
  Links,
  PassDocument,
  RdfFormat,
  Subject,
  formatFromFileName,
  modelLocation,
  openDocument,
  setLogger,
} from "../src/node.js";

const GRAPH = "http://example.org/m?a=b&c#x y";
const COMMENT = "<http://example.org/m#Customer> <http://www.w3.org/2000/01/rdf-schema#comment>";
const ENOENT = { code: "ENOENT" };

let server: Server;
let base: string;
/** Stored models as N-Triples lines, by request URL. */
let models: Map<string, string[]>;
let requests: string[];
let received: IncomingMessage[];
let etags: boolean;
/** The Authorization header the server wants. */
let login: string | undefined;
let putStatus: number;
let beforePut: () => void;
let afterPut: () => void;
let rewritesValues: boolean;
let plainFiles: Map<string, string>;

beforeEach(async () => {
  models = new Map();
  requests = [];
  received = [];
  etags = false;
  login = undefined;
  putStatus = 204;
  beforePut = afterPut = () => undefined;
  rewritesValues = false;
  plainFiles = new Map();
  server = createServer((req, res) => {
    handle(req, res).catch((e) => answer(res, 599, "text/plain", String(e)));
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await stop();
});

function stop(): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const key = req.url!;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const auth = req.headers.authorization;
  requests.push(`${req.method} ${key}${auth === undefined ? "" : " [login]"}`);
  received.push(req);
  if (key.startsWith("/moved")) {
    res.setHeader("Location", base + key.slice(6));
    answer(res, 307);
  } else if (key.startsWith("/loop")) {
    res.setHeader("Location", key);
    answer(res, 302);
  } else if (login !== undefined && login !== auth) {
    answer(res, 401, "text/html", "<html>login</html>");
  } else if (req.method === "PUT") {
    beforePut();
    const expected = req.headers["if-match"];
    if (expected !== undefined && expected !== etag(key)) {
      answer(res, 412, "text/plain", "changed");
    } else if (putStatus !== 204) {
      answer(res, putStatus, "text/plain", "disk\nfull");
    } else {
      await put(key, Buffer.concat(chunks), req.headers["content-type"]);
      answer(res, 204);
    }
  } else if (plainFiles.has(key)) {
    answer(res, 200, "text/plain; charset=utf-8", plainFiles.get(key));
  } else if (models.has(key)) {
    if (etags) res.setHeader("ETag", etag(key));
    // a triple store keeps no order
    const lines = models.get(key)!.map((line) => [Math.random(), line] as const).sort((a, b) => a[0] - b[0]);
    answer(res, 200, "application/n-triples", lines.map(([, line]) => line + "\n").join(""));
  } else {
    answer(res, 404, "text/plain", "no such graph");
  }
}

function answer(res: ServerResponse, status: number, type?: string, text = ""): void {
  if (type) res.setHeader("Content-Type", type);
  res.writeHead(status).end(text);
}

function etag(key: string): string {
  return models.has(key) ? JSON.stringify(Buffer.from(models.get(key)!.join("\n")).toString("base64url")) : '"none"';
}

async function put(key: string, body: Buffer, type: string | undefined): Promise<void> {
  expect(type).toBe("text/turtle; charset=utf-8");
  const doc = await PassDocument.parse(new Uint8Array(body), { format: RdfFormat.TURTLE, baseIri: "http://example.org/m" });
  let lines = (await doc.serialize(RdfFormat.N_TRIPLES, Links.AS_STATED)).trim();
  if (rewritesValues) {   // as Oxigraph does
    lines = lines.replaceAll('"PT0H30M"', '"PT30M"').replaceAll("XMLSchema#positiveInteger", "XMLSchema#integer");
  }
  models.set(key, lines.split("\n"));
  afterPut();
}

function graph(): HttpLocation {
  return HttpLocation.graph(`${base}/ds/data`, GRAPH);
}

async function stored(): Promise<PassDocument> {
  const doc = PassDocument.create("http://example.org/m");
  doc.createProcessModel("M").createLayer("L").createSubject("Customer").setLabel("Customer", "en");
  await doc.saveAs(graph());
  requests = [];
  received = [];
  return doc;
}

function customer(doc: PassDocument): Subject {
  return doc.elementById("Customer", Subject)!;
}

/** Someone else adds a statement to the only stored model. */
function changeByOther(): void {
  const [[key, lines]] = models;
  models.set(key, [...lines, `${COMMENT} "other" .`]);
}

/** The error a promise is rejected with. */
async function errorOf(promise: Promise<unknown>): Promise<Error> {
  const e = await promise.then(() => undefined, (error: unknown) => error);
  expect(e).toBeInstanceOf(Error);
  return e as Error;
}

describe("models on a server, as in Java", () => {
  it("opens, edits and saves back", async () => {
    const first = await stored();
    const address = graph().name;
    expect(address).toBe(`${base}/ds/data?graph=http%3A%2F%2Fexample.org%2Fm%3Fa%3Db%26c%23x%20y`);
    const doc = await openDocument(address);       // the address alone, as in a configuration file
    expect(doc.contentHash()).toBe(first.contentHash());
    await doc.save();
    expect(requests, "nothing to save: no request but the one of open").toHaveLength(1);
    customer(doc).setLabel("Client", "en");
    await doc.save();
    customer(doc).setLabel("Kunde", "de");
    await doc.save();
    expect(customer(await openDocument(address)).labels.get("en")).toBe("Client");
    expect(customer(await openDocument(address)).labels.get("de")).toBe("Kunde");
  });

  it.each([false, true])("never overwrites the changes of others (ETag: %s)", async (withEtags) => {
    etags = withEtags;
    await stored();
    const mine = await PassDocument.open(graph());
    const other = await PassDocument.open(graph());
    customer(other).setLabel("Kunde", "de");
    await other.save();
    customer(mine).setLabel("Client", "en");
    requests = [];
    await expect(mine.save()).rejects.toThrow(ConcurrentChangeError);
    expect(requests.filter((r) => r.startsWith("PUT"))).toEqual([]);
    const r = await mine.mergeWithStored();
    expect(r.clean, r.conflicts.join("\n")).toBe(true);
    await r.merged.save();
    expect(Object.fromEntries(customer(await PassDocument.open(graph())).labels)).toEqual({ en: "Client", de: "Kunde" });
  });

  it("closes the gap between check and write with an ETag", async () => {
    etags = true;
    await stored();
    const mine = await PassDocument.open(graph());
    customer(mine).setLabel("Client", "en");
    beforePut = changeByOther;   // someone else saves after the check, right before the write
    await expect(mine.save()).rejects.toThrow(ConcurrentChangeError);
    expect([...models.values()][0].join("\n"), "the other change is still there").toContain("#comment");
    beforePut = () => undefined;
    await (await mine.mergeWithStored()).merged.save();
    expect(customer(await PassDocument.open(graph())).label).toBe("Client");
  });

  it("does not take values rewritten by the server for a change", async () => {
    rewritesValues = true;
    await stored();
    const doc = await PassDocument.open(graph());
    const duration = Alps.hasSimpleSimDurationMeanValue;
    customer(doc).setValue(duration, "PT0H30M", "http://www.w3.org/2001/XMLSchema#dayTimeDuration");
    await doc.save();
    expect(customer(doc).value(duration), "the document itself stays as it is").toBe("PT0H30M");
    customer(doc).setLabel("Client", "en");
    await doc.save();
    expect(customer(await PassDocument.open(graph())).value(duration)).toBe("PT30M");

    // But a change by someone else right after the write is one, and the next save notices it
    afterPut = changeByOther;
    customer(doc).setLabel("Buyer", "en");
    await doc.save();
    afterPut = () => undefined;
    customer(doc).setLabel("Kunde", "de");
    await expect(doc.save()).rejects.toThrow(ConcurrentChangeError);
    await (await doc.mergeWithStored()).merged.save();
    expect([...models.values()][0].join("\n")).toContain("#comment");
  });

  it("tells missing and deleted models", async () => {
    await expect(PassDocument.open(graph())).rejects.toMatchObject(ENOENT);
    await stored();
    const doc = await PassDocument.open(graph());
    customer(doc).setLabel("Client", "en");
    models.clear();
    await expect(doc.save()).rejects.toThrow(ConcurrentChangeError);
    await expect(doc.mergeWithStored()).rejects.toMatchObject(ENOENT);
    await doc.saveAs(doc.location!);
    expect(customer(await PassDocument.open(graph())).label).toBe("Client");
  });

  it("sends and protects logins", async () => {
    await stored();
    login = `Basic ${Buffer.from("müller:geheim", "utf8").toString("base64")}`;
    await expect(PassDocument.open(graph())).rejects.toThrow(/login.*401/);
    const known = graph().withCredentials(Credentials.basic("müller", "geheim"));
    const doc = await PassDocument.open(known);
    customer(doc).setLabel("Client", "en");
    await doc.save();
    const wrong = await errorOf(PassDocument.open(graph().withCredentials(Credentials.bearer("secret-token"))));
    expect(String(wrong)).not.toContain("secret-token");
    expect(String(known)).not.toContain("geheim");

    // Asked for once per operation, so a token can be renewed
    let asked = 0;
    const renewed = await PassDocument.open(graph().withCredentials(async () => {
      asked++;
      return login;
    }));
    customer(renewed).setLabel("Kunde", "de");
    await renewed.save();
    expect(asked).toBe(2);

    // Never over plain HTTP to another computer, and not in an address
    const elsewhere = HttpLocation.at("http://models.example.org/m.ttl").withCredentials(Credentials.bearer("t"));
    await expect(PassDocument.open(elsewhere)).rejects.toThrow(/plain HTTP/);
    for (const address of ["https://user:geheim@example.org/m.ttl", "https://user:gehe im@example.org/m.ttl",
      "https://user:gehe/im@example.org/m.ttl", "https://user:gehe#im@example.org/m.ttl", "https:/user:geheim@example.org/m"]) {
      let message = "";
      try {
        modelLocation(address);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, address).not.toBe("");
      expect(message).not.toContain("gehe");
    }
    expect(() => modelLocation("https://user:geheim@example.org/m.ttl")).toThrow(/use credentials/);
    expect(() => Credentials.basic("a:b", "c")).toThrow(/colon/);
  });

  it("follows redirects only without a login", async () => {
    await stored();
    const moved = `${base}/moved${graph().name.slice(base.length)}`;
    expect(customer(await openDocument(moved)).label).toBe("Customer");
    requests = [];
    await expect(PassDocument.open(HttpLocation.at(moved).withCredentials(Credentials.bearer("t"))))
      .rejects.toThrow(/another address/);
    expect(requests).toHaveLength(1);
    // Writing is never redirected
    const doc = await openDocument(moved);
    customer(doc).setLabel("Client", "en");
    await expect(doc.save()).rejects.toThrow(/another address/);
    expect(doc.hasUnsavedChanges).toBe(true);
    await expect(openDocument(`${base}/loop`)).rejects.toThrow(/another address/);
  });

  it("explains errors of the server", async () => {
    await stored();
    const doc = await PassDocument.open(graph());
    customer(doc).setLabel("Client", "en");
    putStatus = 500;
    await expect(doc.save()).rejects.toThrow(/HTTP 500.*disk full$/);
    expect(doc.hasUnsavedChanges).toBe(true);
    putStatus = 204;
    await doc.save();
    expect(doc.hasUnsavedChanges).toBe(false);
    plainFiles.set("/page", "<html><body>Welcome</body></html>");
    await expect(openDocument(`${base}/page`)).rejects.toThrow();
    await stop();
    // with the system's reason: "ECONNREFUSED", or "other side closed" if a kept connection ends at that moment
    await expect(PassDocument.open(graph())).rejects.toThrow(/^No answer from http\S+: \S/);
  });

  it("reads model files from any server", async () => {
    // Servers of plain files send "text/plain": the name tells the format, as for a file
    const doc = await stored();
    for (const name of ["/a/model.ttl", "/a/model.owl", "/a/model.nt", "/a/model.jsonld"]) {
      plainFiles.set(`${name}?raw=1`, await doc.serialize(formatFromFileName(name)!));
      expect((await openDocument(`${base}${name}?raw=1`)).contentHash(), name).toBe(doc.contentHash());
    }
    expect(HttpLocation.at("https://example.org/model.owl").format).toBe(RdfFormat.RDF_XML);
    expect(HttpLocation.at("https://example.org/model.ttl").format).toBe(RdfFormat.CANONICAL_TURTLE);
    expect(HttpLocation.graph("https://example.org/data.owl", "http://x/y").format).toBe(RdfFormat.CANONICAL_TURTLE);
    expect(graph().withFormat(RdfFormat.N_TRIPLES).format).toBe(RdfFormat.N_TRIPLES);
    expect(HttpLocation.graph("https://example.org/sparql?ds=1", "http://x/y").name
      .endsWith("/sparql?ds=1&graph=http%3A%2F%2Fx%2Fy")).toBe(true);
    for (const bad of ["https://", "https:///m.ttl", "https://example.org/a b", "https://example.org/m#part",
      "ftp://example.org/m", "http://my_server/m", "http://127.1/m", "http://h/%zz", "http://h/a|b", "http://h/a\\b"]) {
      expect(() => HttpLocation.at(bad), bad).toThrow(/Not a valid/);
    }
    for (const good of ["HTTP://H/m", "http://h", "http://h?x=[1]", "http://h./ü/%C3%BC", "http://[::1]:80/m", "http://127.0.0.1:/m"]) {
      expect(HttpLocation.at(good).name).toBe(good);
    }
  });
});

describe("models on a server, with fetch", () => {
  it("writes the same graph addresses as Java", () => {
    expect(HttpLocation.graph("http://h/s", "a!~'()*-_.;/ü €").name)
      .toBe("http://h/s?graph=a%21%7E%27%28%29*-_.%3B%2F%C3%BC%20%E2%82%AC");
  });

  it("does not show credentials that cannot be sent", async () => {
    for (const token of ["secret\ntoken", "secret\n", "secret\u20ac"]) {
      const e = await errorOf(PassDocument.open(graph().withCredentials(Credentials.bearer(token))));
      expect(e.message).toMatch(/cannot be sent/);
      expect(e.cause).toBeUndefined();
      expect(e.stack).not.toContain("secret");
    }
    expect(requests).toEqual([]);
  });

  it("asks for uncompressed answers and no cached ones", async () => {
    await stored();
    await PassDocument.open(graph());
    expect(received[0].headers["accept-encoding"], "a compressed answer has another ETag").toBe("identity");
    expect(received[0].headers["cache-control"]).toBe("no-cache");
    expect(received[0].headers.accept!.length, "a longer one makes a browser ask first").toBeLessThanOrEqual(128);
  });

  it("notices the change when two documents save to one graph at the same time", async () => {
    await stored();
    const docs = [await PassDocument.open(graph()), await PassDocument.open(graph())];
    customer(docs[0]).setLabel("Client", "en");
    customer(docs[1]).setLabel("Kunde", "de");
    const results = await Promise.allSettled(docs.map((d) => d.save()));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentChangeError);
  });

  it("reports the issues of a stored model once", async () => {
    const warnings: string[] = [];
    setLogger({ debug: () => undefined, info: () => undefined, warn: (m) => warnings.push(m) });
    try {
      plainFiles.set("/m.nt", `${COMMENT} "x"^^<http://www.w3.org/2001/XMLSchema#integer> .\n`);
      expect((await openDocument(`${base}/m.nt`)).loadIssues).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      // nor do saving, noticing a change and reading both states for a merge
      const doc = await stored();
      customer(doc).setValue(Alps.hasSimpleSimDurationMeanValue, "P1DT", "http://www.w3.org/2001/XMLSchema#dayTimeDuration");
      await doc.save();
      const mine = await PassDocument.open(graph());
      changeByOther();
      customer(mine).setLabel("Client", "en");
      warnings.length = 0;
      await expect(mine.save()).rejects.toThrow(ConcurrentChangeError);
      expect(warnings).toEqual([]);
      await mine.mergeWithStored();
      expect(warnings.filter((w) => !w.startsWith("Loaded a document")), "only the merged document's own").toEqual([]);
      expect(warnings.length).toBeLessThanOrEqual(1);
    } finally {
      setLogger(undefined);
    }
  });

  it("uses the hash of the bytes for a model without a canonical form", async () => {
    plainFiles.set("/m.nt", `<urn:a> <urn:p> _:b .\n<urn:b> <urn:p> _:b .\n`);
    expect((await HttpLocation.at(`${base}/m.nt`).read()).revision).toMatch(/^bytes:[0-9a-f]{64}$/);
  });

  it("never follows a redirect from https to http", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return new Response(null, { status: 302, headers: { Location: "http://example.org/m.ttl" } });
    });
    await expect(openDocument("https://example.org/m.ttl")).rejects.toThrow(/another address: http:\/\/example.org/);
    expect(asked).toEqual(["https://example.org/m.ttl"]);
  });

  it("works with what a browser shows", async () => {
    // A browser hides where a redirect points; following it is a second request
    const asked: RequestInit[] = [];
    let end = "https://example.org/other.ttl";
    vi.stubGlobal("document", {});
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      asked.push(init);
      const response = new Response("<urn:a> <urn:p> <urn:b> .", { headers: { "Content-Type": "text/turtle" } });
      return Object.defineProperties(response, init.redirect === "manual"
        ? { type: { value: "opaqueredirect" }, status: { value: 0 } } : { redirected: { value: true }, url: { value: end } });
    });
    const location = HttpLocation.at("https://example.org/m.ttl");
    expect((await PassDocument.open(location)).rawGraph.size).toBe(1);
    expect(asked.map((i) => i.redirect)).toEqual(["manual", "follow"]);
    expect(asked.every((i) => i.credentials === "omit" && i.cache === "no-store")).toBe(true);
    expect(Object.keys(asked[0].headers!), "others need the server's permission").toEqual(["Accept"]);
    end = "http://example.org/other.ttl";
    await expect(PassDocument.open(location)).rejects.toThrow(/another address/);
    asked.length = 0;
    await expect(PassDocument.open(location.withCredentials(Credentials.bearer("t")))).rejects.toThrow(/browser does not show/);
    expect(asked).toHaveLength(1);

    vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
    await expect(PassDocument.open(location)).rejects.toThrow(/^No answer from .*Failed to fetch.*CORS/);
    vi.stubGlobal("fetch", async () => { throw new DOMException("signal timed out", "TimeoutError"); });
    await expect(PassDocument.open(location)).rejects.toThrow(/not complete within 60 seconds/);
  });
});
