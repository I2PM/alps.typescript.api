/**
 * XML literals (`rdf:parseType="Literal"`) in the form the reference (Apache Jena 6) gives them, which is not
 * exclusive C14N: each element declares the namespaces it visibly uses (its own and its attributes') where they
 * differ from those declared above it, the default namespace first, then by prefix, never an empty default namespace
 * (`xmlns=""`), `xmlns:xml` where `xml:lang` or `xml:space` is used, namespace names unescaped; attributes sorted by
 * qualified name; text escapes & < >, attribute values & < "; carriage returns and tabs stay as they are; empty
 * elements are written with an end tag; comments are kept, and processing instructions written as `<?target data?>`.
 * The scan follows alps.rust.api's xml_literal.rs, the rule alps.net.api's XmlLiterals.cs (found with Jena on probe
 * documents; its test cases are in test/xmlLiteral.test.ts).
 *
 * The RDF/XML parser keeps an XML literal as written (with needless declarations such as `xmlns=""`) and drops its
 * comments, so the literals are taken from the source text: `prepare` replaces the content of each one with a
 * placeholder before the text is parsed, and `resolve` gives the canonical form for a placeholder the parser returns.
 * A literal the scan cannot read is left to the parser. The text has no DTD: documentLimits.ts replaced its entities.
 */

const RDF_NS = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

/** Starts and ends a placeholder: characters of the private use area, around the literal's number. */
const MARK = "\uE000";
const MARK_END = "\uE001";

/**
 * Namespaces by prefix, on top of those of the elements around. Looking through the elements around (at most 100, see
 * documentLimits.ts) instead of copying their namespaces keeps documents with many namespaces fast.
 */
class Scope {
  private readonly own: Map<string, string>;

  constructor(private readonly around: Scope | undefined, declared: Iterable<[string, string]> = []) {
    this.own = new Map(declared);
  }

  get(prefix: string): string | undefined {
    for (let s: Scope | undefined = this; s; s = s.around) {
      const ns = s.own.get(prefix);
      if (ns !== undefined) return ns;
    }
    return undefined;
  }

  set(prefix: string, ns: string): void {
    this.own.set(prefix, ns);
  }
}

/** RDF/XML text with the content of its XML literals replaced by placeholders, and their canonical forms. */
export interface PreparedXml {
  text: string;
  literals: string[];
}

/**
 * Replaces the content of each XML literal in RDF/XML text with a placeholder that keeps its line breaks (so lines
 * stay where they are), and canonicalizes the content from the source.
 */
export function prepare(text: string): PreparedXml {
  let out = "";
  const literals: string[] = [];
  const scopes: Scope[] = [new Scope(undefined, [["xml", XML_NS]])];
  let copied = 0;   // text before this offset is in `out`
  let i = 0;
  for (;;) {
    const k = text.indexOf("<", i);
    if (k < 0) break;
    i = k;
    const rest = text.slice(i);
    if (rest.startsWith("<!--")) {
      const e = rest.indexOf("-->");
      if (e < 0) break;
      i += e + 3;
    } else if (rest.startsWith("<?")) {
      const e = rest.indexOf("?>");
      if (e < 0) break;
      i += e + 2;
    } else if (rest.startsWith("<![CDATA[")) {
      const e = rest.indexOf("]]>");
      if (e < 0) break;
      i += e + 3;
    } else if (rest.startsWith("<!")) {
      break;   // not well-formed here: the parser says so
    } else if (rest.startsWith("</")) {
      scopes.pop();
      if (!scopes.length) break;
      i += 2;
    } else {
      const tag = startTag(rest, false);
      if (!tag) break;
      const [len, name, rawAttributes, empty] = tag;
      // values with references the scan does not know stay as written
      const attributes = rawAttributes.map(([key, value]) => [key, unescape(value) ?? value] as [string, string]);
      const scope = declare(attributes, scopes[scopes.length - 1]);
      const literal = attributes.some(([key, value]) => localOf(key) === "parseType" && value === "Literal"
        && prefixOf(key) !== "" && scope.get(prefixOf(key)) === RDF_NS);
      const contentStart = i + len;
      if (!literal) {
        if (!empty) scopes.push(scope);
        i = contentStart;
        continue;
      }
      // the content up to the matching end tag
      let contentEnd = contentStart;
      let after = contentStart;
      if (!empty) {
        const found = elementEnd(text, contentStart);
        if (!found) break;
        [contentEnd, after] = found;
      }
      const content = text.slice(contentStart, contentEnd);
      const canonical = canonicalize(content, scope);
      if (canonical !== undefined) {
        const placeholder = `${MARK}${literals.length}${MARK_END}${"\n".repeat(content.split("\n").length - 1)}`;
        literals.push(canonical);
        if (empty) {
          // <p rdf:parseType="Literal"/> becomes <p rdf:parseType="Literal">placeholder</p>
          out += text.slice(copied, contentStart - 2) + ">" + placeholder + "</" + name + ">";
        } else {
          out += text.slice(copied, contentStart) + placeholder + text.slice(contentEnd, after);
        }
        copied = after;
      }
      i = after;
    }
  }
  out += text.slice(copied);
  return { text: out, literals };
}

/** The canonical form of an XML literal the parser read from a placeholder of `prepare`, if it is one. */
export function resolve(value: string, prepared: PreparedXml): string | undefined {
  if (!value.startsWith(MARK)) return undefined;
  const end = value.indexOf(MARK_END);
  if (end < 0) return undefined;
  const number = value.slice(1, end);
  if (!/^[0-9]+$/.test(number) || !/^\n*$/.test(value.slice(end + 1))) return undefined;
  return prepared.literals[Number(number)];
}

/** The scope of an element: the namespace declarations among its attributes, on top of those around it. */
function declare(attributes: [string, string][], around: Scope): Scope {
  const declared: [string, string][] = [];
  for (const [key, value] of attributes) {
    if (key === "xmlns") declared.push(["", value]);
    else if (key.startsWith("xmlns:")) declared.push([key.slice(6), value]);
  }
  return declared.length ? new Scope(around, declared) : around;
}

const isAsciiWhitespace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** From the start of an element's content: where the content ends and where its end tag ends. */
function elementEnd(text: string, from: number): [number, number] | undefined {
  let depth = 0;
  let i = from;
  for (;;) {
    const k = text.indexOf("<", i);
    if (k < 0) return undefined;
    i = k;
    const rest = text.slice(i);
    if (rest.startsWith("<!--")) {
      const e = rest.indexOf("-->");
      if (e < 0) return undefined;
      i += e + 3;
    } else if (rest.startsWith("<?")) {
      const e = rest.indexOf("?>");
      if (e < 0) return undefined;
      i += e + 2;
    } else if (rest.startsWith("<![CDATA[")) {
      const e = rest.indexOf("]]>");
      if (e < 0) return undefined;
      i += e + 3;
    } else if (rest.startsWith("</")) {
      const e = rest.indexOf(">");
      if (e < 0) return undefined;
      const end = i + e + 1;
      if (depth === 0) return [i, end];
      depth--;
      i = end;
    } else {
      const tag = startTag(rest, false);
      if (!tag) return undefined;
      if (!tag[3]) depth++;
      i += tag[0];
    }
  }
}

interface Element {
  name: string;
  /** The namespaces in scope after this element's declarations ("" for the default namespace). */
  inScope: Scope;
  /** The namespaces the output has declared on this element or its ancestors. */
  rendered: Scope;
}

/** The canonical form of XML from the source text, given the namespaces in scope where it starts; undefined if it cannot be read. */
function canonicalize(source: string, topScope: Scope): string | undefined {
  // the line breaks of the source as an XML parser reads them
  const xml = source.includes("\r") ? source.replaceAll("\r\n", "\n").replaceAll("\r", "\n") : source;
  let out = "";
  const stack: Element[] = [];
  let i = 0;
  while (i < xml.length) {
    const rest = xml.slice(i);
    if (rest.startsWith("</")) {
      const end = rest.indexOf(">", 2);
      if (end < 0) return undefined;
      const name = rest.slice(2, end).trim();
      const open = stack.pop();
      if (!open || open.name !== name) return undefined;
      out += "</" + name + ">";
      i += end + 1;
    } else if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end < 0) return undefined;
      out += rest.slice(0, end + 3);
      i += end + 3;
    } else if (rest.startsWith("<?")) {
      // as Jena writes them: the target, one space and the data
      const end = rest.indexOf("?>", 2);
      if (end < 0) return undefined;
      const body = rest.slice(2, end);
      let targetEnd = body.search(/[ \t\n\r]/);
      if (targetEnd < 0) targetEnd = body.length;
      out += "<?" + body.slice(0, targetEnd) + " " + body.slice(targetEnd).replace(/^[ \t\n\r]+/, "") + "?>";
      i += end + 2;
    } else if (rest.startsWith("<![CDATA[")) {
      const end = rest.indexOf("]]>");
      if (end < 0) return undefined;
      out += escapeText(rest.slice(9, end));
      i += end + 3;
    } else if (rest.startsWith("<!")) {
      return undefined;
    } else if (rest.startsWith("<")) {
      const tag = startTag(rest, true);
      if (!tag) return undefined;
      const [len, name, attributes, empty] = tag;
      i += len;
      const parent = stack[stack.length - 1];
      const element: Element = {
        name,
        inScope: declare(attributes, parent ? parent.inScope : topScope),
        rendered: new Scope(parent?.rendered),
      };
      // the namespaces the element visibly uses: its own, and those of its prefixed attributes
      const used = new Set([prefixOf(name)]);
      const plain: [string, string, string][] = [];   // namespace, qualified name, value
      for (const [key, value] of attributes) {
        if (key === "xmlns" || key.startsWith("xmlns:")) continue;
        const prefix = prefixOf(key);
        const ns = prefix === "" ? "" : element.inScope.get(prefix) ?? "";
        if (prefix !== "") used.add(prefix);
        plain.push([ns, key, value]);
      }
      // declared where first used, the default namespace first, then by prefix; an empty default namespace is
      // never written (Jena), though it counts as declared
      out += "<" + name;
      for (const prefix of [...used].sort(compare)) {
        const ns = element.inScope.get(prefix) ?? "";
        if (ns === (element.rendered.get(prefix) ?? "")) continue;
        element.rendered.set(prefix, ns);
        if (ns) out += (prefix === "" ? " xmlns" : " xmlns:" + prefix) + `="${ns}"`;   // as Jena: not escaped
      }
      plain.sort((a, b) => compare(a[1], b[1]));   // by qualified name
      for (const [, key, value] of plain) out += ` ${key}="${escapeAttribute(value)}"`;
      out += ">";
      if (empty) out += "</" + name + ">";
      else stack.push(element);
    } else {
      let end = rest.indexOf("<");
      if (end < 0) end = rest.length;
      const text = unescape(rest.slice(0, end));
      if (text === undefined) return undefined;
      out += escapeText(text);
      i += end;
    }
  }
  return stack.length ? undefined : out;
}

/** Compares by UTF-16 code units (ordinal). */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function prefixOf(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? "" : name.slice(0, colon);
}

function localOf(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

/**
 * A start tag at the start of `s`: its length, name, attributes and whether it is empty. Attribute values are
 * normalized as an XML parser does (white space characters become spaces), and with `unescaped` their references
 * are replaced.
 */
function startTag(s: string, unescaped: boolean): [number, string, [string, string][], boolean] | undefined {
  let i = 1;
  const nameLength = s.slice(i).search(/[\s>/]/u);
  if (nameLength < 0) return undefined;
  const nameEnd = nameLength + i;
  const name = s.slice(i, nameEnd);
  if (!name) return undefined;
  i = nameEnd;
  const attributes: [string, string][] = [];
  for (;;) {
    while (i < s.length && isAsciiWhitespace(s[i])) i++;
    if (i >= s.length) return undefined;
    if (s[i] === ">") return [i + 1, name, attributes, false];
    if (s[i] === "/" && s[i + 1] === ">") return [i + 2, name, attributes, true];
    const eq = s.indexOf("=", i);
    if (eq < 0) return undefined;
    const key = s.slice(i, eq).trim();
    let j = eq + 1;
    while (j < s.length && isAsciiWhitespace(s[j])) j++;
    const q = s[j];
    if (q !== '"' && q !== "'") return undefined;
    const close = s.indexOf(q, j + 1);
    if (close < 0) return undefined;
    const raw = s.slice(j + 1, close).replace(/[\t\n\r]/g, " ");
    const value = unescaped ? unescape(raw) : raw;
    if (value === undefined) return undefined;
    attributes.push([key, value]);
    i = close + 1;
  }
}

/** Text with its character and predefined entity references replaced; undefined if it has others. */
function unescape(s: string): string | undefined {
  if (!s.includes("&")) return s;
  let out = "";
  let rest = s;
  for (;;) {
    const at = rest.indexOf("&");
    if (at < 0) break;
    out += rest.slice(0, at);
    const semi = rest.indexOf(";", at);
    if (semi < 0) return undefined;
    const entity = rest.slice(at + 1, semi);
    switch (entity) {
      case "lt": out += "<"; break;
      case "gt": out += ">"; break;
      case "amp": out += "&"; break;
      case "quot": out += '"'; break;
      case "apos": out += "'"; break;
      default:
        if (!entity.startsWith("#")) return undefined;
        const digits = entity.startsWith("#x") ? entity.slice(2) : entity.slice(1);
        if (!(entity.startsWith("#x") ? /^[0-9A-Fa-f]+$/ : /^[0-9]+$/).test(digits)) return undefined;
        const code = parseInt(digits, entity.startsWith("#x") ? 16 : 10);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined;
        out += String.fromCodePoint(code);
    }
    rest = rest.slice(semi + 1);
  }
  return out + rest;
}

/** Text as Jena escapes it in an XML literal. */
function escapeText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** An attribute value as Jena escapes it in an XML literal. */
function escapeAttribute(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}
