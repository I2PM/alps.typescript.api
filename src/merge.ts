/**
 * Three-way merge of PASS documents: two edits (`ours`, `theirs`) of a common earlier version (`base`) are combined
 * into one document, and the places where both edits collide are reported as conflicts. The rules are those of
 * alps.conformance's FORMAT.md, the same in every PASS library:
 *
 * - What either side removed is removed, what either side added is added. The documents are compared by the
 *   statements of their canonical form, so the direction in which a tool wrote a link does not matter.
 * - `VALUE`: both sides changed a value that can only have one (a label in one language, a transition's target, a
 *   behavior's initial state, a duration, ...) differently. The merged document then has both values.
 * - `DELETED`: one side deleted an element that the other side changed.
 * - `INVALID`: the merged document has a validation error that neither side had.
 *
 * ```ts
 * const r = PassMerge.threeWay(base, ours, theirs);
 * const text = await r.merged.serialize(RdfFormat.CANONICAL_TURTLE);
 * for (const c of r.conflicts) console.log(c.text);
 * ```
 */

import { compare, iriTerm, type CanonicalTerms } from "./canonical.js";
import { PassDocument } from "./document.js";
import { ValidationOptions, type ValidationIssue } from "./validation.js";

const PASS = "http://www.i2pm.net/standard-pass-ont#";

/** The properties the validation shapes allow at most once per element, and alps:extends. */
const SINGLE_VALUED = new Set([
  ...["hasModelComponentID", "hasPriorityNumber", "hasInitialState", "hasSourceState", "hasTargetState",
    "hasTransitionCondition", "hasMessageType", "hasSender", "hasReceiver", "containsPayloadDescription",
    "hasFunctionSpecification", "hasMaximumSubjectInstanceRestriction", "references", "referencesMacroBehavior",
    "requiresMessageSentFrom", "requiresMessageSentTo", "requiresPerformedMessageExchange",
    "requiresReceptionOfMessage", "requiresSendingOfMessage"].map((n) => iriTerm(PASS + n)),
  iriTerm("http://www.imi.kit.edu/abstract-pass-ont#extends"),
]);

/** The kind of a merge conflict. */
export enum MergeConflictKind {
  /** Both sides changed a single-valued property differently. */
  VALUE = "VALUE",
  /** One side deleted an element the other side changed. */
  DELETED = "DELETED",
  /** The merge produced a validation error neither side had. */
  INVALID = "INVALID",
}

/** A merge conflict; `text` is its line in the conformance suite's `conflicts.txt`. */
export class MergeConflict {
  constructor(readonly kind: MergeConflictKind, readonly text: string) {}

  toString(): string {
    return this.text;
  }
}

/** The merged document and the conflicts, sorted by their text. */
export class MergeResult {
  constructor(readonly merged: PassDocument, readonly conflicts: readonly MergeConflict[]) {}

  /** Whether the merge needs no decision. */
  get clean(): boolean {
    return this.conflicts.length === 0;
  }
}

/** The three-way merge (see the module comment). */
export class PassMerge {
  private constructor() {}

  /**
   * Merges `ours` and `theirs`, two edits of `base`. The documents are not changed. Synchronous, in Node and in
   * browsers. The merged document is read from the merged statements as N-Triples, with ours' base IRI.
   *
   * @throws Error if the canonical form refuses one of the documents (see RdfFormat.CANONICAL_TURTLE)
   */
  static threeWay(base: PassDocument, ours: PassDocument, theirs: PassDocument): MergeResult {
    const b = base._canonicalTerms();
    const o = ours._canonicalTerms();
    const t = theirs._canonicalTerms();
    const bLines = lines(b), oLines = lines(o), tLines = lines(t);

    // (B - ((B - O) u (B - T))) u (O - B) u (T - B)
    const merged = new Set<string>();
    for (const l of bLines) if (oLines.has(l) && tLines.has(l)) merged.add(l);
    for (const l of oLines) if (!bLines.has(l)) merged.add(l);
    for (const l of tLines) if (!bLines.has(l)) merged.add(l);
    const text = [...merged].sort(compare).join("\n") + "\n";
    const result = PassDocument._parseNTriples(text, ours.baseIri);

    const conflicts: MergeConflict[] = [];
    valueConflicts(b, o, t, conflicts);
    deleteConflicts(b, o, t, bLines, conflicts);
    invalidConflicts(result, ours, theirs, conflicts);
    conflicts.sort((x, y) => compare(x.text, y.text));
    return new MergeResult(result, Object.freeze(conflicts));
  }
}

function lines(terms: CanonicalTerms[]): Set<string> {
  return new Set(terms.map((s) => s.line));
}

// ---------------------------------------------------------------- VALUE

function valueConflicts(b: CanonicalTerms[], o: CanonicalTerms[], t: CanonicalTerms[], conflicts: MergeConflict[]): void {
  const vb = byKey(b), vo = byKey(o), vt = byKey(t);
  const keys = [...new Set([...vb.keys(), ...vo.keys(), ...vt.keys()])].sort(compare);
  const none = new Set<string>();
  for (const key of keys) {
    const sb = vb.get(key) ?? none, so = vo.get(key) ?? none, st = vt.get(key) ?? none;
    if (equal(so, sb) || equal(st, sb) || equal(so, st)) continue;
    const predicate = key.split(" ")[1];
    const single = SINGLE_VALUED.has(predicate) || [sb, so, st].every((values) => [...values].every((v) => v.startsWith('"')));
    if (single) {
      conflicts.push(new MergeConflict(MergeConflictKind.VALUE,
        `VALUE ${key} | base: ${values(sb)} | ours: ${values(so)} | theirs: ${values(st)}`));
    }
  }
}

/** Objects by key: subject, predicate and, for a literal with a language tag, " @tag". */
function byKey(statements: CanonicalTerms[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const s of statements) {
    let key = `${s.subject} ${s.predicate}`;
    const language = languageOfTerm(s.object);
    if (language !== undefined) key += " @" + language;
    let set = result.get(key);
    if (!set) result.set(key, set = new Set());
    set.add(s.object);
  }
  return result;
}

/** The language tag of a literal term, or undefined. */
function languageOfTerm(term: string): string | undefined {
  if (!term.startsWith('"')) return undefined;
  const close = term.lastIndexOf('"');
  return close + 1 < term.length && term[close + 1] === "@" ? term.slice(close + 2) : undefined;
}

function equal(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function values(set: Set<string>): string {
  return set.size ? [...set].sort(compare).join(" ") : "-";
}

// ---------------------------------------------------------------- DELETED

function deleteConflicts(b: CanonicalTerms[], o: CanonicalTerms[], t: CanonicalTerms[], bLines: Set<string>,
                         conflicts: MergeConflict[]): void {
  const oSubjects = subjects(o), tSubjects = subjects(t);
  const oChanged = mentionedInAdded(o, bLines), tChanged = mentionedInAdded(t, bLines);
  for (const s of subjects(b)) {
    if (!s.startsWith("<")) continue;   // blank nodes get new names when they change
    if (!oSubjects.has(s) && tChanged.has(s)) {
      conflicts.push(new MergeConflict(MergeConflictKind.DELETED, `DELETED ${s} | deleted in ours, changed in theirs`));
    }
    if (!tSubjects.has(s) && oChanged.has(s)) {
      conflicts.push(new MergeConflict(MergeConflictKind.DELETED, `DELETED ${s} | deleted in theirs, changed in ours`));
    }
  }
}

function subjects(statements: CanonicalTerms[]): Set<string> {
  return new Set(statements.map((s) => s.subject));
}

function mentionedInAdded(side: CanonicalTerms[], bLines: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const s of side) {
    if (bLines.has(s.line)) continue;
    result.add(s.subject);
    result.add(s.object);
  }
  return result;
}

// ---------------------------------------------------------------- INVALID

function invalidConflicts(merged: PassDocument, ours: PassDocument, theirs: PassDocument, conflicts: MergeConflict[]): void {
  const defaults = ValidationOptions.defaults();
  const known = new Set<string>();
  for (const side of [ours, theirs]) for (const i of side.validate(defaults).issues) known.add(key(i));
  for (const i of merged.validate(defaults).errors) {
    if (!known.has(key(i))) {
      conflicts.push(new MergeConflict(MergeConflictKind.INVALID, `INVALID ${i.rule} ${i.elementIri} | ${
        i.message.replaceAll("\r\n", " ").replaceAll("\n", " ").replaceAll("\r", " ")}`));
    }
  }
}

function key(i: ValidationIssue): string {
  return `${i.rule}\n${i.elementIri}\n${i.message}`;
}
