// The verification against the shared cases of alps.conformance (verification/README.md there), result and text exactly
// as Java, and a few cases of its own. The suite is found through ALPS_CONFORMANCE, else next to this project.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PassDocument, RdfFormat, verification, type ProcessModel } from "../src/index.js";

const { Mode, Result, choose, verify, verifyAll } = verification;

const candidates = [process.env.ALPS_CONFORMANCE, join(import.meta.dirname, "..", "..", "alps.conformance")];
const CASES = candidates.filter((c) => c && existsSync(join(c, "FORMAT.md"))).map((c) => join(c!, "verification", "cases"))[0];

function parse(turtle: string): Promise<PassDocument> {
  return PassDocument.parse(turtle, { format: RdfFormat.TURTLE, baseIri: "http://example.org/base" });
}

async function verifyCase(folder: string): Promise<verification.VerificationReport[]> {
  const load = async (file: string, iri: string) => choose(await parse(readFileSync(join(folder, file), "utf8")), iri);
  const specifications: ProcessModel[] = [];
  const without: string[] = [];
  let implementation: ProcessModel | undefined;
  let mode = Mode.OPEN_WORLD;
  for (const line of readFileSync(join(folder, "case.txt"), "utf8").split(/\r?\n/).filter((l) => l)) {
    const [key, first, second] = line.split(" ");
    switch (key) {
      case "test": break;
      case "mode": mode = first === "strict" ? Mode.STRICT : Mode.OPEN_WORLD; break;
      case "specification": specifications.push(await load(first, second)); break;
      case "implementation": implementation = await load(first, second); break;
      case "without-layer": without.push(first); break;
      default: throw new Error(`Unknown line in ${folder}: ${line}`);
    }
  }
  return verifyAll(specifications, implementation!, mode, without);
}

/** What every library must find: the results, and which rule concerns which elements (expected.txt). */
function expected(reports: readonly verification.VerificationReport[]): string {
  return reports.map((r) => {
    const lines = r.findings.map((f) => `finding ${f.severity.replaceAll(" ", "-")} ${f.rule} ${f.inSpecification?.iri ?? "-"} ${
      f.inImplementation?.iri ?? "-"}\n`);
    return `report ${r.specification.iri} ${r.implementation.iri}\nresult ${r.result.replaceAll(" ", "-")}\n${[...new Set(lines)].sort().join("")}`;
  }).join("");
}

describe.skipIf(!CASES || !existsSync(CASES))("shared verification cases", () => {
  const groups = CASES && existsSync(CASES) ? readdirSync(CASES).sort() : [];
  const names = groups.flatMap((g) => readdirSync(join(CASES!, g)).sort().map((n) => `${g}/${n}`));

  it("has cases", () => expect(names.length).toBeGreaterThan(0));

  it.each(names)("%s", async (name) => {
    const folder = join(CASES!, name);
    const reports = await verifyCase(folder);
    expect(expected(reports), `${name}: expected.txt`).toBe(readFileSync(join(folder, "expected.txt"), "utf8"));
    expect(reports.join(""), `${name}: report.txt`).toBe(readFileSync(join(folder, "report.txt"), "utf8"));
  }, 60_000);   // one case has 100,000 situations
});

const PREFIXES = `@prefix s: <http://www.i2pm.net/standard-pass-ont#> .
@prefix a: <http://www.imi.kit.edu/abstract-pass-ont#> .
@prefix x: <http://example.org/x#> .
@prefix y: <http://example.org/y#> .
`;
const X = `x:X a s:PASSProcessModel ; s:hasModelComponentLabel "Rules"@en ; s:contains x:L , x:A .
x:L a a:ModelLayer .
x:A a s:MultiSubject , s:FullySpecifiedSubject ; s:hasMaximumSubjectInstanceRestriction 3 .
`;
const Y = `y:Y a s:PASSProcessModel ; s:hasModelComponentID "impl" ; s:contains y:L , y:P .
y:L a a:ModelLayer ; s:hasModelComponentLabel "Base \\"1\\"" .
y:P a s:FullySpecifiedSubject ; a:implements x:A .
`;

describe("verification", () => {
  it("chooses a model by IRI, ID or label", async () => {
    const doc = await parse(PREFIXES + X + Y);
    for (const [name, iri] of [["http://example.org/x#X", "x#X"], ["Rules", "x#X"], ["impl", "y#Y"]]) {
      expect(choose(doc, name).iri).toBe(`http://example.org/${iri}`);
    }
    expect(() => choose(doc)).toThrow("Several process models, name one");
    expect(() => choose(doc, "other")).toThrow("No such process model");
    expect(choose(await parse(PREFIXES + X)).iri).toBe("http://example.org/x#X");
  });

  it("refuses unknown layers, the same model twice and no specification", async () => {
    const x = choose(await parse(PREFIXES + X));
    const y = choose(await parse(PREFIXES + Y));
    expect(() => verify(x, y, Mode.OPEN_WORLD, ["other"])).toThrow("No such layer: other");
    expect(() => verify(x, y, Mode.OPEN_WORLD, ["http://example.org/y#L", 'Base "1"'])).not.toThrow();
    expect(() => verify(x, x)).toThrow("The same model is given twice: http://example.org/x#X");
    expect(() => verifyAll([x, x], y)).toThrow("The same model is given twice: http://example.org/x#X");
    expect(() => verifyAll([], y)).toThrow("No specification is given");
  });

  it("reports as text and JSON and leaves the models as they are", async () => {
    const docX = await parse(PREFIXES + X);
    const docY = await parse(PREFIXES + Y);
    const before = [docX, docY].map((d) => [d.contentHash(), d.revision]);
    const report = verify(choose(docX), choose(docY));
    expect([docX, docY].map((d) => [d.contentHash(), d.revision])).toEqual(before);
    expect(report.result).toBe(Result.NOT_VALID);
    const [finding] = report.findings;
    expect(finding.rule).toBe("S1");
    expect(report.toString()).toContain(finding.message);
    const json = JSON.parse(report.toJson());
    expect(json).toMatchObject({ specification: { iri: "http://example.org/x#X" }, implementation: { iri: "http://example.org/y#Y" },
      mode: "open world", result: "not valid" });
    expect(json.findings[0]).toEqual({ rule: "S1", severity: "error", inSpecification: { name: "A", iri: "http://example.org/x#A" },
      inImplementation: { name: "P", iri: "http://example.org/y#P" }, message: finding.message, path: [] });
  });
});
