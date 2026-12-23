/** Loading from and saving to files, for Node.js (the rest of the library also runs in a browser). */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PassDocument, decodeText, type LoadOptions } from "./document.js";
import { detectFormat } from "./formats.js";
import { Links, RdfFormat, UnreadableDocumentError, formatFromFileName } from "./issues.js";
import { ConcurrentChangeError, InTurn, type ModelLocation, type StoredModel } from "./location.js";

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
 *
 * This writes a copy: the document's `location` and `hasUnsavedChanges` stay as they are (see `doc.save()`).
 */
export async function saveDocument(doc: PassDocument, path: string,
                                   options: { format?: RdfFormat; links?: Links } = {}): Promise<void> {
  const format = options.format ?? formatFromFileName(path);
  if (!format) throw new Error(`Cannot tell the format from the file name: ${path}`);
  doc._validateBeforeSaving();
  const text = await doc.serialize(format, options.links ?? Links.BOTH_DIRECTIONS);
  await writeFile(path, text, "utf8");
}

/**
 * Opens the model stored at a location, or at one given as text: a file path or a `file:` URI (see `modelLocation`).
 * `doc.save()` writes it back there. Rejects with Node's ENOENT error if the file does not exist.
 */
export async function openDocument(location: string | ModelLocation, options: LoadOptions = {}): Promise<PassDocument> {
  return PassDocument.open(typeof location === "string" ? modelLocation(location) : location, options);
}

/**
 * The location a text names, for example one from a configuration file: a file path or a `file:` URI.
 *
 * @throws Error for `http:` and `https:`, which are not supported yet, and for a `file:` URI that names no file
 */
export function modelLocation(text: string): ModelLocation {
  if (/^https?:\/\//i.test(text)) throw new Error(`Models on a server are not supported yet: ${text}`);
  if (!/^file:/i.test(text)) return fileLocation(text);
  // refused as by Java; URL would silently name another file (file:a.ttl is /a.ttl, and what follows # or ? is dropped)
  if (!/^file:\//i.test(text) || /[?#]/.test(text)) throw new Error(`Not the URI of a file: ${text}`);
  return fileLocation(fileURLToPath(new URL(text)));
}

/**
 * A file. With a format, it is read and written in this format, whatever its extension (only RDF/XML and JSON-LD are
 * told apart by content when reading). Without one, the format is detected as by `loadDocument`, and the file is
 * written in the format of its extension, where `.ttl` means RdfFormat.CANONICAL_TURTLE, the form made for git. Its
 * revision is the SHA-256 of its bytes.
 *
 * Saving compares and writes in two steps: a change by another program in the moment between them is not noticed.
 */
export function fileLocation(path: string, format?: RdfFormat): ModelLocation {
  return new FileLocation(path, format);
}

class FileLocation implements ModelLocation {
  /** Fixed now, so that a later process.chdir() does not move the document. */
  private readonly file: string;

  constructor(readonly name: string, private readonly chosenFormat: RdfFormat | undefined) {
    this.file = resolve(name);
  }

  get format(): RdfFormat {
    if (this.chosenFormat) return this.chosenFormat;
    const byName = formatFromFileName(this.name);
    if (!byName) throw new Error(`Cannot tell the RDF format from the file name: ${this.name}`);
    return byName === RdfFormat.TURTLE ? RdfFormat.CANONICAL_TURTLE : byName;
  }

  async read(): Promise<StoredModel> {
    const content = await inTurn(this.file, async () => new Uint8Array(await readFile(this.file)));
    // A chosen format is the file's format, whatever its name; only RDF/XML and JSON-LD are told apart by content.
    const chosen = this.chosenFormat;
    const format = chosen && chosen !== RdfFormat.RDF_XML && chosen !== RdfFormat.JSON_LD ? chosen
      : detectFormat(this.name, decodeText(content), chosen ?? formatFromFileName(this.name));
    if (!format) throw new UnreadableDocumentError(`Cannot tell the RDF format from the file name: ${this.name}`);
    return { content, format, baseIri: pathToFileURL(this.file).href, revision: revisionOf(content) };
  }

  write(content: Uint8Array, expectedRevision?: string): Promise<string> {
    return inTurn(this.file, async () => {
      if (expectedRevision !== undefined) {
        let current: string | undefined;
        try {
          current = revisionOf(await readFile(this.file));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        if (current !== expectedRevision) throw new ConcurrentChangeError(this.name);
      }
      await writeFile(this.file, content);
      return revisionOf(content);
    });
  }

  toString(): string {
    return this.name;
  }
}

function revisionOf(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The files being read or written. Two documents of this program that save to one file at the same time must take
 * turns; otherwise both would compare before either writes, and one would overwrite the other's changes.
 */
const busy = new Map<string, InTurn>();

async function inTurn<T>(file: string, action: () => Promise<T>): Promise<T> {
  let turns = busy.get(file);
  if (!turns) busy.set(file, turns = new InTurn());
  try {
    return await turns.run(action);
  } finally {
    if (turns.idle && busy.get(file) === turns) busy.delete(file);
  }
}

export * from "./index.js";
