/**
 * Dead-span fingerprints: the containment memory for giant spans that killed
 * the projection worker.
 *
 * A span job that dies (8 s job timeout, heap exhaustion, crash) costs the
 * daemon one worker death, and three of them inside the breaker's window take
 * every worker read down for the cooldown. A byte bound cannot separate the
 * spans that die from the ones that complete, because the death is a function
 * of the host's load as much as of the span: on a quiet host a 448 KiB
 * blockquote completes, on a busy one a 368 KiB one times out. So the first
 * attempt is left exactly as base would run it, and only a span that actually
 * died is remembered: a later read that would post the same bytes is refused
 * `unavailable` before the job, without a worker job and without a breaker
 * count. One bad note can therefore cost at most one death per fingerprint
 * lifetime, at any load.
 *
 * What is stored is a SHA-256 digest of the span bytes, never the bytes
 * themselves. The digest is one-way, the store lives in daemon process memory
 * only (never on disk), is bounded by {@link DEAD_SPAN_MAX_ENTRIES}, and every
 * entry expires after {@link DEAD_SPAN_TTL_MS} or on restart. Note content
 * itself never enters this module. `AGENTS.md` forbids note contents in logs,
 * commits and descriptions; a one-way digest in memory is neither the content
 * nor a credential, and `docs/security-and-privacy.md` keeps note bodies in the
 * daemon, which this is. The conclusion: no boundary moves.
 *
 * The fingerprint covers the span bytes only, not the note id or revision.
 * The death is caused by what the span decodes into, so identical bytes in
 * another note are equally dead and sharing the entry saves a death; a changed
 * note changes its bytes and therefore gets a fresh attempt automatically.
 */

import { createHash } from "node:crypto";

/** Most dead-span fingerprints remembered at once (LRU). */
export const DEAD_SPAN_MAX_ENTRIES = 1_024;

/** How long one dead-span fingerprint is remembered, in milliseconds. */
export const DEAD_SPAN_TTL_MS = 24 * 60 * 60 * 1_000;

/** The one-way fingerprint of a span's bytes. Never the bytes themselves. */
export function fingerprintSpanBytes(bytes: string): string {
  return createHash("sha256").update(bytes, "utf8").digest("hex");
}

/** A bounded, expiring set of dead-span fingerprints (process memory only). */
export interface DeadSpanStore {
  /** Whether this fingerprint is remembered and not expired. */
  has(fingerprint: string): boolean;
  /** Remember one dead span, evicting the least recently used past the bound. */
  record(fingerprint: string): void;
  /** Entries currently held (tests and diagnostics; never wire-visible). */
  readonly size: number;
}

/**
 * Create the store. `now` is injectable so expiry and LRU order are testable
 * without waiting.
 */
export function createDeadSpanStore(
  options: {
    readonly maxEntries?: number;
    readonly ttlMs?: number;
    readonly now?: () => number;
  } = {},
): DeadSpanStore {
  const maxEntries = options.maxEntries ?? DEAD_SPAN_MAX_ENTRIES;
  const ttlMs = options.ttlMs ?? DEAD_SPAN_TTL_MS;
  const now = options.now ?? Date.now;
  // Map keeps insertion order: re-inserting on a hit moves an entry to the
  // back, so the first key is always the least recently used.
  const entries = new Map<string, number>();

  const live = (fingerprint: string): boolean => {
    const expiresAt = entries.get(fingerprint);
    if (expiresAt === undefined) return false;
    if (now() >= expiresAt) {
      entries.delete(fingerprint);
      return false;
    }
    return true;
  };

  return Object.freeze({
    has: (fingerprint: string): boolean => {
      if (!live(fingerprint)) return false;
      // Refresh LRU position without extending the TTL.
      const expiresAt = entries.get(fingerprint)!;
      entries.delete(fingerprint);
      entries.set(fingerprint, expiresAt);
      return true;
    },
    record: (fingerprint: string): void => {
      entries.delete(fingerprint);
      entries.set(fingerprint, now() + ttlMs);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    get size(): number {
      for (const fingerprint of [...entries.keys()]) live(fingerprint);
      return entries.size;
    },
  });
}
