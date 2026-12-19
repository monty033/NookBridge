/**
 * The `nook-mcp` in-memory note cache (ceiling plan §3A.2, OD7).
 *
 * One MCP proxy process serves one model session, so entries are keyed by
 * daemon note id with no per-caller keying. The cache is bounded on four axes
 * at once:
 *
 *   - total bytes of cached Markdown, with the outline and page indexes charged
 *     inside the same budget;
 *   - entry count, evicted least-recently-used;
 *   - idle lifetime, refreshed on access;
 *   - absolute lifetime from fetch, never extended by access.
 *
 * It is process memory only: nothing in this module imports a filesystem
 * module, and note bodies are never logged. The OS may still swap or dump the
 * process; "memory-only" is an application property, not an OS guarantee.
 */

import {
  MCP_CACHE_ABSOLUTE_TTL_MS,
  MCP_CACHE_IDLE_TTL_MS,
  MCP_CACHE_MAX_ENTRIES,
  MCP_CACHE_TOTAL_BYTES,
  MCP_OUTLINE_ENTRY_CHARGE_BYTES,
  MCP_PAGE_INDEX_ENTRY_CHARGE_BYTES,
  RESPONSE_BODY_BYTES,
} from "../core/size-limits.js";
import type { OutlineIndex, PageSpan } from "./paging.js";

/** The metadata half of a cached note; bounded strings and flags only. */
export interface CachedNoteMetadata {
  readonly id: string;
  readonly title: string;
  readonly revision?: string;
  readonly dateCreated?: number;
  readonly dateModified?: number;
  readonly notebookId?: string;
  readonly pinned?: boolean;
  readonly favorite?: boolean;
  readonly localOnly?: boolean;
  readonly conflicted?: boolean;
  readonly locked?: boolean;
}

/** Everything the cache stores for one note. */
export interface NoteCacheEntry {
  readonly noteId: string;
  readonly note: CachedNoteMetadata;
  readonly markdown: string;
  readonly markdownBytes: number;
  readonly markdownSha256: string;
  readonly revision?: string;
  readonly integrityToken: string;
  readonly outline: OutlineIndex;
  readonly pages: readonly PageSpan[];
  /** Selector keys that resolved to this note when it was fetched. */
  readonly selectorKeys: ReadonlySet<string>;
  readonly fetchedAt: number;
  readonly lastAccessAt: number;
}

/** Bounds one cache applies; defaults are the registry values. */
export interface NoteCacheLimits {
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly idleTtlMs: number;
  readonly absoluteTtlMs: number;
  /** Largest Markdown size of one entry (the daemon's body bound today). */
  readonly maxEntryBytes: number;
}

export const DEFAULT_NOTE_CACHE_LIMITS: NoteCacheLimits = Object.freeze({
  totalBytes: MCP_CACHE_TOTAL_BYTES,
  maxEntries: MCP_CACHE_MAX_ENTRIES,
  idleTtlMs: MCP_CACHE_IDLE_TTL_MS,
  absoluteTtlMs: MCP_CACHE_ABSOLUTE_TTL_MS,
  maxEntryBytes: RESPONSE_BODY_BYTES,
});

/** What a caller supplies to insert; the cache stamps times and derives size. */
export interface NoteCacheInsert {
  readonly noteId: string;
  readonly note: CachedNoteMetadata;
  readonly markdown: string;
  readonly markdownBytes: number;
  readonly markdownSha256: string;
  readonly revision?: string;
  readonly integrityToken: string;
  readonly outline: OutlineIndex;
  readonly pages: readonly PageSpan[];
  readonly selectorKeys: readonly string[];
}

type MutableEntry = Omit<NoteCacheEntry, "selectorKeys" | "lastAccessAt"> & {
  lastAccessAt: number;
  readonly selectorKeys: Set<string>;
};

function chargedBytes(entry: {
  readonly markdownBytes: number;
  readonly outline: OutlineIndex;
  readonly pages: readonly PageSpan[];
}): number {
  return (
    entry.markdownBytes +
    entry.outline.entries.length * MCP_OUTLINE_ENTRY_CHARGE_BYTES +
    entry.pages.length * MCP_PAGE_INDEX_ENTRY_CHARGE_BYTES
  );
}

export interface NoteCacheOptions {
  readonly limits?: Partial<NoteCacheLimits>;
  /** Milliseconds source; tests inject a fake clock. */
  readonly clock?: () => number;
}

/**
 * A bounded, LRU, TTL cache of projected notes. All methods are synchronous:
 * no daemon call is made here, so the caller decides what a miss means.
 */
export class NoteContentCache {
  readonly #limits: NoteCacheLimits;
  readonly #clock: () => number;
  readonly #entries = new Map<string, MutableEntry>();
  #bytes = 0;

  constructor(options: NoteCacheOptions = {}) {
    this.#limits = Object.freeze({ ...DEFAULT_NOTE_CACHE_LIMITS, ...options.limits });
    this.#clock = options.clock ?? Date.now;
  }

  get limits(): NoteCacheLimits {
    return this.#limits;
  }

  /** Total charged bytes currently held. */
  get bytes(): number {
    return this.#bytes;
  }

  /** Entries currently held (expired ones are removed lazily). */
  get size(): number {
    this.#purgeExpired();
    return this.#entries.size;
  }

  #expired(entry: NoteCacheEntry, now: number): boolean {
    return (
      now - entry.lastAccessAt >= this.#limits.idleTtlMs ||
      now - entry.fetchedAt >= this.#limits.absoluteTtlMs
    );
  }

  #purgeExpired(): void {
    const now = this.#clock();
    for (const [noteId, entry] of this.#entries) {
      if (this.#expired(entry, now)) this.#remove(noteId);
    }
  }

  #remove(noteId: string): void {
    const entry = this.#entries.get(noteId);
    if (entry === undefined) return;
    this.#entries.delete(noteId);
    this.#bytes -= chargedBytes(entry);
  }

  /** Touch an entry: refresh its idle clock and make it most-recently used. */
  #touch(entry: MutableEntry): void {
    entry.lastAccessAt = this.#clock();
    this.#entries.delete(entry.noteId);
    this.#entries.set(entry.noteId, entry);
  }

  /** One entry by note id, or `undefined` when absent or expired. */
  get(noteId: string): NoteCacheEntry | undefined {
    const entry = this.#entries.get(noteId);
    if (entry === undefined) return undefined;
    if (this.#expired(entry, this.#clock())) {
      this.#remove(noteId);
      return undefined;
    }
    this.#touch(entry);
    return entry;
  }

  /** One entry whose stored selector set contains `selectorKey`. */
  find(selectorKey: string): NoteCacheEntry | undefined {
    this.#purgeExpired();
    for (const entry of this.#entries.values()) {
      if (entry.selectorKeys.has(selectorKey)) {
        this.#touch(entry);
        return entry;
      }
    }
    return undefined;
  }

  /** Record another selector that resolved to an existing entry. */
  addSelector(noteId: string, selectorKey: string): void {
    const entry = this.#entries.get(noteId);
    if (entry !== undefined) entry.selectorKeys.add(selectorKey);
  }

  /** Forget one selector from every entry (a path that now resolves elsewhere). */
  forgetSelector(selectorKey: string): void {
    for (const entry of this.#entries.values()) entry.selectorKeys.delete(selectorKey);
  }

  /**
   * Insert one entry, evicting expired and least-recently-used entries until
   * both bounds fit. An entry that cannot fit even alone is not retained and
   * `undefined` is returned; the caller still has the fetched bytes and may
   * serve page 0 transiently.
   */
  put(insert: NoteCacheInsert): NoteCacheEntry | undefined {
    const now = this.#clock();
    const charged = chargedBytes(insert);
    // The per-entry bound is on the note's Markdown, as the brief states it;
    // the index is charged to the shared total budget below.
    if (insert.markdownBytes > this.#limits.maxEntryBytes || charged > this.#limits.totalBytes) {
      return undefined;
    }
    this.#purgeExpired();
    const previous = this.#entries.get(insert.noteId);
    const selectorKeys = new Set(insert.selectorKeys);
    if (previous !== undefined) for (const key of previous.selectorKeys) selectorKeys.add(key);
    this.#remove(insert.noteId);
    while (
      this.#entries.size >= this.#limits.maxEntries ||
      this.#bytes + charged > this.#limits.totalBytes
    ) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#remove(oldest.value);
    }
    const entry: MutableEntry = {
      noteId: insert.noteId,
      note: insert.note,
      markdown: insert.markdown,
      markdownBytes: insert.markdownBytes,
      markdownSha256: insert.markdownSha256,
      ...(insert.revision === undefined ? {} : { revision: insert.revision }),
      integrityToken: insert.integrityToken,
      outline: insert.outline,
      pages: insert.pages,
      selectorKeys,
      fetchedAt: now,
      lastAccessAt: now,
    };
    this.#entries.set(entry.noteId, entry);
    this.#bytes += charged;
    return entry;
  }

  /** Drop one note (a write touched it, or a revocation was observed). */
  purge(noteId: string): void {
    this.#remove(noteId);
  }

  /** Drop everything (proxy shutdown or a test reset). */
  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
