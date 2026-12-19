/**
 * Dead-span fingerprint store: bounded, expiring, hash-only.
 *
 * A span that killed the worker is remembered by the SHA-256 of its bytes so a
 * repeat is refused before it can kill the worker again. The store lives in
 * daemon memory only; these tests pin its bound, its expiry and the fact that
 * it holds digests, not content.
 */

import { describe, expect, it } from "vitest";

import {
  createDeadSpanStore,
  DEAD_SPAN_MAX_ENTRIES,
  DEAD_SPAN_TTL_MS,
  fingerprintSpanBytes,
} from "../src/service/dead-span-store.js";

describe("dead-span fingerprints", () => {
  it("is a one-way digest, never the span text", () => {
    const secret = "<p>secret span text</p>";
    const digest = fingerprintSpanBytes(secret);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain("secret");
    expect(digest).not.toBe(secret);
    // The same bytes always give the same digest; one changed byte does not.
    expect(fingerprintSpanBytes(secret)).toBe(digest);
    expect(fingerprintSpanBytes(secret.replace("secret", "secreu"))).not.toBe(digest);
  });

  it("holds hashes only: nothing in its surface returns an entry", () => {
    const store = createDeadSpanStore();
    store.record(fingerprintSpanBytes("<p>x</p>"));
    // `has` is a boolean, `record` takes a digest, `size` is a count.
    expect(Object.keys(store).sort()).toEqual(["has", "record", "size"]);
    expect(store.size).toBe(1);
    expect(store.has("<p>x</p>")).toBe(false);
  });

  it("evicts the least recently used entry at the named bound", () => {
    const store = createDeadSpanStore({ maxEntries: 2 });
    store.record("a");
    store.record("b");
    expect(store.has("a")).toBe(true); // refresh a
    store.record("c");
    expect(store.has("b")).toBe(false);
    expect(store.has("a")).toBe(true);
    expect(store.has("c")).toBe(true);
    expect(store.size).toBe(2);
    expect(DEAD_SPAN_MAX_ENTRIES).toBeGreaterThanOrEqual(2);
  });

  it("expires an entry after the TTL", () => {
    let clock = 1_000;
    const store = createDeadSpanStore({ ttlMs: 50, now: () => clock });
    store.record("a");
    clock += 49;
    expect(store.has("a")).toBe(true);
    clock += 2;
    expect(store.has("a")).toBe(false);
    expect(store.size).toBe(0);
    expect(DEAD_SPAN_TTL_MS).toBeGreaterThan(0);
  });
});
