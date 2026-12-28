import type { PopulatePaths } from './collection';
import type { TableDef } from './table';
import { Throttle } from './throttle';
import type { ChangeMap } from './types';

/**
 * Told about every commit that changes a collection, around its live queries: `before` runs ahead
 * of every live query of the commit, `after` once they all have been told. `null` means the
 * changes are not known (another connection changed many rows): anything may have changed.
 */
export type CollectionWatcher = {
  before(changes: ChangeMap | null): void;
  after(changes: ChangeMap | null): void;
};

/** What relations need from the collection their documents come from. */
export interface RelationSource {
  readonly def: TableDef;
  /** Its documents held in memory (`cache: 'memory'`), or `undefined`. */
  memoryDoc(key: string): any | null | undefined;
  readonly inMemory: boolean;
  /** The stored documents with these keys, by key. Missing ones are left out. */
  readByKeys(keys: string[]): Promise<Map<string, any>>;
  watch(watcher: CollectionWatcher): () => void;
  /** Its own relations that `paths` name: what a nested `populate` attaches to its documents. */
  relationsOf(paths: PopulatePaths | undefined): ResolvedRelation[];
}

/** A relation of a schema, joined to the collection its documents come from. */
export type ResolvedRelation = {
  name: string;
  many: boolean;
  source: RelationSource;
  /** The keys a document refers to, as the source stores them. */
  keysOf(doc: any): string[];
  /** The relation's `match`, and the read's, when it has one. */
  match?: (doc: any) => boolean;
  /** The relation's `view`: what is attached in place of each document. */
  view?: (doc: any) => any;
  /** The relations to attach to the documents this one attaches (a nested `populate`). Never with a `view`. */
  nested?: ResolvedRelation[];
};

/**
 * The views made, per view function and document object. A view runs once for a document: rows
 * that refer to the same document get the same object, and a document that a commit did not
 * replace keeps its view, so the rows that show it keep their identity. Weak on both sides: a
 * replaced document takes its view with it.
 */
const views = new WeakMap<(doc: any) => any, WeakMap<object, any>>();

const viewOf = (view: (doc: any) => any, doc: any) => {
  if (typeof doc !== 'object') return view(doc);
  let made = views.get(view);
  if (!made) views.set(view, (made = new WeakMap()));
  if (made.has(doc)) return made.get(doc);
  const result = view(doc);
  made.set(doc, result);
  return result;
};

export const relationKeys = (
  doc: any,
  read: (doc: any) => unknown,
  many: boolean,
  source: { keyParam(key: string | number): string | number }
): string[] => {
  const value = read(doc);
  const values = many ? (Array.isArray(value) ? value : []) : [value];
  const keys: string[] = [];
  for (const item of values) {
    if (item === null || item === undefined || (typeof item !== 'string' && typeof item !== 'number')) continue;
    try {
      keys.push(String(source.keyParam(item)));
    } catch {
      // Not a key the source can hold (a float for an integer key): it refers to nothing.
    }
  }
  return keys;
};

/** Whether a relation attaches this document: it is there (`undefined` / `null` is missing) and matches. */
const attaches = (relation: ResolvedRelation, doc: any): boolean =>
  doc !== null && doc !== undefined && (!relation.match || relation.match(doc));

/** The value of a relation, given how to find a document by key. */
const attach = (relation: ResolvedRelation, keys: string[], find: (key: string) => any) => {
  const keep = (doc: any) => attaches(relation, doc);
  const { view } = relation;
  if (relation.many) {
    const docs: any[] = [];
    for (const key of keys) {
      const doc = find(key);
      if (keep(doc)) docs.push(view ? viewOf(view, doc) : doc);
    }
    return docs;
  }
  const doc = keys.length ? find(keys[0]) : null;
  if (!keep(doc)) return null;
  return view ? viewOf(view, doc) : doc;
};

/**
 * Attaches the relations to documents read once (`find`, `get`): one read per relation whose
 * source is not in memory, for all the documents at once. The documents are changed in place.
 */
export async function populateDocs(docs: any[], relations: ResolvedRelation[]): Promise<void> {
  if (!docs.length || !relations.length) return;
  const keysByDoc = docs.map((doc) => relations.map((relation) => relation.keysOf(doc)));
  const found = await Promise.all(
    relations.map((relation, r) => {
      if (relation.source.inMemory) return undefined;
      const keys = new Set<string>();
      keysByDoc.forEach((perRelation) => perRelation[r].forEach((key) => keys.add(key)));
      return keys.size ? relation.source.readByKeys([...keys]) : new Map<string, any>();
    })
  );
  if (relations.some((relation) => relation.nested)) {
    await Promise.all(
      relations.map(async (relation, r) => {
        if (!relation.nested) return;
        // By key from here on, a source held in memory too: a commit may replace its documents during the reads.
        const byKey = new Map<string, any>();
        for (const perRelation of keysByDoc) {
          for (const key of perRelation[r]) {
            if (byKey.has(key)) continue;
            const doc = found[r] ? found[r]!.get(key) : relation.source.memoryDoc(key);
            if (attaches(relation, doc)) byKey.set(key, doc);
          }
        }
        const copies = await populateCopies(byKey.values(), relation.nested);
        byKey.forEach((doc, key) => byKey.set(key, copies.get(doc)));
        found[r] = byKey;
      })
    );
  }
  docs.forEach((doc, i) => {
    relations.forEach((relation, r) => {
      const byKey = found[r];
      doc[relation.name] = attach(relation, keysByDoc[i][r], (key) =>
        byKey ? byKey.get(key) : relation.source.memoryDoc(key)
      );
    });
  });
}

/** Copies of the documents with the relations attached, by the document copied: the ones given may be shared. */
async function populateCopies(docs: Iterable<any>, relations: ResolvedRelation[]): Promise<Map<any, any>> {
  const copies = new Map<any, any>();
  for (const doc of docs) copies.set(doc, { ...doc });
  await populateDocs([...copies.values()], relations);
  return copies;
}

type Entry = { doc: any; refs: any[] };

/**
 * Keeps the relations of a live query's result attached as either side changes.
 *
 * It sits between the live query and its listeners. A document of the result keeps its populated
 * object while it and the documents it refers to stay the same objects, so only the rows a change
 * reaches are new: a renamed label makes new objects of the rows that show it, and no others.
 *
 * A source held in memory is read from there. Any other source has a cache here, of the documents
 * the result refers to and nothing else: a result that refers to keys not in it reads those keys
 * (one read per relation) and is delivered once they are in. Commits to the source update the
 * cache directly from their changes, so it never reads a key twice while the result refers to it.
 * A read in flight never overwrites what a commit wrote meanwhile.
 *
 * The database tells sources' watchers about a commit before any live query hears of it, so a
 * commit that changes the result and the documents it refers to is delivered once, already right.
 *
 * Nested relations are not live. The documents a nested `populate` attaches are read once for each
 * document they are attached to, and kept with it until a commit replaces that document: a comment's
 * task that changes is delivered with its owner as stored then, but an owner that changes (or arrives
 * after its task, whose `owner` read as `null`) delivers nothing. Their sources are not watched.
 *
 * With `throttleMs` it is the one place results are throttled (its live query runs without): a
 * change of the result and a change of a document it refers to wait for the same window, and the
 * work they need, reads included, runs once when it comes.
 */
export class LivePopulator {
  private base: any[] | undefined;
  private emitted: any[] | undefined;
  private entries = new Map<any, Entry>();
  /** Per relation whose source is not in memory: the documents read, `null` for a key with none. */
  private readonly caches = new Map<ResolvedRelation, Map<string, any>>();
  /** Keys being read, per relation. A commit to one of them is kept: it is newer than the read. */
  private readonly reading = new Map<ResolvedRelation, Set<string>>();
  /**
   * Per relation with a nested `populate`: the copy of each attached document that has its own
   * relations attached, by the document. A commit that replaces the document leaves its copy behind,
   * which is what reads the nested relations again.
   */
  private readonly nested = new Map<ResolvedRelation, WeakMap<object, any>>();
  /** Bumped when a cache is dropped, so a read that started before is not kept. */
  private epoch = 0;
  private fetching = false;
  private again = false;
  /** Keys the delivered result refers to, per relation. */
  private referenced = new Map<ResolvedRelation, Set<string>>();
  private readonly unwatch: (() => void)[] = [];
  private stopped = false;
  private readonly throttle: Throttle;

  constructor(
    private readonly relations: ResolvedRelation[],
    private readonly deliver: (docs: any[]) => void,
    private readonly onError: (err: unknown) => void,
    throttleMs?: number
  ) {
    this.throttle = new Throttle(throttleMs, () => this.resolve());
    for (const relation of relations) {
      if (relation.nested) this.nested.set(relation, new WeakMap());
      if (!relation.source.inMemory) {
        this.caches.set(relation, new Map());
        this.reading.set(relation, new Set());
      }
    }
    for (const source of new Set(relations.map((relation) => relation.source))) {
      this.unwatch.push(
        source.watch({
          before: (changes) => this.sourceChanging(source, changes),
          after: (changes) => this.sourceChanged(source, changes),
        })
      );
    }
  }

  /** A new result from the live query. */
  onResult(docs: any[]) {
    if (this.stopped) return;
    this.base = docs;
    this.throttle.request();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.throttle.cancel();
    this.unwatch.forEach((unwatch) => unwatch());
  }

  private sourceChanging(source: RelationSource, changes: ChangeMap | null) {
    for (const [relation, cache] of this.caches) {
      if (relation.source !== source) continue;
      if (!changes) {
        cache.clear();
        this.epoch++;
        continue;
      }
      const reading = this.reading.get(relation)!;
      changes.forEach((change, key) => {
        if (cache.has(key) || reading.has(key)) cache.set(key, change ? change.doc : null);
      });
    }
  }

  private sourceChanged(source: RelationSource, changes: ChangeMap | null) {
    if (this.stopped || !this.base) return;
    const reaches = this.relations.some((relation) => {
      if (relation.source !== source) return false;
      if (!changes) return true;
      const keys = this.referenced.get(relation);
      if (!keys || !keys.size) return false;
      for (const key of changes.keys()) if (keys.has(key)) return true;
      return false;
    });
    if (reaches) this.throttle.request();
  }

  private lookup(relation: ResolvedRelation, key: string): any {
    return relation.source.inMemory ? relation.source.memoryDoc(key) : this.caches.get(relation)!.get(key);
  }

  /** Keys the current result refers to that are not read yet, per relation. */
  private missing(): Map<ResolvedRelation, string[]> {
    const missing = new Map<ResolvedRelation, string[]>();
    for (const [relation, cache] of this.caches) {
      const keys = new Set<string>();
      for (const doc of this.base!) {
        for (const key of relation.keysOf(doc)) if (!cache.has(key)) keys.add(key);
      }
      if (keys.size) missing.set(relation, [...keys]);
    }
    return missing;
  }

  /** Documents the current result attaches whose nested relations are not read yet, per relation. */
  private missingNested(): Map<ResolvedRelation, Set<any>> {
    const missing = new Map<ResolvedRelation, Set<any>>();
    for (const [relation, copies] of this.nested) {
      const docs = new Set<any>();
      for (const doc of this.base!) {
        for (const key of relation.keysOf(doc)) {
          const related = this.lookup(relation, key);
          if (attaches(relation, related) && !copies.has(related)) docs.add(related);
        }
      }
      if (docs.size) missing.set(relation, docs);
    }
    return missing;
  }

  /**
   * Brings the delivered result up to date: reads the keys it lacks, then the nested relations of
   * the documents it has, then renders. Returns whether it delivered something or started a read,
   * which is what a throttle window is opened by.
   */
  private resolve(): boolean {
    if (this.stopped || !this.base) return false;
    if (this.fetching) {
      this.again = true;
      return false;
    }
    const missing = this.missing();
    if (missing.size) return this.fetch(() => this.readMissing(missing));
    if (this.nested.size) {
      const nested = this.missingNested();
      if (nested.size) return this.fetch(() => this.readNested(nested));
    }
    return this.render();
  }

  /** Resolves again once `read` is done. Changes that come meanwhile wait for it. */
  private fetch(read: () => Promise<void>): true {
    this.fetching = true;
    read().then(
      () => {
        this.fetching = false;
        this.again = false;
        this.resolve();
      },
      (err) => {
        this.fetching = false;
        if (this.stopped) return;
        this.onError(err);
        if (this.again) {
          this.again = false;
          this.resolve();
        }
      }
    );
    return true;
  }

  private async readMissing(missing: Map<ResolvedRelation, string[]>): Promise<void> {
    const epoch = this.epoch;
    missing.forEach((keys, relation) => keys.forEach((key) => this.reading.get(relation)!.add(key)));
    let results: Map<string, any>[];
    try {
      results = await Promise.all([...missing].map(([relation, keys]) => relation.source.readByKeys(keys)));
    } catch (err) {
      missing.forEach((keys, relation) => keys.forEach((key) => this.reading.get(relation)!.delete(key)));
      throw err;
    }
    let i = 0;
    missing.forEach((keys, relation) => {
      const found = results[i++];
      const cache = this.caches.get(relation)!;
      for (const key of keys) {
        this.reading.get(relation)!.delete(key);
        // A commit to the key since the read started wrote a newer state than the read saw.
        if (epoch === this.epoch && !cache.has(key)) cache.set(key, found.get(key) ?? null);
      }
    });
  }

  /** A document a commit replaces meanwhile is another object, so `resolve` reads for it again. */
  private async readNested(missing: Map<ResolvedRelation, Set<any>>): Promise<void> {
    await Promise.all(
      [...missing].map(async ([relation, docs]) => {
        const copies = await populateCopies(docs, relation.nested!);
        copies.forEach((copy, doc) => this.nested.get(relation)!.set(doc, copy));
      })
    );
  }

  private render(): boolean {
    const base = this.base!;
    const relations = this.relations;
    const entries = new Map<any, Entry>();
    const referenced = new Map<ResolvedRelation, Set<string>>(relations.map((relation) => [relation, new Set()]));
    const docs = new Array(base.length);
    const previous = this.emitted;
    let changed = !previous || previous.length !== base.length;
    base.forEach((doc, i) => {
      const keys = relations.map((relation) => relation.keysOf(doc));
      const refs: any[] = [];
      relations.forEach((relation, r) => {
        const seen = referenced.get(relation)!;
        for (const key of keys[r]) {
          seen.add(key);
          refs.push(this.lookup(relation, key));
        }
      });
      const before = this.entries.get(doc);
      let entry: Entry;
      if (before && before.refs.length === refs.length && before.refs.every((ref, j) => ref === refs[j])) {
        entry = before;
      } else {
        const populated = { ...doc };
        relations.forEach((relation, r) => {
          const copies = this.nested.get(relation);
          populated[relation.name] = attach(relation, keys[r], (key) => {
            const related = this.lookup(relation, key);
            // Without a copy it is missing or does not match: `attach` leaves it out either way.
            return copies && related ? (copies.get(related) ?? related) : related;
          });
        });
        entry = { doc: populated, refs };
      }
      entries.set(doc, entry);
      docs[i] = entry.doc;
      if (!changed && previous![i] !== entry.doc) changed = true;
    });
    this.entries = entries;
    this.referenced = referenced;
    // The caches hold what the result refers to, and the keys being read: nothing else.
    for (const [relation, cache] of this.caches) {
      const keep = referenced.get(relation)!;
      const reading = this.reading.get(relation)!;
      for (const key of cache.keys()) if (!keep.has(key) && !reading.has(key)) cache.delete(key);
    }
    if (!changed) return false;
    this.emitted = docs;
    try {
      this.deliver(docs);
    } catch (err) {
      this.onError(err);
    }
    return true;
  }
}
