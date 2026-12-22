/**
 * The command line of the library (Node only): `alps <command> ...`, or `npx alps <command> ...`.
 *
 * ```
 * convert IN OUT [--format F] [--links-as-stated]   converts a model; F: rdfxml, turtle, canonical, ntriples, jsonld
 *                                                    (default: from OUT's extension); OUT "-" writes to the console
 * hash FILE...                                      prints each file's content hash and name
 * merge BASE OURS THEIRS [--output OUT] [--path P] [--format F]
 *                                                    three-way merge; writes OURS (or OUT), conflicts on stderr
 * ```
 * The exit code is 0 on success, 1 if a file could not be read or written, and 2 for wrong arguments.
 */

import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PassDocument } from "./document.js";
import { Links, RdfFormat, formatFromFileName } from "./issues.js";
import { PassMerge } from "./merge.js";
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
  merge BASE OURS THEIRS [--output OUT] [--path P] [--format F]
      Merges OURS and THEIRS, two edits of BASE, and writes the result to OURS (or OUT). P is the
      file's real name, to tell the formats of files without extension (git's merge driver:
      merge %O %A %B --path %P). The result is written as F, else in the format of P's, OUT's or
      OURS's extension, where .ttl means canonical Turtle. An empty file is a model without statements.
      Conflicts are listed on stderr and, in Turtle, as comments at the top of the file.
      Exit code 0: merged without conflicts; 1: conflicts (the result is still written) or an error.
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
      case "merge": return await merge(args, err);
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

async function merge(args: readonly string[], err: Output): Promise<number> {
  const files: string[] = [];
  let output: string | undefined;
  let path: string | undefined;
  let format: RdfFormat | undefined;
  for (let i = 1; i < args.length; i++) {
    const option = args[i];
    if (option === "--output" || option === "--path" || option === "--format") {
      if (i + 1 === args.length) return usage(err, `${option} needs a value`);
      const value = args[++i];
      if (option === "--output") output = value;
      else if (option === "--path") path = value;
      else if (!(format = formatNamed(value))) return usage(err, `unknown format: ${value}`);
    } else if (option.startsWith("--")) {
      return usage(err, `unknown option: ${option}`);
    } else {
      files.push(option);
    }
  }
  if (files.length !== 3) return usage(err, "merge needs BASE, OURS and THEIRS");
  const base = await loadForMerge(files[0], path);
  const ours = await loadForMerge(files[1], path);
  const theirs = await loadForMerge(files[2], path);
  const result = PassMerge.threeWay(base, ours, theirs);

  if (!format) {
    for (const name of [path, output, files[1]]) {
      const byName = name === undefined ? undefined : formatFromFileName(name);
      if (byName) {
        format = byName === RdfFormat.TURTLE ? RdfFormat.CANONICAL_TURTLE : byName;
        break;
      }
    }
    if (!format) return usage(err, "cannot tell the output format; use --format or --path");
  }
  const turtle = format === RdfFormat.CANONICAL_TURTLE || format === RdfFormat.TURTLE;
  const comments = turtle ? result.conflicts.map((c) => `# merge conflict: ${c.text}\n`).join("") : "";
  await writeFile(output ?? files[1], comments + await result.merged.serialize(format), "utf8");
  for (const c of result.conflicts) err.write(`Conflict: ${c.text}\n`);
  return result.clean ? 0 : 1;
}

/** Loads a merge input; an empty file is an empty document, a file without extension takes P's format. */
async function loadForMerge(file: string, path: string | undefined): Promise<PassDocument> {
  const data = new Uint8Array(await readFile(file));
  // an empty document, without any statement (no ontology header): empty N-Triples
  if (data.length === 0) return PassDocument.parse(data, { format: RdfFormat.N_TRIPLES, baseIri: pathToFileURL(resolve(file)).href });
  if (formatFromFileName(file) || path === undefined) return loadDocument(file);
  const format = formatFromFileName(path);
  if (!format) throw new Error(`Cannot tell the RDF format from the name ${path}`);
  return PassDocument.parse(data, { format, name: basename(path), baseIri: pathToFileURL(resolve(path)).href });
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
