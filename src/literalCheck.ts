/**
 * Finds literals that do not match their datatype (port of alps.java.api's LiteralCheck). Such values are kept
 * unchanged and only reported, because applications that compute with them would fail.
 */

import type { Literal, Quad } from "n3";
import { lineOf, lineStartsOf } from "./iriRepair.js";
import { LoadIssue, LoadIssueKind } from "./issues.js";
import { jenaLocalName } from "./jenaIri.js";

const XSD = "http://www.w3.org/2001/XMLSchema#";
const RDF_LANG_STRING = "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString";

const INTEGER = /^[+-]?[0-9]+$/;
const DECIMAL = /^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)$/;
const FLOAT = /^([+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?|[+-]?INF|NaN)$/;
const TIMEZONE = "(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?";
const DATE = "-?([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])";
const TIME = "(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?|24:00:00(\\.0+)?)";
const PATTERNS: Record<string, RegExp> = {
  [XSD + "decimal"]: DECIMAL,
  [XSD + "double"]: FLOAT,
  [XSD + "float"]: FLOAT,
  [XSD + "boolean"]: /^(true|false|1|0)$/,
  [XSD + "dateTime"]: new RegExp(`^${DATE}T${TIME}${TIMEZONE}$`),
  [XSD + "date"]: new RegExp(`^${DATE}${TIMEZONE}$`),
  [XSD + "time"]: new RegExp(`^${TIME}${TIMEZONE}$`),
  [XSD + "gYear"]: new RegExp(`^-?([1-9][0-9]{3,}|0[0-9]{3})${TIMEZONE}$`),
};
/**
 * The XSD duration types: their XML Schema form, ASCII digits, and at most 2,147,483,647 years, months, days, hours
 * and minutes each (Jena's limit; seconds have none); spaces, tabs, line feeds and carriage returns at either end
 * (FORMAT.md in alps.conformance). The groups are the numbers that have the limit.
 */
const DURATIONS: Record<string, RegExp> = {
  [XSD + "duration"]:
    /^[ \t\n\r]*-?P(?=[0-9]|T[0-9])(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)D)?(?:T(?=[0-9])(?:([0-9]+)H)?(?:([0-9]+)M)?(?:[0-9]+(?:\.[0-9]+)?S)?)?[ \t\n\r]*$/,
  [XSD + "dayTimeDuration"]:
    /^[ \t\n\r]*-?P(?=[0-9]|T[0-9])(?:([0-9]+)D)?(?:T(?=[0-9])(?:([0-9]+)H)?(?:([0-9]+)M)?(?:[0-9]+(?:\.[0-9]+)?S)?)?[ \t\n\r]*$/,
  [XSD + "yearMonthDuration"]: /^[ \t\n\r]*-?P(?=[0-9])(?:([0-9]+)Y)?(?:([0-9]+)M)?[ \t\n\r]*$/,
};
const INT_MAX = 2147483647n;

/** Integer types with their inclusive bounds (undefined: unbounded). */
const INTEGER_TYPES: Record<string, [bigint | undefined, bigint | undefined]> = {
  [XSD + "integer"]: [undefined, undefined],
  [XSD + "nonNegativeInteger"]: [0n, undefined],
  [XSD + "positiveInteger"]: [1n, undefined],
  [XSD + "nonPositiveInteger"]: [undefined, 0n],
  [XSD + "negativeInteger"]: [undefined, -1n],
  [XSD + "long"]: [-(2n ** 63n), 2n ** 63n - 1n],
  [XSD + "int"]: [-(2n ** 31n), 2n ** 31n - 1n],
  [XSD + "short"]: [-32768n, 32767n],
  [XSD + "byte"]: [-128n, 127n],
  [XSD + "unsignedLong"]: [0n, 2n ** 64n - 1n],
  [XSD + "unsignedInt"]: [0n, 2n ** 32n - 1n],
  [XSD + "unsignedShort"]: [0n, 65535n],
  [XSD + "unsignedByte"]: [0n, 255n],
};

/** The values of the invalid literals among the quads. */
export function invalidValues(quads: Iterable<Quad>): Set<string> {
  const values = new Set<string>();
  for (const q of quads) if (q.object.termType === "Literal" && !isValid(q.object)) values.add(q.object.value);
  return values;
}

/** Whether a literal's lexical form is valid for its datatype (datatypes the check does not know are valid). */
export function isValid(literal: Literal): boolean {
  const datatype = literal.datatype?.value;
  if (!datatype || datatype === XSD + "string" || datatype === RDF_LANG_STRING) return true;
  const value = literal.value;
  const bounds = INTEGER_TYPES[datatype];
  if (bounds) {
    if (!INTEGER.test(value)) return false;
    const n = BigInt(value);
    return (bounds[0] === undefined || n >= bounds[0]) && (bounds[1] === undefined || n <= bounds[1]);
  }
  const duration = DURATIONS[datatype];
  if (duration) {
    const m = duration.exec(value);
    return m !== null && m.slice(1).every((g) => g === undefined || BigInt(g) <= INT_MAX);
  }
  const pattern = PATTERNS[datatype];
  return pattern ? pattern.test(value) : true;
}

/**
 * One issue per distinct (value, datatype), ordered by line. The line of a value is the one the parser named
 * (`literalLines`), else that of its first occurrence in the source text.
 */
export function checkLiterals(quads: Iterable<Quad>, sourceText: string | undefined,
                              literalLines?: ReadonlyMap<string, number>): LoadIssue[] {
  const found = new Map<string, { value: string; datatype: string; property: string; element: string; count: number }>();
  for (const q of quads) {
    if (q.object.termType !== "Literal" || isValid(q.object)) continue;
    const element = q.subject.termType === "NamedNode" ? `<${q.subject.value}>` : "a blank node";
    const key = JSON.stringify([q.object.value, q.object.datatype.value]);
    let entry = found.get(key);
    if (!entry) {
      found.set(key, entry = { value: q.object.value, datatype: q.object.datatype.value, property: jenaLocalName(q.predicate.value), element, count: 0 });
    } else if (element < entry.element) {
      // name the same element whatever order the graph lists statements in
      entry.property = jenaLocalName(q.predicate.value);
      entry.element = element;
    }
    entry.count++;
  }
  let lineStarts: number[] | undefined;
  const searched = (value: string): number => {
    const at = sourceText && value ? sourceText.indexOf(value) : -1;
    return at < 0 ? 0 : lineOf(lineStarts ??= lineStartsOf(sourceText!), at);
  };
  const issues = [...found.values()].map((f) => new LoadIssue(LoadIssueKind.LITERAL_INVALID,
    literalLines?.get(f.value) ?? searched(f.value),
    f.value, "", f.count, `for ${shortName(f.datatype)} in ${f.property} of ${f.element}`));
  issues.sort((a, b) => (a.line || 1e9) - (b.line || 1e9) || (a.original < b.original ? -1 : a.original > b.original ? 1 : 0));
  return issues;
}

function shortName(datatype: string): string {
  return datatype.startsWith(XSD) ? "xsd:" + datatype.slice(XSD.length) : `<${datatype}>`;
}
