/** Models on a server, read with HTTP GET and written with HTTP PUT through the platform's fetch: Node and browsers. */

import { DataFactory, Store } from "n3";
import { canonicalTurtle } from "./canonical.js";
import { PassDocument, decodeText } from "./document.js";
import { detectFormat } from "./formats.js";
import { RdfFormat, formatFromFileName } from "./issues.js";
import { ConcurrentChangeError, MODEL_NOT_FOUND, inTurn, type ModelLocation, type StoredModel } from "./location.js";
import { sha256Hex } from "./sha256.js";

/**
 * How a program identifies itself to a server: a function that gives the value of the `Authorization` header, or
 * undefined for none; it may be asynchronous. The library calls it once for every operation (reading a model, or
 * writing one including the checks around it), so an own function can fetch the value from a key store, ask the user,
 * or renew a token. Credentials are never stored in a model or shown in messages.
 */
export type Credentials = () => string | undefined | Promise<string | undefined>;

export const Credentials = {
  /** A user name and a password (HTTP basic authentication). */
  basic(user: string, password: string): Credentials {
    if (user.includes(":")) throw new Error("A user name cannot contain a colon");
    let bytes = "";
    for (const byte of new TextEncoder().encode(`${user}:${password}`)) bytes += String.fromCharCode(byte);
    const value = `Basic ${btoa(bytes)}`;
    return () => value;
  },

  /** A token, for example from a single sign-on (HTTP bearer authentication). */
  bearer(token: string): Credentials {
    const value = `Bearer ${token}`;
    return () => value;
  },
};

// The addresses Java's URI accepts. URL alone would silently change others (a space, a backslash, http:///host) or
// read a number as a host.
const HOST = String.raw`(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.?`
  + String.raw`|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\]`;
const CHARACTER = String.raw`[A-Za-z0-9_\-!.~'()*;:@&=+$,\/]|%[0-9A-Fa-f]{2}|[^\u0000-\u009f\p{Z}]`;
const ADDRESS = new RegExp(String.raw`^[Hh][Tt][Tt][Pp][Ss]?:\/\/(?:${HOST})(?::\d*)?(?:\/(?:${CHARACTER})*)?`
  + String.raw`(?:\?(?:${CHARACTER}|[?\[\]])*)?$`, "u");

/**
 * A model on a server, read with HTTP GET and written with HTTP PUT. This is
 *
 * - a named graph of a triple store that speaks the SPARQL 1.1 Graph Store Protocol, such as Apache Jena Fuseki or
 *   Oxigraph: `https://server/dataset/data?graph=<the graph's IRI, percent-encoded>` (see `graph`), or
 * - any address at which a server offers a model file; saving needs a server that accepts PUT there.
 *
 * **Changes of others.** The revision is the model's content hash (`doc.contentHash()`), so it does not matter in which
 * order or format the server sends the statements. Before writing, the location reads the stored model again and
 * compares. If the server sends an `ETag`, the write is bound to exactly that state with `If-Match`; otherwise a change
 * in the moment between checking and writing goes unnoticed. (Fuseki 6.4 and Oxigraph 0.5 send none.) After writing, it
 * reads the model back, because some triple stores rewrite values, such as `"007"` to `"7"`: that does not count as a
 * change by someone else.
 *
 * **Credentials** are sent over HTTPS, and over plain HTTP only to this computer or after `allowPlainHttp()`. With
 * credentials, redirects are not followed, so they never reach another address. Cookies and logins the browser knows
 * are never sent.
 *
 * **In a browser** the server must allow the page to use it (CORS), if the page comes from another address: `GET`, for
 * saving also `PUT` and the header `Content-Type`, with credentials the header `Authorization`. An `ETag` is only
 * visible if the server lists it in `Access-Control-Expose-Headers` (it must then allow the header `If-Match`, too);
 * without it, saving compares the content as described above. A browser does not tell a refusal from a server that
 * cannot be reached, nor where a redirect points.
 *
 * An operation gives up on a request that is not answered completely within 60 seconds. How long connecting may take
 * is up to the platform (Node: 10 seconds).
 *
 * Immutable: the methods that change something return a new location.
 */
export class HttpLocation implements ModelLocation {
  /** The address as given. */
  readonly name: string;
  /**
   * The format `write` gets the model in: the one chosen with `withFormat`, else that of the address's file name;
   * everything else, such as a graph, is written in RdfFormat.CANONICAL_TURTLE.
   */
  readonly format: RdfFormat;

  private constructor(name: string, private readonly credentials: Credentials | undefined,
                      private readonly chosenFormat: RdfFormat | undefined, private readonly plainHttpAllowed: boolean) {
    this.name = name;
    const byName = formatByName(name);
    this.format = chosenFormat ?? (!byName || byName === RdfFormat.TURTLE ? RdfFormat.CANONICAL_TURTLE : byName);
  }

  /**
   * The model at an `http:` or `https:` address.
   *
   * @throws Error if it is not a valid address, or contains a user name or password (use `withCredentials` instead)
   */
  static at(address: string): HttpLocation {
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(address)) {
      throw new Error("An address must not contain a user name or password; use credentials");
    }
    if (!ADDRESS.test(address) || !URL.canParse(address)) {
      // Without an address that has an @: what is before it may be a password.
      throw new Error(`Not a valid http(s) address of a model${address.includes("@") ? "" : `: ${address}`}`
        + " (are special characters percent-encoded?)");
    }
    return new HttpLocation(address, undefined, undefined, false);
  }

  /**
   * A named graph of a triple store.
   *
   * @param graphStore the address of the store's Graph Store Protocol service, for example
   *   `https://server/dataset/data` (Fuseki) or `https://server/store` (Oxigraph)
   * @param graphIri the graph's IRI; usually the model's
   */
  static graph(graphStore: string, graphIri: string): HttpLocation {
    HttpLocation.at(graphStore);
    // the same address as the other PASS libraries write
    const encoded = encodeURIComponent(graphIri.replace(/\p{Surrogate}/gu, "?"))
      .replace(/[!~'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return HttpLocation.at(`${graphStore}${graphStore.includes("?") ? "&" : "?"}graph=${encoded}`);
  }

  /** This location with credentials. */
  withCredentials(credentials: Credentials): HttpLocation {
    return new HttpLocation(this.name, credentials, this.chosenFormat, this.plainHttpAllowed);
  }

  /** This location, writing the given format. What is read is in the format the server names. */
  withFormat(format: RdfFormat): HttpLocation {
    return new HttpLocation(this.name, this.credentials, format, this.plainHttpAllowed);
  }

  /** This location, sending credentials over plain HTTP too. Anyone on the way can then read them. */
  allowPlainHttp(): HttpLocation {
    return new HttpLocation(this.name, this.credentials, this.chosenFormat, true);
  }

  async read(): Promise<StoredModel> {
    return (await get(this.name, await this.authorization())).stored;
  }

  write(content: Uint8Array, expectedRevision?: string): Promise<string> {
    // In turn, as for files: two documents of this program would otherwise both compare before either writes.
    return inTurn(new URL(this.name).href, async () =>
      put(this.name, await this.authorization(), content, this.format, expectedRevision));
  }

  toString(): string {
    return this.name;
  }

  private async authorization(): Promise<string | undefined> {
    if (!this.credentials) return undefined;
    const { protocol, hostname } = new URL(this.name);
    if (protocol !== "https:" && !this.plainHttpAllowed && !isThisComputer(hostname)) {
      throw new Error(`Credentials are not sent over plain HTTP to ${hostname}: use https, or allowPlainHttp()`);
    }
    const value = await this.credentials() ?? undefined;
    // Checked here, because the platform's message would show the value; and it drops a line break at the end silently.
    if (value !== undefined && /[^\t\u0020-\u007e\u0080-\u00ff]/.test(value)) {
      throw new Error("The credentials contain characters that cannot be sent, such as a line break");
    }
    return value;
  }
}

// ---------------------------------------------------------------- reading and writing

// At most 128 characters, and no Cache-Control header: a browser would otherwise ask the server for permission first,
// which servers of plain files do not answer. `cache: "no-store"` has the same effect.
const ACCEPT = "text/turtle, application/n-triples;q=0.9, application/rdf+xml;q=0.8, application/ld+json;q=0.7, */*;q=0.1";
const TIMEOUT_SECONDS = 60;
const MAX_REDIRECTS = 5;

/** A complete answer. `status` is 0 for a redirect a browser does not show. */
interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

async function put(address: string, authorization: string | undefined, content: Uint8Array, format: RdfFormat,
                   expectedRevision: string | undefined): Promise<string> {
  const written = await revisionOf(content, format, address);   // first: nothing may fail once the model is stored
  const headers = headersWith(authorization, { "Content-Type": mediaType(format) });
  if (expectedRevision !== undefined) {
    let current: { stored: StoredModel; etag: string | undefined };
    try {
      current = await get(address, authorization);
    } catch (e) {
      if ((e as { code?: unknown } | undefined)?.code === MODEL_NOT_FOUND) throw new ConcurrentChangeError(address);
      throw e;
    }
    if (current.stored.revision !== expectedRevision) throw new ConcurrentChangeError(address);
    if (current.etag !== undefined) headers["If-Match"] = current.etag;
  }
  const answer = await send(address, { method: "PUT", headers, body: content as Uint8Array<ArrayBuffer>, redirect: "manual" });
  if (answer.status === 412 && expectedRevision !== undefined) throw new ConcurrentChangeError(address);
  if (answer.status < 200 || answer.status > 299) throw failure("save", address, answer);
  return revisionAfterWriting(address, authorization, content, format, written);
}

/**
 * Triple stores may rewrite values: Oxigraph and Fuseki's database turn `"007"` into `"7"`, Oxigraph also `"PT0H30M"`
 * into `"PT30M"`. So the stored model is read back: if it differs from the written one in nothing but such values, its
 * revision counts. With any other difference someone else was faster; the revision of the written model then makes the
 * next save notice it.
 */
async function revisionAfterWriting(address: string, authorization: string | undefined, content: Uint8Array,
                                    format: RdfFormat, written: string): Promise<string> {
  try {
    const { stored } = await get(address, authorization);
    if (stored.revision === written) return written;
    const onlyValues = await withoutValues(stored.content, stored.format, address)
      === await withoutValues(content, format, address);
    return onlyValues ? stored.revision : written;
  } catch {
    return written;   // the model is stored; that it cannot be read back must not look like a failed save
  }
}

async function get(address: string, authorization: string | undefined):
  Promise<{ stored: StoredModel; etag: string | undefined }> {
  const headers = headersWith(authorization, { Accept: ACCEPT });
  // A compressed answer has another ETag than the stored model. (A browser decides about compression itself.)
  if (!inBrowser()) headers["Accept-Encoding"] = "identity";
  const answer = authorization === undefined ? await getFollowing(address, headers)
    : await send(address, { headers, redirect: "manual" });
  if (answer.status === 404 || answer.status === 410) {
    throw Object.assign(new Error(`There is no model at this address: ${address}`), { code: MODEL_NOT_FOUND });
  }
  if (answer.status !== 200) throw failure("read", address, answer);
  const contentType = answer.headers.get("Content-Type") ?? "";
  const format = formatOf(contentType, address, answer.body);
  if (!format) {
    throw new Error(`The server did not send a model from ${address} (content type ${contentType || "missing"})`);
  }
  // Only a strong ETag identifies the exact state (RFC 9110, If-Match).
  const etag = answer.headers.get("ETag");
  const usable = etag?.startsWith('"') && !answer.headers.has("Content-Encoding");
  const revision = await revisionOf(answer.body, format, address);
  return { stored: { content: answer.body, format, baseIri: baseIriOf(address), revision }, etag: usable ? etag! : undefined };
}

/** GET that follows redirects, but never from https to http: the redirect itself is the answer then. */
async function getFollowing(address: string, headers: Record<string, string>): Promise<Answer> {
  const signal = AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
  let url = address;
  for (let followed = 0; ; followed++) {
    const answer = await send(address, { headers, redirect: "manual", signal }, url);
    // A browser does not show where a redirect points, but follows it itself.
    if (answer.status === 0) return send(address, { headers, redirect: "follow", signal });
    const target = followed < MAX_REDIRECTS ? redirectTarget(answer, url) : undefined;
    if (target === undefined) return answer;
    url = target;
  }
}

function redirectTarget(answer: Answer, from: string): string | undefined {
  const location = answer.headers.get("Location");
  if (![301, 302, 303, 307, 308].includes(answer.status) || !location || !URL.canParse(location, from)) return undefined;
  const target = new URL(location, from);
  if (target.username || target.password || !/^https?:$/.test(target.protocol)) return undefined;
  return isDowngrade(from, target.href) ? undefined : target.href;
}

function isDowngrade(from: string, to: string): boolean {
  return new URL(from).protocol === "https:" && /^http:/i.test(to);
}

/** One request and its complete answer; messages name `address`, also when the request goes to a redirect's target. */
async function send(address: string, request: RequestInit, url = address): Promise<Answer> {
  try {
    const response = await fetch(url, { credentials: "omit", cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000), ...request });
    if (response.type === "opaqueredirect" || (response.redirected && isDowngrade(url, response.url))) {
      await response.body?.cancel();
      return { status: 0, headers: new Headers(), body: new Uint8Array() };
    }
    return { status: response.status, headers: response.headers, body: new Uint8Array(await response.arrayBuffer()) };
  } catch (e) {
    throw new Error(`No answer from ${address}: ${reasonOf(e)}`, { cause: e });
  }
}

/** Why fetch failed. Node hides the reason in `cause`; browsers tell none. */
function reasonOf(e: unknown): string {
  const error = e as Error & { cause?: { message?: string; code?: string } };
  if (error.name === "TimeoutError") return `not complete within ${TIMEOUT_SECONDS} seconds`;
  const reason = error.cause?.message || error.cause?.code || error.message || String(e);
  return inBrowser() ? `${reason} (the server cannot be reached, or it does not allow this page to use it: it must send`
    + " CORS headers for the page's address, and for saving or a login also allow PUT and the request's headers)" : reason;
}

function failure(what: string, address: string, { status, headers, body }: Answer): Error {
  if (status === 0) {
    return new Error(`Could not ${what} ${address}: the server points to another address, which is not followed here`
      + " (a browser does not show which one)");
  }
  const reason = status === 401 ? "the server wants a login, or refused the credentials"
    : status === 403 ? "the server does not allow it"
    : status === 405 || status === 501 ? "the server does not support it at this address"
    : [301, 302, 303, 307, 308].includes(status)
      ? `the server points to another address: ${headers.get("Location")?.replace(/\/\/[^/?#]*@/, "//") ?? "(none given)"}`
    : "the server answered with an error";
  const detail = new TextDecoder().decode(body.subarray(0, 300)).replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return new Error(`Could not ${what} ${address}: ${reason} (HTTP ${status})`
    + (detail && !detail.startsWith("<") ? `: ${detail}` : ""));
}

function headersWith(authorization: string | undefined, headers: Record<string, string>): Record<string, string> {
  return authorization === undefined ? headers : { ...headers, Authorization: authorization };
}

function inBrowser(): boolean {
  return "document" in globalThis || "WorkerGlobalScope" in globalThis;
}

// ---------------------------------------------------------------- content

/**
 * The content hash; the hash of the bytes for a model that has none (see `contentHash`), and for one that cannot be
 * read with the default options: the caller's options may allow it, or else reading it reports why.
 */
async function revisionOf(content: Uint8Array, format: RdfFormat, address: string): Promise<string> {
  try {
    return (await parse(content, format, address)).contentHash();
  } catch {
    return `bytes:${sha256Hex(content)}`;
  }
}

/** A model's statements without how values are written: every literal of an XSD type but string counts as the same. */
async function withoutValues(content: Uint8Array, format: RdfFormat, address: string): Promise<string> {
  const xsd = "http://www.w3.org/2001/XMLSchema#";
  const some = DataFactory.literal("", DataFactory.namedNode("urn:value"));
  const result = new Store();
  for (const q of (await parse(content, format, address)).rawGraph.getQuads(null, null, null, null)) {
    const type = q.object.termType === "Literal" ? q.object.datatype.value : "";
    result.addQuad(q.subject, q.predicate, type.startsWith(xsd) && type !== `${xsd}string` ? some : q.object);
  }
  return canonicalTurtle(result, []);
}

/** Load issues are not logged here: opening the document reports them. */
function parse(content: Uint8Array, format: RdfFormat, address: string): Promise<PassDocument> {
  return PassDocument.parse(content, { format, baseIri: baseIriOf(address), name: address, _quiet: true });
}

// ---------------------------------------------------------------- formats and addresses

function formatByName(address: string): RdfFormat | undefined {
  if (graphOf(address) !== undefined) return undefined;
  const path = percentDecode(address.replace(/\?.*$/su, "").replace(/^[^:]*:\/\/[^/]*/, ""));
  return formatFromFileName(path.slice(path.lastIndexOf("/") + 1));
}

/** By content type; servers of plain files often send a general one, then by name and content as for a file. */
function formatOf(contentType: string, address: string, content: Uint8Array): RdfFormat | undefined {
  switch (contentType.split(";")[0].trim().toLowerCase()) {
    case "text/turtle":
    case "application/x-turtle":
    case "application/turtle":
      return RdfFormat.TURTLE;
    case "application/n-triples":
      return RdfFormat.N_TRIPLES;
    case "application/rdf+xml":
      return RdfFormat.RDF_XML;
    case "application/ld+json":
      return RdfFormat.JSON_LD;
    case "text/html":
    case "application/xhtml+xml":
      return undefined;   // a login or error page, not a model
    default:
      return detectFormat(address, decodeText(content), formatByName(address));
  }
}

function mediaType(format: RdfFormat): string {
  switch (format) {
    case RdfFormat.RDF_XML: return "application/rdf+xml";
    case RdfFormat.N_TRIPLES: return "application/n-triples";
    case RdfFormat.JSON_LD: return "application/ld+json";
    default: return "text/turtle; charset=utf-8";
  }
}

/** The base IRI of a stored model: its graph's IRI, else its address. */
function baseIriOf(address: string): string {
  const graph = graphOf(address);
  if (graph !== undefined && /^[A-Za-z][A-Za-z0-9+.-]*:[^\u0000-\u0020\u007f<>"{}|\\^`]*$/.test(graph)) return graph;
  return address.split("?", 1)[0];
}

/** The graph a Graph Store Protocol address names. */
function graphOf(address: string): string | undefined {
  const query = address.indexOf("?");
  const part = query < 0 ? undefined : address.slice(query + 1).split("&").find((p) => p.startsWith("graph="));
  return part === undefined ? undefined : percentDecode(part.slice(6).replaceAll("+", " "));
}

/** Unlike decodeURIComponent, reads bytes that are not UTF-8 as U+FFFD instead of failing. */
function percentDecode(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (bytes) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(bytes.slice(1).split("%"), (b) => parseInt(b, 16))));
}

/** Whether a host is this computer, by its name or literal address; names are not looked up. */
function isThisComputer(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}
