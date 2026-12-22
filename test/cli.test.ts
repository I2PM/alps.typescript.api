// The command line (src/cli.ts), as alps.java.api's AlpsCliTest: run in-process, and once as the built command.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { PassDocument, RdfFormat, Subject } from "../src/index.js";
import { saveDocument } from "../src/node.js";

const dir = mkdtempSync(join(tmpdir(), "alps-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function alps(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await run(args, { write: (t: string) => (out += t) }, { write: (t: string) => (err += t) });
  return { code, out, err };
}

describe("alps command line", () => {
  it("converts and hashes", async () => {
    const owl = join(dir, "m.owl");
    const doc = PassDocument.create("http://example.org/m");
    doc.createProcessModel("M").createLayer("L").createSubject("S").setLabel("Customer", "en");
    await saveDocument(doc, owl);

    const ttl = join(dir, "m.ttl");
    expect((await alps("convert", owl, ttl, "--format", "canonical")).code).toBe(0);
    const canonical = readFileSync(ttl, "utf8");
    expect(canonical.startsWith("@prefix : <http://example.org/m#> ."), canonical).toBe(true);
    expect((await alps("convert", owl, "-", "--format", "canonical")).out).toBe(canonical);

    const jsonld = join(dir, "back.jsonld");
    expect((await alps("convert", ttl, jsonld)).code).toBe(0);
    const hash = await alps("hash", owl, jsonld);
    expect(hash.code).toBe(0);
    const lines = hash.out.trim().split(/\r?\n/);
    expect(lines[0]).toBe(`${doc.contentHash()}  ${owl}`);
    expect(lines[1], "same model, same hash").toBe(`${doc.contentHash()}  ${jsonld}`);
  });

  it("merges as a git merge driver", async () => {
    const base = PassDocument.create("http://example.org/m");
    const s = base.createProcessModel("M").createLayer("L").createSubject("S");
    s.setLabel("Customer", "en");
    // git's temporary files have no extension: --path tells the format
    const b = join(dir, "b"), o = join(dir, "o"), t = join(dir, "t");
    await saveDocument(base, b, { format: RdfFormat.CANONICAL_TURTLE });
    s.setLabel("Client", "en");
    await saveDocument(base, o, { format: RdfFormat.CANONICAL_TURTLE });
    s.setLabel("Customer", "en");
    s.setLabel("Kunde", "de");
    await saveDocument(base, t, { format: RdfFormat.CANONICAL_TURTLE });

    const clean = await alps("merge", b, o, t, "--path", "model.ttl");
    expect(clean.code, clean.err).toBe(0);
    const merged = await PassDocument.parse(readFileSync(o, "utf8"), { format: RdfFormat.TURTLE, baseIri: "http://example.org/m" });
    expect(merged.elementById("S", Subject)?.labels).toEqual(new Map([["de", "Kunde"], ["en", "Client"]]));
    expect(readFileSync(o, "utf8").startsWith("@prefix : "), "canonical Turtle for .ttl").toBe(true);

    // a conflict: exit code 1, the file still written, the conflict on stderr and as a comment
    s.setLabel("Buyer", "en");
    await saveDocument(base, t, { format: RdfFormat.CANONICAL_TURTLE });
    const out = join(dir, "merged.ttl");
    const conflict = await alps("merge", b, o, t, "--path", "model.ttl", "--output", out);
    expect(conflict.code).toBe(1);
    expect(conflict.err.startsWith("Conflict: VALUE <http://example.org/m#S>"), conflict.err).toBe(true);
    expect(readFileSync(out, "utf8").startsWith("# merge conflict: VALUE ")).toBe(true);
    expect((await PassDocument.parse(readFileSync(out, "utf8"), { format: RdfFormat.TURTLE })).rawGraph.size,
      "the comments are Turtle comments").toBeGreaterThan(0);

    // an empty base (added on both sides)
    writeFileSync(b, "");
    expect((await alps("merge", b, o, t, "--path", "model.ttl", "--output", out)).code,
      "Client and Buyer, both added: a conflict").toBe(1);
    expect((await alps("merge", b, o)).code).toBe(2);
    expect((await alps("merge", b, o, t, "--format", "xyz")).code).toBe(2);
  });

  it("reports wrong calls and missing files", async () => {
    expect((await alps()).code).toBe(2);
    expect((await alps("convert", "only-one")).code).toBe(2);
    expect((await alps("convert", "a.owl", "-")).code, "the console needs a format").toBe(2);
    expect((await alps("convert", "a.owl", "b.xyz")).code).toBe(2);
    expect((await alps("convert", "a.owl", "b.ttl", "--format", "xyz")).code).toBe(2);
    expect((await alps("convert", "a.owl", "b.ttl", "--bogus")).code).toBe(2);
    expect((await alps("hash")).code).toBe(2);
    const wrong = await alps("frobnicate");
    expect(wrong.code).toBe(2);
    expect(wrong.err).toMatch(/^Error: unknown command: frobnicate\nUsage:\n/);
    const missing = await alps("hash", join(dir, "missing.owl"));
    expect(missing.code).toBe(1);
    expect(missing.err.startsWith("Error: "), missing.err).toBe(true);
    const help = await alps("--help");
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/^Usage:\n {2}convert IN OUT/);
  });

  // the built command, if built (npm run build); the in-process tests above cover the rest
  it.skipIf(!existsSync(join(import.meta.dirname, "..", "dist", "bin.js")))("runs as a program", () => {
    const bin = join(import.meta.dirname, "..", "dist", "bin.js");
    const owl = join(dir, "p.owl");
    const doc = PassDocument.create("http://example.org/p");
    doc.createProcessModel("P");
    return saveDocument(doc, owl).then(() => {
      expect(execFileSync(process.execPath, [bin, "hash", owl], { encoding: "utf8" })).toBe(`${doc.contentHash()}  ${owl}\n`);
      let code = 0;
      try {
        execFileSync(process.execPath, [bin], { stdio: "pipe" });
      } catch (e) {
        code = (e as { status: number }).status;
      }
      expect(code).toBe(2);
    });
  });
});
