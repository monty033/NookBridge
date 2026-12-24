/**
 * The owner ruling on write sizes (the unbounded-write amendment), tested at
 * the boundary that used to carry the risk.
 *
 * NookBridge imposes no note-size limit stricter than Notesnook's own, and
 * Notesnook has none. The write path therefore does not refuse a produced row
 * for its size. This file keeps the tests for the rules that remain (an empty
 * row is unreadable, a malformed codec result is a content fault) and replaces
 * the old admission-threshold tests with their inverse: a row well above the
 * retired 262,144-byte admission cap is written.
 *
 * The retired value is kept here as a literal on purpose: it is history, not a
 * live bound, and importing it from the registry would imply it still is one.
 */

import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import {
  createNotesnookWriteAdapter,
  type NotesnookStoredContent,
  type NotesnookWriteDatabase,
  type NotesnookWriteMarkdownCodec,
  type NotesnookWriteNoteMetadata,
} from "../src/core/notesnook-write-adapter.js";
import { DETERMINISTIC_MARKDOWN_CODEC } from "../src/core/notesnook-write-codec.js";
import { ADMISSION_ROW_BYTES, MARKDOWN_CODEC_STORED_BYTES } from "../src/core/size-limits.js";
import { createRevisionToken } from "../src/core/notesnook-write-contract.js";

const NOTE_ID = "0123456789abcdef01234567";
const CONTENT_ID = "content-1";
const EDITED_AT = 1_700_000_000_000;

/**
 * The admission cap this ruling retired. A produced row above it must now be
 * written; if a 262,144-byte cap is ever re-added, the tests below fail.
 */
const RETIRED_ADMISSION_ROW_BYTES = 262_144;

interface FakeNote {
  id: string;
  title: string;
  contentId: string;
  pinned: boolean;
  favorite: boolean;
  conflicted: boolean;
  locked: boolean;
  dateEdited: number;
}

interface FakeContent {
  id: string;
  noteId: string;
  type: "html" | "tiptap";
  data: string;
}

interface FakeCalls {
  notesAdd: Array<{ title: string; content: NotesnookStoredContent }>;
  notesUpdate: Array<Record<string, unknown>>;
  contentUpdate: Array<Record<string, unknown>>;
  notesTouch: number;
}

function createFakeDatabase(seed: { note?: FakeNote; content?: FakeContent } = {}): {
  database: NotesnookWriteDatabase;
  calls: FakeCalls;
  stored: () => FakeContent | undefined;
} {
  const note: FakeNote = seed.note ?? {
    id: NOTE_ID,
    title: "Seeded",
    contentId: CONTENT_ID,
    pinned: false,
    favorite: false,
    conflicted: false,
    locked: false,
    dateEdited: EDITED_AT,
  };
  let content: FakeContent | undefined = seed.content ?? {
    id: CONTENT_ID,
    noteId: NOTE_ID,
    type: "html",
    data: "<p>body</p>",
  };

  const calls: FakeCalls = { notesAdd: [], notesUpdate: [], contentUpdate: [], notesTouch: 0 };

  const metadata = (): NotesnookWriteNoteMetadata => ({
    id: note.id,
    title: note.title,
    contentId: note.contentId,
    pinned: note.pinned,
    favorite: note.favorite,
    conflicted: note.conflicted,
    locked: note.locked,
    dateEdited: note.dateEdited,
  });

  const database: NotesnookWriteDatabase = {
    note: async (id) => (id === note.id ? metadata() : undefined),
    contentFindByNoteId: async (noteId) =>
      content && content.noteId === noteId
        ? { id: content.id, noteId: content.noteId, type: content.type, data: content.data }
        : undefined,
    notesAdd: async (input) => {
      calls.notesAdd.push(input);
      return NOTE_ID;
    },
    notesUpdate: async (_ids, partial) => {
      calls.notesUpdate.push(partial);
    },
    notesTouch: async () => {
      calls.notesTouch += 1;
    },
    contentAdd: async () => CONTENT_ID,
    contentUpdateByNoteId: async (partial) => {
      calls.contentUpdate.push(partial);
      if (content && typeof partial.data === "string") {
        content = { ...content, data: partial.data };
      }
    },
    notebookExists: async () => false,
    notebookNotes: async () => [],
    notebookAddNote: async () => undefined,
    notebookRemoveNote: async () => undefined,
    tagExists: async () => false,
    tagAdd: async () => "tag-1",
    relationAdd: async () => undefined,
    relationRemove: async () => undefined,
    relationListForNote: async () => [],
  };

  return { database, calls, stored: () => content };
}

/** The categorical code a promise rejects with, or `"resolved"`. */
async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "resolved";
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : "uncategorised";
  }
}

/**
 * Stored HTML with a body of exactly `bytes` bytes, built the way the codec
 * builds one so the composition path accepts it.
 */
function seededDocumentOf(bytes: number): string {
  const wrapper = '<div data-type="document"><p></p></div>';
  const body = "a".repeat(Math.max(0, bytes - Buffer.byteLength(wrapper, "utf8")));
  return `<div data-type="document"><p>${body}</p></div>`;
}

describe("writes are not capped below the transport", () => {
  it("lets the codec's guard stay looser than admission, and says so", () => {
    // The codec guard is an allocation guard sized from the transport, not a
    // note-size rule. If this ever inverts, the guard would start refusing
    // what the transport can deliver.
    expect(MARKDOWN_CODEC_STORED_BYTES).toBeGreaterThan(ADMISSION_ROW_BYTES);
  });

  it("writes a produced row well above the retired admission cap", async () => {
    const rowBytes = RETIRED_ADMISSION_ROW_BYTES * 2;
    const { database, calls } = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: {
        ...DETERMINISTIC_MARKDOWN_CODEC,
        encodeMarkdown: () => ({ type: "html", data: seededDocumentOf(rowBytes) }),
      } as NotesnookWriteMarkdownCodec,
    });

    expect(await refusalOf(() => adapter.createNote({ title: "Large", content: "x" }))).toBe(
      "resolved",
    );
    expect(calls.notesAdd).toHaveLength(1);
  });

  it("appends onto a row already above the retired cap, composing an even larger one", async () => {
    const seeded = seededDocumentOf(RETIRED_ADMISSION_ROW_BYTES + 512);
    const { database, calls, stored } = createFakeDatabase({
      content: { id: CONTENT_ID, noteId: NOTE_ID, type: "html", data: seeded },
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    await expect(
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "b".repeat(4_096),
        expectedRevision: createRevisionToken({
          id: NOTE_ID,
          dateEdited: EDITED_AT,
          revisionCounter: 0,
        }),
      }),
    ).resolves.toBeDefined();

    expect(calls.contentUpdate).toHaveLength(1);
    const composed = stored()?.data ?? "";
    expect(Buffer.byteLength(composed, "utf8")).toBeGreaterThan(RETIRED_ADMISSION_ROW_BYTES);
  });

  it("writes a codec result above the retired cap instead of refusing the codec", async () => {
    // An injected codec is a supported seam. Its row is no longer measured
    // against a note-size cap, whatever its own limits say.
    const oversized = seededDocumentOf(RETIRED_ADMISSION_ROW_BYTES * 2);
    const leakyCodec: NotesnookWriteMarkdownCodec = {
      ...DETERMINISTIC_MARKDOWN_CODEC,
      encodeMarkdown: () => ({ type: "html", data: oversized }),
      appendMarkdownToStoredContent: (input) => ({ type: input.storedType, data: oversized }),
    } as NotesnookWriteMarkdownCodec;

    const { database, calls } = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({ source: database, codec: leakyCodec });

    expect(
      await refusalOf(() => adapter.createNote({ title: "Leaky codec", content: "fine" })),
    ).toBe("resolved");
    expect(calls.notesAdd).toHaveLength(1);
  });

  it("updates to a row above the retired cap", async () => {
    const oversized = seededDocumentOf(RETIRED_ADMISSION_ROW_BYTES * 2);
    const { database, calls } = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: {
        ...DETERMINISTIC_MARKDOWN_CODEC,
        encodeMarkdown: () => ({ type: "html", data: oversized }),
      } as NotesnookWriteMarkdownCodec,
    });

    expect(
      await refusalOf(() =>
        adapter.updateNote({
          id: NOTE_ID,
          patch: { content: "replacement" },
          expectedRevision: createRevisionToken({
            id: NOTE_ID,
            dateEdited: EDITED_AT,
            revisionCounter: 0,
          }),
        }),
      ),
    ).toBe("resolved");
    expect(calls.contentUpdate).toHaveLength(1);
  });

  it("accepts rows on both sides of the retired threshold", async () => {
    const under = seededDocumentOf(RETIRED_ADMISSION_ROW_BYTES - 1);
    const over = seededDocumentOf(RETIRED_ADMISSION_ROW_BYTES + 1);

    const accepted = createNotesnookWriteAdapter({
      source: createFakeDatabase().database,
      codec: {
        ...DETERMINISTIC_MARKDOWN_CODEC,
        encodeMarkdown: () => ({ type: "html", data: under }),
      } as NotesnookWriteMarkdownCodec,
    });
    const formerlyRefused = createNotesnookWriteAdapter({
      source: createFakeDatabase().database,
      codec: {
        ...DETERMINISTIC_MARKDOWN_CODEC,
        encodeMarkdown: () => ({ type: "html", data: over }),
      } as NotesnookWriteMarkdownCodec,
    });

    expect(await refusalOf(() => accepted.createNote({ title: "Under", content: "x" }))).toBe(
      "resolved",
    );
    expect(await refusalOf(() => formerlyRefused.createNote({ title: "Over", content: "x" }))).toBe(
      "resolved",
    );
  });

  it("reports a codec that returns no stored content as a content fault", async () => {
    const { database, calls } = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: {
        ...DETERMINISTIC_MARKDOWN_CODEC,
        encodeMarkdown: () => undefined,
      } as unknown as NotesnookWriteMarkdownCodec,
    });

    // The guard trusts nothing about the codec's return value: a shape fault is
    // reported as a content fault here, not as a TypeError that the composition
    // would turn into "sync failed and needs a retry".
    expect(await refusalOf(() => adapter.createNote({ title: "Shape", content: "x" }))).toBe(
      "unsupported_content",
    );
    expect(calls.notesAdd).toHaveLength(0);
  });

  it("refuses an empty stored row, because the read path refuses one too", async () => {
    const { database, calls, stored } = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    // A caller-supplied native envelope is written verbatim; the reader rejects
    // an empty `data`, so the write path has to reject it first.
    expect(
      await refusalOf(() =>
        adapter.updateNote({
          id: NOTE_ID,
          patch: { storedContent: { type: "html", data: "" } },
          expectedRevision: createRevisionToken({
            id: NOTE_ID,
            dateEdited: EDITED_AT,
            revisionCounter: 0,
          }),
        }),
      ),
    ).toBe("unsupported_content");
    expect(calls.contentUpdate).toHaveLength(0);
    expect(stored()?.data).not.toBe("");
  });
});
