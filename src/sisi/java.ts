/**
 * Small helpers that behave like the Java operations the Java port of SiSi uses, so all ports give identical results
 * and messages: number formatting and parsing, whitespace handling, and Math.max/min/round.
 */

const JAVA_WHITESPACE = /[ \t\n\x0b\f\r]+/g; // Java's \s
const JAVA_DOUBLE = /^[+-]?(NaN|Infinity|(([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?))[fFdD]?$/;

/** String.trim(): removes characters up to U+0020 at both ends. */
export function trim(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) <= 0x20) start++;
  while (end > start && s.charCodeAt(end - 1) <= 0x20) end--;
  return s.slice(start, end);
}

/** s.replaceAll("\\s+", " "). */
export function collapseWhitespace(s: string): string {
  return s.replace(JAVA_WHITESPACE, " ");
}

/** Double.parseDouble (decimal forms); undefined where Java throws a NumberFormatException. */
export function parseDouble(text: string): number | undefined {
  let t = trim(text);
  if (!JAVA_DOUBLE.test(t)) return undefined;
  t = t.replace(/[fFdD]+$/, "");
  const unsigned = t.replace(/^[+-]+/, "");
  if (unsigned === "Infinity") return t.startsWith("-") ? -Infinity : Infinity;
  if (unsigned === "NaN") return NaN;
  return Number(t);
}

/** The shortest decimal digits of a positive double (no trailing zeros) and the exponent of the first digit. */
function shortestDigits(a: number): [string, number] {
  const [mantissa, exponent] = a.toExponential().split("e"); // shortest round-trip digits, like Java 19+
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  return [digits || "0", Number(exponent)];
}

/** Double.toString(x): the shortest digits that identify x, as 0.875, 1.0, 1.0E-7 or 1.234E7. */
export function doubleToString(x: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const a = Math.abs(x);
  const sign = x < 0 ? "-" : "";
  if (a === 5e-324) return sign + "4.9E-324"; // Java's special case for the smallest double
  const [digits, exponent] = shortestDigits(a);
  if (a >= 1e-3 && a < 1e7) {
    const point = exponent + 1; // digits before the decimal point
    let text: string;
    if (point <= 0) text = "0." + "0".repeat(-point) + digits;
    else if (point >= digits.length) text = digits + "0".repeat(point - digits.length) + ".0";
    else text = digits.slice(0, point) + "." + digits.slice(point);
    return sign + text;
  }
  const mantissa = digits[0] + "." + (digits.slice(1) || "0");
  return `${sign}${mantissa}E${exponent}`;
}

/** String.format(Locale.ROOT, "%.Nf", x): rounds the shortest decimal form half-up (exact decimal arithmetic). */
export function fixed(x: number, decimals: number): string {
  if (Number.isNaN(x)) return "NaN";
  if (!Number.isFinite(x)) return x > 0 ? "Infinity" : "-Infinity";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  const a = Math.abs(x);
  let digits: string;
  let intLength: number; // digits before the decimal point
  if (a === 0) {
    digits = "0";
    intLength = 1;
  } else {
    const [d, exponent] = shortestDigits(a);
    digits = d;
    intLength = exponent + 1;
    if (intLength < 1) {
      digits = "0".repeat(1 - intLength) + digits;
      intLength = 1;
    }
  }
  const keepLength = intLength + decimals;
  if (digits.length <= keepLength) digits = digits + "0".repeat(keepLength + 1 - digits.length);
  let kept = digits.slice(0, keepLength);
  if (digits.charCodeAt(keepLength) >= 0x35) { // the first dropped digit is 5 or more: half-up
    const increased = (BigInt(kept) + 1n).toString();
    kept = increased.padStart(kept.length, "0");
    if (kept.length > keepLength) intLength++;
  }
  let integer = kept.slice(0, intLength).replace(/^0+/, "");
  if (integer === "") integer = "0";
  const fraction = kept.slice(intLength);
  return sign + integer + (decimals > 0 ? "." + fraction : "");
}

/** Math.max: NaN wins. */
export function jmax(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  return a >= b ? a : b;
}

/** Math.min: NaN wins. */
export function jmin(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  return a <= b ? a : b;
}

const LONG_MAX = 2 ** 63; // Long.MAX_VALUE as a double
const LONG_MIN = -(2 ** 63);

/**
 * Math.round(double): the closest long, ties toward positive infinity; NaN gives 0, values beyond the long range are
 * clamped (computed exactly, unlike floor(x + 0.5), which can be off for 0.49999999999999994 or odd values above 2^52).
 */
export function jround(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x >= LONG_MAX) return LONG_MAX;
  if (x <= LONG_MIN) return LONG_MIN;
  const floor = Math.floor(x);
  const result = x - floor >= 0.5 ? floor + 1 : floor; // x - floor is exact
  return result === 0 ? 0 : result; // no -0
}

/** DoubleStream.sum(): Java's compensated summation, which can differ in the last digit from a plain sum. */
export function streamSum(values: Iterable<number>): number {
  let total = 0;
  let compensation = 0;
  let simple = 0;
  for (const v of values) {
    const tmp = v - compensation;
    const velvel = total + tmp;
    compensation = (velvel - total) - tmp;
    total = velvel;
    simple += v;
  }
  const result = total - compensation;
  if (Number.isNaN(result) && !Number.isFinite(simple) && !Number.isNaN(simple)) return simple;
  return result;
}

/** Compares strings by UTF-16 code units, as the rest of the library sorts. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
