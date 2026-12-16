/**
 * Namespace and local name of an IRI as Jena splits them (`Resource.getNameSpace()` and `getLocalName()`, through
 * `Util.splitNamespaceXML`): the local name is the longest XML 1.1 NCName at the end of the IRI that starts with a
 * name start character, so `...#1Subject` and `...#Fully%20Specified` are split elsewhere than after the `#`.
 */

// XML 1.1 NCNameStartChar and NCNameChar within UTF-16 code units, as Jena's XML11Char (characters beyond the BMP are
// surrogate pairs, whose code units are neither)
const NAME_START: readonly [number, number][] = [[0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a], [0xc0, 0xd6], [0xd8, 0xf6],
  [0xf8, 0x2ff], [0x370, 0x37d], [0x37f, 0x1fff], [0x200c, 0x200d], [0x2070, 0x218f], [0x2c00, 0x2fef],
  [0x3001, 0xd7ff], [0xf900, 0xfdcf], [0xfdf0, 0xfffd]];
const NAME: readonly [number, number][] = [[0x2d, 0x2e], [0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a],
  [0xb7, 0xb7], [0xc0, 0xd6], [0xd8, 0xf6], [0xf8, 0x37d], [0x37f, 0x1fff], [0x200c, 0x200d], [0x203f, 0x2040],
  [0x2070, 0x218f], [0x2c00, 0x2fef], [0x3001, 0xd7ff], [0xf900, 0xfdcf], [0xfdf0, 0xfffd]];

function within(ranges: readonly [number, number][], c: number): boolean {
  return ranges.some(([from, to]) => c >= from && c <= to);
}

/** Where Jena splits an IRI into namespace and local name (`Util.splitNamespaceXML`). */
export function splitNamespaceXml(iri: string): number {
  const length = iri.length;
  if (length === 0) return 0;
  let i = length - 1;
  while (i >= 1 && within(NAME, iri.charCodeAt(i))) i--;
  let j = i + 1;
  if (j >= length) return length;
  // do not split up a %-encoding
  if (j >= 2 && iri[j - 2] === "%") j++;
  if (j >= 1 && iri[j - 1] === "%") {
    j += 2;
    if (j > length) return length;
  }
  // the local name starts with a name start character
  for (; j < length; j++) {
    if (within(NAME_START, iri.charCodeAt(j)) && !(j === 7 && iri.startsWith("mailto:"))) break;
  }
  return j;
}

/** The local name as Jena's `Resource.getLocalName()` gives it (may be empty). */
export function jenaLocalName(iri: string): string {
  return iri.slice(splitNamespaceXml(iri));
}

/** The namespace as Jena's `Resource.getNameSpace()` gives it. */
export function jenaNamespace(iri: string): string {
  return iri.slice(0, splitNamespaceXml(iri));
}
