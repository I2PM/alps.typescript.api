// The conformance suite (alps.conformance): every model reads as the reference says, and every editing scenario
// writes exactly the expected statements. The suite is found through ALPS_CONFORMANCE, else next to this project.
// Files for features this library does not have yet (validation, snapshots, SiSi) are not compared yet.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Parser, Store } from "n3";
import { describe, expect, it } from "vitest";
import { Links, RdfFormat } from "../src/index.js";
import { modelFiles, runScenario } from "./conformance.js";

const candidates = [process.env.ALPS_CONFORMANCE, join(import.meta.dirname, "..", "..", "alps.conformance")];
const SUITE = candidates.find((c) => c && existsSync(join(c, "FORMAT.md")));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]);
}

describe.skipIf(!SUITE)("conformance suite", () => {
  const suite = SUITE!;
  const models = SUITE ? files(join(suite, "models")).map((f) => relative(join(suite, "models"), f).replaceAll("\\", "/")).sort() : [];
  const scenarios = SUITE ? readdirSync(join(suite, "scenarios")).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).sort() : [];

  it.each(models)("model %s", async (model) => {
    const actual = await modelFiles(join(suite, "models", model));
    for (const [name, text] of actual) {
      const expected = readFileSync(join(suite, "expected", model, name), "utf8");
      expect(text, `${model}: ${name}`).toBe(expected);
    }
  });

  it.each(scenarios)("scenario %s", async (scenario) => {
    const doc = await runScenario(suite, join(suite, "scenarios", `${scenario}.json`));
    for (const [links, suffix] of [[Links.AS_STATED, "as-stated"], [Links.BOTH_DIRECTIONS, "both-directions"]] as const) {
      const expected = statements(readFileSync(join(suite, "expected", "scenarios", `${scenario}.${suffix}.nt`), "utf8"));
      const actual = statements(await doc.serialize(RdfFormat.N_TRIPLES, links));
      expect([...actual].filter((s) => !expected.has(s)), `${scenario}.${suffix}: not expected`).toEqual([]);
      expect([...expected].filter((s) => !actual.has(s)), `${scenario}.${suffix}: missing`).toEqual([]);
    }
  });
});

/** The statements of an N-Triples text, as canonical strings (scenarios create no blank nodes). */
function statements(text: string): Set<string> {
  const store = new Store(new Parser({ format: "application/n-triples" }).parse(text));
  return new Set(store.getQuads(null, null, null, null).map((q) => `${q.subject.value} ${q.predicate.value} ${
    q.object.termType === "Literal" ? JSON.stringify([q.object.value, q.object.language, q.object.datatype.value]) : q.object.value}`));
}
