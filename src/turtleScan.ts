/**
 * A light scan of Turtle text for the lines of its string literals (port of alps.rust.api's turtle_scan). The
 * reference (Apache Jena) names the line of an invalid literal from its parser's warning: the line where the literal
 * starts, as the parser reads it, so a value that also appears in a comment, inside a longer string, in an IRI or
 * written with escapes is found where the literal is.
 */

/** A string literal of the text: the line it starts on, its value (escapes resolved) and whether a datatype follows. */
export interface StringToken {
  line: number;
  value: string;
  typed: boolean;
}

/** Scans the text; throws for text it cannot make sense of (an unterminated string or IRI). */
export function scanTurtle(text: string): StringToken[] {
  const tokens: StringToken[] = [];
  let line = 1;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === "#") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "<") {
      if (text[i + 1] === "<") {
        i += 2; // a triple term or quoted triple, not an IRI
        continue;
      }
      i++;
      while (i < n && text[i] !== ">") {
        if (text[i] === "\n") throw new Error(`Line break in an IRI (line ${line})`);
        i++;
      }
      if (i >= n) throw new Error(`Unterminated IRI (line ${line})`);
      i++;
    } else if (c === '"' || c === "'") {
      const startLine = line;
      const long = text[i + 1] === c && text[i + 2] === c;
      i += long ? 3 : 1;
      let value = "";
      let segment = i;
      for (;;) {
        if (i >= n) throw new Error(`Unterminated string (line ${startLine})`);
        const d = text[i];
        if (d === "\\") {
          value += text.slice(segment, i);
          const [length, ch] = escape(text, i);
          value += ch ?? text.slice(i, i + length);
          i += length;
          segment = i;
          continue;
        }
        if (d === c && (!long || (text[i + 1] === c && text[i + 2] === c))) {
          value += text.slice(segment, i);
          i += long ? 3 : 1;
          break;
        }
        if (d === "\n") {
          if (!long) throw new Error(`Line break in a string (line ${line})`);
          line++;
        }
        i++;
      }
      let k = i;
      while (k < n && (text[k] === " " || text[k] === "\t" || text[k] === "\r" || text[k] === "\n")) k++;
      tokens.push({ line: startLine, value, typed: text[k] === "^" && text[k + 1] === "^" });
    } else {
      i++;
    }
  }
  return tokens;
}

/** The escape sequence at `at` (a backslash): its length and its character (undefined for one the parser refuses). */
function escape(text: string, at: number): [number, string | undefined] {
  const hex = (digits: number): [number, string | undefined] => {
    const h = text.slice(at + 2, at + 2 + digits);
    if (h.length !== digits || !/^[0-9A-Fa-f]+$/.test(h)) return [Math.min(2, text.length - at), undefined];
    const code = parseInt(h, 16);
    return [2 + digits, code <= 0x10ffff ? String.fromCodePoint(code) : undefined];
  };
  switch (text[at + 1]) {
    case "t": return [2, "\t"];
    case "b": return [2, "\b"];
    case "n": return [2, "\n"];
    case "r": return [2, "\r"];
    case "f": return [2, "\f"];
    case '"': return [2, '"'];
    case "'": return [2, "'"];
    case "\\": return [2, "\\"];
    case "u": return hex(4);
    case "U": return hex(8);
    case undefined: return [1, undefined];
    default: return [1 + String.fromCodePoint(text.codePointAt(at + 1)!).length, undefined];
  }
}

/**
 * The line of the first typed string literal of each of the given values, or undefined if the text cannot be
 * scanned (the caller then searches the text).
 */
export function turtleLiteralLines(text: string, values: Set<string>): Map<string, number> | undefined {
  let tokens: StringToken[];
  try {
    tokens = scanTurtle(text);
  } catch {
    return undefined;
  }
  const lines = new Map<string, number>();
  for (const t of tokens) {
    if (t.typed && values.has(t.value) && !lines.has(t.value)) lines.set(t.value, t.line);
  }
  return lines;
}
