/**
 * Protects loading against files made to do harm: small files that become huge in memory (XML entities that contain
 * entities), and nesting so deep that a parser runs out of stack or time (port of alps.java.api's DocumentLimits). The
 * limits are far above what models need, and the same in every PASS library (alps.conformance's FORMAT.md), so a file
 * is refused everywhere or nowhere.
 *
 * XML entities are replaced here, before the XML parser sees the document. The parser then gets no DTD at all, so
 * external entities are never read.
 */

/** Entities may add this many characters to a document, or ten times its length if that is more. */
const MAX_ENTITY_GROWTH = 10_000_000;
/** How deep entities may contain entities. */
const MAX_ENTITY_DEPTH = 20;
/** Open XML elements, or open brackets in Turtle and N-Triples. */
const MAX_NESTING = 100;
/** Open objects and arrays in JSON-LD. */
const MAX_JSON_NESTING = 60;

// white space is ASCII only here, as in the reference (JavaScript's \s has more)
const INTERNAL_ENTITY = /<!ENTITY[ \t-\r]+([^ \t-\r"'<>&;%]+)[ \t-\r]+(?:"([^"]*)"|'([^']*)')[ \t-\r]*>/y;
/** What Java calls white space, and the byte order mark. */
const BEFORE_DOCTYPE = /[\t-\r\u001c-\u0020\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000\ufeff]/;
const PREDEFINED = new Set(["amp", "lt", "gt", "quot", "apos"]);

// ---------------------------------------------------------------- the DTD

/** Where the document type declaration is, from `<!DOCTYPE` to after its `>`. */
export interface Doctype {
  readonly start: number;
  readonly end: number;
}

/** The document type declaration before the root element, if there is one; throws for one that does not end. */
export function doctypeOf(text: string): Doctype | undefined {
  let i = 0;
  while (i < text.length) {
    if (BEFORE_DOCTYPE.test(text[i])) i++;
    else if (text.startsWith("<?", i)) i = after(text, "?>", i + 2);
    else if (text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
    else break;
  }
  if (!text.startsWith("<!DOCTYPE", i)) return undefined;
  const start = i;
  let inSubset = false;
  i += "<!DOCTYPE".length;
  while (i < text.length) {
    const c = text[i];
    if (text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
    else if (text.startsWith("<?", i)) i = after(text, "?>", i + 2);
    else if (c === '"' || c === "'") i = after(text, c, i + 1);
    else if (inSubset && text.startsWith("<!", i)) i = declarationEnd(text, i);
    else if (c === ">" && !inSubset) return { start, end: i + 1 };
    else {
      if (c === "[") inSubset = true;
      else if (c === "]") inSubset = false;
      i++;
    }
  }
  throw new Error("the document type declaration does not end");
}

/** The index after the `>` of a declaration `<!...>`; one inside quotes does not end it. */
function declarationEnd(text: string, start: number): number {
  let i = start + 2;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === ">") return i + 1;
    if (c === '"' || c === "'") i = after(text, c, i + 1) - 1;
  }
  return i;
}

/** The index after a tag's `>`; one inside an attribute value does not end it. */
function tagEnd(text: string, start: number): number {
  return declarationEnd(text, start - 1);
}

/** The index after the next `end`, or the text's length. */
function after(text: string, end: string, from: number): number {
  const at = text.indexOf(end, from);
  return at < 0 ? text.length : at + end.length;
}

// ---------------------------------------------------------------- entities

/**
 * The document without its DTD and with its own entities (`&sid;` after `<!ENTITY sid "...">`) replaced by their
 * values. The DTD becomes as many line breaks as it had, so line numbers stay the same. Predefined entities and
 * character references are left to the parser. Without a DTD, the text itself.
 *
 * Throws if entities make the document too large, contain themselves, or are not defined in the document (external
 * entities are never read).
 */
export function expandEntities(text: string): string {
  const dtd = doctypeOf(text);
  if (!dtd) return text;
  const entities = new Entities(Math.max(MAX_ENTITY_GROWTH, 10 * text.length));
  let i = dtd.start + "<!DOCTYPE".length;
  while (i < dtd.end) {
    if (text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
    else if (text.startsWith("<?", i)) i = after(text, "?>", i + 2);
    else if (text.startsWith("<!", i)) {
      const end = declarationEnd(text, i);
      INTERNAL_ENTITY.lastIndex = i;
      const m = INTERNAL_ENTITY.exec(text);
      if (m && i + m[0].length === end) entities.define(m[1], m[2] ?? m[3]);
      i = end;
    } else i++;
  }

  const out = [text.slice(0, dtd.start), "\n".repeat(text.slice(dtd.start, dtd.end).split("\n").length - 1)];
  i = dtd.end;
  while (i < text.length) {
    let end: number;
    if (text.startsWith("<!--", i)) out.push(text.slice(i, end = after(text, "-->", i + 4)));
    else if (text.startsWith("<![CDATA[", i)) out.push(text.slice(i, end = after(text, "]]>", i + 9)));
    else if (text.startsWith("<?", i)) out.push(text.slice(i, end = after(text, "?>", i + 2)));
    else if (text[i] === "<") {
      end = tagEnd(text, i);
      out.push(entities.replace(text.slice(i, end), true, 0));
    } else {
      end = text.indexOf("<", i);
      if (end < 0) end = text.length;
      out.push(entities.replace(text.slice(i, end), false, 0));
    }
    i = end;
  }
  return out.join("");
}

class Entities {
  private readonly stated = new Map<string, string>();
  private readonly expanded = new Map<string, string>();
  private readonly open = new Set<string>();

  /** `left`: how many characters entities may still add. */
  constructor(private left: number) {}

  /** Keeps the first definition of a name; the references of `&` and `%` in it count when it is defined. */
  define(name: string, value: string): void {
    if (PREDEFINED.has(name) || this.stated.has(name)) return;
    this.stated.set(name, value.replace(/&#(?:37|[xX]25);/g, "%").replace(/&#(?:38|[xX]26);/g, "&"));
  }

  /** A part of the text with its entity references replaced; in a tag, quotes in values are escaped. */
  replace(part: string, inTag: boolean, depth: number): string {
    if (!part.includes("&")) return part;
    // &#38; is no entity reference, and a & without a name and ; is left to the parser
    return part.replace(/&([^\0- "'<>&;%#]+);/g, (reference, name: string) => {
      if (PREDEFINED.has(name)) return reference;
      let value = this.value(name, depth);
      if (inTag) value = value.replaceAll('"', "&#34;").replaceAll("'", "&#39;");
      this.left -= value.length;
      if (this.left < 0) throw new Error("its entities make the document too large");
      return value;
    });
  }

  private value(name: string, depth: number): string {
    const known = this.expanded.get(name);
    if (known !== undefined) return known;
    const stated = this.stated.get(name);
    if (stated === undefined) {
      throw new Error(`the entity &${name}; is not defined in the document (external entities are not read)`);
    }
    if (this.open.has(name)) throw new Error(`the entity &${name}; contains itself`);
    if (depth >= MAX_ENTITY_DEPTH) throw new Error(`entities contain entities more than ${MAX_ENTITY_DEPTH} levels deep`);
    this.open.add(name);
    const value = this.replace(stated, false, depth + 1);
    this.open.delete(name);
    this.expanded.set(name, value);
    return value;
  }
}

// ---------------------------------------------------------------- nesting

/** Refuses RDF/XML with more than MAX_NESTING open elements. */
export function checkXmlNesting(text: string): void {
  let depth = 0;
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i)) {
    if (text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
    else if (text.startsWith("<![CDATA[", i)) i = after(text, "]]>", i + 9);
    else if (text.startsWith("<?", i)) i = after(text, "?>", i + 2);
    else {
      const end = tagEnd(text, i);
      if (text[i + 1] === "/") depth--;
      else if (text[i + 1] !== "!" && !(end - i > 2 && text[end - 2] === "/") && ++depth > MAX_NESTING) {
        throw tooDeep(MAX_NESTING);
      }
      i = end;
    }
  }
}

/** Refuses Turtle or N-Triples with more than MAX_NESTING open brackets. */
export function checkTurtleNesting(text: string): void {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    switch (c) {
      case "\\": i++; break;                              // an escaped character of a name
      case "#": i = after(text, "\n", i) - 1; break;      // a comment
      case '"': case "'": i = turtleStringEnd(text, i, c) - 1; break;
      case "<":
        if (text[i + 1] === "<") {
          i++;
          depth++;
        } else i = after(text, ">", i) - 1;               // an IRI
        break;
      case ">":
        if (text[i + 1] === ">") i++;
        depth--;
        break;
      case "[": case "(": case "{": depth++; break;
      case "]": case ")": case "}": depth--; break;
    }
    if (depth > MAX_NESTING) throw tooDeep(MAX_NESTING);
  }
}

function turtleStringEnd(text: string, start: number, quote: string): number {
  const three = quote.repeat(3);
  const isLong = text.startsWith(three, start);
  for (let i = start + (isLong ? 3 : 1); i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (isLong ? c === quote && text.startsWith(three, i) : c === quote || c === "\n") return i + (isLong ? 3 : 1);
  }
  return text.length;
}

/** Refuses JSON with more than MAX_JSON_NESTING open objects and arrays. */
export function checkJsonNesting(text: string): void {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (++depth > MAX_JSON_NESTING) throw tooDeep(MAX_JSON_NESTING);
    } else if (c === "}" || c === "]") depth--;
  }
}

function tooDeep(limit: number): Error {
  return new Error(`nested more than ${limit} levels deep`);
}
