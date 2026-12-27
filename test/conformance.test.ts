// The conformance suite (alps.conformance): every model reads as the reference says, and every editing scenario
// writes exactly the expected statements. The suite is found through ALPS_CONFORMANCE, else next to this project.
// Every file the suite has for a model is compared (FORMAT.md in alps.conformance); canonical.ttl byte for byte.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Parser, Store } from "n3";
import { describe, expect, it } from "vitest";
import { Links, RdfFormat } from "../src/index.js";
import { mergeCaseFiles, modelFiles, runScenario } from "./conformance.js";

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
    // a refused document has no canonical form
    expect(actual.has("canonical.ttl"), `${model}: canonical.ttl`)
      .toBe(existsSync(join(suite, "expected", model, "canonical.ttl")));
  }, 60_000);   // models/hostile has some that take seconds

  const merges = SUITE && existsSync(join(suite, "merges")) ? readdirSync(join(suite, "merges")).sort() : [];

  it.each(merges)("merge %s", async (name) => {
    const actual = await mergeCaseFiles(join(suite, "merges", name));
    for (const [file, text] of actual) {
      expect(text, `${name}: ${file}`).toBe(readFileSync(join(suite, "expected", "merges", name, file), "utf8"));
    }
    // a refused merge has no merged document
    expect(actual.has("merged.ttl"), `${name}: merged.ttl`).toBe(existsSync(join(suite, "expected", "merges", name, "merged.ttl")));
  });

  it.each(scenarios)("scenario %s", async (scenario) => {
    const doc = await runScenario(suite, join(suite, "scenarios", `${scenario}.json`));
    for (const [links, suffix] of [[Links.AS_STATED, "as-stated"], [Links.BOTH_DIRECTIONS, "both-directions"]] as const) {
      const expected = statements(readFileSync(join(suite, "expected", "scenarios", `${scenario}.${suffix}.nt`), "utf8"));
      const actual = statements(await doc.serialize(RdfFormat.N_TRIPLES, links));
      expect([...actual].filter((s) => !expected.has(s)), `${scenario}.${suffix}: not expected`).toEqual([]);
      expect([...expected].filter((s) => !actual.has(s)), `${scenario}.${suffix}: missing`).toEqual([]);
    }
    // byte for byte
    expect(await doc.serialize(RdfFormat.CANONICAL_TURTLE), `${scenario}.canonical.ttl`)
      .toBe(readFileSync(join(suite, "expected", "scenarios", `${scenario}.canonical.ttl`), "utf8"));
  });
});

/** The statements of an N-Triples text, as canonical strings (scenarios create no blank nodes). */
function statements(text: string): Set<string> {
  const store = new Store(new Parser({ format: "application/n-triples" }).parse(text));
  return new Set(store.getQuads(null, null, null, null).map((q) => `${q.subject.value} ${q.predicate.value} ${
    q.object.termType === "Literal" ? JSON.stringify([q.object.value, q.object.language, q.object.datatype.value]) : q.object.value}`));
}
