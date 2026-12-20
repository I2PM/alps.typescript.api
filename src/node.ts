/** Loading from and saving to files, for Node.js (the rest of the library also runs in a browser). */

import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PassDocument, type LoadOptions } from "./document.js";
import { Links, RdfFormat, formatFromFileName } from "./issues.js";

/** Loads a document from a file. The format is taken from the content and the file name. */
export async function loadDocument(path: string, options: LoadOptions = {}): Promise<PassDocument> {
  const data = new Uint8Array(await readFile(path));
  return PassDocument.parse(data, { ...options, name: basename(path), baseIri: pathToFileURL(resolve(path)).href });
}

/**
 * Saves a document. The format defaults to the one the file name suggests; name it to save in another, such as
 * RdfFormat.CANONICAL_TURTLE, which no file extension selects. Links are written in both directions
 * unless `links` is Links.AS_STATED. With the document's validation options, it is validated first and, with
 * rejectSaveWithErrors, not saved if it has errors. The text is produced first, so a failure leaves an existing file
 * intact.
 */
export async function saveDocument(doc: PassDocument, path: string,
                                   options: { format?: RdfFormat; links?: Links } = {}): Promise<void> {
  const format = options.format ?? formatFromFileName(path);
  if (!format) throw new Error(`Cannot tell the format from the file name: ${path}`);
  const validation = doc.validationOptions;
  if (validation.validateOnSave && validation.enabled) {
    const report = doc.validate();
    validation.onReport(report);
    if (validation.rejectSaveWithErrors && !report.conforms) {
      throw new Error(`Not saved: validation found ${report.errors.length} error(s)\n${report}`);
    }
  }
  const text = await doc.serialize(format, options.links ?? Links.BOTH_DIRECTIONS);
  await writeFile(path, text, "utf8");
}

export * from "./index.js";
