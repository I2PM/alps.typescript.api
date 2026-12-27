/**
 * A minimal XML reader for the SimpleSim response definitions of interface subjects: elements, attributes, text,
 * character and the predefined entity references, CDATA sections, comments and processing instructions. Document type
 * declarations are not read (the caller refuses them). Throws an Error for text that is not well-formed.
 */

export interface XmlElement {
  /** The tag name as written (with its prefix, if any). */
  readonly name: string;
  readonly children: (XmlElement | string)[];
}

const NAME = /[A-Za-z_:À-￿][-A-Za-z0-9._:·À-￿]*/y;
const PREDEFINED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** How deep elements may be nested (reading them is recursive) */
const MAX_DEPTH = 100;

/** Parses a document and returns its root element. */
export function parseXml(text: string): XmlElement {
  let i = 0;
  let depth = 0;
  const fail = (what: string): never => {
    const before = text.slice(0, i);
    const line = before.split("\n").length;
    const column = i - (before.lastIndexOf("\n") + 1);
    throw new Error(`${what}: line ${line}, column ${column}`);
  };
  const name = (): string => {
    NAME.lastIndex = i;
    const m = NAME.exec(text);
    if (!m) fail("not well-formed (invalid token)");
    i += m![0].length;
    return m![0];
  };
  const spaces = () => {
    while (i < text.length && " \t\r\n".includes(text[i])) i++;
  };
  const decode = (raw: string): string => raw.replace(/&([^;&<]*);|&/g, (all, ref: string | undefined) => {
    if (ref === undefined) fail("not well-formed (invalid token)");
    if (ref!.startsWith("#x")) return String.fromCodePoint(parseInt(ref!.slice(2), 16));
    if (ref!.startsWith("#")) return String.fromCodePoint(parseInt(ref!.slice(1), 10));
    const found = PREDEFINED[ref!];
    if (found === undefined) fail(`undefined entity &${ref};`);
    return found;
  });
  /** Skips comments, processing instructions and white space outside the root element. */
  const misc = () => {
    for (;;) {
      spaces();
      if (text.startsWith("<?", i)) {
        const end = text.indexOf("?>", i + 2);
        if (end < 0) fail("unclosed token");
        i = end + 2;
      } else if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        if (end < 0) fail("unclosed token");
        i = end + 3;
      } else {
        return;
      }
    }
  };
  const element = (): XmlElement => {
    if (text[i] !== "<") fail("syntax error");
    if (depth >= MAX_DEPTH) fail(`elements nested more than ${MAX_DEPTH} levels deep`);
    i++;
    const tag = name();
    for (;;) {
      spaces();
      if (text.startsWith("/>", i)) {
        i += 2;
        return { name: tag, children: [] };
      }
      if (text[i] === ">") {
        i++;
        break;
      }
      name();
      spaces();
      if (text[i] !== "=") fail("not well-formed (invalid token)");
      i++;
      spaces();
      const quote = text[i];
      if (quote !== '"' && quote !== "'") fail("not well-formed (invalid token)");
      const end = text.indexOf(quote, i + 1);
      if (end < 0) fail("unclosed token");
      decode(text.slice(i + 1, end));
      i = end + 1;
    }
    const children: (XmlElement | string)[] = [];
    for (;;) {
      if (i >= text.length) fail("no element found");
      if (text.startsWith("</", i)) {
        i += 2;
        const closing = name();
        if (closing !== tag) fail("mismatched tag");
        spaces();
        if (text[i] !== ">") fail("not well-formed (invalid token)");
        i++;
        return { name: tag, children };
      }
      if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        if (end < 0) fail("unclosed token");
        i = end + 3;
      } else if (text.startsWith("<![CDATA[", i)) {
        const end = text.indexOf("]]>", i + 9);
        if (end < 0) fail("unclosed CDATA section");
        children.push(text.slice(i + 9, end));
        i = end + 3;
      } else if (text.startsWith("<?", i)) {
        const end = text.indexOf("?>", i + 2);
        if (end < 0) fail("unclosed token");
        i = end + 2;
      } else if (text[i] === "<") {
        depth++;
        children.push(element());
        depth--;
      } else {
        let end = text.indexOf("<", i);
        if (end < 0) end = text.length;
        children.push(decode(text.slice(i, end)));
        i = end;
      }
    }
  };
  misc();
  if (i >= text.length) fail("no element found");
  const root = element();
  misc();
  if (i < text.length) fail("junk after document element");
  return root;
}

/** All text inside an element, in document order (like ElementTree's itertext). */
export function textOf(e: XmlElement): string {
  return e.children.map((c) => (typeof c === "string" ? c : textOf(c))).join("");
}

/** The element children of an element. */
export function elementsOf(e: XmlElement): XmlElement[] {
  return e.children.filter((c): c is XmlElement => typeof c !== "string");
}

/** The tag name without its prefix. */
export function localName(e: XmlElement): string {
  return e.name.slice(e.name.indexOf(":") + 1);
}
