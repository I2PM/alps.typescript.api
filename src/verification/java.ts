/**
 * What the Java verifier takes from its standard library and JavaScript lacks: sets and maps that compare their keys by
 * value (Java compares records and lists so), sorted sets of numbers, and whitespace as Java sees it.
 */

export { cmp, collapseWhitespace } from "../sisi/java.js";

/** The characters of Character.isWhitespace, which leave out the non-breaking spaces. */
const WHITESPACE = "[\\t-\\r\\x1c-\\x20\\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]";
const LEADING = new RegExp(`^${WHITESPACE}+`);
const NOT_WHITESPACE = new RegExp(WHITESPACE.replace("[", "[^"));

/** String.strip(). */
export function strip(s: string): string {
  const start = s.replace(LEADING, "");
  let end = start.length;
  while (end > 0 && !NOT_WHITESPACE.test(start[end - 1])) end--;
  return start.slice(0, end);
}

/** String.isBlank(). */
export function isBlank(s: string): boolean {
  return !NOT_WHITESPACE.test(s);
}

const ids = new WeakMap<object, number>();
let lastId = 0;

/** A number for an object, always the same one: for keys of what is compared by identity. 0 stands for none. */
export function idOf(o: object | undefined): number {
  if (o === undefined) return 0;
  let id = ids.get(o);
  if (id === undefined) ids.set(o, id = ++lastId);
  return id;
}

/** A map that compares its keys by a value made of them, in the order of insertion. */
export class KeyedMap<K, V> {
  private readonly entriesByKey = new Map<string | number, [K, V]>();

  constructor(private readonly keyOf: (k: K) => string | number) {}

  get size(): number {
    return this.entriesByKey.size;
  }

  has(k: K): boolean {
    return this.entriesByKey.has(this.keyOf(k));
  }

  get(k: K): V | undefined {
    return this.entriesByKey.get(this.keyOf(k))?.[1];
  }

  /** Sets a value; a key that is there already keeps its place. */
  set(k: K, v: V): void {
    const key = this.keyOf(k);
    const known = this.entriesByKey.get(key);
    if (known) known[1] = v;
    else this.entriesByKey.set(key, [k, v]);
  }

  /** The value of a key, which is made and set if there is none. */
  computeIfAbsent(k: K, make: () => V): V {
    const key = this.keyOf(k);
    let known = this.entriesByKey.get(key);
    if (!known) this.entriesByKey.set(key, known = [k, make()]);
    return known[1];
  }

  *keys(): IterableIterator<K> {
    for (const [k] of this.entriesByKey.values()) yield k;
  }

  entries(): IterableIterator<[K, V]> {
    return this.entriesByKey.values();
  }
}

/** A set that compares its elements by a value made of them, in the order of insertion. */
export class KeyedSet<K> {
  private readonly elements = new Map<string | number, K>();

  constructor(private readonly keyOf: (k: K) => string | number, from: Iterable<K> = []) {
    for (const k of from) this.add(k);
  }

  get size(): number {
    return this.elements.size;
  }

  has(k: K): boolean {
    return this.elements.has(this.keyOf(k));
  }

  /** Adds an element; false if it is there already. */
  add(k: K): boolean {
    const key = this.keyOf(k);
    if (this.elements.has(key)) return false;
    this.elements.set(key, k);
    return true;
  }

  removeIf(condition: (k: K) => boolean): void {
    for (const [key, k] of this.elements) if (condition(k)) this.elements.delete(key);
  }

  [Symbol.iterator](): IterableIterator<K> {
    return this.elements.values();
  }
}

/** A set of numbers in ascending order: TreeSet<Integer>. */
export class IntSet {
  private readonly sorted: number[] = [];

  constructor(from: Iterable<number> = []) {
    this.addAll(from);
  }

  get size(): number {
    return this.sorted.length;
  }

  has(n: number): boolean {
    return this.sorted[this.place(n)] === n;
  }

  add(n: number): boolean {
    const at = this.place(n);
    if (this.sorted[at] === n) return false;
    if (at === this.sorted.length) this.sorted.push(n);
    else this.sorted.splice(at, 0, n);
    return true;
  }

  addAll(from: Iterable<number>): void {
    for (const n of from) this.add(n);
  }

  [Symbol.iterator](): IterableIterator<number> {
    return this.sorted[Symbol.iterator]();
  }

  /** The first place whose number is not smaller. */
  private place(n: number): number {
    let low = 0;
    let high = this.sorted.length;
    if (high === 0 || this.sorted[high - 1] < n) return high;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sorted[middle] < n) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

/** The value of a key of a map, which is made and set if there is none. */
export function computeIfAbsent<K, V>(map: Map<K, V>, k: K, make: () => V): V {
  let v = map.get(k);
  if (v === undefined) map.set(k, v = make());
  return v;
}

/** Whether two lists have the same elements in the same order. */
export function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((e, i) => e === b[i]);
}

/** The elements without repetitions, each at its first place. */
export function distinct<T>(list: Iterable<T>): T[] {
  return [...new Set(list)];
}
