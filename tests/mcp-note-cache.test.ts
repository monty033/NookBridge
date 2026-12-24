/**
 * S1m gate: the MCP-side note cache bounds.
 *
 * Uses a fake clock and small injected limits so each bound (bytes, entries,
 * idle TTL, absolute TTL) can be crossed independently; the production values
 * are the registry's. Also pins the no-disk property of the cache modules by
 * source inspection.
 */

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  NoteContentCache,
  DEFAULT_NOTE_CACHE_LIMITS,
  type NoteCacheInsert,
} from "../src/mcp/note-cache.js";
import { RESPONSE_BODY_BYTES } from "../src/core/size-limits.js";
import { cutPages, extractOutline, sha256Hex } from "../src/mcp/paging.js";

const ROOT = join(import.meta.dirname, "..");

function insert(noteId: string, markdown: string, selectorKeys: string[] = []): NoteCacheInsert {
  const markdownBytes = Buffer.byteLength(markdown, "utf8");
  const pages = cutPages(markdown, 64);
  const outline = extractOutline(markdown, pages, 4);
  return {
    noteId,
    note: { id: noteId, title: `title ${noteId}` },
    markdown,
    markdownBytes,
    markdownSha256: sha256Hex(markdown),
    integrityToken: sha256Hex(`${noteId}:${markdown}`).slice(0, 32),
    outline,
    pages,
    selectorKeys: [`id:${noteId}`, ...selectorKeys],
  };
}

describe("NoteContentCache", () => {
  it("evicts by the byte bound", () => {
    let now = 0;
    const cache = new NoteContentCache({
      clock: () => now,
      limits: { totalBytes: 100, maxEntries: 8 },
    });
    expect(cache.put(insert("a", "x".repeat(60)))).toBeDefined();
    expect(cache.put(insert("b", "x".repeat(60)))).toBeDefined();
    // 120 > 100: the older entry is evicted to fit the newer one.
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeDefined();
    expect(cache.bytes).toBeLessThanOrEqual(100);
  });

  it("evicts least-recently-used when the entry bound is reached", () => {
    let now = 0;
    const cache = new NoteContentCache({
      clock: () => now,
      limits: { totalBytes: 10_000, maxEntries: 2 },
    });
    cache.put(insert("a", "one"));
    cache.put(insert("b", "two"));
    now += 1;
    expect(cache.get("a")).toBeDefined(); // a becomes most recent
    cache.put(insert("c", "three"));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.size).toBe(2);
  });

  it("expires entries after the idle TTL, refreshed on access", () => {
    let now = 0;
    const cache = new NoteContentCache({
      clock: () => now,
      limits: { idleTtlMs: 100, absoluteTtlMs: 10_000 },
    });
    cache.put(insert("a", "one"));
    now = 90;
    expect(cache.get("a")).toBeDefined(); // refresh
    now = 180;
    expect(cache.get("a")).toBeDefined();
    now = 281;
    expect(cache.get("a")).toBeUndefined();
  });

  it("expires entries at the absolute TTL even when continuously accessed", () => {
    let now = 0;
    const cache = new NoteContentCache({
      clock: () => now,
      limits: { idleTtlMs: 100, absoluteTtlMs: 300 },
    });
    cache.put(insert("a", "one"));
    for (now = 50; now < 300; now += 50) expect(cache.get("a")).toBeDefined();
    now = 300;
    expect(cache.get("a")).toBeUndefined();
  });

  it("refuses an entry larger than the whole budget and stays empty", () => {
    const cache = new NoteContentCache({ limits: { totalBytes: 10 } });
    expect(cache.put(insert("a", "x".repeat(50)))).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("refuses an entry over the per-entry bound", () => {
    const cache = new NoteContentCache({ limits: { maxEntryBytes: 40 } });
    expect(cache.put(insert("a", "x".repeat(50)))).toBeUndefined();
    expect(cache.put(insert("b", "y".repeat(5)))).toBeDefined();
  });

  it("finds entries by selector and forgets selectors on demand", () => {
    const cache = new NoteContentCache();
    cache.put(insert("a", "one", ["path:/n/t"]));
    expect(cache.find("path:/n/t")?.noteId).toBe("a");
    cache.forgetSelector("path:/n/t");
    expect(cache.find("path:/n/t")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
  });

  it("purges one note and clears everything", () => {
    const cache = new NoteContentCache();
    cache.put(insert("a", "one"));
    cache.put(insert("b", "two"));
    cache.purge("a");
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(1);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it("defaults to the registry bounds", () => {
    expect(DEFAULT_NOTE_CACHE_LIMITS).toEqual({
      totalBytes: 276_824_064,
      maxEntries: 8,
      idleTtlMs: 600_000,
      absoluteTtlMs: 3_600_000,
      maxEntryBytes: RESPONSE_BODY_BYTES,
    });
  });
});

describe("cache modules never touch disk", () => {
  const forbidden = [
    /from\s+["']node:fs/,
    /from\s+["']node:fs\/promises/,
    /from\s+["']fs["']/,
    /writeFile/,
    /createWriteStream/,
    /openSync/,
  ];
  for (const file of ["paging.ts", "note-cache.ts", "preparing.ts", "note-read-service.ts"]) {
    it(`${file} imports no filesystem writer`, () => {
      const source = readFileSync(join(ROOT, "src/mcp", file), "utf8");
      for (const pattern of forbidden) expect(pattern.test(source)).toBe(false);
    });
  }
});
