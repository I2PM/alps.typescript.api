// Real triple stores, as alps.java.api's RealServersTest. Set ALPS_SERVERS to their Graph Store Protocol addresses,
// separated by ';', each optionally followed by |user|password:
// http://localhost:7878/store;http://localhost:3032/ds/data|user|password. Every test writes a new graph urn:uuid:...;
// use test servers. The model comes from the conformance suite.

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Alps,
  ConcurrentChangeError,
  Credentials,
  HttpLocation,
  PassDocument,
  loadDocument,
} from "../src/node.js";

const SUITE = [process.env.ALPS_CONFORMANCE, join(import.meta.dirname, "..", "..", "alps.conformance")]
  .find((p) => p && existsSync(join(p, "FORMAT.md")));
const servers = (process.env.ALPS_SERVERS ?? "").split(";").filter((s) => s.trim()).map((s) => {
  const [address, user, password] = s.trim().split("|");
  return { address, credentials: password === undefined ? undefined : Credentials.basic(user, password) };
});

describe.skipIf(!servers.length)("real servers", () => {
  it.skipIf(!SUITE).each(servers)("saves, merges and notices changes: $address", async ({ address, credentials }) => {
    let graph = HttpLocation.graph(address, `urn:uuid:${randomUUID()}`);
    if (credentials) graph = graph.withCredentials(credentials);
    await expect(PassDocument.open(graph)).rejects.toMatchObject({ code: "ENOENT" });
    const model = await loadDocument(join(SUITE!, "models", "basic", "order-process.ttl"));
    await model.saveAs(graph);
    const mine = await PassDocument.open(graph);
    expect(mine.elements().length).toBe(model.elements().length);
    expect(mine.validate().issues).toEqual(model.validate().issues);

    // Saving again and again, with values a store may rewrite
    const [m] = mine.processModels;
    for (const value of ["PT0H30M", "PT90M", "P1DT"]) {
      m.setValue(Alps.hasSimpleSimDurationMeanValue, value, "http://www.w3.org/2001/XMLSchema#dayTimeDuration");
      m.setLabel(`läbel €😀 "${value}"\n`, "de-at");
      await mine.save();
    }
    const other = await PassDocument.open(graph);
    expect(other.processModels[0].labels.get("de-AT")).toBe('läbel €😀 "P1DT"\n');
    other.processModels[0].setLabel("Other", "fr");
    await other.save();
    m.setLabel("Mine", "nl");
    await expect(mine.save()).rejects.toThrow(ConcurrentChangeError);
    const r = await mine.mergeWithStored();
    expect(r.clean, r.conflicts.join("\n")).toBe(true);
    await r.merged.save();
    const [end] = (await PassDocument.open(graph)).processModels;
    expect(end.labels.get("nl")).toBe("Mine");
    expect(end.labels.get("fr")).toBe("Other");
  }, 60_000);

  it.each(servers.filter((s) => s.credentials))("refuses wrong logins: $address", async ({ address }) => {
    const graph = HttpLocation.graph(address, "urn:x-none");
    for (const location of [graph, graph.withCredentials(Credentials.basic("nobody", "wrong"))]) {
      await expect(PassDocument.open(location)).rejects.toThrow(/login/);
    }
  });
});
