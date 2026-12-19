/**
 * S1m gate: the paged-read service.
 *
 * Cache, per-page revalidation (OD7), revision binding, integrity tokens and
 * the preparing lifecycle, driven through a scripted socket client. No live
 * daemon, no real note, no state directory.
 */

import { Buffer } from "node:buffer";
import { setTimeout } from "node:timers";

import { describe, expect, it } from "vitest";

import { NoteReadService } from "../src/mcp/note-read-service.js";
import type { NookdSocketResult } from "../src/mcp/socket-client.js";
import {
  ScriptedNoteClient,
  noteFailure,
  noteMetadata,
  noteMetadataOnly,
  noteOk,
  noteStatus,
} from "./helpers/scripted-note-client.js";

const ID = "n1";

function bigMarkdown(minimum = 80_000): string {
  const blocks: string[] = [];
  let size = 0;
  let index = 0;
  while (size < minimum) {
    const block = `## section ${index}\n\n${"word ".repeat(30)}\n\n`;
    blocks.push(block);
    size += Buffer.byteLength(block, "utf8");
    index += 1;
  }
  return blocks.join("");
}

function payloadOf(
  answer: Awaited<ReturnType<NoteReadService["getNote"]>>,
): Record<string, unknown> {
  if (answer.kind !== "result") throw new Error(`expected result, got error ${answer.code}`);
  return answer.payload as Record<string, unknown>;
}

function codeOf(answer: Awaited<ReturnType<NoteReadService["getNote"]>>): string {
  if (answer.kind !== "error") throw new Error("expected an error answer");
  return answer.code;
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred(): {
  readonly promise: Promise<NookdSocketResult>;
  readonly resolve: (value: NookdSocketResult) => void;
} {
  let resolve!: (value: NookdSocketResult) => void;
  const promise = new Promise<NookdSocketResult>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("under-threshold notes", () => {
  it("returns exactly today's whole-note shape", async () => {
    const note = noteMetadata(ID);
    const markdown = "# small\n\nbody\n";
    const client = new ScriptedNoteClient([noteOk(note, markdown)]);
    const service = new NoteReadService({ client });
    const answer = await service.getNote({ id: ID });
    expect(answer).toEqual({
      kind: "result",
      payload: {
        kind: "note",
        note,
        contentStatus: "ok",
        markdown,
        markdownBytes: Buffer.byteLength(markdown),
      },
    });
    expect(client.reads).toEqual([{ params: { id: ID }, negotiate: false, metadataOnly: false }]);
    // Nothing was cached for a note that is never paged.
    expect(service.cache.size).toBe(0);
  });

  it("refuses paging fields on a small note", async () => {
    const client = new ScriptedNoteClient([noteOk(noteMetadata(ID), "small")]);
    const service = new NoteReadService({ client });
    expect(codeOf(await service.getNote({ id: ID, page: 0 }))).toBe("invalid_request");
  });
});

describe("paged notes", () => {
  it("pages a large note, caches it, and returns a bounded outline and token", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown)]);
    const service = new NoteReadService({ client });
    const payload = payloadOf(await service.getNote({ id: ID }));
    const page = payload.page as {
      index: number;
      pageCount: number;
      bytes: number;
      markdown: string;
    };
    expect(page.index).toBe(0);
    expect(page.pageCount).toBeGreaterThan(1);
    expect(page.bytes).toBeLessThanOrEqual(32_768);
    expect(page.bytes).toBe(Buffer.byteLength(page.markdown));
    expect(payload.markdownBytes).toBe(Buffer.byteLength(markdown));
    expect(String(payload.integrityToken)).toMatch(/^[0-9a-f]{32}$/);
    const outline = payload.outline as {
      entries: Array<{ index: number; byteOffset: number }>;
      totalHeadings: number;
      truncated: boolean;
    };
    expect(outline.entries.length).toBeLessThanOrEqual(256);
    expect(outline.totalHeadings).toBeGreaterThanOrEqual(outline.entries.length);

    const entry = service.cache.get(ID);
    expect(entry).toBeDefined();
    const pieces = entry!.pages.map((span) => entry!.markdown.slice(span.start, span.end));
    expect(pieces.join("")).toBe(markdown);
    for (const span of entry!.pages) expect(span.bytes).toBeLessThanOrEqual(32_768);
  });

  it("addresses pages globally and sections through the outline", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([
      noteOk(note, markdown),
      noteOk(note, markdown),
      noteOk(note, markdown),
      noteOk(note, markdown),
    ]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    const entry = service.cache.get(ID)!;
    const second = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect((second.page as { index: number }).index).toBe(1);
    const section = payloadOf(await service.getNote({ id: ID, section: 2 }));
    expect((section.page as { index: number }).index).toBe(entry.outline.entries[2]!.page);
    expect(codeOf(await service.getNote({ id: ID, page: 99_999 }))).toBe("invalid_request");
  });
});

describe("per-page revalidation (OD7)", () => {
  it("stops the very next page call when the note is locked, and purges it", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([
      noteOk(note, markdown),
      noteStatus({ ...note, locked: true }, "locked"),
    ]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    const answer = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect(answer).toEqual({
      kind: "note",
      note: { ...note, locked: true },
      contentStatus: "locked",
    });
    expect(service.cache.size).toBe(0);
  });

  it("stops the very next page call when read access is denied, and purges it", async () => {
    const note = noteMetadata(ID);
    const client = new ScriptedNoteClient([
      noteOk(note, bigMarkdown()),
      noteFailure("permission_denied"),
    ]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    expect(codeOf(await service.getNote({ id: ID, page: 1 }))).toBe("permission_denied");
    expect(service.cache.size).toBe(0);
  });

  it("stops the very next page call when the note is deleted, and purges it", async () => {
    const note = noteMetadata(ID);
    const client = new ScriptedNoteClient([noteOk(note, bigMarkdown()), noteFailure("not_found")]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    expect(codeOf(await service.getNote({ id: ID, page: 1 }))).toBe("not_found");
    expect(service.cache.size).toBe(0);
  });

  it("does not serve cached content when the revalidation read is unavailable", async () => {
    const note = noteMetadata(ID);
    const client = new ScriptedNoteClient([
      noteOk(note, bigMarkdown()),
      noteFailure("service_unavailable"),
    ]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    expect(codeOf(await service.getNote({ id: ID, page: 1 }))).toBe("service_unavailable");
    expect(service.cache.size).toBe(1);
  });

  it("accepts the daemon's metadata-only revalidation answer", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown), noteMetadataOnly(note)]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    const payload = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect((payload.page as { index: number }).index).toBe(1);
    expect(client.reads.map((read) => read.metadataOnly)).toEqual([false, true]);
  });

  it("serves the next page when the revision is unchanged", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown), noteOk(note, markdown)]);
    const service = new NoteReadService({ client });
    await service.getNote({ id: ID });
    const payload = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect((payload.page as { index: number }).index).toBe(1);
    expect(client.reads.map((read) => read.negotiate)).toEqual([false, false]);
    // The page turn revalidates with the metadata-only flag.
    expect(client.reads.map((read) => read.metadataOnly)).toEqual([false, true]);
  });

  it("refetches on a revision change and never mixes pages", async () => {
    const noteA = noteMetadata(ID, { revision: `rev_${"a".repeat(32)}` });
    const noteB = noteMetadata(ID, { revision: `rev_${"b".repeat(32)}` });
    const markdownA = bigMarkdown(70_000);
    const markdownB = "# changed\n\n" + bigMarkdown(70_000);
    const refetch = deferred();
    const client = new ScriptedNoteClient([
      noteOk(noteA, markdownA), // fill A
      noteOk(noteB, markdownA), // page call: revision changed -> purge + fetch
      refetch.promise, // negotiated refetch
      noteOk(noteB, markdownB), // poll revalidation
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "h".repeat(32) });
    const firstToken = payloadOf(await service.getNote({ id: ID })).integrityToken;
    const preparing = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect(preparing).toMatchObject({ kind: "note", status: "preparing", handle: "h".repeat(32) });
    refetch.resolve(noteOk(noteB, markdownB));
    await tick();
    const ready = payloadOf(await service.getNote({ handle: "h".repeat(32) }));
    expect((ready.page as { index: number }).index).toBe(0);
    expect(ready.integrityToken).not.toBe(firstToken);
    const entryB = service.cache.get(ID)!;
    const pageZeroB = markdownB.slice(entryB.pages[0]!.start, entryB.pages[0]!.end);
    expect((ready.page as { markdown: string }).markdown).toBe(pageZeroB);
    expect((ready.page as { markdown: string }).markdown).not.toBe(markdownA.slice(0, 32_768));
  });

  it("answers stale when the caller presents a token from another revision", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown), noteOk(note, markdown)]);
    const service = new NoteReadService({ client });
    const token = String(payloadOf(await service.getNote({ id: ID })).integrityToken);
    expect(token).not.toBe("0".repeat(32));
    expect(
      payloadOf(await service.getNote({ id: ID, page: 1, integrityToken: "0".repeat(32) })),
    ).toMatchObject({ kind: "note", status: "stale" });
  });

  it("serves a tokenless cache hit by resolved id and returns the existing token", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown), noteOk(note, markdown)]);
    const service = new NoteReadService({ client });
    const first = payloadOf(await service.getNote({ id: ID }));
    const second = payloadOf(await service.getNote({ id: ID, page: 0 }));
    expect(second.integrityToken).toBe(first.integrityToken);
    // Revalidated, but no refetch: no call negotiates a body.
    expect(client.reads.every((read) => !read.negotiate)).toBe(true);
    expect(client.reads.map((read) => read.metadataOnly)).toEqual([false, true]);
  });

  it("starts the fetch flow when the entry was evicted", async () => {
    const note = noteMetadata(ID);
    const client = new ScriptedNoteClient([
      noteOk(note, bigMarkdown()),
      noteStatus(note, "oversize"),
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "e".repeat(32) });
    await service.getNote({ id: ID });
    service.cache.purge(ID);
    const payload = payloadOf(await service.getNote({ id: ID, page: 1 }));
    expect(payload).toMatchObject({ kind: "note", status: "preparing", handle: "e".repeat(32) });
  });
});

describe("preparing lifecycle", () => {
  it("polls from preparing to ready and returns page 0", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(note, "oversize"),
      fetch.promise,
      noteOk(note, markdown),
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "a".repeat(32) });
    const first = payloadOf(await service.getNote({ id: ID }));
    expect(first).toEqual({
      kind: "note",
      status: "preparing",
      handle: "a".repeat(32),
      phase: "running",
      pollAfterMs: 2_000,
    });
    expect(payloadOf(await service.getNote({ handle: "a".repeat(32) }))).toMatchObject({
      status: "preparing",
    });
    fetch.resolve(noteOk(note, markdown));
    await tick();
    const ready = payloadOf(await service.getNote({ handle: "a".repeat(32) }));
    expect(ready).toMatchObject({ kind: "note", contentStatus: "ok" });
    expect((ready.page as { index: number }).index).toBe(0);
  });

  it("returns a whole note when a negotiated fetch discovers it is small", async () => {
    const note = noteMetadata(ID);
    const markdown = "# small after all\n";
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(note, "oversize"),
      fetch.promise,
      noteOk(note, markdown),
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "b".repeat(32) });
    await service.getNote({ id: ID });
    fetch.resolve(noteOk(note, markdown));
    await tick();
    const ready = payloadOf(await service.getNote({ handle: "b".repeat(32) }));
    expect(ready).toEqual({
      kind: "note",
      note,
      contentStatus: "ok",
      markdown,
      markdownBytes: Buffer.byteLength(markdown),
    });
  });

  it("is single-flight per selector", async () => {
    const note = noteMetadata(ID);
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(note, "oversize"),
      fetch.promise,
      noteStatus(note, "oversize"),
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "c".repeat(32) });
    const first = payloadOf(await service.getNote({ id: ID }));
    const second = payloadOf(await service.getNote({ id: ID }));
    expect(first.handle).toBe("c".repeat(32));
    expect(second.handle).toBe("c".repeat(32));
    expect(client.reads.filter((read) => read.negotiate)).toHaveLength(1);
  });

  it("runs at most two fetches and queues the rest", async () => {
    const fetchA = deferred();
    const fetchB = deferred();
    const fetchC = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(noteMetadata("a"), "oversize"),
      fetchA.promise,
      noteStatus(noteMetadata("b"), "oversize"),
      fetchB.promise,
      noteStatus(noteMetadata("c"), "oversize"),
      fetchC.promise,
    ]);
    let counter = 0;
    const service = new NoteReadService({
      client,
      randomHandle: () => `handle${counter++}`,
    });
    const a = payloadOf(await service.getNote({ id: "a" }));
    const b = payloadOf(await service.getNote({ id: "b" }));
    const c = payloadOf(await service.getNote({ id: "c" }));
    expect(a.phase).toBe("running");
    expect(b.phase).toBe("running");
    expect(c.phase).toBe("queued");
    fetchA.resolve(noteOk(noteMetadata("a"), bigMarkdown()));
    await tick();
    expect(payloadOf(await service.getNote({ handle: String(c.handle) })).phase).toBe("running");
    fetchB.resolve(noteOk(noteMetadata("b"), bigMarkdown()));
    fetchC.resolve(noteOk(noteMetadata("c"), bigMarkdown()));
    await tick();
  });

  it("answers expired for an unknown handle and after a proxy restart", async () => {
    const client = new ScriptedNoteClient([
      noteStatus(noteMetadata(ID), "oversize"),
      deferred().promise,
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "d".repeat(32) });
    await service.getNote({ id: ID });
    expect(payloadOf(await service.getNote({ handle: "d".repeat(32) }))).toMatchObject({
      status: "preparing",
    });
    const restarted = new NoteReadService({ client });
    expect(payloadOf(await restarted.getNote({ handle: "d".repeat(32) }))).toEqual({
      kind: "note",
      status: "expired",
    });
    expect(payloadOf(await service.getNote({ handle: "f".repeat(32) }))).toEqual({
      kind: "note",
      status: "expired",
    });
  });

  it("expires a handle at its enqueue-anchored TTL, even while queued", async () => {
    let now = 0;
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(noteMetadata(ID), "oversize"),
      fetch.promise,
    ]);
    const service = new NoteReadService({
      client,
      clock: () => now,
      handleTtlMs: 100,
      randomHandle: () => "9".repeat(32),
    });
    await service.getNote({ id: ID });
    now = 101;
    expect(payloadOf(await service.getNote({ handle: "9".repeat(32) }))).toEqual({
      kind: "note",
      status: "expired",
    });
    fetch.resolve(noteOk(noteMetadata(ID), bigMarkdown()));
    await tick();
  });

  it("keeps the fetch running when the poll is cancelled", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(note, "oversize"),
      fetch.promise,
      noteOk(note, markdown),
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "8".repeat(32) });
    await service.getNote({ id: ID });
    const controller = new AbortController();
    const poll = service.getNote({ handle: "8".repeat(32) });
    controller.abort();
    expect(payloadOf(await poll)).toMatchObject({ status: "preparing" });
    fetch.resolve(noteOk(note, markdown));
    await tick();
    const ready = payloadOf(await service.getNote({ handle: "8".repeat(32) }));
    expect((ready.page as { index: number }).index).toBe(0);
  });

  it("fails closed when neither revision nor hash can bind the cached entry", async () => {
    const noRevision = { id: ID, title: `title ${ID}` };
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([
      noteOk(noRevision, markdown), // fill: metadata carries no revision
      noteStatus(noRevision, "oversize"), // page turn: still no revision to compare
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "5".repeat(32) });
    await service.getNote({ id: ID });
    const payload = payloadOf(await service.getNote({ id: ID, page: 1 }));
    // Purged and refetched; never a page from an unverifiable entry.
    expect(payload).toMatchObject({ kind: "note", status: "preparing", handle: "5".repeat(32) });
    expect(service.cache.size).toBe(0);
  });

  it("refuses a new selector when the preparing queue is full", async () => {
    const fetchA = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(noteMetadata("a"), "oversize"),
      fetchA.promise,
      noteStatus(noteMetadata("b"), "oversize"),
      noteStatus(noteMetadata("c"), "oversize"),
    ]);
    const service = new NoteReadService({
      client,
      maxConcurrentFetches: 1,
      maxQueuedFetches: 1,
      randomHandle: (() => {
        let next = 0;
        return () => `queue${next++}`;
      })(),
    });
    expect(payloadOf(await service.getNote({ id: "a" })).phase).toBe("running");
    expect(payloadOf(await service.getNote({ id: "b" })).phase).toBe("queued");
    expect(codeOf(await service.getNote({ id: "c" }))).toBe("service_unavailable");
    fetchA.resolve(noteOk(noteMetadata("a"), bigMarkdown()));
    await tick();
  });

  it("reports a failed fetch categorically and consumes the handle", async () => {
    // Expected pre-S4 outcome: at the 1 MiB bound a ceiling-shaped fetch can
    // exhaust the daemon's 42 s negotiated race and answer service_unavailable.
    // These mechanics are proven here with a scripted failure; the wall itself
    // arrives with the daemon's ceiling step.
    const fetch = deferred();
    const client = new ScriptedNoteClient([
      noteStatus(noteMetadata(ID), "oversize"),
      fetch.promise,
    ]);
    const service = new NoteReadService({ client, randomHandle: () => "7".repeat(32) });
    await service.getNote({ id: ID });
    fetch.resolve(noteFailure("too_large"));
    await tick();
    expect(codeOf(await service.getNote({ handle: "7".repeat(32) }))).toBe("too_large");
    expect(payloadOf(await service.getNote({ handle: "7".repeat(32) }))).toEqual({
      kind: "note",
      status: "expired",
    });
  });
});

describe("write invalidation", () => {
  it("purges the note's cached pages and discards a fetch that raced the write", async () => {
    let now = 0;
    const note = noteMetadata(ID);
    const fetch = deferred();
    const client = new ScriptedNoteClient([noteStatus(note, "oversize"), fetch.promise]);
    const service = new NoteReadService({
      client,
      clock: () => now,
      randomHandle: () => "6".repeat(32),
    });
    await service.getNote({ id: ID });
    now = 10;
    service.invalidate(ID);
    fetch.resolve(noteOk(note, bigMarkdown()));
    await tick();
    // The raced fetch was discarded and its handle reports the categorical failure.
    expect(codeOf(await service.getNote({ handle: "6".repeat(32) }))).toBe("stale_revision");
    expect(payloadOf(await service.getNote({ handle: "6".repeat(32) }))).toEqual({
      kind: "note",
      status: "expired",
    });
    expect(service.cache.size).toBe(0);
  });
});
