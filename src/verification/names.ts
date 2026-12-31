/** Names of elements for people. */

import type { PassElement } from "../elements.js";
import { collapseWhitespace, isBlank, strip } from "./java.js";

export const Names = {
  /** The label, else the ID, else the local name; on one line. */
  of(e: PassElement): string {
    let name = e.label;
    if (name === undefined || isBlank(name)) name = e.id;
    if (name === undefined || isBlank(name)) name = Names.local(e.iri);
    return collapseWhitespace(strip(name));
  },

  quoted(e: PassElement): string {
    return `"${Names.of(e)}"`;
  },

  local(iri: string): string {
    return iri.slice(Names.namespace(iri).length);
  },

  /** The IRI up to and including the last `#`, or else the last `/`. */
  namespace(iri: string): string {
    const cut = iri.lastIndexOf("#");
    return iri.slice(0, (cut >= 0 ? cut : iri.lastIndexOf("/")) + 1);
  },
};
