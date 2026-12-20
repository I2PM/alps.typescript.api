/**
 * The command line of the library (Node only): `alps <command> ...`, or `npx alps <command> ...`.
 *
 * ```
 * convert IN OUT [--format F] [--links-as-stated]   converts a model; F: rdfxml, turtle, canonical, ntriples, jsonld
 *                                                    (default: from OUT's extension); OUT "-" writes to the console
 * hash FILE...                                      prints each file's content hash and name
 * ```
 * The exit code is 0 on success, 1 if a file could not be read or written, and 2 for wrong arguments.
 */

import { Links, RdfFormat, formatFromFileName } from "./issues.js";
import { loadDocument, saveDocument } from "./node.js";

/** @internal */
export const USAGE = `Usage:
  convert IN OUT [--format F] [--links-as-stated]
      Converts a PASS model. F is rdfxml, turtle, canonical, ntriples or jsonld; without --format the
      format comes from OUT's extension (.owl .rdf .xml .ttl .nt .jsonld .json). OUT "-" writes to the
      console (then --format is needed). canonical is the Turtle form for git, the same in all PASS
      libraries.
  hash FILE...
      Prints each file's content hash (SHA-256 of its canonical form) and its name.
`;

/** Where the command line writes: process.stdout and process.stderr, or a collector in tests. */
export interface Output {
  write(text: string): unknown;
}

/** @internal Runs a command and returns the exit code. */
export async function run(args: readonly string[], out: Output, err: Output): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    (args.length === 0 ? err : out).write(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  try {
    switch (args[0]) {
      case "convert": return await convert(args, out, err);
      case "hash": return await hash(args, out, err);
      default: return usage(err, `unknown command: ${args[0]}`);
    }
  } catch (e) {
    err.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

async function convert(args: readonly string[], out: Output, err: Output): Promise<number> {
  const files: string[] = [];
  let format: RdfFormat | undefined;
  let links = Links.BOTH_DIRECTIONS;
  for (let i = 1; i < args.length; i++) {
    switch (args[i]) {
      case "--format":
        if (++i === args.length) return usage(err, "--format needs a value");
        format = formatNamed(args[i]);
        if (!format) return usage(err, `unknown format: ${args[i]}`);
        break;
      case "--links-as-stated":
        links = Links.AS_STATED;
        break;
      default:
        if (args[i].startsWith("--")) return usage(err, `unknown option: ${args[i]}`);
        files.push(args[i]);
    }
  }
  if (files.length !== 2) return usage(err, "convert needs IN and OUT");
  const console = files[1] === "-";
  if (!format) {
    if (console) return usage(err, "writing to the console needs --format");
    format = formatFromFileName(files[1]);
    if (!format) return usage(err, `cannot tell the format from the name ${files[1]}; use --format`);
  }
  const doc = await loadDocument(files[0]);
  if (console) out.write(await doc.serialize(format, links));
  else await saveDocument(doc, files[1], { format, links });
  return 0;
}

async function hash(args: readonly string[], out: Output, err: Output): Promise<number> {
  if (args.length < 2) return usage(err, "hash needs at least one file");
  for (const file of args.slice(1)) out.write(`${(await loadDocument(file)).contentHash()}  ${file}\n`);
  return 0;
}

function formatNamed(name: string): RdfFormat | undefined {
  switch (name.toLowerCase()) {
    case "rdfxml": case "owl": return RdfFormat.RDF_XML;
    case "turtle": case "ttl": return RdfFormat.TURTLE;
    case "canonical": return RdfFormat.CANONICAL_TURTLE;
    case "ntriples": case "nt": return RdfFormat.N_TRIPLES;
    case "jsonld": return RdfFormat.JSON_LD;
    default: return undefined;
  }
}

function usage(err: Output, problem: string): number {
  err.write(`Error: ${problem}\n${USAGE}`);
  return 2;
}
