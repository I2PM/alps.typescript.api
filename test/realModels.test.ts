// Real models compared with the reference, for folders that are not part of the conformance suite. Set ALPS_COMPARE to
// "<models folder>=<expected folder>" pairs separated by ';'; the expected folders are written by the suite's
// generator: java -cp "<alps-java-api-all.jar>;<alps-sisi.jar>" generator/Generate.java --models <models> <expected>

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { modelFiles } from "./conformance.js";

const pairs = (process.env.ALPS_COMPARE ?? "").split(";").filter(Boolean).map((p) => p.split("=") as [string, string]);

function readingFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const path = join(dir, n);
    return statSync(path).isDirectory() ? readingFiles(path) : n === "reading.txt" ? [dir] : [];
  });
}

const cases = pairs.flatMap(([models, expected]) => readingFiles(expected).map((dir) =>
  [relative(expected, dir).replaceAll("\\", "/"), join(models, relative(expected, dir)), dir] as const));

describe.skipIf(!cases.length)("real models", () => {
  it.each(cases)("%s", async (_name, model, expectedDir) => {
    const actual = await modelFiles(model);
    for (const [name, text] of actual) {
      const file = join(expectedDir, name);
      expect(existsSync(file), `${model}: ${name} exists in the reference`).toBe(true);
      expect(text, `${model}: ${name}`).toBe(readFileSync(file, "utf8"));
    }
  });
});
