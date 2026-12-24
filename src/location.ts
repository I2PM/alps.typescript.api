/** Where models are stored: the interface PassDocument.open, save and saveAs work with. No platform APIs. */

import type { RdfFormat } from "./issues.js";

/** A stored model as read. */
export interface StoredModel {
  /** The model's bytes. */
  readonly content: Uint8Array;
  /** Their format. */
  readonly format: RdfFormat;
  /** Resolves relative IRIs in the content. */
  readonly baseIri: string;
  /** Identifies this stored state: a different state has a different revision. Never empty. */
  readonly revision: string;
}

/**
 * Where a model is stored: the place `PassDocument.open` reads it from and `doc.save()` writes it back to. A program
 * that uses locations does not depend on the kind of storage.
 *
 * The library brings models on a server (`HttpLocation`) and, in `alps-typescript-api/node`, files (`fileLocation`);
 * `modelLocation` there chooses by a text, for example from a configuration file. Other storages (a database, a
 * browser's storage) are added by implementing this interface: a name, a format, and two methods that read and write a
 * whole model as bytes, with a revision that tells whether it has changed.
 */
export interface ModelLocation {
  /** A name for messages, such as the file's path. */
  readonly name: string;
  /** The format `write` gets the model in. A getter may throw if there is none (a file name that tells no format). */
  readonly format: RdfFormat;
  /** Reads the stored model. Rejects with an error whose `code` is "ENOENT" if there is none. */
  read(): Promise<StoredModel>;
  /**
   * Stores a model, replacing the stored one, and returns the new revision.
   *
   * @param content the model in `format`
   * @param expectedRevision the revision the stored model must still have; undefined to store in any case. If the
   *   stored model has another one or no longer exists, nothing is written and the promise is rejected with a
   *   ConcurrentChangeError.
   */
  write(content: Uint8Array, expectedRevision?: string): Promise<string>;
}

/**
 * The stored model was changed (or deleted) by someone else since the document was opened or last saved, so
 * `doc.save()` wrote nothing. `doc.mergeWithStored()` combines both versions; `doc.saveAs(location)` overwrites the
 * stored one or saves elsewhere.
 */
export class ConcurrentChangeError extends Error {
  constructor(locationName: string) {
    super(`Not saved: ${locationName} was changed by someone else since it was opened or last saved`);
    this.name = "ConcurrentChangeError";
  }
}

/** @internal The `code` of the error that says there is no stored model: the one Node gives for a missing file. */
export const MODEL_NOT_FOUND = "ENOENT";

/** @internal Runs asynchronous actions one after the other. An action starts at once if no other is running. */
export class InTurn {
  private last: Promise<unknown> | undefined;

  get idle(): boolean {
    return this.last === undefined;
  }

  async run<T>(action: () => Promise<T>): Promise<T> {
    const before = this.last;
    const mine = (async () => {
      if (before) await before.catch(() => undefined);
      return action();
    })();
    this.last = mine;
    try {
      return await mine;
    } finally {
      if (this.last === mine) this.last = undefined;
    }
  }
}

/**
 * The places being read or written. Two documents of this program that save to one place at the same time must take
 * turns; otherwise both would compare before either writes, and one would overwrite the other's changes.
 */
const busy = new Map<string, InTurn>();

/** @internal Runs an action when no other one of this program is running for the place (a file's path, an address). */
export async function inTurn<T>(place: string, action: () => Promise<T>): Promise<T> {
  let turns = busy.get(place);
  if (!turns) busy.set(place, turns = new InTurn());
  try {
    return await turns.run(action);
  } finally {
    if (turns.idle && busy.get(place) === turns) busy.delete(place);
  }
}
