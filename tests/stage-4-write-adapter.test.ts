/**
 * Stage 4 — bounded local Notesnook mutation adapter.
 *
 * Scope of this file (`docs/stage-4-write-plan.md` §2/§3/§5):
 *
 *   - create / append / controlled update backed by an explicit,
 *     separately named `NotesnookWriteDatabase` structural seam;
 *   - revision guards (read current state immediately before mutation,
 *     fail closed on stale revision, never choose a side);
 *   - categorical redaction (never leak upstream messages, note ids,
 *     bodies, canaries, causes, or context);
 *   - locked / unsupported / conflict mappings;
 *   - hostile-getter / Proxy-safety;
 *   - explicit rejection of sync / delete / force / Vault escape hatches.
 *
 * These tests are offline: the adapter never imports `@notesnook/*`,
 * every operation is driven through an injected structural seam that
 * the test owns end-to-end.  Nothing here can write to a real vault.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  containsOpaqueBlock,
  createNotesnookWriteAdapter,
  isNotesnookWriteAdapterError,
  type NotesnookStoredContent,
  type NotesnookWriteAdapter,
  type NotesnookWriteDatabase,
  type NotesnookWriteMarkdownCodec,
  type NotesnookWriteNoteMetadata,
  type NotesnookWriteStoredContent,
} from "../src/core/notesnook-write-adapter.js";
import {
  DETERMINISTIC_MARKDOWN_CODEC,
  type NotesnookListKind,
} from "../src/core/notesnook-write-codec.js";
import { noteHtmlReadonlyMarkdown } from "../src/core/note-html-readonly-markdown.js";
import { snapshotFrom } from "./helpers/note-snapshot.js";
import { decodeNoteDocumentNative } from "../src/core/note-document-native.js";
import type * as NativeModule from "../src/core/note-document-native.js";
import type * as ReadonlyMarkdownModule from "../src/core/note-html-readonly-markdown.js";

// Structural no-decode spies for the write-gate tests: wrap the two decode /
// render entry points the adapter calls on the stored row and count calls.
// The wrappers are transparent (every other test in this file calls through
// them, and counts are reset per gate test), so a gate regression that
// decodes before refusing fails on the counter, not on wall time.
const decodeSpies = vi.hoisted(() => ({ decode: 0, render: 0 }));
vi.mock("../src/core/note-document-native.js", async (importOriginal) => {
  const actual = await importOriginal<typeof NativeModule>();
  return {
    ...actual,
    decodeNoteDocumentNative: (...args: Parameters<typeof actual.decodeNoteDocumentNative>) => {
      decodeSpies.decode += 1;
      return actual.decodeNoteDocumentNative(...args);
    },
  };
});
vi.mock("../src/core/note-html-readonly-markdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ReadonlyMarkdownModule>();
  return {
    ...actual,
    noteHtmlReadonlyMarkdown: (...args: Parameters<typeof actual.noteHtmlReadonlyMarkdown>) => {
      decodeSpies.render += 1;
      return actual.noteHtmlReadonlyMarkdown(...args);
    },
  };
});
import {
  NOTE_DOCUMENT_MARKDOWN_HEADER,
  serializeNoteDocumentMarkdown,
} from "../src/core/note-document-markdown.js";
import type { NoteBlock } from "../src/core/note-document.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import { serializeRpcResponse } from "../src/service/rpc-protocol.js";
import {
  isNotesnookWriteContractError,
  STAGE4_WRITE_LIMITS,
  type AppendNoteCommand,
  type CreateNoteCommand,
  type NotesnookRevisionToken,
  type NotesnookWriteErrorCode,
  type UpdateNoteCommand,
} from "../src/core/notesnook-write-contract.js";

// ---------------------------------------------------------------------------
// Test fixtures.
//
// `NotesnookWriteDatabase` is a structural seam that the adapter consumes;
// every member is an optional spy the test can install per scenario.
// `NotesnookWriteMarkdownCodec` is an explicit Markdown → stored-content
// translation seam; tests inject a deterministic stand-in so we can assert
// exactly one fragment, exactly one codec call, and that no raw Markdown
// is ever written into the stored HTML/Tiptap slot.
// ---------------------------------------------------------------------------

const CANARY = "CANARY-stage-4-write-adapter-9f3b";

const NOTE_ID = "0123456789abcdef0123456789abcdef";
const OTHER_ID = "fedcba9876543210fedcba9876543210";
const NOTEBOOK_ID = "cafebabecafebabecafebabecafebabe";
const TAG_ID = "deadbeefdeadbeefdeadbeefdeadbeef";
const SECOND_TAG_ID = "beadbeadbeadbeadbeadbeadbeadbead";

describe("read-only HTML Markdown projection", () => {
  it("leaves ordinary parentheses readable and keeps paragraph text from becoming a list", () => {
    expect(noteHtmlReadonlyMarkdown("<p>Functions (x) and y</p>")).toBe("Functions (x) and y");
    // A `- ` that follows a <br /> is still paragraph text, not a list item.
    // Emitting it bare would make the Markdown re-parse as a paragraph plus a
    // list, silently changing the document's shape on the next write, so the
    // projection escapes it. Real list items are emitted as list syntax and
    // carry no backslash.
    expect(noteHtmlReadonlyMarkdown("<p>Notes:<br />- Settings (advanced)</p>")).toBe(
      "Notes:\n\\- Settings (advanced)",
    );
  });

  it("decodes common named entities", () => {
    expect(
      noteHtmlReadonlyMarkdown(
        "<p>&rsquo;&lsquo;&rdquo;&ldquo;&ndash;&mdash;&hellip;&nbsp;&copy;&reg;&trade;</p>",
      ),
    ).toBe("’‘”“–—… ©®™");
  });
});

describe("deterministic Markdown codec list fidelity", () => {
  it("refuses ordered lists whose numbering it cannot preserve", () => {
    expect(() => DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown("2. First\n3. Second")).toThrow();
  });

  it("round-trips a long numeric prose marker from read projection through write", () => {
    const projected = noteHtmlReadonlyMarkdown("<p>1234567890. This is prose</p>");
    const written = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(projected);
    expect(projected).toBe("1234567890. This is prose");
    expect(written.data).toBe(
      '<div data-type="document" data-block-id="div1"><p data-block-id="p2">1234567890. This is prose</p></div>',
    );
  });
});

describe("Stage 4 body byte limits", () => {
  it("rejects oversized UTF-8 bodies before create, append, or update mutates", async () => {
    const oversizedContent = "é".repeat(STAGE4_WRITE_LIMITS.maxContentBytes / 2 + 1);
    const oversizedFragment = "é".repeat(STAGE4_WRITE_LIMITS.maxFragmentBytes / 2 + 1);

    const createDatabase = createFakeDatabase();
    const createAdapter = createNotesnookWriteAdapter({
      source: createDatabase,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    expect(
      await codeOfAsync(() =>
        createAdapter.createNote({ title: "Too large", content: oversizedContent }),
      ),
    ).toBe("unsupported_content");
    expect(createDatabase.calls.add).toHaveLength(0);

    const appendState = (() => {
      const note: FakeNote = {
        id: NOTE_ID,
        title: "Bounded",
        contentId: "content-1",
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        dateEdited: 1_700_000_000_000,
      };
      const content: FakeContent = {
        id: "content-1",
        noteId: NOTE_ID,
        type: "html",
        data: "<p>body</p>",
      };
      const database = createFakeDatabase({
        notes: new Map([[NOTE_ID, note]]),
        content: new Map([[content.id, content]]),
      });
      return {
        database,
        adapter: createNotesnookWriteAdapter({
          source: database,
          codec: DETERMINISTIC_MARKDOWN_CODEC,
        }),
      };
    })();
    expect(
      await codeOfAsync(() =>
        appendState.adapter.appendNote({
          id: NOTE_ID,
          markdownFragment: oversizedFragment,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        }),
      ),
    ).toBe("unsupported_content");
    expect(appendState.database.calls.contentUpdate).toHaveLength(0);
    expect(appendState.database.calls.update).toHaveLength(0);

    const updateNote: FakeNote = {
      id: NOTE_ID,
      title: "Bounded",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const updateContent: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: "<p>body</p>",
    };
    const updateDatabase = createFakeDatabase({
      notes: new Map([[NOTE_ID, updateNote]]),
      content: new Map([[updateContent.id, updateContent]]),
    });
    const updateAdapter = createNotesnookWriteAdapter({
      source: updateDatabase,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    expect(
      await codeOfAsync(() =>
        updateAdapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch: { content: oversizedContent },
        }),
      ),
    ).toBe("unsupported_content");
    expect(updateDatabase.calls.contentUpdate).toHaveLength(0);
  });
});

interface FakeWriteDatabaseOptions {
  notes?: Map<string, FakeNote>;
  notebooks?: Map<string, FakeNotebook>;
  tags?: Map<string, FakeTag>;
  relations?: FakeRelation[];
  content?: Map<string, FakeContent>;
  deleteFails?: boolean;
  relationAddFailsAt?: number;
  relationAddOverride?: (count: number, input: FakeRelation) => Promise<void>;
}

interface FakeNote {
  id: string;
  title: string;
  contentId?: string;
  notebookId?: string;
  pinned: boolean;
  favorite: boolean;
  conflicted: boolean;
  locked: boolean;
  dateEdited: number;
  tags?: string[];
}

interface FakeNotebook {
  id: string;
  title: string;
  notes: string[];
}

interface FakeTag {
  id: string;
  title: string;
}

interface FakeRelation {
  fromId: string;
  toId: string;
  type: string;
}

interface FakeContent {
  id: string;
  noteId: string;
  type: "tiptap" | "html";
  data: string;
}

// `createFakeDatabase` returns a test-owned mutable object.  Each
// member is declared without the `readonly` modifier so individual
// tests can swap the implementation (race / hostile-getter scenarios)
// while still satisfying the readonly `NotesnookWriteDatabase` seam
// the adapter expects — mutable function-typed members are assignable
// to readonly slots under TypeScript's standard covariance rules.
interface FakeDatabaseCalls {
  add: Array<{ title: string; contentType: "tiptap" | "html"; contentData: string }>;
  update: Array<{ ids: string[]; partial: Record<string, unknown> }>;
  touch: Array<{ ids: string[]; dateEdited: number }>;
  contentUpdate: Array<{ partial: Record<string, unknown>; ids: string[] }>;
  contentAdd: Array<{ partial: Record<string, unknown> }>;
  notebookAdd: Array<{ noteId: string; notebookId: string }>;
  notebookRemove: Array<{ noteId: string; notebookId: string }>;
  notebookExists: string[];
  notebookNotes: string[];
  note: string[];
  contentFind: string[];
  tagAdd: Array<{ title: string }>;
  relationAdd: Array<{ fromId: string; toId: string; type: string }>;
  relationRemove: Array<{ fromId: string; toId: string; type: string }>;
  delete: string[];
}
interface FakeDatabase extends NotesnookWriteDatabase {
  calls: FakeDatabaseCalls;
  note: (id: string) => Promise<NotesnookWriteNoteMetadata | undefined>;
  contentFindByNoteId: (noteId: string) => Promise<NotesnookWriteStoredContent | undefined>;
  notesAdd: (input: {
    readonly title: string;
    readonly content: NotesnookStoredContent;
  }) => Promise<string>;
  notesUpdate: (ids: readonly string[], partial: Record<string, unknown>) => Promise<void>;
  notesTouch: (ids: readonly string[], dateEdited: number) => Promise<void>;
  contentAdd: (partial: Record<string, unknown>) => Promise<string>;
  contentUpdateByNoteId: (partial: Record<string, unknown>, ...ids: string[]) => Promise<void>;
  notebookExists: (id: string) => Promise<boolean>;
  notebookNotes: (id: string) => Promise<readonly string[]>;
  notebookAddNote: (notebookId: string, noteId: string) => Promise<void>;
  notebookRemoveNote: (notebookId: string, noteId: string) => Promise<void>;
  tagExists: (id: string) => Promise<boolean>;
  tagAdd: (input: { readonly title: string }) => Promise<string>;
  relationAdd: (input: {
    readonly fromId: string;
    readonly toId: string;
    readonly type: string;
  }) => Promise<void>;
  relationRemove: (input: {
    readonly fromId: string;
    readonly toId: string;
    readonly type: string;
  }) => Promise<void>;
  relationListForNote: (
    noteId: string,
  ) => Promise<ReadonlyArray<{ readonly toId: string; readonly type: string }>>;
}

function createFakeDatabase(options: FakeWriteDatabaseOptions = {}): FakeDatabase {
  const notes = options.notes ?? new Map<string, FakeNote>();
  const notebooks = options.notebooks ?? new Map<string, FakeNotebook>();
  const tags = options.tags ?? new Map<string, FakeTag>();
  const relations = options.relations ?? [];
  const content = options.content ?? new Map<string, FakeContent>();

  const calls: FakeDatabaseCalls = {
    add: [],
    update: [],
    touch: [],
    contentUpdate: [],
    contentAdd: [],
    notebookAdd: [],
    notebookRemove: [],
    notebookExists: [],
    notebookNotes: [],
    note: [],
    contentFind: [],
    tagAdd: [],
    relationAdd: [],
    relationRemove: [],
    delete: [],
  };

  return {
    calls,
    note: async (id: string) => {
      calls.note.push(id);
      const note = notes.get(id);
      if (!note) return undefined;
      // `exactOptionalPropertyTypes` rejects an explicit
      // `contentId: string | undefined` against the seam's optional
      // `contentId?: string`; omit the key when the fixture leaves it
      // absent so the returned shape matches production metadata.
      return {
        id: note.id,
        title: note.title,
        ...(note.contentId !== undefined ? { contentId: note.contentId } : {}),
        ...(note.notebookId !== undefined ? { notebookId: note.notebookId } : {}),
        pinned: note.pinned,
        favorite: note.favorite,
        conflicted: note.conflicted,
        locked: note.locked,
        dateEdited: note.dateEdited,
        ...(note.tags ? { tags: note.tags } : {}),
      };
    },
    contentFindByNoteId: async (id: string) => {
      calls.contentFind.push(id);
      for (const item of content.values()) {
        if (item.noteId === id) {
          return {
            id: item.id,
            noteId: item.noteId,
            type: item.type,
            data: item.data,
          };
        }
      }
      return undefined;
    },
    notesAdd: async ({
      title,
      content,
    }: {
      title: string;
      content: { type: "tiptap" | "html"; data: string };
    }) => {
      calls.add.push({ title, contentType: content.type, contentData: content.data });
      const id = `note-${notes.size + 1}-${Math.random().toString(36).slice(2, 8)}`;
      notes.set(id, {
        id,
        title,
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        dateEdited: 1_700_000_000_000,
      });
      return id;
    },
    notesDelete: async (id: string) => {
      calls.delete.push(id);
      if (options.deleteFails) throw new Error("delete failed");
      notes.delete(id);
      content.forEach((item, contentId) => {
        if (item.noteId === id) content.delete(contentId);
      });
      for (const notebook of notebooks.values()) {
        notebook.notes = notebook.notes.filter((noteId) => noteId !== id);
      }
      for (let index = relations.length - 1; index >= 0; index -= 1) {
        const relation = relations[index]!;
        if (relation.fromId === id || relation.toId === id) relations.splice(index, 1);
      }
    },
    notesUpdate: async (ids: readonly string[], partial: Record<string, unknown>) => {
      calls.update.push({ ids: [...ids], partial: { ...partial } });
      for (const id of ids) {
        const note = notes.get(id);
        if (!note) continue;
        if (typeof partial.title === "string") note.title = partial.title;
        if (typeof partial.pinned === "boolean") note.pinned = partial.pinned;
        if (typeof partial.favorite === "boolean") note.favorite = partial.favorite;
        if (Object.prototype.hasOwnProperty.call(partial, "notebookId")) {
          if (typeof partial.notebookId === "string") note.notebookId = partial.notebookId;
          else if (partial.notebookId === undefined) delete note.notebookId;
        }
        if (Array.isArray(partial.tags)) note.tags = [...(partial.tags as string[])];
        note.dateEdited += 1;
      }
    },
    notesTouch: async (ids: readonly string[], dateEdited: number) => {
      calls.touch.push({ ids: [...ids], dateEdited });
      for (const id of ids) {
        const note = notes.get(id);
        if (!note) continue;
        note.dateEdited = dateEdited;
      }
    },
    contentAdd: async (partial: Record<string, unknown>) => {
      calls.contentAdd.push({ partial: { ...partial } });
      const id = `content-${content.size + 1}`;
      content.set(id, {
        id,
        noteId: typeof partial.noteId === "string" ? partial.noteId : "",
        type: partial.type === "html" ? "html" : "tiptap",
        data: typeof partial.data === "string" ? partial.data : "",
      });
      return id;
    },
    contentUpdateByNoteId: async (partial: Record<string, unknown>, ...ids: string[]) => {
      calls.contentUpdate.push({ partial: { ...partial }, ids: [...ids] });
      for (const id of ids) {
        for (const item of content.values()) {
          if (item.noteId === id) {
            if (typeof partial.type === "string") {
              (item as { type: string }).type = partial.type === "html" ? "html" : "tiptap";
            }
            if (typeof partial.data === "string") {
              (item as { data: string }).data = partial.data;
            }
          }
        }
      }
    },
    notebookExists: async (id: string) => {
      calls.notebookExists.push(id);
      return notebooks.has(id);
    },
    notebookNotes: async (id: string) => {
      calls.notebookNotes.push(id);
      return notebooks.get(id)?.notes.slice() ?? [];
    },
    notebookAddNote: async (notebookId: string, noteId: string) => {
      calls.notebookAdd.push({ notebookId, noteId });
      const notebook = notebooks.get(notebookId);
      if (!notebook) throw new Error(`fake: notebook ${notebookId} missing`);
      if (!notebook.notes.includes(noteId)) notebook.notes.push(noteId);
    },
    notebookRemoveNote: async (notebookId: string, noteId: string) => {
      calls.notebookRemove.push({ notebookId, noteId });
      const notebook = notebooks.get(notebookId);
      if (!notebook) throw new Error(`fake: notebook ${notebookId} missing`);
      const idx = notebook.notes.indexOf(noteId);
      if (idx !== -1) notebook.notes.splice(idx, 1);
    },
    tagExists: async (id: string) => tags.has(id),
    tagAdd: async ({ title }: { title: string }) => {
      calls.tagAdd.push({ title });
      const id = `tag-${tags.size + 1}`;
      tags.set(id, { id, title });
      return id;
    },
    relationAdd: async ({ fromId, toId, type }: { fromId: string; toId: string; type: string }) => {
      calls.relationAdd.push({ fromId, toId, type });
      const count = calls.relationAdd.length;
      if (options.relationAddOverride !== undefined) {
        await options.relationAddOverride(count, { fromId, toId, type });
        // The override is the authoritative decision; if it didn't throw,
        // record the relation.  If the override also wrote to the live
        // relations array, honour that.
        relations.push({ fromId, toId, type });
        return;
      }
      if (options.relationAddFailsAt === calls.relationAdd.length) {
        throw new Error("relation add failed");
      }
      relations.push({ fromId, toId, type });
    },
    relationRemove: async ({
      fromId,
      toId,
      type,
    }: {
      fromId: string;
      toId: string;
      type: string;
    }) => {
      calls.relationRemove.push({ fromId, toId, type });
      for (let i = relations.length - 1; i >= 0; i -= 1) {
        const rel = relations[i]!;
        if (rel.fromId === fromId && rel.toId === toId && rel.type === type) {
          relations.splice(i, 1);
        }
      }
    },
    relationListForNote: async (noteId: string) =>
      relations.filter((r) => r.fromId === noteId).map((r) => ({ toId: r.toId, type: r.type })),
  };
}

interface FakeCodec extends NotesnookWriteMarkdownCodec {
  encodeCalls: string[];
  listKindCalls: Array<NotesnookListKind | undefined>;
  appendCalls: number;
  encodeMarkdown: (markdown: string, listKind?: NotesnookListKind) => NotesnookStoredContent;
  appendMarkdownToStoredContent: (input: {
    readonly storedType: "tiptap" | "html";
    readonly storedData: string;
    readonly markdownFragment: string;
    readonly listKind?: NotesnookListKind;
  }) => NotesnookStoredContent;
}

function htmlCodec(): FakeCodec {
  const encodeCalls: string[] = [];
  const listKindCalls: Array<NotesnookListKind | undefined> = [];
  let appendCalls = 0;
  return {
    encodeCalls,
    listKindCalls,
    get appendCalls() {
      return appendCalls;
    },
    encodeMarkdown: (markdown: string, listKind?: NotesnookListKind) => {
      encodeCalls.push(markdown);
      listKindCalls.push(listKind);
      // Deterministic, hostile-free HTML: every newline is a paragraph
      // boundary.  Tests assert exact equality so the contract is
      // auditable; no library is involved.
      const escaped = markdown.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const paragraphs = escaped.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`);
      return { type: "html" as const, data: paragraphs.join("") };
    },
    appendMarkdownToStoredContent: ({
      storedType,
      storedData,
      markdownFragment,
    }: {
      storedType: "tiptap" | "html";
      storedData: string;
      markdownFragment: string;
    }) => {
      appendCalls += 1;
      // Pretend storedData is plain HTML and append a single paragraph.
      // The stored representation is preserved verbatim except for a
      // trailing appended paragraph that contains only the codec-rendered
      // Markdown fragment — never the raw Markdown.
      const encoded = markdownFragment
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const fragmentParagraph = `<p>${encoded.replace(/\n/g, "<br/>")}</p>`;
      return { type: storedType, data: `${storedData}${fragmentParagraph}` };
    },
  };
}

/**
 * Fake codec that mirrors the production deterministic codec's interactive
 * Notesnook simple-checklist shape: a block made entirely of `- [ ]` / `- [x]`
 * task-list lines becomes `<ul class="simple-checklist"><li
 * class="checked simple-checklist--item"><p>…</p></li></ul>` for completed
 * items and `class="simple-checklist--item"` otherwise.
 */
function nativeChecklistCodec(): FakeCodec {
  const encodeCalls: string[] = [];
  const listKindCalls: Array<NotesnookListKind | undefined> = [];
  let appendCalls = 0;
  const encode = (markdown: string, listKind?: NotesnookListKind): NotesnookStoredContent => {
    encodeCalls.push(markdown);
    listKindCalls.push(listKind);
    // simple-checklist with one item.
    const match = /^[-*] +\[( |x|X)\] +([^\n]*)$/.exec(markdown);
    if (match !== null) {
      const checked = match[1] !== " ";
      const text = match[2] ?? "";
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const openTag = `<li class="${checked ? "checked " : ""}simple-checklist--item"><p>`;
      return {
        type: "tiptap" as const,
        data: `<div data-type="document"><ul class="simple-checklist">${openTag}${escaped}</p></li></ul></div>`,
      };
    }
    // Fall through to a simple paragraph shape for anything else so the
    // fake remains total over accepted input.
    const escaped = markdown.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return {
      type: "tiptap" as const,
      data: `<div data-type="document"><p>${escaped.replace(/\n/g, "<br/>")}</p></div>`,
    };
  };
  return {
    encodeCalls,
    get appendCalls() {
      return appendCalls;
    },
    listKindCalls,
    encodeMarkdown: encode,
    appendMarkdownToStoredContent: ({
      storedType,
      storedData,
      markdownFragment,
    }: {
      storedType: "tiptap" | "html";
      storedData: string;
      markdownFragment: string;
    }) => {
      appendCalls += 1;
      // For tiptap stored content, splice the freshly encoded block
      // inside the existing `<div data-type="document">…</div>` root so
      // the resulting tree stays well-formed.
      const encoded = encode(markdownFragment);
      if (storedType === "tiptap") {
        const trailingMatch = /<\/div>\s*$/.exec(storedData);
        if (trailingMatch !== null) {
          const head = storedData.slice(0, storedData.length - trailingMatch[0].length);
          const inner = encoded.data
            .replace(/^<div data-type="document">/, "")
            .replace(/<\/div>$/, "");
          return { type: storedType, data: `${head}${inner}</div>` };
        }
        return { type: storedType, data: `${storedData}${encoded.data}` };
      }
      return { type: storedType, data: `${storedData}${encoded.data}` };
    },
  };
}

// Mirrors the contract's `createRevisionToken`: counter defaults to 0
// when the observed state does not surface a `revisionCounter`.  The
// adapter's revision guard must derive its token from whatever the
// seam returns, and the fake seam does not surface a counter.
function revisionToken(id: string, dateEdited: number, counter = 0): NotesnookRevisionToken {
  const hex = createHash("sha256")
    .update(`${id}\u0000${dateEdited}\u0000${counter}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `rev_${hex}` as NotesnookRevisionToken;
}

function codeOf(fn: () => unknown): NotesnookWriteErrorCode {
  try {
    fn();
  } catch (error) {
    if (!isNotesnookWriteContractError(error) && !isNotesnookWriteAdapterError(error)) {
      throw new Error("expected a categorical Stage 4 write error");
    }
    // The narrowing above proves the error is one of the contract
    // types, both of which carry a `code`; route through `unknown`
    // because TypeScript can't follow the runtime guards as type
    // predicates.
    return (error as unknown as { code: NotesnookWriteErrorCode }).code;
  }
  throw new Error("expected the Stage 4 write adapter to fail closed");
}

async function codeOfAsync(fn: () => Promise<unknown>): Promise<NotesnookWriteErrorCode> {
  try {
    await fn();
  } catch (error) {
    if (!isNotesnookWriteContractError(error) && !isNotesnookWriteAdapterError(error)) {
      throw new Error("expected a categorical Stage 4 write error");
    }
    return (error as unknown as { code: NotesnookWriteErrorCode }).code;
  }
  throw new Error("expected the Stage 4 write adapter to fail closed");
}

// ---------------------------------------------------------------------------
// createNote
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — createNote", () => {
  it("creates a note from a CreateNoteCommand and returns a bounded local outcome", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const result = await adapter.createNote({
      title: "Groceries",
      content: "- milk\n- oats\n",
    });

    // The result shape must reflect "local commit only, never remote-synced".
    expect(result.operation).toBe("create");
    expect(result.localCommitted).toBe(true);
    expect(result.remoteSynced).toBe(false);
    expect(result.pendingSync).toBe(true);
    expect(typeof result.id).toBe("string");
    expect(result.id.length).toBeGreaterThan(0);
    expect(result.titleBytes).toBe(Buffer.byteLength("Groceries", "utf8"));
    expect(result.contentBytes).toBe(Buffer.byteLength("- milk\n- oats\n", "utf8"));
    expect(Object.isFrozen(result)).toBe(true);

    // The adapter must have driven exactly one notes.add call and the
    // codec must have been invoked exactly once.  No raw Markdown is
    // written into the stored content slot.
    expect(database.calls.add).toHaveLength(1);
    expect(database.calls.add[0]?.title).toBe("Groceries");
    expect(database.calls.add[0]?.contentType).toBe("html");
    expect(database.calls.add[0]?.contentData).not.toContain("- milk\n- oats\n");
    expect(database.calls.add[0]?.contentData).toContain("milk");
    expect(codec.encodeCalls).toEqual(["- milk\n- oats\n"]);

    // No sync/delete/force escape hatch may have fired.
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.notebookAdd).toHaveLength(0);
  });

  it("normalizes CRLF to LF before creating the stored document", async () => {
    const database = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    await adapter.createNote({ title: "CRLF", content: "first line\r\nsecond line" });

    const stored = database.calls.add[0]?.contentData;
    expect(stored).toContain('<p data-block-id="p2">first line<br/>second line</p>');
    expect(stored).not.toContain("\r");
  });

  it.each([
    ["- ", '<ul data-block-id="ul3"><li>Settings</li></ul>'],
    ["* ", '<ul data-block-id="ul3"><li>Settings</li></ul>'],
    ["+ ", '<ul data-block-id="ul3"><li>Settings</li></ul>'],
    ["1. ", '<ol data-block-id="ol3"><li>Settings</li></ol>'],
  ])("starts a %s list after a text line", async (marker, expectedList) => {
    const database = createFakeDatabase();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    await adapter.createNote({ title: "List interruption", content: `Notes:\n${marker}Settings` });

    expect(database.calls.add[0]?.contentData).toContain(
      `<p data-block-id="p2">Notes:</p>${expectedList}`,
    );
  });

  it.each(["\u0000", "\u001b", "\u007f"])(
    "still rejects control characters before creating a note",
    async (control) => {
      const database = createFakeDatabase();
      const adapter = createNotesnookWriteAdapter({
        source: database,
        codec: DETERMINISTIC_MARKDOWN_CODEC,
      });

      const code = await codeOfAsync(() =>
        adapter.createNote({ title: "Control", content: `before${control}after` }),
      );

      // The codec is the only layer that knows a control byte is
      // unrepresentable, so its refusal crosses as `unsupported_content`;
      // both layers still refuse the request at the boundary.
      expect(code).toBe("unsupported_content");
      expect(database.calls.add).toHaveLength(0);
    },
  );

  it("preserves explicit listKind through the defensive command snapshot", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    await adapter.createNote({
      title: "Task intent",
      content: "- [ ] task",
      listKind: "task-list",
    });

    expect(codec.listKindCalls).toEqual(["task-list"]);
  });

  it("snapshots stateful create command getters before codec and database calls", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });
    let titleReads = 0;
    let contentReads = 0;
    const command = {
      get title(): string {
        titleReads += 1;
        return titleReads === 1 ? "first title" : CANARY;
      },
      get content(): string {
        contentReads += 1;
        return contentReads === 1 ? "first body" : CANARY;
      },
    } as unknown as CreateNoteCommand;

    await adapter.createNote(command);

    expect(titleReads).toBe(1);
    expect(contentReads).toBe(1);
    expect(codec.encodeCalls).toEqual(["first body"]);
    expect(database.calls.add[0]?.title).toBe("first title");
  });

  it("rejects creation when a notebookId is supplied but the notebook does not exist", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const code = await codeOfAsync(() =>
      adapter.createNote({
        title: "t",
        content: "body",
        notebookId: NOTEBOOK_ID,
      }),
    );
    expect(code).toBe("invalid_input");
    expect(database.calls.add).toHaveLength(0);
    expect(database.calls.notebookAdd).toHaveLength(0);
  });

  it("attaches the note to the allowlisted notebook on create when it exists", async () => {
    const notebooks = new Map<string, FakeNotebook>([
      [NOTEBOOK_ID, { id: NOTEBOOK_ID, title: "Work", notes: [] }],
    ]);
    const database = createFakeDatabase({ notebooks });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const result = await adapter.createNote({
      title: "Meeting",
      content: "agenda",
      notebookId: NOTEBOOK_ID,
    });

    expect(result.localCommitted).toBe(true);
    expect(database.calls.notebookExists).toEqual([NOTEBOOK_ID]);
    expect(database.calls.notebookAdd).toHaveLength(1);
    expect(database.calls.notebookAdd[0]).toEqual({
      notebookId: NOTEBOOK_ID,
      noteId: result.id,
    });
  });

  it("compensates a created note when notebook attachment fails", async () => {
    const notebooks = new Map<string, FakeNotebook>([
      [NOTEBOOK_ID, { id: NOTEBOOK_ID, title: "Work", notes: [] }],
    ]);
    const database = createFakeDatabase({ notebooks });
    database.notebookAddNote = async () => {
      throw new Error("attachment failed");
    };
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });

    const code = await codeOfAsync(() =>
      adapter.createNote({ title: "Rollback me", content: "body", notebookId: NOTEBOOK_ID }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.add).toHaveLength(1);
    expect(database.calls.delete).toHaveLength(1);
    expect(database.calls.delete[0]).toMatch(/^note-/);
  });

  it("removes earlier tag relations when a later create relation fails", async () => {
    const relations: FakeRelation[] = [];
    const database = createFakeDatabase({
      relations,
      tags: new Map<string, FakeTag>([
        [TAG_ID, { id: TAG_ID, title: "home" }],
        [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
      ]),
      relationAddFailsAt: 2,
    });
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });

    const code = await codeOfAsync(() =>
      adapter.createNote({
        title: "Rollback relations",
        content: "body",
        tags: [TAG_ID, SECOND_TAG_ID],
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.relationAdd).toHaveLength(2);
    expect(database.calls.delete).toHaveLength(1);
    expect(relations).toEqual([]);
  });

  it("records a bounded recovery marker when create compensation fails", async () => {
    const notebooks = new Map<string, FakeNotebook>([
      [NOTEBOOK_ID, { id: NOTEBOOK_ID, title: "Work", notes: [] }],
    ]);
    const database = createFakeDatabase({ notebooks, deleteFails: true });
    database.notebookAddNote = async () => {
      throw new Error("attachment failed");
    };
    const markers: unknown[] = [];
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });

    const code = await codeOfAsync(() =>
      adapter.createNote({ title: "Recovery marker", content: "body", notebookId: NOTEBOOK_ID }),
    );

    expect(code).toBe("sync_failed");
    expect(markers).toEqual([
      {
        operation: "create",
        noteId: expect.stringMatching(/^note-/),
        stage: "create-notebook-attach",
      },
    ]);
  });

  it("creates notes and tag relations only via the allowlisted relation seam", async () => {
    const database = createFakeDatabase({
      tags: new Map<string, FakeTag>([[TAG_ID, { id: TAG_ID, title: "home" }]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const result = await adapter.createNote({
      title: "Tagged",
      content: "body",
      tags: [TAG_ID],
    });

    expect(result.localCommitted).toBe(true);
    expect(database.calls.tagAdd).toHaveLength(0);
    expect(database.calls.relationAdd).toHaveLength(1);
    expect(database.calls.relationAdd[0]).toEqual({
      fromId: result.id,
      toId: TAG_ID,
      type: "tag",
    });
  });

  it("rejects every unknown create tag before creating the note", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const code = await codeOfAsync(() =>
      adapter.createNote({
        title: "Tagged",
        content: "body",
        tags: [TAG_ID],
      }),
    );

    expect(code).toBe("invalid_input");
    expect(database.calls.add).toHaveLength(0);
    expect(database.calls.relationAdd).toHaveLength(0);
    expect(codec.encodeCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// appendNote
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — appendNote", () => {
  it("normalizes CRLF and interrupts a paragraph with an appended list", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Journal",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: '<div data-type="document"><p>Beginning</p></div>',
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "Notes:\r\n- Settings (advanced)",
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
    });

    const next = (await database.contentFindByNoteId(NOTE_ID))!;
    expect(next.data).toContain(
      '<p data-block-id="p3">Notes:</p><ul data-block-id="ul4"><li>Settings (advanced)</li></ul>',
    );
    expect(next.data).not.toContain("\r");
    const readMarkdown = serializeNoteDocumentMarkdown(
      decodeNoteDocumentNative(
        { type: next.type, data: next.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document,
    );
    expect(readMarkdown).toContain("Notes:\n\n- Settings (advanced)");
    expect(readMarkdown).not.toContain("\\(");
    expect(readMarkdown).not.toContain("\\)");
    expect(readMarkdown).not.toContain("\\-");
  });

  it.each(["\u0000", "\u001b", "\u007f"])(
    "still rejects control characters before appending",
    async (control) => {
      const { adapter, database, codec } = setupAppendable();
      const code = await codeOfAsync(() =>
        adapter.appendNote({
          id: NOTE_ID,
          markdownFragment: `before${control}after`,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        }),
      );
      expect(code).toBe("unsupported_content");
      expect(database.calls.contentUpdate).toHaveLength(0);
      expect(codec.appendCalls).toBe(0);
    },
  );

  it("snapshots a stateful append fragment before the codec call", async () => {
    const { adapter, database, codec } = (() => {
      const note: FakeNote = {
        id: NOTE_ID,
        title: "Journal",
        contentId: "content-1",
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        dateEdited: 1_700_000_000_000,
      };
      const stored: FakeContent = {
        id: "content-1",
        noteId: NOTE_ID,
        type: "html",
        data: "<p>existing</p>",
      };
      const database = createFakeDatabase({
        notes: new Map([[NOTE_ID, note]]),
        content: new Map([[stored.id, stored]]),
      });
      const codec = htmlCodec();
      return {
        adapter: createNotesnookWriteAdapter({ source: database, codec }),
        database,
        codec,
      };
    })();
    let fragmentReads = 0;
    const command = {
      id: NOTE_ID,
      get markdownFragment(): string {
        fragmentReads += 1;
        return fragmentReads === 1 ? "first fragment" : CANARY;
      },
      expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
    } as unknown as AppendNoteCommand;

    await adapter.appendNote(command);

    expect(fragmentReads).toBe(1);
    expect(codec.appendCalls).toBe(1);
    expect(database.calls.contentUpdate[0]?.partial.data).toContain("first fragment");
    expect(database.calls.contentUpdate[0]?.partial.data).not.toContain(CANARY);
  });

  function setupAppendable(): {
    adapter: NotesnookWriteAdapter;
    database: ReturnType<typeof createFakeDatabase>;
    codec: ReturnType<typeof htmlCodec>;
    note: FakeNote;
    content: FakeContent;
  } {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Journal",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: "<p>existing paragraph</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });
    return { adapter, database, codec, note, content: stored };
  }

  it("appends exactly one Markdown fragment while preserving the stored representation", async () => {
    const { adapter, database, codec, content } = setupAppendable();
    const expectedRevision = revisionToken(NOTE_ID, content.noteId ? 1_700_000_000_000 : 0);

    const before = content.data;
    const result = await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "second line",
      expectedRevision,
    });

    expect(result.operation).toBe("append");
    expect(result.localCommitted).toBe(true);
    expect(result.remoteSynced).toBe(false);
    expect(result.pendingSync).toBe(true);
    expect(result.id).toBe(NOTE_ID);

    // Exactly one content update; the stored representation's prefix
    // (the original HTML paragraph) survives untouched.
    expect(database.calls.contentUpdate).toHaveLength(1);
    expect(database.calls.contentUpdate[0]?.ids).toEqual([NOTE_ID]);
    expect(codec.appendCalls).toBe(1);

    const nextData = database.calls.contentUpdate[0]?.partial.data as string;
    expect(nextData.startsWith(before)).toBe(true);
    expect(nextData).not.toContain("second line\n");
    expect(nextData).toContain("second line");
    expect(nextData).not.toContain("<script");
  });

  it("reads the current state immediately before the mutation to compute the guard token", async () => {
    const { adapter, database, codec } = setupAppendable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    // Mutate the note's dateEdited AFTER the test sets the expected
    // revision; the adapter must re-read the note and reject with
    // `stale_revision` because its derived current token no longer
    // matches `expectedRevision`.
    const targetNote = database as unknown as { calls: { note: string[] } };
    void targetNote;
    const originalNoteImpl = database.note;
    database.note = (async (id: string) => {
      const base = await originalNoteImpl(id);
      if (!base) return base;
      return { ...base, dateEdited: 1_700_000_000_999 };
    }) as typeof database.note;

    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("stale_revision");

    // Zero mutator calls — the guard must short-circuit before any
    // notes.update / content.update fires.
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(codec.appendCalls).toBe(0);
  });

  it("rejects locked notes as vault_locked without leaking body or ids", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Locked",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: true,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: "<p>secret body</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("vault_locked");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(database.calls.update).toHaveLength(0);

    // The error message must NOT contain the locked-note id, the
    // body string, or the canary the test planted in the body.
    let error: unknown;
    try {
      await adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      });
    } catch (e) {
      error = e;
    }
    if (!error) throw new Error("expected throw");
    expect(String((error as Error).message)).not.toContain(NOTE_ID);
    expect(String((error as Error).message)).not.toContain("secret body");
    expect(String((error as Error).message)).not.toContain(CANARY);
  });

  it("rejects unsupported content types as unsupported_content", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Journal",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: '{"type":"doc","content":[]}',
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    // The test codec refuses tiptap because the pinned runtime has
    // no safe direct append primitive for that representation; the
    // adapter must surface this as `unsupported_content`.
    codec.appendMarkdownToStoredContent = ({ storedType }) => {
      if (storedType === "tiptap") {
        const e = new Error("tiptap unsupported") as Error & { code?: string };
        e.code = "UNSUPPORTED_TIPTAP";
        throw e;
      }
      return { type: storedType, data: `${storedType}-appended` };
    };

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it("rejects conflicting notes as conflict and never reaches the mutator", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Journal",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: true,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: "<p>existing</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("conflict");
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it("rejects a repeated revision race with zero mutator calls on the second attempt", async () => {
    const { adapter, database, codec } = setupAppendable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    // First attempt succeeds and bumps the note's dateEdited.
    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "first fragment",
      expectedRevision,
    });

    // Reset call records (the first attempt's calls remain but a clean
    // assertion is easier against the post-first-attempt delta).
    const baselineUpdateCalls = database.calls.contentUpdate.length;
    const baselineCodecCalls = codec.appendCalls;

    // The second attempt reuses the OLD expectedRevision; the adapter
    // must re-read and find a different current revision.
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "second fragment",
        expectedRevision,
      }),
    );
    expect(code).toBe("stale_revision");
    expect(database.calls.contentUpdate.length).toBe(baselineUpdateCalls);
    expect(codec.appendCalls).toBe(baselineCodecCalls);
  });

  it("never claims remote synchronization for any successful local append", async () => {
    const { adapter } = setupAppendable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const result = await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "tail",
      expectedRevision,
    });

    expect(result.localCommitted).toBe(true);
    expect(result.remoteSynced).toBe(false);
    expect(result.pendingSync).toBe(true);
  });

  // PR-71 regression: pinned `@notesnook/core@8.1.3` `Content.updateByNoteId`
  // does not bump the parent note's `dateEdited`.  Without an explicit
  // touch after the content update, two appends against the same revision
  // both succeed and the second can never surface `stale_revision`.
  // This test pins the contract that the append adapter invokes
  // `notesTouch` after every successful content update and that the
  // touch alone is what bumps `dateEdited` for the append path.
  it("bumps the note's dateEdited via notesTouch after every successful append", async () => {
    const { adapter, database } = setupAppendable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "PR-71 regression body",
      expectedRevision,
    });

    // contentUpdateByNoteId happened, then notesTouch([id], dateEdited)
    // bumped dateEdited to Date.now() at the moment of the append.
    expect(database.calls.contentUpdate.length).toBeGreaterThan(0);
    expect(database.calls.touch.length).toBe(1);
    const touch = database.calls.touch[0]!;
    expect(touch.ids).toEqual([NOTE_ID]);
    expect(typeof touch.dateEdited).toBe("number");
    expect(Number.isInteger(touch.dateEdited)).toBe(true);
    expect(touch.dateEdited).toBeGreaterThan(1_700_000_000_000);
  });

  // The touch is the first mutator of the append saga.  If it rejects, the
  // content write never runs, so nothing is left behind and the caller is told
  // plainly that nothing happened.
  it("writes no content when the leading dateEdited bump rejects", async () => {
    const { adapter, database } = setupAppendable();
    database.notesTouch = async () => {
      throw new Error("upstream: touch refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "late body",
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  // The content write is the only step that applies the body, so its inverse is
  // the timestamp: restore the observed value exactly and the note is where it
  // started, with no content row touched twice and no sync flag disturbed.
  it("restores the observed dateEdited when the content write rejects", async () => {
    const { adapter, database } = setupAppendable();
    database.contentUpdateByNoteId = async () => {
      throw new Error("upstream: content update refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "late body",
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.touch).toHaveLength(2);
    expect(database.calls.touch[0]?.dateEdited).toBeGreaterThan(1_700_000_000_000);
    expect(database.calls.touch[1]?.dateEdited).toBe(1_700_000_000_000);
  });

  it("records an append-date recovery marker when the timestamp restore fails", async () => {
    const { database } = setupAppendable();
    database.contentUpdateByNoteId = async () => {
      throw new Error("upstream: content update refused");
    };
    let touchCalls = 0;
    database.notesTouch = async () => {
      touchCalls += 1;
      if (touchCalls > 1) throw new Error("upstream: touch refused");
    };
    const markers: unknown[] = [];
    const adapterWithJournal = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapterWithJournal.appendNote({
        id: NOTE_ID,
        markdownFragment: "late body",
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(markers).toEqual([{ operation: "append", noteId: NOTE_ID, stage: "append-date" }]);
  });

  it("advances dateEdited past the observed value when the wall clock has not", async () => {
    const { adapter, database } = setupAppendable();
    const future = Date.now() + 60_000;
    const originalNote = database.note;
    database.note = (async (id: string) => {
      const base = await originalNote(id);
      return base === undefined ? base : { ...base, dateEdited: future };
    }) as typeof database.note;
    const expectedRevision = revisionToken(NOTE_ID, future);

    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "clock behind body",
      expectedRevision,
    });

    expect(database.calls.touch).toHaveLength(1);
    expect(database.calls.touch[0]?.dateEdited).toBe(future + 1);
  });
});

// ---------------------------------------------------------------------------
// updateNote
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — updateNote", () => {
  it("writes back the daemon's styled-note projection without changing stored bytes", async () => {
    const html = '<p style="text-align:left">Kickoff</p>';
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const beforeRevision = note.dateEdited;
    const stored = await database.contentFindByNoteId(NOTE_ID);
    const markdown = serializeNoteDocumentMarkdown(
      decodeNoteDocumentNative(
        { type: stored!.type, data: stored!.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document,
    );

    const result = await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: markdown },
    });

    expect(result.appliedFields).toEqual(["content"]);
    expect(note.dateEdited).toBeGreaterThan(beforeRevision);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(html);
  });

  it("keeps style, id, unknown tags, and named entities across a real content edit", async () => {
    const html =
      '<div data-type="document"><p style="text-align:left" id="legacy-id">Kickoff</p><legacy-widget data-kind="memo">Preserved</legacy-widget><p>It&rsquo;s ready</p><p>Editable paragraph</p></div>';
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const stored = await database.contentFindByNoteId(NOTE_ID);
    const markdown = serializeNoteDocumentMarkdown(
      decodeNoteDocumentNative(
        { type: stored!.type, data: stored!.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document,
    );

    const editedMarkdown = markdown.replace("Editable paragraph", "Edited paragraph");
    expect(editedMarkdown).not.toBe(markdown);
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: editedMarkdown },
    });

    const updated = (await database.contentFindByNoteId(NOTE_ID))!.data;
    expect(updated).toContain('<p style="text-align:left" id="legacy-id">Kickoff</p>');
    expect(updated).toContain('<legacy-widget data-kind="memo">Preserved</legacy-widget>');
    expect(updated).toContain('<p data-block-id="p1">Edited paragraph</p>');
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it.each(["\u0000", "\u001b", "\u007f"])(
    "still rejects control characters before updating",
    async (control) => {
      const { adapter, database } = setupUpdatable();
      const code = await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch: { content: `before${control}after` },
        }),
      );
      expect(code).toBe("unsupported_content");
      expect(database.calls.contentUpdate).toHaveLength(0);
    },
  );

  it.each([
    ["unknown version", "---\nnookbridge-format: 2\n---\nbody"],
    ["malformed version header", "---\nnookbridge-format: x\n---\nbody"],
    ["CRLF canonical header", "---\r\nnookbridge-format: 1\r\n---\r\nbody"],
    ["blank line in version header", "---\n\nnookbridge-format: 1\n\n---\n\nbody"],
    ["indented version claim", "---\n  nookbridge-format: 2\n---\nbody"],
    ["invalid canonical syntax", "---\nnookbridge-format: 1\n---\n\n**unclosed\n"],
  ])("refuses %s before any metadata, tag, or content mutation", async (_label, content) => {
    const { adapter, database } = setupUpdatable();
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        patch: { content, title: "Must not be saved" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(database.calls.touch).toHaveLength(0);
    expect(database.calls.relationAdd).toHaveLength(0);
    expect(database.calls.relationRemove).toHaveLength(0);
  });

  it("accepts an intentional canonical content replacement with a decodable preimage", async () => {
    const { adapter, database, note } = setupUpdatable();
    const content = "---\nnookbridge-format: 1\n---\n\nvalid\n";
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content },
    });
    const stored = await database.contentFindByNoteId(NOTE_ID);
    expect(stored).toBeDefined();
    const document = decodeNoteDocumentNative(
      { type: stored!.type, data: stored!.data },
      { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
    ).document;
    expect(serializeNoteDocumentMarkdown(document)).toBe(content);
    expect(stored!.data).not.toContain("original body");
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  const titledNative =
    '<div data-type="document"><ul class="checklist" data-title="NookBridge Tasks"><li class="checklist--item"><p>first task</p></li></ul></div>';

  it("publicly reads a titled native task list and retains its title through fresh-revision edits", async () => {
    const { adapter, database, note } = setupUpdatable(undefined, titledNative);
    const publicGet = async () => {
      const stored = await database.contentFindByNoteId(NOTE_ID);
      expect(stored).toBeDefined();
      const decoded = decodeNoteDocumentNative(
        { type: stored!.type, data: stored!.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document;
      return serializeNoteDocumentMarkdown(decoded);
    };
    for (const [from, to] of [
      ["first task", "edited task"],
      ["edited task", "final task"],
    ]) {
      const before = await publicGet();
      expect(before).toContain('title="NookBridge Tasks"');
      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: before.replace(from!, to!) },
      });
      const after = await publicGet();
      expect(after).toContain('title="NookBridge Tasks"');
      expect(after).toContain(to!);
    }
    expect(database.calls.contentUpdate).toHaveLength(2);
  });

  it("allows canonical title rename and removal against the titled native preimage", async () => {
    const { adapter, database, note } = setupUpdatable(undefined, titledNative);
    for (const title of [' title="Renamed Tasks"', ""]) {
      const content = `---
nookbridge-format: 1
---

:::nookbridge list task-list${title}
- [ ] first task
:::
`;
      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content },
      });
      const stored = await database.contentFindByNoteId(NOTE_ID);
      if (title) expect(stored!.data).toContain('data-title="Renamed Tasks"');
      else expect(stored!.data).not.toContain("data-title=");
      expect(stored!.data).toContain("first task");
    }
  });

  it("rejects legacy content over a titled task-list preimage before any mutator", async () => {
    const { adapter, database, note } = setupUpdatable(undefined, titledNative);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: "- [ ] changed task", title: "Must not change" },
      }),
    );
    expect(code).toBe("unsupported_content");
    for (const key of [
      "update",
      "contentUpdate",
      "touch",
      "relationAdd",
      "relationRemove",
      "notebookAdd",
      "notebookRemove",
    ] as const) {
      expect(database.calls[key]).toHaveLength(0);
    }
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(titledNative);
  });

  it("refuses legacy updates over an ordinary list with unmodelled title metadata", async () => {
    const html =
      '<div data-type="document"><ul data-title="ordinary metadata"><li><p>ordinary</p></li></ul></div>';
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: "legacy replacement" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(html);
  });

  it("accepts legacy replacements over a title-free ordinary ul", async () => {
    const html = '<div data-type="document"><ul><li><p>ordinary</p></li></ul></div>';
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: "legacy replacement" },
    });
    expect(result.appliedFields).toEqual(["content"]);
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it("retains nested titled native HTML byte-for-byte through the public adapter", async () => {
    const nested =
      '<ul class="checklist" data-title="nested payload"><li class="checked checklist--item"><p>done child</p></li><li class="checklist--item"><p>open child</p></li></ul>';
    const initial = `<div data-type="document"><p>before paragraph</p><ul class="checklist"><li class="checklist--item"><p>parent item</p>${nested}</li></ul><p>after paragraph</p></div>`;
    const { adapter, database, note } = setupUpdatable(undefined, initial);
    const get = () => {
      const stored = database.contentFindByNoteId(NOTE_ID);
      return stored.then((value) => {
        expect(value).toBeDefined();
        return serializeNoteDocumentMarkdown(
          decodeNoteDocumentNative(
            { type: value!.type, data: value!.data },
            { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
          ).document,
        );
      });
    };
    const before = await get();
    expect(before).toContain("native-html");
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: before.replace("before paragraph", "edited paragraph") },
    });
    const stored = await database.contentFindByNoteId(NOTE_ID);
    expect(stored!.data).toContain(nested);
    expect(stored!.data).toContain('class="checked checklist--item"');
    expect(stored!.data).toContain("open child");
    expect(stored!.data).toContain("edited paragraph");
  });

  it("allows a legacy replacement over the production codec's styled horizontal rule", async () => {
    const html = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown("---").data;
    expect(html).toContain('<hr style="');
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: "replacement after horizontal rule" },
    });
    expect(result.appliedFields).toEqual(["content"]);
    expect(database.calls.contentUpdate).toHaveLength(1);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toContain(
      "replacement after horizontal rule",
    );
  });

  it("refuses legacy replacements over titled checklists alongside production styled horizontal rules", async () => {
    const hr = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown("---").data;
    const html = hr.replace(
      "</div>",
      '<ul class="checklist" data-title="protected"><li class="checklist--item"><p>task</p></li></ul></div>',
    );
    const { adapter, database, note } = setupUpdatable(undefined, html);
    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: "replacement", title: "must not change" },
        }),
      ),
    ).toBe("unsupported_content");
    for (const key of [
      "update",
      "contentUpdate",
      "touch",
      "relationAdd",
      "relationRemove",
      "notebookAdd",
      "notebookRemove",
    ] as const)
      expect(database.calls[key]).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(html);
  });

  it.each(["blockquote", "callout", "ordinary-list-item"])(
    "preserves oversized nested task-list title through a canonical adapter edit in %s",
    async (container) => {
      const rich = `<ul class="checklist" data-title="${"x".repeat(257)}"><li class="checked checklist--item"><p>nested checked</p></li><li class="checklist--item"><p>nested open</p></li></ul>`;
      const nested =
        container === "blockquote"
          ? `<blockquote>${rich}</blockquote>`
          : container === "callout"
            ? `<div data-type="callout" data-variant="info">${rich}</div>`
            : `<ul><li><p>label</p>${rich}</li></ul>`;
      const html = `<div data-type="document"><p>before paragraph</p>${nested}<p>after paragraph</p></div>`;
      const { adapter, database, note } = setupUpdatable(undefined, html);
      const stored = await database.contentFindByNoteId(NOTE_ID);
      const markdown = serializeNoteDocumentMarkdown(
        decodeNoteDocumentNative(
          { type: stored!.type, data: stored!.data },
          { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
        ).document,
      );
      expect(markdown).toContain("native-html");
      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: markdown.replace("before paragraph", "edited paragraph") },
      });
      const after = (await database.contentFindByNoteId(NOTE_ID))!.data;
      expect(after).toContain(rich);
      expect(after).toContain("edited paragraph");
      expect(after).toContain('class="checked checklist--item"');
      expect(database.calls.contentUpdate).toHaveLength(1);
    },
  );

  it.each(["blockquote", "callout"])(
    "rejects authored nested titles before mutators in %s",
    async (container) => {
      const body = ':::nookbridge list task-list title="nested"\n- [ ] task\n:::';
      const inner =
        container === "blockquote"
          ? body
              .split("\n")
              .map((line) => "> " + line)
              .join("\n")
          : `:::nookbridge callout info\n${body}\n:::`;
      const content = `---\nnookbridge-format: 1\n---\n\n${inner}\n`;
      const { adapter, database, note } = setupUpdatable();
      expect(
        await codeOfAsync(() =>
          adapter.updateNote({
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
            patch: { content, title: "must not change" },
          }),
        ),
      ).toBe("unsupported_content");
      for (const key of [
        "update",
        "contentUpdate",
        "touch",
        "relationAdd",
        "relationRemove",
        "notebookAdd",
        "notebookRemove",
      ] as const)
        expect(database.calls[key]).toHaveLength(0);
      expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe("<p>original body</p>");
    },
  );

  it.each(["checklist", "simple-checklist"])(
    "refuses legacy replacement of titled opaque ordered %s before every mutator",
    async (kind) => {
      const list = `<ol class="${kind}" data-title="keep"><li><p>opaque task</p></li></ol>`;
      const native = `<div data-type="document"><p>before paragraph</p>${list}</div>`;
      const { adapter, database, note } = setupUpdatable(undefined, native);
      expect(
        await codeOfAsync(() =>
          adapter.updateNote({
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
            patch: { content: "legacy replacement", title: "must not change" },
          }),
        ),
      ).toBe("unsupported_content");
      for (const key of [
        "update",
        "contentUpdate",
        "touch",
        "relationAdd",
        "relationRemove",
        "notebookAdd",
        "notebookRemove",
      ] as const)
        expect(database.calls[key]).toHaveLength(0);
      expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(native);
      const decoded = decodeNoteDocumentNative(
        { type: "html", data: native },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      );
      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: {
          content: serializeNoteDocumentMarkdown(decoded.document).replace(
            "before paragraph",
            "after paragraph",
          ),
        },
      });
      expect((await database.contentFindByNoteId(NOTE_ID))!.data).toContain(list);
    },
  );

  it.each(["<script>", "<iframe>", '<script>\u2028quoted "text"', "<script>\u2029text"])(
    "retains markup-looking title %s alongside opaque content over fresh saves and edits",
    async (title) => {
      const escaped = title
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
      const opaque =
        '<ol class="checklist" data-title="opaque keep"><li><p>opaque task</p></li></ol>';
      const html = `<div data-type="document"><ul class="checklist" data-title="${escaped}"><li class="checklist--item"><p>first task</p></li></ul>${opaque}</div>`;
      const { adapter, database, note } = setupUpdatable(undefined, html);
      for (const replacement of [undefined, "edited task"]) {
        const stored = await database.contentFindByNoteId(NOTE_ID);
        const doc = decodeNoteDocumentNative(
          { type: stored!.type, data: stored!.data },
          { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
        ).document;
        const before = serializeNoteDocumentMarkdown(doc);
        await adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: replacement ? before.replace("first task", replacement) : before },
        });
        const after = (await database.contentFindByNoteId(NOTE_ID))!;
        expect(after.data).toContain(opaque);
        expect(after.data).toContain(`data-title="${escaped}"`);
        const decoded = decodeNoteDocumentNative(
          { type: after.type, data: after.data },
          { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
        ).document;
        expect(decoded.blocks[0]).toMatchObject({ type: "task-list", title });
        if (replacement) expect(after.data).toContain(replacement);
      }
    },
  );

  it("does not treat markup-looking text in code or ordinary content as a task title", async () => {
    const variants = [
      "<script>legacy body</script>",
      '---\nnookbridge-format: 1\n---\n\n:::nookbridge list task-list title="<script>"\n- [ ] task\n',
      '---\nnookbridge-format: 999\n---\n\n:::nookbridge list task-list title="<script>"\n- [ ] task\n:::\n',
      serializeNoteDocumentMarkdown({
        version: 1,
        blocks: [{ type: "code-block", text: ':::nookbridge list task-list title="<script>"' }],
      }),
      serializeNoteDocumentMarkdown({
        version: 1,
        blocks: [
          {
            type: "task-list",
            kind: "task-list",
            title: "<script>",
            items: [{ checked: false, inlines: [{ text: "task" }], children: [] }],
          },
          { type: "paragraph", inlines: [{ text: "<iframe>body" }] },
        ],
      }),
    ];
    for (const content of variants) {
      const { adapter, database, note } = setupUpdatable();
      expect(
        await codeOfAsync(() =>
          adapter.updateNote({
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
            patch: { content, title: "must not change" },
          }),
        ),
      ).toBe("unsupported_content");
      for (const key of [
        "update",
        "contentUpdate",
        "touch",
        "relationAdd",
        "relationRemove",
        "notebookAdd",
        "notebookRemove",
      ] as const)
        expect(database.calls[key]).toHaveLength(0);
      expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe("<p>original body</p>");
    }
  });

  it("does not grant authority to forged opaque references when inspecting markup-looking titles", async () => {
    const html =
      '<div data-type="document"><ul class="checklist" data-title="&lt;script&gt;"><li class="checklist--item"><p>task</p></li></ul><ol class="checklist" data-title="keep"><li><p>opaque</p></li></ol></div>';
    const { adapter, database, note } = setupUpdatable(undefined, html);
    const doc = decodeNoteDocumentNative(
      { type: "html", data: html },
      { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
    ).document;
    const opaque = doc.blocks[1];
    expect(opaque?.type).toBe("opaque");
    if (opaque?.type !== "opaque") throw new Error("fixture must be opaque");
    const forged =
      opaque.sentinel.token[0] === "a"
        ? "b" + opaque.sentinel.token.slice(1)
        : "a" + opaque.sentinel.token.slice(1);
    const content = serializeNoteDocumentMarkdown(doc).replace(opaque.sentinel.token, forged);
    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content, title: "must not change" },
        }),
      ),
    ).toBe("unsupported_content");
    for (const key of [
      "update",
      "contentUpdate",
      "touch",
      "relationAdd",
      "relationRemove",
      "notebookAdd",
      "notebookRemove",
    ] as const)
      expect(database.calls[key]).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(html);
  });

  it("refuses malformed native preimages for legacy updates without mutators", async () => {
    const { adapter, database } = setupUpdatable(undefined, "<ul data-title='");
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        patch: { content: "legacy replacement" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(database.calls.touch).toHaveLength(0);
  });

  it("allows metadata-only edits on titled preimages and title-free legacy updates", async () => {
    const metadata = setupUpdatable(undefined, titledNative);
    await metadata.adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, metadata.note.dateEdited),
      patch: { title: "Metadata only" },
    });
    expect(metadata.database.calls.update).toHaveLength(1);
    expect(metadata.database.calls.contentUpdate).toHaveLength(0);
    expect((await metadata.database.contentFindByNoteId(NOTE_ID))!.data).toBe(titledNative);
    const legacy = setupUpdatable();
    const result = await legacy.adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, legacy.note.dateEdited),
      patch: { content: "legacy replacement" },
    });
    expect(result.appliedFields).toEqual(["content"]);
    expect(legacy.database.calls.contentUpdate).toHaveLength(1);
  });

  it("does not mistake title-looking encoded content for list metadata", async () => {
    for (const html of [
      '<div data-type="document"><p>&lt;ul data-title=&quot;fake&quot;&gt;</p></div>',
      '<div data-type="document"><pre><code>&lt;ul data-title=&quot;fake&quot;&gt;</code></pre></div>',
      '<div data-type="document"><ul class="checklist" data-title=""><li class="checklist--item"><p>x</p></li></ul></div>',
    ]) {
      const seeded = setupUpdatable(undefined, html);
      const result = await seeded.adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, seeded.note.dateEdited),
        patch: { content: "legacy replacement" },
      });
      expect(result.appliedFields).toEqual(["content"]);
      expect(seeded.database.calls.contentUpdate).toHaveLength(1);
    }
  });

  it("refuses canonical content when the native preimage cannot be decoded", async () => {
    const { adapter, database } = setupUpdatable();
    const original = database.contentFindByNoteId;
    database.contentFindByNoteId = async (id) => {
      const value = await original(id);
      return value ? { ...value, data: "<script>invalid native</script>" } : value;
    };
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        patch: { content: "---\nnookbridge-format: 1\n---\n\nvalid\n" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(database.calls.touch).toHaveLength(0);
    expect(database.calls.relationAdd).toHaveLength(0);
  });

  it.each([undefined, "task-list"] as const)(
    "preserves semantic Markdown across repeated canonical saves (listKind=%s)",
    async (listKind) => {
      const note: FakeNote = {
        id: NOTE_ID,
        title: "Roundtrip",
        contentId: "content-1",
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        dateEdited: 1_700_000_000_000,
      };
      const initial = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(
        "literal \\*text\n\n**bold** and `inline`\n\n```ts\na < b\n```\n\n- [x] done",
        "task-list",
      ).data;
      const stored: FakeContent = {
        id: "content-1",
        noteId: NOTE_ID,
        type: "tiptap",
        data: initial,
      };
      const database = createFakeDatabase({
        notes: new Map([[NOTE_ID, note]]),
        content: new Map([[stored.id, stored]]),
      });
      const adapter = createNotesnookWriteAdapter({
        source: database,
        codec: DETERMINISTIC_MARKDOWN_CODEC,
      });
      const get = () => {
        const decoded = decodeNoteDocumentNative(
          { type: stored.type, data: stored.data },
          { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
        );
        return {
          document: decoded.document,
          markdown: serializeNoteDocumentMarkdown(decoded.document),
        };
      };
      const first = get();
      for (let i = 0; i < 3; i++) {
        await adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: get().markdown, ...(listKind ? { listKind } : {}) },
        });
        expect(get()).toEqual(first);
      }
      expect(first.document.blocks).toContainEqual(
        expect.objectContaining({ type: "code-block", language: "ts" }),
      );
      expect(first.document.blocks).toContainEqual(
        expect.objectContaining({ type: "task-list", kind: "task-list" }),
      );
      expect(database.calls.contentUpdate).toHaveLength(3);
    },
  );

  it("keeps public get→update Markdown stable across three fresh-revision saves", async () => {
    const original = ["invalid_request", "(NookBridge proof)", "non-not_found"].join("\n\n");
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Roundtrip",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(original).data,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    const publicGetMarkdown = (): string => {
      try {
        const document = decodeNoteDocumentNative(
          { type: stored.type, data: stored.data },
          { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
        ).document;
        return serializeNoteDocumentMarkdown(document);
      } catch {
        return noteHtmlReadonlyMarkdown(stored.data);
      }
    };
    const firstRead = publicGetMarkdown();
    // 81 bytes: the two underscores in `invalid_request` and `non-not_found`
    // are inside words, so they are prose and no longer escaped.
    expect(Buffer.byteLength(firstRead, "utf8")).toBe(81);

    for (let save = 0; save < 3; save += 1) {
      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: publicGetMarkdown() },
      });
      expect(publicGetMarkdown()).toBe(firstRead);
    }

    expect(firstRead).toContain("invalid_request");
    expect(firstRead).toContain("(NookBridge proof)");
    expect(firstRead).toContain("non-not_found");
    expect(stored.data).not.toContain("nookbridge-format: 1");
    expect(database.calls.contentUpdate).toHaveLength(3);
  });

  it("snapshots stateful update patch values before database mutation", async () => {
    const { adapter, database } = (() => {
      const note: FakeNote = {
        id: NOTE_ID,
        title: "Original",
        contentId: "content-1",
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        dateEdited: 1_700_000_000_000,
      };
      const stored: FakeContent = {
        id: "content-1",
        noteId: NOTE_ID,
        type: "html",
        data: "<p>original</p>",
      };
      const database = createFakeDatabase({
        notes: new Map([[NOTE_ID, note]]),
        content: new Map([[stored.id, stored]]),
      });
      return {
        adapter: createNotesnookWriteAdapter({ source: database, codec: htmlCodec() }),
        database,
      };
    })();
    let titleReads = 0;
    const patch = {
      get title(): string {
        titleReads += 1;
        return titleReads === 1 ? "first title" : CANARY;
      },
    };
    const command = {
      id: NOTE_ID,
      patch,
      expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
    } as unknown as UpdateNoteCommand;

    await adapter.updateNote(command);

    expect(titleReads).toBe(1);
    expect(database.calls.update[0]?.partial.title).toBe("first title");
    expect(database.calls.update[0]?.partial.title).not.toBe(CANARY);
  });

  function setupUpdatable(
    seed?: Partial<FakeNote>,
    nativeData?: string,
  ): {
    adapter: NotesnookWriteAdapter;
    database: ReturnType<typeof createFakeDatabase>;
    codec: ReturnType<typeof htmlCodec>;
    note: FakeNote;
  } {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Original",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
      ...seed,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: nativeData ?? "<p>original body</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec,
    });
    return { adapter, database, codec, note };
  }

  function setupListNote(kind: NotesnookListKind): {
    adapter: NotesnookWriteAdapter;
    database: ReturnType<typeof createFakeDatabase>;
    note: FakeNote;
    stored: FakeContent;
  } {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "List round trip",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown("- [ ] one\n- [ ] two\n\nStatus.", kind)
        .data,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    return { adapter, database, note, stored };
  }

  function setupRawNote(nativeData: string): {
    adapter: NotesnookWriteAdapter;
    database: ReturnType<typeof createFakeDatabase>;
    note: FakeNote;
    stored: FakeContent;
  } {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Raw note",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: nativeData,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    return { adapter, database, note, stored };
  }

  function readListMarkdown(stored: FakeContent, note: FakeNote): string {
    return serializeNoteDocumentMarkdown(
      decodeNoteDocumentNative(
        { type: stored.type, data: stored.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document,
    );
  }

  it("preserves the stored task-list kind when a content-only update omits listKind", async () => {
    const { adapter, note, stored } = setupListNote("task-list");
    expect(readListMarkdown(stored, note)).toContain(":::nookbridge list task-list");

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: "- [x] one\n- [ ] two\n\nStatus." },
    });

    const markdown = readListMarkdown(stored, note);
    expect(markdown).toContain(":::nookbridge list task-list");
    expect(markdown).not.toContain(":::nookbridge list simple-checklist");
    expect(markdown).toContain("- [x] one");
  });

  it("keeps explicit wrapper kinds and resolves only directive-free blocks on a single-kind note", async () => {
    // The body names a task-list block explicitly and leaves a second block
    // directive-free.  The explicit block keeps its kind; the directive-free
    // block takes the note's sole stored kind.
    const { adapter, note, stored } = setupListNote("simple-checklist");
    const content = `${NOTE_DOCUMENT_MARKDOWN_HEADER}\n:::nookbridge list task-list\n- [ ] explicit task\n:::\n\n- [ ] implicit simple\n`;

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content },
    });

    const markdown = readListMarkdown(stored, note);
    expect(markdown).toContain(":::nookbridge list task-list\n- [ ] explicit task");
    expect(markdown).toContain(":::nookbridge list simple-checklist\n- [ ] implicit simple");
  });

  it.each([
    ["task-list", "simple-checklist"],
    ["simple-checklist", "task-list"],
  ] as const)(
    "re-encodes an exact headerless body when listKind is explicitly %s -> %s",
    async (storedKind, requestedKind) => {
      // The headerless echo shortcut must not swallow an explicit kind
      // change.  The body is byte-for-byte the reader's body minus its
      // version header, so an unguarded echo path would write the old kind
      // back unchanged.
      const { adapter, note, stored } = setupListNote(storedKind);
      const body = readListMarkdown(stored, note).slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length);

      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: body, listKind: requestedKind },
      });

      const markdown = readListMarkdown(stored, note);
      expect(markdown).toContain(`:::nookbridge list ${requestedKind}`);
      expect(markdown).not.toContain(`:::nookbridge list ${storedKind}`);
    },
  );

  it.each(["simple-checklist", "task-list"] as const)(
    "applies explicit listKind %s on both versioned and legacy bodies of a mixed-kind note",
    async (requestedKind) => {
      const native =
        '<div data-type="document"><ul class="checklist"><li class="checklist--item"><p>interactive</p></li></ul><ul class="simple-checklist"><li class="simple-checklist--item"><p>simple</p></li></ul></div>';
      const otherKind = requestedKind === "task-list" ? "simple-checklist" : "task-list";
      const input = { listKind: requestedKind } as const;

      // Versioned branch: the body names both kinds; the explicit selector
      // must override every wrapper.
      const versioned = setupRawNote(native);
      const versionedBody = readListMarkdown(versioned.stored, versioned.note);
      await versioned.adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, versioned.note.dateEdited),
        patch: { content: versionedBody, ...input },
      });
      const versionedMarkdown = readListMarkdown(versioned.stored, versioned.note);
      expect(versionedMarkdown).toContain(`:::nookbridge list ${requestedKind}`);
      expect(versionedMarkdown).not.toContain(`:::nookbridge list ${otherKind}`);

      // Legacy branch: same explicit intent on the same mixed-kind note must
      // not be refused merely because the stored note is mixed.
      const legacy = setupRawNote(native);
      await legacy.adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, legacy.note.dateEdited),
        patch: { content: "- [ ] legacy item", ...input },
      });
      const legacyMarkdown = readListMarkdown(legacy.stored, legacy.note);
      expect(legacyMarkdown).toContain(`:::nookbridge list ${requestedKind}`);
      expect(legacyMarkdown).not.toContain(`:::nookbridge list ${otherKind}`);
    },
  );

  it.each([
    ["task-list", "simple-checklist"],
    ["simple-checklist", "task-list"],
  ] as const)(
    "re-encodes an exact projection echo when listKind is explicitly %s -> %s",
    async (storedKind, requestedKind) => {
      // The echo probe must not short-circuit an explicit kind change.  The
      // patch body is byte-for-byte the read-only projection of the stored
      // note, so without the explicit-kind guard this would write the old
      // bytes back unchanged.
      const { adapter, note, stored } = setupListNote(storedKind);
      const body = noteHtmlReadonlyMarkdown(stored.data);
      expect(body).toContain("- [ ] one");

      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: body, listKind: requestedKind },
      });

      const markdown = readListMarkdown(stored, note);
      expect(markdown).toContain(`:::nookbridge list ${requestedKind}`);
      expect(markdown).not.toContain(`:::nookbridge list ${storedKind}`);
    },
  );

  it("does not add a list wrapper to a note that is not a list", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Prose",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown("Status.").data,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({
      source: database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: "Updated status." },
    });

    const markdown = readListMarkdown(stored, note);
    expect(markdown).toBe(`${NOTE_DOCUMENT_MARKDOWN_HEADER}\nUpdated status.\n`);
    expect(markdown).not.toContain(":::nookbridge list");
  });

  it.each([
    ["with the separator newline", 0],
    ["without the separator newline", 1],
  ] as const)(
    "accepts the headerless fenced list body %s and keeps it byte-identical",
    async (_label, offset) => {
      const { adapter, note, stored } = setupListNote("task-list");
      // Notesnook rewrites stored HTML on read, adding data-block-id to its
      // lists and paragraphs.  The exact-echo path must preserve those bytes;
      // re-encoding through the legacy codec would drop them.
      stored.data = stored.data
        .replace('<ul class="checklist">', '<ul class="checklist" data-block-id="ul-1">')
        .replace("<p>one</p>", '<p data-block-id="p-1">one</p>')
        .replace("<p>two</p>", '<p data-block-id="p-2">two</p>');
      const originalData = stored.data;
      const before = readListMarkdown(stored, note);
      expect(before).toBe(
        `${NOTE_DOCUMENT_MARKDOWN_HEADER}\n:::nookbridge list task-list\n- [ ] one\n- [ ] two\n:::\n\nStatus.\n`,
      );
      const body = before.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length + offset);

      await adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
        patch: { content: body },
      });

      const after = readListMarkdown(stored, note);
      expect(after).toBe(before);
      expect(after.match(/:::nookbridge list /g)).toHaveLength(1);
      expect(after).not.toContain("\\:::");
      expect(after).not.toContain("simple-checklist");
      expect(stored.data).toBe(originalData);
    },
  );

  it("re-encodes an edited headerless table body to the reader's canonical form", async () => {
    // A headerless table body is still the versioned document grammar.  An
    // edit must be routed through the native table serializer; falling back
    // to the legacy codec would turn the directive into escaped prose.
    const native =
      '<div data-type="document"><table><thead><tr><th>Owner</th></tr></thead><tbody><tr><td>Ada</td></tr></tbody></table></div>';
    const { adapter, note, stored } = setupRawNote(native);
    const before = readListMarkdown(stored, note);
    expect(before).toBe(
      `${NOTE_DOCUMENT_MARKDOWN_HEADER}\n:::nookbridge table\n{"columns":["Owner"],"rows":[["Ada"]]}\n:::\n`,
    );
    const body = before.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length).replace('"Ada"', '"Grace"');

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: body },
    });

    const after = readListMarkdown(stored, note);
    expect(after).toBe(`${NOTE_DOCUMENT_MARKDOWN_HEADER}${body}`);
    expect(after).toContain('"Grace"');
    expect(after).not.toContain("\\:::");
  });

  it("preserves each wrapper's kind when editing a mixed-kind note", async () => {
    const native =
      '<div data-type="document"><ul class="checklist"><li class="checklist--item"><p>interactive</p></li></ul><p>Between.</p><ul class="simple-checklist"><li class="simple-checklist--item"><p>simple</p></li></ul></div>';
    const { adapter, note, stored } = setupRawNote(native);
    const before = readListMarkdown(stored, note);
    expect(before).toContain(":::nookbridge list task-list\n- [ ] interactive");
    expect(before).toContain(":::nookbridge list simple-checklist\n- [ ] simple");
    const edited = before
      .replace("- [ ] interactive\n", "- [ ] interactive edited\n")
      .replace("- [ ] simple\n", "- [ ] simple edited\n");
    expect(edited).not.toBe(before);

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: edited },
    });

    const after = readListMarkdown(stored, note);
    expect(after).toBe(edited);
    expect(after.match(/:::nookbridge list task-list/g)).toHaveLength(1);
    expect(after.match(/:::nookbridge list simple-checklist/g)).toHaveLength(1);
  });

  it("refuses a directive-free body on a mixed-kind note", async () => {
    const native =
      '<div data-type="document"><ul class="checklist"><li class="checklist--item"><p>interactive</p></li></ul><ul class="simple-checklist"><li class="simple-checklist--item"><p>simple</p></li></ul></div>';
    const { adapter, database, note, stored } = setupRawNote(native);
    const originalData = stored.data;

    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: "- [ ] replacement" },
        }),
      ),
    ).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(stored.data).toBe(originalData);
  });

  it("refuses a noncanonical headerless table body instead of re-encoding it", async () => {
    const native =
      '<div data-type="document"><table><thead><tr><th>Owner</th></tr></thead><tbody><tr><td>Ada</td></tr></tbody></table></div>';
    const { adapter, database, note, stored } = setupRawNote(native);
    const originalData = stored.data;
    const body = ':::nookbridge table\n{"columns": ["Owner"], "rows": [["Grace"]]}\n:::';

    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: body },
        }),
      ),
    ).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(stored.data).toBe(originalData);
  });

  it("keeps a plain bullet-list headerless echo byte-identical", async () => {
    // The native writer emits `<li><p>x</p></li>`; the legacy codec emits
    // `<li>x</li>`.  An exact headerless echo must not silently switch the
    // stored shape just because the body has no `:::` directive.
    const native = '<div data-type="document"><ul><li><p>x</p></li></ul></div>';
    const { adapter, note, stored } = setupRawNote(native);
    const before = readListMarkdown(stored, note);
    expect(before).toBe(`${NOTE_DOCUMENT_MARKDOWN_HEADER}\n- x\n`);
    const body = before.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length);

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: body },
    });

    expect(readListMarkdown(stored, note)).toBe(before);
    expect(stored.data).toBe(native);
  });

  it("keeps a non-list headerless echo with data-block-id attributes byte-identical", async () => {
    const native =
      '<div data-type="document" data-block-id="div-1"><p data-block-id="p-1">Status.</p></div>';
    const { adapter, note, stored } = setupRawNote(native);
    const before = readListMarkdown(stored, note);
    expect(before).toBe(`${NOTE_DOCUMENT_MARKDOWN_HEADER}\nStatus.\n`);
    const body = before.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length);

    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: body },
    });

    expect(readListMarkdown(stored, note)).toBe(before);
    expect(stored.data).toBe(native);
  });

  it("refuses a headerless versioned echo whose trailing newline was trimmed", async () => {
    const { adapter, database, note, stored } = setupListNote("task-list");
    const before = readListMarkdown(stored, note);
    const body = before.slice(NOTE_DOCUMENT_MARKDOWN_HEADER.length).replace(/\n$/, "");
    expect(body).toContain(":::nookbridge list task-list");
    expect(body.endsWith("\n")).toBe(false);
    const originalData = stored.data;

    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content: body },
        }),
      ),
    ).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(stored.data).toBe(originalData);
  });

  it("accepts the full returned body unchanged for a fenced list", async () => {
    const { adapter, note, stored } = setupListNote("task-list");
    const before = readListMarkdown(stored, note);
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
      patch: { content: before },
    });
    expect(readListMarkdown(stored, note)).toBe(before);
  });

  it("rejects an unknown replacement tag before changing note metadata", async () => {
    const { adapter, database } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { tags: [TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("invalid_input");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.relationAdd).toHaveLength(0);
  });

  it("applies only the allowed patch fields and preserves fields outside the patch", async () => {
    const { adapter, database, codec } = setupUpdatable({
      favorite: true,
      pinned: true,
    });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { title: "Renamed" },
      expectedRevision,
    });

    expect(result.operation).toBe("update");
    expect(result.localCommitted).toBe(true);
    expect(result.remoteSynced).toBe(false);
    expect(result.pendingSync).toBe(true);
    expect(result.appliedFields).toEqual(["title"]);

    // Exactly one notes.update call, only the allowlisted `title` field.
    expect(database.calls.update).toHaveLength(1);
    expect(Object.keys(database.calls.update[0]?.partial ?? {})).toEqual(["title"]);
    expect(database.calls.update[0]?.partial.title).toBe("Renamed");

    // favorite / pinned / content must NOT have been touched.
    expect(database.calls.update[0]?.partial).not.toHaveProperty("favorite");
    expect(database.calls.update[0]?.partial).not.toHaveProperty("pinned");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(codec.appendCalls).toBe(0);
  });

  it("rejects a listKind-only update before mutation because it has no persisted field", async () => {
    const { adapter, database } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    await expect(
      adapter.updateNote({
        id: NOTE_ID,
        patch: { listKind: "task-list" },
        expectedRevision,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it("reports only persisted content when content update carries listKind codec intent", async () => {
    const { adapter, database, codec } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { content: "- [ ] item", listKind: "task-list" },
      expectedRevision,
    });

    expect(codec.listKindCalls).toEqual(["task-list"]);
    expect(result.appliedFields).toEqual(["content"]);
    expect(Object.isFrozen(result.appliedFields)).toBe(true);
    expect(() => (result.appliedFields as string[]).push("listKind")).toThrow();
    expect(result.appliedFields).toEqual(["content"]);
    for (const call of database.calls.update) {
      expect(Object.keys(call.partial).length).toBeGreaterThan(0);
      expect(call.partial).not.toHaveProperty("listKind");
    }
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it("rejects listKind-only update at the wire boundary before invoking the adapter", async () => {
    const { adapter, database } = setupUpdatable();
    const updateNote = vi.fn((command: UpdateNoteCommand) => adapter.updateNote(command));
    const response = await handleRpcRequest(
      {
        id: "list-kind-only-wire",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch: { listKind: "task-list" },
        },
      },
      {
        search: async () => [],
        status: async () => ({ lastSynced: 0, hasUnsyncedChanges: false }),
        listNotebooks: async () => [],
        noteMetadata: async () => undefined,
        updateNote,
      },
      createReadWriteNoDeleteServicePolicy(),
    );
    expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(updateNote).not.toHaveBeenCalled();
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it.each([
    {
      patch: { content: "- [ ] item", listKind: "task-list" },
      fields: ["content"],
      kind: "task-list",
    },
    {
      patch: { title: "Renamed", content: "- [ ] item", listKind: "task-list" },
      fields: ["content", "title"],
      kind: "task-list",
    },
    { patch: { content: "- [ ] item" }, fields: ["content"], kind: "simple-checklist" },
  ] as const)(
    "projects and serializes the real adapter result for $fields with $kind",
    async ({ patch, fields, kind }) => {
      const { adapter, database, codec } = setupUpdatable();
      const response = await handleRpcRequest(
        {
          id: "adapter-rpc-regression",
          method: "notes.update",
          params: {
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
            patch,
          },
        },
        {
          search: async () => [],
          status: async () => ({ lastSynced: 0, hasUnsyncedChanges: false }),
          listNotebooks: async () => [],
          noteMetadata: async () => undefined,
          updateNote: (command: UpdateNoteCommand) => adapter.updateNote(command),
        },
        createReadWriteNoDeleteServicePolicy(),
      );
      expect(database.calls.contentUpdate).toHaveLength(1);
      expect(codec.listKindCalls).toEqual([kind]);
      expect(response.ok).toBe(true);
      if (!response.ok) throw new Error(response.error.code);
      expect(response.result).toMatchObject({ kind: "update", id: NOTE_ID, appliedFields: fields });
      expect(() => serializeRpcResponse(response)).not.toThrow();
    },
  );

  it("round-trips headings and nested checklist Markdown through the RPC handler", async () => {
    const { adapter, database, note } = setupUpdatable();
    const content = [
      "---",
      "nookbridge-format: 1",
      "---",
      "",
      "# Kickoff",
      "",
      ":::nookbridge list task-list",
      "- [x] Outline",
      "  - [ ] Gather notes",
      ":::",
      "",
    ].join("\n");
    const response = await handleRpcRequest(
      {
        id: "multiline-update-rpc",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, note.dateEdited),
          patch: { content },
        },
      },
      {
        search: async () => [],
        status: async () => ({ lastSynced: 0, hasUnsyncedChanges: false }),
        listNotebooks: async () => [],
        noteMetadata: async () => undefined,
        updateNote: (command: UpdateNoteCommand) => adapter.updateNote(command),
      },
      createReadWriteNoDeleteServicePolicy(),
    );

    expect(response.ok).toBe(true);
    expect(database.calls.contentUpdate).toHaveLength(1);
    const stored = await database.contentFindByNoteId(NOTE_ID);
    const readBack = serializeNoteDocumentMarkdown(
      decodeNoteDocumentNative(
        { type: stored!.type, data: stored!.data },
        { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, note.dateEdited) },
      ).document,
    );
    expect(readBack).toBe(content);
  });

  it.each([
    {
      name: "readable preserved heading",
      native:
        '<h4><span style="color:red">Real note</span></h4><ul class="checklist"><li class="checklist--item checked"><p>Done</p></li></ul>',
    },
    {
      name: "opaque image block",
      native:
        '<div data-type="document"><p>Image note</p><img src="https://example.invalid/a.png"></div>',
    },
    {
      name: "opaque table",
      native:
        '<div data-type="document"><table><tr><th title="keep">Name</th></tr><tr><td>Value</td></tr></table></div>',
    },
    {
      name: "preserved heading with version-claim prose",
      native: "<hr /><p>nookbridge-format: 1</p><h4>Title</h4>",
    },
  ])("accepts the exact notes.get body on notes.update for $name", async ({ name, native }) => {
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const initialRevision = revisionToken(NOTE_ID, note.dateEdited);
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      listNotebooks: async () => [],
      noteMetadata: async (id) =>
        id === NOTE_ID
          ? {
              id,
              title: note.title,
              revision: revisionToken(NOTE_ID, note.dateEdited),
              notebookAbsenceConfirmed: true,
            }
          : undefined,
      readOnly: {
        readNoteSnapshot: snapshotFrom(
          async (id) => ({
            id,
            title: note.title,
            revision: revisionToken(NOTE_ID, note.dateEdited),
          }),
          async () => ({ type: original.type, data: original.data }),
        ),
      },
      updateNote: (command) => adapter.updateNote(command),
    };
    const policy = createReadWriteNoDeleteServicePolicy();
    const getResponse = await handleRpcRequest(
      { id: "opaque-get", method: "notes.get", params: { id: NOTE_ID } },
      runtime,
      policy,
    );
    expect(getResponse.ok).toBe(true);
    if (!getResponse.ok || getResponse.result.kind !== "note") {
      throw new Error("expected notes.get result");
    }
    expect(getResponse.result.contentStatus).toBe("ok");
    const echoedBody = getResponse.result.markdown;
    const readRevision = getResponse.result.note.revision;
    expect(echoedBody).toBeDefined();
    expect(readRevision).toBe(initialRevision);
    if (name === "readable preserved heading") {
      expect(echoedBody).toMatch(/^---\nnookbridge-format: 1\n---\n/);
      expect(echoedBody).toContain(':::nookbridge opaque h4 text="#### Real note"');
      expect(echoedBody).toContain("- [x] Done");
    } else if (name === "preserved heading with version-claim prose") {
      expect(echoedBody).toContain(':::nookbridge opaque h4 text="#### Title"');
      expect(echoedBody).toContain(':::nookbridge opaque hr text="---"');
    } else if (name === "opaque image block") {
      expect(echoedBody).toContain(":::nookbridge opaque img");
    } else {
      expect(echoedBody).toContain(":::nookbridge opaque table");
    }

    const updateResponse = await handleRpcRequest(
      {
        id: "opaque-update",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: readRevision!,
          patch: { content: echoedBody! },
        },
      },
      runtime,
      policy,
    );

    expect(updateResponse.ok).toBe(true);
    expect(database.calls.contentUpdate).toHaveLength(1);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(original.data);
    expect(revisionToken(NOTE_ID, note.dateEdited)).not.toBe(initialRevision);
  });

  it("keeps a styled paragraph's bytes while a sibling edit lands", async () => {
    // A styled paragraph is preserved for the same reason a heading is: the
    // Markdown grammar has no inline style, so rewriting it would lose the
    // author's formatting. Editing the list beside it must not touch it.
    const preservedParagraph = '<p><span style="color:red">Keep this styled paragraph</span></p>';
    const native = `${preservedParagraph}<ul class="checklist"><li class="checklist--item"><p>Todo</p></li></ul>`;
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      listNotebooks: async () => [],
      noteMetadata: async (id) =>
        id === NOTE_ID
          ? {
              id,
              title: note.title,
              revision: revisionToken(NOTE_ID, note.dateEdited),
              notebookAbsenceConfirmed: true,
            }
          : undefined,
      readOnly: {
        readNoteSnapshot: snapshotFrom(
          async (id) => ({
            id,
            title: note.title,
            revision: revisionToken(NOTE_ID, note.dateEdited),
          }),
          async () => ({ type: original.type, data: original.data }),
        ),
      },
      updateNote: (command) => adapter.updateNote(command),
    };
    const policy = createReadWriteNoDeleteServicePolicy();
    const read = await handleRpcRequest(
      { id: "styled-get", method: "notes.get", params: { id: NOTE_ID } },
      runtime,
      policy,
    );
    if (!read.ok || read.result.kind !== "note") throw new Error("expected notes.get result");
    const body = read.result.markdown ?? "";
    expect(body).toContain(':::nookbridge opaque p text="Keep this styled paragraph"');

    const update = await handleRpcRequest(
      {
        id: "styled-update",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: read.result.note.revision ?? "",
          patch: { content: body.replace("- [ ] Todo", "- [x] Todo") },
        },
      },
      runtime,
      policy,
    );

    expect(update.ok).toBe(true);
    const stored = (await database.contentFindByNoteId(NOTE_ID))!.data;
    expect(stored).not.toBe(original.data);
    expect(stored).toContain(preservedParagraph);
    expect(stored).toContain('class="checked checklist--item"');
  });

  it("accepts an edit beside a preserved region and keeps that region's bytes", async () => {
    // The plan's acceptance case: a note whose heading is preserved stays
    // editable, and the preserved bytes survive the edit verbatim.
    const preservedHeading = '<h4><span style="color:red">Real note</span></h4>';
    const native = `${preservedHeading}<ul class="checklist"><li class="checklist--item checked"><p>Done</p></li><li class="checklist--item"><p>Todo</p></li></ul>`;
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      listNotebooks: async () => [],
      noteMetadata: async (id) =>
        id === NOTE_ID
          ? {
              id,
              title: note.title,
              revision: revisionToken(NOTE_ID, note.dateEdited),
              notebookAbsenceConfirmed: true,
            }
          : undefined,
      readOnly: {
        readNoteSnapshot: snapshotFrom(
          async (id) => ({
            id,
            title: note.title,
            revision: revisionToken(NOTE_ID, note.dateEdited),
          }),
          async () => ({ type: original.type, data: original.data }),
        ),
      },
      updateNote: (command) => adapter.updateNote(command),
    };
    const policy = createReadWriteNoDeleteServicePolicy();
    const read = await handleRpcRequest(
      { id: "preserved-get", method: "notes.get", params: { id: NOTE_ID } },
      runtime,
      policy,
    );
    if (!read.ok || read.result.kind !== "note") throw new Error("expected notes.get result");
    const body = read.result.markdown ?? "";
    expect(body).toContain(':::nookbridge opaque h4 text="#### Real note"');

    const edited = body.replace("- [x] Done", "- [ ] Done").replace("- [ ] Todo", "- [x] Todo");
    expect(edited).not.toBe(body);
    const update = await handleRpcRequest(
      {
        id: "preserved-update",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: read.result.note.revision ?? "",
          patch: { content: edited },
        },
      },
      runtime,
      policy,
    );

    expect(update.ok).toBe(true);
    expect(database.calls.contentUpdate).toHaveLength(1);
    // The edit landed — the stored bytes are not the original — and the
    // preserved region is byte-for-byte what it was.
    const stored = (await database.contentFindByNoteId(NOTE_ID))!.data;
    expect(stored).not.toBe(original.data);
    expect(stored).toContain(preservedHeading);
    // Both checkbox flips are in the stored HTML, not just "the title is there":
    // Done lost its checked class and Todo gained it.
    expect(stored).toContain('<li class="checklist--item"><p data-block-id="p3">Done</p></li>');
    expect(stored).toContain(
      '<li class="checked checklist--item"><p data-block-id="p4">Todo</p></li>',
    );
  });

  it("refuses a preserved region whose derived text was edited", async () => {
    const native =
      '<h4><span style="color:red">Real note</span></h4><ul class="checklist"><li class="checklist--item checked"><p>Done</p></li></ul>';
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      listNotebooks: async () => [],
      noteMetadata: async (id) =>
        id === NOTE_ID
          ? {
              id,
              title: note.title,
              revision: revisionToken(NOTE_ID, note.dateEdited),
              notebookAbsenceConfirmed: true,
            }
          : undefined,
      readOnly: {
        readNoteSnapshot: snapshotFrom(
          async (id) => ({
            id,
            title: note.title,
            revision: revisionToken(NOTE_ID, note.dateEdited),
          }),
          async () => ({ type: original.type, data: original.data }),
        ),
      },
      updateNote: (command) => adapter.updateNote(command),
    };
    const policy = createReadWriteNoDeleteServicePolicy();
    const read = await handleRpcRequest(
      { id: "text-get", method: "notes.get", params: { id: NOTE_ID } },
      runtime,
      policy,
    );
    if (!read.ok || read.result.kind !== "note") throw new Error("expected notes.get result");
    const tampered = (read.result.markdown ?? "").replace(
      'text="#### Real note"',
      'text="#### Something else"',
    );
    expect(tampered).not.toBe(read.result.markdown ?? "");

    const update = await handleRpcRequest(
      {
        id: "text-update",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: read.result.note.revision ?? "",
          patch: { content: tampered },
        },
      },
      runtime,
      policy,
    );

    expect(update.ok).toBe(false);
    if (update.ok) throw new Error("expected refusal");
    expect(update.error.code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(original.data);
  });

  it("accepts a header-stripped body whose preserved text escapes markup", async () => {
    // A client may drop the format header; the write path accepts that when the
    // body carries directives. The derived text is escaped markup from the
    // daemon's own renderer, so it must not be read as authored HTML.
    const native =
      '<h4><span style="color:red">Real &lt;script&gt; tag</span></h4><ul class="checklist"><li class="checklist--item checked"><p>Done</p></li></ul>';
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const runtime: RpcHandlerRuntimeLike = {
      search: async () => [],
      listNotebooks: async () => [],
      noteMetadata: async (id) =>
        id === NOTE_ID
          ? {
              id,
              title: note.title,
              revision: revisionToken(NOTE_ID, note.dateEdited),
              notebookAbsenceConfirmed: true,
            }
          : undefined,
      readOnly: {
        readNoteSnapshot: snapshotFrom(
          async (id) => ({
            id,
            title: note.title,
            revision: revisionToken(NOTE_ID, note.dateEdited),
          }),
          async () => ({ type: original.type, data: original.data }),
        ),
      },
      updateNote: (command) => adapter.updateNote(command),
    };
    const policy = createReadWriteNoDeleteServicePolicy();
    const read = await handleRpcRequest(
      { id: "headerless-get", method: "notes.get", params: { id: NOTE_ID } },
      runtime,
      policy,
    );
    if (!read.ok || read.result.kind !== "note") throw new Error("expected notes.get result");
    const body = read.result.markdown ?? "";
    // The renderer escapes it, so the derived field carries `\<script\>`: the
    // bytes are readable text, not an opened tag.
    // The derived field carries the escaped rendering: `\<script\>`, not a tag.
    expect(body).toMatch(/text="#### Real \\*<script\\*> tag"/);
    const stripped = body.replace(/^---\nnookbridge-format: 1\n---\n/, "");
    expect(stripped).not.toBe(body);
    const update = await handleRpcRequest(
      {
        id: "headerless-update",
        method: "notes.update",
        params: {
          id: NOTE_ID,
          expectedRevision: read.result.note.revision ?? "",
          patch: { content: stripped.replace("- [x] Done", "- [ ] Done") },
        },
      },
      runtime,
      policy,
    );
    expect(update.ok).toBe(true);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).not.toBe(original.data);
  });

  it("still refuses a changed body that claims a version", async () => {
    const native = "<hr /><p>nookbridge-format: 1</p><h4>Title</h4>";
    const { adapter, database, note } = setupUpdatable(undefined, native);
    const original = (await database.contentFindByNoteId(NOTE_ID))!;
    const projected = noteHtmlReadonlyMarkdown(original.data);
    const changedBody = `${projected}\nchanged`;
    const initialRevision = note.dateEdited;

    expect(projected).toBe("---\n\nnookbridge-format: 1\n\n#### Title");
    expect(changedBody).not.toBe(projected);
    expect(changedBody).toMatch(/^---[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*nookbridge-format\b/i);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, initialRevision),
        patch: { content: changedBody },
      }),
    );

    expect(code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(original.data);
    expect(note.dateEdited).toBe(initialRevision);
  });

  it("refreshes the note content when the patch replaces content", async () => {
    const { adapter, database, codec } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { content: "rewritten body" },
      expectedRevision,
    });

    expect(result.appliedFields).toEqual(["content"]);
    // Exactly one content update, exactly one codec encode call.
    expect(database.calls.contentUpdate).toHaveLength(1);
    expect(codec.encodeCalls).toEqual(["rewritten body"]);
    // Stored content must NOT contain the raw Markdown.
    const stored = database.calls.contentUpdate[0]?.partial.data as string;
    expect(stored).not.toContain("rewritten body\n");
    expect(stored).toContain("rewritten body");
  });

  it("writes exact stored native content without invoking the Markdown codec", async () => {
    const { adapter, database, codec } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const native =
      '<div data-type="document"><p>native body</p><!-- unsupported: customBlock --></div>';

    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { storedContent: { type: "tiptap", data: native } },
      expectedRevision,
    });

    expect(result.appliedFields).toEqual(["content"]);
    // The Markdown codec must never run for a native-content write.
    expect(codec.encodeCalls).toEqual([]);
    expect(database.calls.contentUpdate).toHaveLength(1);
    // The exact bytes are written, re-pinned to the note's existing slot type.
    expect(database.calls.contentUpdate[0]?.partial.data).toBe(native);
    expect(database.calls.contentUpdate[0]?.ids).toEqual([NOTE_ID]);
  });

  it.each(["tiny", "deep16flat"] as const)(
    "refuses a legacy update against a ~1 MiB stored row fast, as at base (%s)",
    async (shape) => {
      // Write-side size gate: the stored row is never decoded on the main
      // thread, so the refusal is milliseconds and nothing commits. At
      // base this was `unsupported_content` in tens of ms; a small
      // wholesale replacement must not commit after a seconds-long decode.
      const unit = shape === "tiny" ? "<p>x</p>" : `<p>${"word ".repeat(20)}</p>`;
      const inner =
        shape === "tiny" ? unit.repeat(131_072) : `<blockquote>${unit.repeat(9_000)}</blockquote>`;
      const big = `<div data-type="document">${inner}</div>`;
      expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(262_144);
      const { adapter, database } = setupUpdatable(undefined, big);
      decodeSpies.decode = 0;
      decodeSpies.render = 0;
      const started = Date.now();
      const code = await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch: { content: "hello replacement" },
        }),
      );
      expect(code).toBe("unsupported_content");
      expect(database.calls.contentUpdate).toHaveLength(0);
      // Structural: the gate refuses before any decode/render of the row.
      expect(decodeSpies.decode).toBe(0);
      expect(decodeSpies.render).toBe(0);
      expect(Date.now() - started).toBeLessThan(1_000);
    },
  );

  it("refuses a versioned update against a ~1 MiB stored row fast, as at base", async () => {
    const big = `<div data-type="document">${"<p>x</p>".repeat(131_072)}</div>`;
    const { adapter, database } = setupUpdatable(undefined, big);
    decodeSpies.decode = 0;
    decodeSpies.render = 0;
    const started = Date.now();
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
        patch: { content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nhello replacement\n` },
      }),
    );
    // Base: the versioned branch's trusted decode failed the document byte
    // bound, which the adapter reports as `too_large`.
    expect(code).toBe("too_large");
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(decodeSpies.decode).toBe(0);
    expect(decodeSpies.render).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("still writes a caller-supplied native envelope verbatim over a ~1 MiB stored row", async () => {
    // The native-verbatim path never decoded the stored row at base (its
    // decode failure was caught and unused), so the gate skips the decode
    // block and falls through to the verbatim write, measured by admission.
    const big = `<div data-type="document">${"<p>x</p>".repeat(131_072)}</div>`;
    const { adapter, database, codec } = setupUpdatable(undefined, big);
    const native = '<div data-type="document"><p>native replacement</p></div>';
    decodeSpies.decode = 0;
    decodeSpies.render = 0;
    const started = Date.now();
    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { storedContent: { type: "tiptap", data: native } },
      expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
    });
    expect(result.appliedFields).toEqual(["content"]);
    expect(codec.encodeCalls).toEqual([]);
    expect(database.calls.contentUpdate).toHaveLength(1);
    expect(database.calls.contentUpdate[0]?.partial.data).toBe(native);
    // Structural: the verbatim path must not decode the stored row either
    // (the step-A decode is skipped above the gate), and must stay fast.
    expect(decodeSpies.decode).toBe(0);
    expect(decodeSpies.render).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("still applies a title-only update over a ~1 MiB stored row", async () => {
    const big = `<div data-type="document">${"<p>x</p>".repeat(131_072)}</div>`;
    const { adapter, database } = setupUpdatable(undefined, big);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      patch: { title: "Retitled" },
    });
    expect(result.appliedFields).toEqual(["title"]);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(big);
  });

  it("keeps base answers on a whitespace-only row over the gate, per branch", async () => {
    // Base (6785bac, probed): legacy commits (its trim guard skipped the
    // stored decode); versioned, headerless and frontmatter all refuse
    // `too_large` at the trusted decode's document byte bound. The gate
    // must reproduce exactly that, with no decode on the refusals.
    const whitespace = " ".repeat(300_000);
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly patch: { readonly content: string };
      readonly code?: string;
    }> = [
      { label: "legacy", patch: { content: "hello replacement" } },
      {
        label: "versioned",
        patch: { content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nhello replacement\n` },
        code: "too_large",
      },
      {
        label: "headerless",
        patch: { content: ":::nookbridge list simple-checklist\n- [ ] task\n:::\n" },
        code: "too_large",
      },
      {
        label: "frontmatter",
        patch: { content: "---\nnookbridge-format: 1\n---\nhello replacement\n" },
        code: "too_large",
      },
    ];
    for (const { label, patch, code } of cases) {
      const { adapter, database } = setupUpdatable(undefined, whitespace);
      decodeSpies.decode = 0;
      decodeSpies.render = 0;
      if (code === undefined) {
        const result = await adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch,
        });
        expect(result.appliedFields, label).toEqual(["content"]);
        expect(database.calls.contentUpdate, label).toHaveLength(1);
      } else {
        const actual = await codeOfAsync(() =>
          adapter.updateNote({
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
            patch,
          }),
        );
        expect(actual, label).toBe(code);
        expect(database.calls.contentUpdate, label).toHaveLength(0);
        expect(decodeSpies.decode, label).toBe(0);
        expect(decodeSpies.render, label).toBe(0);
      }
    }
  });

  it("maps edge versioned claims on an over-gate row exactly as base, per branch", async () => {
    // Review round 3: detection and outcome differ for regex-only
    // frontmatter claims (frontmatter regex matches, bytes are not the
    // exact header). Base throws its pre-decode "unsupported format" for
    // those — `unsupported_content` — while exact-header and headerless
    // claims reach the trusted decode and refuse `too_large` at the
    // document byte bound. All cases run on a 300,000-byte whitespace
    // row (over the gate); refusals must not mutate or decode.
    const whitespace = " ".repeat(300_000);
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly content: string;
      readonly code: "unsupported_content" | "too_large" | "ok";
    }> = [
      // Regex-only frontmatter claims -> unsupported_content at base.
      {
        label: "frontmatter-v2",
        content: "---\nnookbridge-format: 2\n---\nhello\n",
        code: "unsupported_content",
      },
      {
        label: "frontmatter-trailing-space",
        content: "--- \nnookbridge-format: 1\n---\nhello\n",
        code: "unsupported_content",
      },
      {
        label: "frontmatter-blank-lines",
        content: "---\n\n\nnookbridge-format: 1\n---\nhello\n",
        code: "unsupported_content",
      },
      {
        label: "frontmatter-uppercase",
        content: "---\nNOOKBRIDGE-FORMAT: 1\n---\nhello\n",
        code: "unsupported_content",
      },
      {
        label: "crlf-header",
        content: NOTE_DOCUMENT_MARKDOWN_HEADER.replace(/\n/g, "\r\n") + "hello\r\n",
        code: "unsupported_content",
      },
      {
        label: "crlf-frontmatter",
        content: "---\r\nnookbridge-format: 1\r\n---\r\nhello\r\n",
        code: "unsupported_content",
      },
      // Exact header and headerless candidates -> too_large at base.
      {
        label: "exact-header",
        content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nhello\n`,
        code: "too_large",
      },
      {
        label: "headerless-candidate",
        content: ":::nookbridge list simple-checklist\n- [ ] task\n:::\n",
        code: "too_large",
      },
      // Leading whitespace before a header is no claim at all: on a
      // whitespace row both commits and base take the legacy path.
      {
        label: "leading-whitespace-header",
        content: `  ${NOTE_DOCUMENT_MARKDOWN_HEADER}\nhello\n`,
        code: "ok",
      },
    ];
    for (const { label, content, code } of cases) {
      const { adapter, database } = setupUpdatable(undefined, whitespace);
      decodeSpies.decode = 0;
      decodeSpies.render = 0;
      if (code === "ok") {
        const result = await adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch: { content },
        });
        expect(result.appliedFields, label).toEqual(["content"]);
        expect(database.calls.contentUpdate, label).toHaveLength(1);
      } else {
        const actual = await codeOfAsync(() =>
          adapter.updateNote({
            id: NOTE_ID,
            expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
            patch: { content },
          }),
        );
        expect(actual, label).toBe(code);
        expect(database.calls.contentUpdate, label).toHaveLength(0);
        expect(decodeSpies.decode, label).toBe(0);
        expect(decodeSpies.render, label).toBe(0);
      }
    }
  });

  it("gates at exactly 262,145 stored bytes and not at 262,144", async () => {
    // One byte over the admission bound: legacy refuses
    // `unsupported_content`, versioned refuses `too_large`, no mutation,
    // no decode (X1: a gate at +1 would let the legacy update commit).
    const over = `<p>${"x".repeat(262_145 - 7)}</p>`;
    expect(Buffer.byteLength(over, "utf8")).toBe(262_145);
    for (const [patch, code] of [
      [{ content: "hello replacement" }, "unsupported_content"],
      [{ content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nhello replacement\n` }, "too_large"],
    ] as const) {
      const { adapter, database } = setupUpdatable(undefined, over);
      decodeSpies.decode = 0;
      decodeSpies.render = 0;
      const actual = await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
          patch,
        }),
      );
      expect(actual).toBe(code);
      expect(database.calls.contentUpdate).toHaveLength(0);
      expect(decodeSpies.decode).toBe(0);
      expect(decodeSpies.render).toBe(0);
    }
    // Exactly at the bound: the gate does not refuse — the ordinary path
    // runs and the small legacy replacement commits.
    const at = `<p>${"x".repeat(262_144 - 7)}</p>`;
    expect(Buffer.byteLength(at, "utf8")).toBe(262_144);
    const { adapter, database } = setupUpdatable(undefined, at);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      patch: { content: "hello replacement" },
    });
    expect(result.appliedFields).toEqual(["content"]);
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it("advances the revision timestamp after a content-only update", async () => {
    const { adapter, database, note } = setupUpdatable();
    const previousDateEdited = note.dateEdited;
    const expectedRevision = revisionToken(NOTE_ID, previousDateEdited);

    await adapter.updateNote({
      id: NOTE_ID,
      patch: { content: "revision-bearing body" },
      expectedRevision,
    });

    expect(database.calls.contentUpdate).toHaveLength(1);
    expect(database.calls.touch).toHaveLength(1);
    expect(database.calls.touch[0]?.ids).toEqual([NOTE_ID]);
    expect(database.calls.touch[0]?.dateEdited).toBeGreaterThan(previousDateEdited);
    expect(note.dateEdited).toBe(database.calls.touch[0]?.dateEdited);
  });

  it("advances the revision timestamp when the wall clock equals the observed revision", async () => {
    const { adapter, database, note } = setupUpdatable();
    const previousDateEdited = note.dateEdited;
    const expectedRevision = revisionToken(NOTE_ID, previousDateEdited);
    const clock = vi.spyOn(Date, "now").mockReturnValue(previousDateEdited);

    try {
      await adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "equal-clock body" },
        expectedRevision,
      });

      expect(database.calls.contentUpdate).toHaveLength(1);
      expect(database.calls.touch).toHaveLength(1);
      expect(database.calls.touch[0]?.dateEdited).toBe(previousDateEdited + 1);
      expect(note.dateEdited).toBe(previousDateEdited + 1);

      const staleCode = await codeOfAsync(() =>
        adapter.updateNote({
          id: NOTE_ID,
          patch: { content: "must not apply" },
          expectedRevision,
        }),
      );
      expect(staleCode).toBe("stale_revision");
      expect(database.calls.contentUpdate).toHaveLength(1);
      expect(database.calls.touch).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("advances the revision timestamp when the wall clock is behind the observed revision", async () => {
    const { adapter, database, note } = setupUpdatable();
    const previousDateEdited = note.dateEdited;
    const clock = vi.spyOn(Date, "now").mockReturnValue(previousDateEdited - 1);

    try {
      await adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "backward-clock body" },
        expectedRevision: revisionToken(NOTE_ID, previousDateEdited),
      });

      expect(database.calls.touch).toHaveLength(1);
      expect(database.calls.touch[0]?.dateEdited).toBe(previousDateEdited + 1);
      expect(note.dateEdited).toBe(previousDateEdited + 1);
    } finally {
      clock.mockRestore();
    }
  });

  it("does not touch the revision when the content update fails", async () => {
    const { adapter, database } = setupUpdatable();
    database.contentUpdateByNoteId = async () => {
      throw new Error(`upstream content failure ${NOTE_ID}`);
    };

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "failed body" },
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.touch).toHaveLength(0);
  });

  it("returns a redacted chain-free sync_failed when revision touch fails", async () => {
    const { adapter, database } = setupUpdatable();
    const upstreamMessage = `upstream touch failure ${NOTE_ID} ${CANARY}`;
    database.notesTouch = async (ids, dateEdited) => {
      database.calls.touch.push({ ids: [...ids], dateEdited });
      throw new Error(upstreamMessage);
    };

    let result: unknown;
    let error: unknown;
    try {
      result = await adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "touch-failure body" },
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      });
    } catch (caught) {
      error = caught;
    }

    expect(result).toBeUndefined();
    expect(error).toBeDefined();
    expect(isNotesnookWriteAdapterError(error)).toBe(true);
    expect((error as { code: NotesnookWriteErrorCode }).code).toBe("sync_failed");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    expect((error as { __context__?: unknown }).__context__).toBeUndefined();
    expect(String((error as Error).message)).not.toContain(upstreamMessage);
    // The forward content update and the compensation re-apply both
    // ran; the second call restores the original stored data so the
    // bounded saga leaves no phantom partial state.
    expect(database.calls.contentUpdate.length).toBe(2);
    expect(database.calls.touch).toHaveLength(1);
  });

  it("rejects a stale revision with zero mutator calls", async () => {
    const { adapter, database, codec } = setupUpdatable();

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    // Simulate a remote-side edit advancing dateEdited.
    const originalNoteImpl = database.note;
    database.note = (async (id: string) => {
      const base = await originalNoteImpl(id);
      if (!base) return base;
      return { ...base, dateEdited: 1_700_000_999_000 };
    }) as typeof database.note;

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "X" },
        expectedRevision,
      }),
    );
    expect(code).toBe("stale_revision");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(codec.encodeCalls).toHaveLength(0);
  });

  it("rejects a locked note as vault_locked without any mutator call", async () => {
    const { adapter, database, codec } = setupUpdatable({ locked: true });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "X" },
        expectedRevision,
      }),
    );
    expect(code).toBe("vault_locked");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
    expect(codec.encodeCalls).toHaveLength(0);
  });

  it("rejects an unsupported content update as unsupported_content", async () => {
    const { adapter, database } = setupUpdatable();
    database.contentFindByNoteId = (async () => undefined) as typeof database.contentFindByNoteId;

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "new body" },
        expectedRevision,
      }),
    );
    expect(code).toBe("unsupported_content");
  });

  it("preserves a conflicted note as conflict failure without mutating", async () => {
    const { adapter, database } = setupUpdatable({ conflicted: true });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "Will Not Apply" },
        expectedRevision,
      }),
    );
    expect(code).toBe("conflict");
    expect(database.calls.update).toHaveLength(0);
  });

  it("attaches a notebook only when the allowlisted notebook exists", async () => {
    const notebooks = new Map<string, FakeNotebook>([
      [NOTEBOOK_ID, { id: NOTEBOOK_ID, title: "Inbox", notes: [] }],
    ]);
    const { adapter, database } = setupUpdatable();
    (database as unknown as { notebooks: Map<string, FakeNotebook> }).notebooks = notebooks;
    // Replace the fake's notebookExists/Add with one that consults the
    // patched map.
    database.notebookExists = (async (id: string) =>
      notebooks.has(id)) as typeof database.notebookExists;
    database.notebookAddNote = (async (nid: string, noteId: string) => {
      const notebook = notebooks.get(nid);
      if (!notebook) throw new Error(`fake: notebook ${nid} missing`);
      if (!notebook.notes.includes(noteId)) notebook.notes.push(noteId);
      database.calls.notebookAdd.push({ notebookId: nid, noteId });
    }) as typeof database.notebookAddNote;

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { notebookId: NOTEBOOK_ID },
      expectedRevision,
    });

    expect(result.appliedFields).toEqual(["notebookId"]);
    expect(database.calls.notebookAdd).toEqual([{ notebookId: NOTEBOOK_ID, noteId: NOTE_ID }]);
  });

  it("rejects an update when notebookId references a missing notebook", async () => {
    const { adapter, database } = setupUpdatable();
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { notebookId: NOTEBOOK_ID },
        expectedRevision,
      }),
    );
    expect(code).toBe("invalid_input");
    expect(database.calls.notebookAdd).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// updateNote — bounded compensation slice
//
// These tests prove that an update mutator which fails *after* one or more
// forward mutators have already applied leaves no phantom partial state.
// The saga must either fully reverse the forward mutators or, when a
// reverse op itself fails, record a bounded recovery marker so the
// operator/runtime can reconcile.
//
// Existing tests above prove the *happy* and *fail-fast* update paths; the
// tests below are deliberately scoped to the partial-progress slice that
// the prior PR intentionally deferred.
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — updateNote compensation", () => {
  function setupCompensationFixture(seed?: {
    readonly initialTags?: readonly string[];
    readonly initialNotebookId?: string;
    readonly availableTags?: ReadonlyMap<string, FakeTag>;
    readonly availableNotebooks?: ReadonlyMap<string, FakeNotebook>;
    readonly existingRelations?: readonly FakeRelation[];
    readonly relationAddOverride?: (count: number, input: FakeRelation) => Promise<void>;
  }): {
    adapter: NotesnookWriteAdapter;
    database: ReturnType<typeof createFakeDatabase>;
    note: FakeNote;
  } {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Original",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
      ...(seed?.initialTags !== undefined ? { tags: [...seed.initialTags] } : {}),
      ...(seed?.initialNotebookId !== undefined ? { notebookId: seed.initialNotebookId } : {}),
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: "<p>original body</p>",
    };
    const tags =
      seed?.availableTags ??
      new Map<string, FakeTag>([
        [TAG_ID, { id: TAG_ID, title: "home" }],
        [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
      ]);
    const notebooks =
      seed?.availableNotebooks ??
      new Map<string, FakeNotebook>([
        [NOTEBOOK_ID, { id: NOTEBOOK_ID, title: "Inbox", notes: [] }],
      ]);
    const relations: FakeRelation[] = seed?.existingRelations
      ? [...seed.existingRelations]
      : seed?.initialTags
        ? seed.initialTags.map((tagId) => ({ fromId: NOTE_ID, toId: tagId, type: "tag" }))
        : [];
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
      tags: tags as Map<string, FakeTag>,
      notebooks: notebooks as Map<string, FakeNotebook>,
      relations,
      ...(seed?.relationAddOverride !== undefined
        ? { relationAddOverride: seed.relationAddOverride }
        : {}),
    });
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });
    return { adapter, database, note };
  }

  it("compensates a metadata-only update when a follow-up mutator rejects", async () => {
    // Patch renames the title AND attaches the note to a notebook.  The
    // first metadata mutator (`notesUpdate`) must be rolled back when
    // `notebookAddNote` rejects.
    const { adapter, database, note } = setupCompensationFixture();
    database.notebookAddNote = async () => {
      throw new Error("upstream: notebook attach refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, note.dateEdited);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "Renamed", notebookId: NOTEBOOK_ID },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    // The forward `notesUpdate` call ran.
    expect(database.calls.update.length).toBeGreaterThanOrEqual(1);
    // Compensation must have re-applied the prior title via `notesUpdate`.
    expect(database.calls.update.length).toBe(2);
    expect(database.calls.update[1]?.partial.title).toBe("Original");
    expect(database.calls.notebookRemove).toEqual([]);
    // The note's observable title is back to the pre-mutation value.
    expect(note.title).toBe("Original");
    expect(note.notebookId).toBeUndefined();
  });

  it("compensates metadata when tag relation inspection rejects", async () => {
    const { adapter, database, note } = setupCompensationFixture();
    database.relationListForNote = async () => {
      throw new Error("upstream: relation inspection refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, note.dateEdited);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "Renamed", notebookId: NOTEBOOK_ID, tags: [TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.notebookRemove).toEqual([{ notebookId: NOTEBOOK_ID, noteId: NOTE_ID }]);
    expect(database.calls.update).toHaveLength(2);
    expect(note.title).toBe("Original");
    expect(note.notebookId).toBeUndefined();
    await expect(database.notebookNotes(NOTEBOOK_ID)).resolves.toEqual([]);
  });

  it("compensates a successful notebook attach when a later tag add rejects", async () => {
    const tags = new Map<string, FakeTag>([
      [TAG_ID, { id: TAG_ID, title: "home" }],
      [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
    ]);
    const { adapter, database, note } = setupCompensationFixture({
      availableTags: tags,
      relationAddOverride: async (count) => {
        if (count === 2) throw new Error("upstream: later tag relation add refused");
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, note.dateEdited);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { notebookId: NOTEBOOK_ID, tags: [TAG_ID, SECOND_TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(database.calls.notebookRemove).toEqual([{ notebookId: NOTEBOOK_ID, noteId: NOTE_ID }]);
    expect(database.calls.relationRemove).toEqual([{ fromId: NOTE_ID, toId: TAG_ID, type: "tag" }]);
    expect(note.notebookId).toBeUndefined();
    await expect(database.notebookNotes(NOTEBOOK_ID)).resolves.toEqual([]);
  });

  it("rolls back earlier tag adds when a later tag add rejects during an update", async () => {
    // First tag add succeeds; the second must reject.  The first must be
    // compensated via `relationRemove`.
    const tags = new Map<string, FakeTag>([
      [TAG_ID, { id: TAG_ID, title: "home" }],
      [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
    ]);
    const { adapter, database, note } = setupCompensationFixture({ availableTags: tags });
    // Override relationAdd so that the second call rejects.
    let addCalls = 0;
    database.relationAdd = async ({ fromId, toId, type }) => {
      addCalls += 1;
      database.calls.relationAdd.push({ fromId, toId, type });
      if (addCalls === 2) throw new Error("upstream: tag relation add refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { tags: [TAG_ID, SECOND_TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    // The forward call to `relationAdd` for the first tag must have run.
    expect(addCalls).toBeGreaterThanOrEqual(1);
    // Compensation must have invoked `relationRemove` to undo it.
    expect(database.calls.relationRemove).toEqual([{ fromId: NOTE_ID, toId: TAG_ID, type: "tag" }]);
    // The metadata tags field must be restored along with the relations.
    expect(note.tags).toEqual([]);
  });

  it("rolls back an earlier tag remove when a later tag add rejects during an update", async () => {
    // Existing tag relation must be removed before a new one is added.
    // The remove succeeds; the add rejects; the remove must be
    // compensated by re-adding the original relation.
    const existing: FakeRelation[] = [{ fromId: NOTE_ID, toId: TAG_ID, type: "tag" }];
    const tags = new Map<string, FakeTag>([
      [TAG_ID, { id: TAG_ID, title: "home" }],
      [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
    ]);
    const { adapter, database } = setupCompensationFixture({
      initialTags: [TAG_ID],
      availableTags: tags,
      existingRelations: existing,
      // Fail only the FIRST relationAdd (the forward add for
      // SECOND_TAG_ID).  Any later call (the compensation re-adding
      // TAG_ID) must succeed so the saga can complete cleanly and we
      // can assert that the original relation was restored.
      relationAddOverride: async (count) => {
        if (count === 1) throw new Error("upstream: tag relation add refused");
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { tags: [SECOND_TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    // The forward `relationRemove` ran (the existing tag was removed).
    expect(database.calls.relationRemove).toEqual([{ fromId: NOTE_ID, toId: TAG_ID, type: "tag" }]);
    // The forward `relationAdd` was attempted (and failed); the
    // compensation then succeeded and re-added the original relation.
    expect(database.calls.relationAdd).toEqual([
      { fromId: NOTE_ID, toId: SECOND_TAG_ID, type: "tag" },
      { fromId: NOTE_ID, toId: TAG_ID, type: "tag" },
    ]);
  });

  it("rolls back a stored content write when the follow-up notesTouch rejects", async () => {
    const { adapter, database } = setupCompensationFixture();
    const originalData = "<p>original body</p>";
    database.notesTouch = async () => {
      throw new Error("upstream: touch refused");
    };
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "new body" },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    // The forward content write ran once.
    expect(database.calls.contentUpdate.length).toBe(2);
    // Compensation must have re-applied the original stored content.
    const compensation = database.calls.contentUpdate[1];
    expect(compensation?.partial.data).toBe(originalData);
    expect(database.calls.update).toHaveLength(0);
  });

  it("records an update-metadata recovery marker when the metadata compensation itself fails", async () => {
    // First notesUpdate (forward) must succeed, then notebookAddNote
    // rejects, then the compensation notesUpdate re-apply must also
    // fail so the saga records an `update-metadata` marker.
    const { database, note } = setupCompensationFixture();
    const originalUpdate = database.notesUpdate;
    let updateCalls = 0;
    database.notesUpdate = async (ids, partial) => {
      updateCalls += 1;
      // The forward update call must succeed (and bump the note).
      if (updateCalls === 1) {
        await originalUpdate(ids, partial);
        return;
      }
      // Any later call (the compensation re-apply) must fail.
      throw new Error("upstream: notesUpdate refused");
    };
    database.notebookAddNote = async () => {
      throw new Error("upstream: notebook attach refused");
    };
    const markers: unknown[] = [];
    const adapterWithJournal = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, note.dateEdited);

    const code = await codeOfAsync(() =>
      adapterWithJournal.updateNote({
        id: NOTE_ID,
        patch: { title: "Renamed", notebookId: NOTEBOOK_ID },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(markers).toEqual([
      {
        operation: "update",
        noteId: NOTE_ID,
        stage: "update-metadata",
      },
    ]);
  });

  it("records an update-tags recovery marker when relationRemove compensation fails", async () => {
    const tags = new Map<string, FakeTag>([
      [TAG_ID, { id: TAG_ID, title: "home" }],
      [SECOND_TAG_ID, { id: SECOND_TAG_ID, title: "urgent" }],
    ]);
    const { database } = setupCompensationFixture({ availableTags: tags });
    let addCalls = 0;
    database.relationAdd = async ({ fromId, toId, type }) => {
      addCalls += 1;
      database.calls.relationAdd.push({ fromId, toId, type });
      if (addCalls === 2) throw new Error("upstream: tag relation add refused");
    };
    // Force the inverse `relationRemove` to also throw so compensation
    // cannot complete cleanly.
    database.relationRemove = async () => {
      throw new Error("upstream: relation remove refused");
    };
    const markers: unknown[] = [];
    const adapterWithJournal = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapterWithJournal.updateNote({
        id: NOTE_ID,
        patch: { tags: [TAG_ID, SECOND_TAG_ID] },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(markers).toEqual([
      {
        operation: "update",
        noteId: NOTE_ID,
        stage: "update-tags",
      },
    ]);
  });

  it("records an update-content recovery marker when content compensation itself fails", async () => {
    const { database } = setupCompensationFixture();
    const originalContentUpdate = database.contentUpdateByNoteId;
    let contentUpdateCalls = 0;
    database.contentUpdateByNoteId = async (partial, ...ids) => {
      contentUpdateCalls += 1;
      // First call is the forward content write — let it succeed.
      if (contentUpdateCalls === 1) {
        return originalContentUpdate(partial, ...ids);
      }
      // Second call is the compensation — force it to reject.
      throw new Error("upstream: content update refused");
    };
    database.notesTouch = async () => {
      throw new Error("upstream: touch refused");
    };
    const markers: unknown[] = [];
    const adapterWithJournal = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });
    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);

    const code = await codeOfAsync(() =>
      adapterWithJournal.updateNote({
        id: NOTE_ID,
        patch: { content: "rewritten body" },
        expectedRevision,
      }),
    );

    expect(code).toBe("sync_failed");
    expect(markers).toEqual([
      {
        operation: "update",
        noteId: NOTE_ID,
        stage: "update-content",
      },
    ]);
  });

  it("does not record a recovery marker on a preflight rejection", async () => {
    // Stale revision must fail closed with zero mutator calls and zero
    // recovery markers.
    const { database } = setupCompensationFixture();
    const markers: unknown[] = [];
    const adapterWithJournal = createNotesnookWriteAdapter({
      source: database,
      codec: htmlCodec(),
      recoveryJournal: {
        record: (marker: unknown) => markers.push(marker),
        snapshot: () => [],
      },
    });

    const code = await codeOfAsync(() =>
      adapterWithJournal.updateNote({
        id: NOTE_ID,
        patch: { title: "X" },
        expectedRevision: revisionToken(NOTE_ID, 9_999_999_999),
      }),
    );

    expect(code).toBe("stale_revision");
    expect(database.calls.update).toHaveLength(0);
    expect(markers).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// deleteNote
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — deleteNote", () => {
  it("rejects a locked note before invoking the delete mutator", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Bernie Test Locked",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: true,
      dateEdited: 1_700_000_000_000,
    };
    const database = createFakeDatabase({ notes: new Map([[NOTE_ID, note]]) });
    let deleteCalls = 0;
    (
      database as unknown as {
        notesDelete?: (id: string) => Promise<void>;
      }
    ).notesDelete = async () => {
      deleteCalls += 1;
    };
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });

    const code = await codeOfAsync(() =>
      adapter.deleteNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      }),
    );

    expect(code).toBe("vault_locked");
    expect(deleteCalls).toBe(0);
  });

  it("maps an upstream ERR_VAULT_LOCKED delete refusal to vault_locked", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Bernie Test Locked",
      pinned: false,
      favorite: false,
      conflicted: false,
      // The live metadata projection can omit this marker; the mutator is
      // still authoritative and refuses the delete at the vault boundary.
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const database = createFakeDatabase({ notes: new Map([[NOTE_ID, note]]) });
    (
      database as unknown as {
        notesDelete?: (id: string) => Promise<void>;
      }
    ).notesDelete = async () => {
      throw new Error("ERR_VAULT_LOCKED");
    };
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });

    const code = await codeOfAsync(() =>
      adapter.deleteNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      }),
    );

    expect(code).toBe("vault_locked");
  });

  it("does not trust an unverified lowercase vault_locked code", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Bernie Test Locked",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const database = createFakeDatabase({ notes: new Map([[NOTE_ID, note]]) });
    (
      database as unknown as {
        notesDelete?: (id: string) => Promise<void>;
      }
    ).notesDelete = async () => {
      const error = new Error("unverified locked detail");
      Object.defineProperty(error, "code", { value: "vault_locked" });
      throw error;
    };
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });

    const code = await codeOfAsync(() =>
      adapter.deleteNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, 1_700_000_000_000),
      }),
    );

    expect(code).toBe("sync_failed");
  });
});

// ---------------------------------------------------------------------------
// Structural seam and escape-hatch rejection.
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — structural seam hardening", () => {
  it("rejects sync / delete / force / Vault escape hatches on the injected seam", () => {
    const code = codeOf(() =>
      createNotesnookWriteAdapter({
        source: {
          // forbidden: every one of these is a known upstream mutation
          // surface that the adapter must NOT see through.
          sync: () => Promise.resolve(true),
          delete: () => Promise.resolve(),
          force: true,
          vaultUnlock: () => Promise.resolve(true),
          // required slot left out so the seam is invalid anyway
        } as unknown as NotesnookWriteDatabase,
        codec: htmlCodec(),
      }),
    );
    expect(code).toBe("invalid_input");
  });

  it("rejects a seam that exposes a raw Database handle as invalid_input", () => {
    const rawDatabase = {
      notes: { add: () => "x", delete: () => undefined },
      content: { updateByNoteId: () => undefined },
      collection: () => undefined,
    };
    const code = codeOf(() =>
      createNotesnookWriteAdapter({
        source: rawDatabase as unknown as NotesnookWriteDatabase,
        codec: htmlCodec(),
      }),
    );
    expect(code).toBe("invalid_input");
  });

  it("rejects a seam missing the required slots", () => {
    const code = codeOf(() =>
      createNotesnookWriteAdapter({
        source: {
          note: () => Promise.resolve(undefined),
          // missing contentFindByNoteId, notesAdd, notesUpdate, ...
        } as unknown as NotesnookWriteDatabase,
        codec: htmlCodec(),
      }),
    );
    expect(code).toBe("invalid_input");
  });

  it("rejects a missing or throwing markdown codec as invalid_input", () => {
    const database = createFakeDatabase();
    expect(
      codeOf(() =>
        createNotesnookWriteAdapter({
          source: database,
          // no codec
          codec: undefined as unknown as NotesnookWriteMarkdownCodec,
        }),
      ),
    ).toBe("invalid_input");
  });

  it("exposes only the three write methods and a constructor on its prototype", () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });
    const protoNames = Object.getOwnPropertyNames(Object.getPrototypeOf(adapter)).sort();
    expect(protoNames).toEqual(
      (["constructor", "createNote", "appendNote", "updateNote", "deleteNote"] as string[])
        .slice()
        .sort(),
    );
    expect((adapter as unknown as { database?: unknown }).database).toBeUndefined();
    expect((adapter as unknown as { delete?: unknown }).delete).toBeUndefined();
    expect((adapter as unknown as { force?: unknown }).force).toBeUndefined();
    expect((adapter as unknown as { sync?: unknown }).sync).toBeUndefined();
    expect(Object.isFrozen(adapter)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Hostile getters and Proxy safety.
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — hostile getters and proxies", () => {
  function hostileAccessor(reason: string): never {
    const err = new Error(`${reason} ${CANARY}`) as Error & { code?: string };
    err.code = "STAGE_4_HOSTILE_GETTER_CANARY";
    throw err;
  }

  it("normalises a throwing note() to sync_failed without leaking the canary", async () => {
    const database = createFakeDatabase();
    database.note = (async () => {
      hostileAccessor("note fetch leaked");
    }) as typeof database.note;
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(OTHER_ID, 1);
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: OTHER_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("sync_failed");
  });

  it("normalises a throwing contentFindByNoteId to sync_failed without leaking the canary", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "J",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
    });
    database.contentFindByNoteId = (async () => {
      hostileAccessor("content lookup leaked");
    }) as typeof database.contentFindByNoteId;
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.appendNote({
        id: NOTE_ID,
        markdownFragment: "x",
        expectedRevision,
      }),
    );
    expect(code).toBe("sync_failed");
  });

  it("normalises a throwing notesAdd to sync_failed without leaking the canary", async () => {
    const database = createFakeDatabase();
    database.notesAdd = (async () => {
      hostileAccessor("notes.add leaked");
    }) as typeof database.notesAdd;
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const code = await codeOfAsync(() => adapter.createNote({ title: "t", content: "x" }));
    expect(code).toBe("sync_failed");
  });
});

// ---------------------------------------------------------------------------
// Categorical redaction.
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — categorical redaction", () => {
  it("never leaks note ids, bodies, canaries, upstream messages, causes, or context", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: `Title ${CANARY}`,
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "html",
      data: `<p>secret body ${CANARY}</p>`,
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });

    // Inject an upstream-flavored throw that carries a canary in its
    // message, a `cause`, and a `__context__` payload.  Every leak
    // vector must be normalised away.
    database.notesUpdate = (async () => {
      const e = new Error(`upstream leaked ${CANARY}`) as Error & {
        cause?: unknown;
        __context__?: unknown;
      };
      e.cause = new Error(`cause leaked ${CANARY}`);
      e.__context__ = { secret: CANARY };
      throw e;
    }) as typeof database.notesUpdate;

    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    let caught: unknown;
    try {
      await adapter.updateNote({
        id: NOTE_ID,
        patch: { title: "Whatever" },
        expectedRevision,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(isNotesnookWriteAdapterError(caught)).toBe(true);
    const error = caught as Error & {
      cause?: unknown;
      __context__?: unknown;
      stack?: string;
    };
    expect(error.message).not.toContain(CANARY);
    expect(error.message).not.toContain(NOTE_ID);
    expect(error.message).not.toContain("Title");
    expect(error.message).not.toContain("upstream");
    expect(error.stack ?? "").not.toContain(CANARY);
    expect(error.cause).toBeUndefined();
    expect(error.__context__).toBeUndefined();
    // The error code must come from the closed categorical set.
    expect((error as unknown as { code: string }).code).toBe("sync_failed");
  });
});

// ---------------------------------------------------------------------------
// Supported-construct fidelity gate (Astra finding P1-7).
//
// The deterministic codec silently downgrades unsupported Markdown
// constructs to paragraph text.  The adapter's gate refuses the
// request before any mutator fires so the construct shape the operator
// asked for is never lost.
// ---------------------------------------------------------------------------

describe("Stage 4 write adapter — fidelity gate (P1-7)", () => {
  it("refuses a create note whose content uses inline HTML", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const code = await codeOfAsync(() =>
      adapter.createNote({
        title: "Inline HTML not supported",
        content: "<div>raw</div>",
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.add).toHaveLength(0);
  });

  it("accepts an append whose fragment contains a task list", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Has task list",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: '<div data-type="document"><p>old</p></div>',
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    // Use the interactive simple-checklist fake codec so the assertion exercises
    // the encoded task-list structure rather than the literal Markdown source.
    const codec = nativeChecklistCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const result = await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "- [ ] task",
      expectedRevision,
    });
    expect(result.operation).toBe("append");
    expect(result.localCommitted).toBe(true);
    // The codec is invoked once for the new fragment; the stored prefix
    // (the original paragraph) is preserved byte-for-byte, and the
    // appended fragment ends up as encoded interactive task-list markup —
    // not as the literal Markdown source.
    expect(database.calls.contentUpdate).toHaveLength(1);
    const nextData = database.calls.contentUpdate[0]?.partial.data as string;
    expect(nextData.startsWith('<div data-type="document"><p>old</p>')).toBe(true);
    expect(nextData).toContain('<ul class="simple-checklist">');
    expect(nextData).toContain('<li class="simple-checklist--item"><p>task</p></li>');
    expect(nextData).not.toContain("- [ ] task");
  });

  it("refuses an update whose replacement content contains inline HTML", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Title",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: "<p>old</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        patch: { content: "<table><tr><td>cell</td></tr></table>" },
        expectedRevision,
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.update).toHaveLength(0);
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it("accepts a create note whose content uses only supported constructs", async () => {
    const database = createFakeDatabase();
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const result = await adapter.createNote({
      title: "Headings and lists",
      content:
        "# Heading\n\n- item one\n- item two\n\nA paragraph with **bold** and *italic* and `code`.",
    });
    expect(result.operation).toBe("create");
    expect(database.calls.add).toHaveLength(1);
  });

  it("accepts an update whose content uses only supported constructs", async () => {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Title",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: 1_700_000_000_000,
    };
    const stored: FakeContent = {
      id: "content-1",
      noteId: NOTE_ID,
      type: "tiptap",
      data: "<p>old</p>",
    };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const codec = htmlCodec();
    const adapter = createNotesnookWriteAdapter({ source: database, codec });

    const expectedRevision = revisionToken(NOTE_ID, 1_700_000_000_000);
    const result = await adapter.updateNote({
      id: NOTE_ID,
      patch: { content: "# New heading\n\nA paragraph." },
      expectedRevision,
    });
    expect(result.operation).toBe("update");
    expect(database.calls.contentUpdate).toHaveLength(1);
  });
});

describe("D6-3 — legacy replacement never drops preserved content", () => {
  const REVISION_DATE = 1_700_000_000_000;
  const MUTATORS = [
    "update",
    "contentUpdate",
    "touch",
    "relationAdd",
    "relationRemove",
    "notebookAdd",
    "notebookRemove",
  ] as const;

  function setup(data: string) {
    const note: FakeNote = {
      id: NOTE_ID,
      title: "Original",
      contentId: "content-1",
      pinned: false,
      favorite: false,
      conflicted: false,
      locked: false,
      dateEdited: REVISION_DATE,
    };
    const stored: FakeContent = { id: "content-1", noteId: NOTE_ID, type: "html", data };
    const database = createFakeDatabase({
      notes: new Map([[NOTE_ID, note]]),
      content: new Map([[stored.id, stored]]),
    });
    const adapter = createNotesnookWriteAdapter({ source: database, codec: htmlCodec() });
    return { adapter, database };
  }

  function hasOpaque(blocks: readonly NoteBlock[]): boolean {
    return blocks.some(
      (b) =>
        b.type === "opaque" ||
        ((b.type === "callout" || b.type === "blockquote") && hasOpaque(b.blocks)) ||
        ((b.type === "bullet-list" || b.type === "ordered-list") &&
          b.items.some((i) => hasOpaque(i.blocks ?? []))),
    );
  }

  function decodeSeed(data: string) {
    return decodeNoteDocumentNative(
      { type: "html", data },
      { noteId: NOTE_ID, revision: revisionToken(NOTE_ID, REVISION_DATE) },
    ).document;
  }

  it.each([
    ["an image", '<p>text</p><img src="https://example.invalid/a.png">'],
    ["a mention", '<p>hi <span class="mention" data-id="x">@x</span></p>'],
    [
      "an image inside a table cell",
      '<table><tr><th>h</th></tr><tr><td><img src="https://example.invalid/a.png"></td></tr></table>',
    ],
    [
      "an image inside an untitled checklist item",
      '<ul class="checklist"><li class="checklist--item"><p>a</p><img src="https://example.invalid/a.png"></li></ul>',
    ],
    [
      "an opaque block inside a callout",
      '<div data-type="callout" data-variant="info"><p>note</p><img src="https://example.invalid/a.png"></div>',
    ],
    [
      "an opaque block inside a blockquote",
      '<blockquote><p>q</p><img src="https://example.invalid/a.png"></blockquote>',
    ],
  ])("refuses a claim-free replacement of content with %s", async (_label, data) => {
    const html = `<div data-type="document">${data}</div>`;
    expect(hasOpaque(decodeSeed(html).blocks)).toBe(true);
    const { adapter, database } = setup(html);
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
        patch: { content: "new text", title: "Must not be saved" },
      }),
    );
    expect(code).toBe("unsupported_content");
    for (const key of MUTATORS) expect(database.calls[key]).toHaveLength(0);
    expect((await database.contentFindByNoteId(NOTE_ID))!.data).toBe(html);
  });

  describe("containsOpaqueBlock walker", () => {
    const opaque = {
      type: "opaque",
      nodeType: "img",
      sentinel: { version: 1, source: "native-html", token: "t" },
    };
    const blocks = (value: unknown) => value as readonly NoteBlock[];

    it("finds opaque blocks in nested containers and passes leaf-only content", () => {
      expect(containsOpaqueBlock(blocks([opaque]))).toBe(true);
      expect(
        containsOpaqueBlock(blocks([{ type: "callout", variant: "info", blocks: [opaque] }])),
      ).toBe(true);
      expect(
        containsOpaqueBlock(
          blocks([{ type: "blockquote", blocks: [{ type: "blockquote", blocks: [opaque] }] }]),
        ),
      ).toBe(true);
      expect(
        containsOpaqueBlock(
          blocks([{ type: "bullet-list", items: [{ inlines: [], blocks: [opaque] }] }]),
        ),
      ).toBe(true);
      expect(
        containsOpaqueBlock(blocks([{ type: "ordered-list", items: [{ inlines: [] }] }])),
      ).toBe(false);
      expect(containsOpaqueBlock(blocks([{ type: "table", columns: ["h"], rows: [["c"]] }]))).toBe(
        false,
      );
      expect(
        containsOpaqueBlock(
          blocks([
            {
              type: "task-list",
              items: [
                {
                  checked: false,
                  inlines: [],
                  children: [{ checked: true, inlines: [], children: [] }],
                },
              ],
            },
          ]),
        ),
      ).toBe(false);
    });

    const reference = {
      image: { type: "image", url: "https://example.invalid/a.png" },
      attachment: { type: "attachment", url: "https://example.invalid/a.bin" },
      embed: { type: "embed", url: "https://example.invalid/e" },
    };
    const taskItem = (extra: object) => ({ checked: false, inlines: [], children: [], ...extra });

    it.each(Object.entries(reference))("counts a %s block as preserved content", (_type, block) => {
      expect(containsOpaqueBlock(blocks([block]))).toBe(true);
      expect(
        containsOpaqueBlock(blocks([{ type: "callout", variant: "info", blocks: [block] }])),
      ).toBe(true);
      expect(
        containsOpaqueBlock(
          blocks([{ type: "bullet-list", items: [{ inlines: [], blocks: [block] }] }]),
        ),
      ).toBe(true);
    });

    it.each(Object.entries(reference))(
      "finds a %s block nested in a task-list item",
      (_type, block) => {
        expect(
          containsOpaqueBlock(
            blocks([{ type: "task-list", items: [taskItem({ blocks: [block] })] }]),
          ),
        ).toBe(true);
        expect(
          containsOpaqueBlock(
            blocks([
              {
                type: "task-list",
                items: [taskItem({ children: [taskItem({ blocks: [block] })] })],
              },
            ]),
          ),
        ).toBe(true);
      },
    );

    it("throws on a task item whose blocks field is not an array", () => {
      expect(() =>
        containsOpaqueBlock(blocks([{ type: "task-list", items: [taskItem({ blocks: "x" })] }])),
      ).toThrow("malformed note block");
    });

    it.each([
      [
        "a callout with a non-array blocks field",
        { type: "callout", variant: "info", blocks: "x" },
      ],
      ["a blockquote missing blocks", { type: "blockquote" }],
      [
        "a list item with a non-array blocks field",
        { type: "bullet-list", items: [{ inlines: [], blocks: {} }] },
      ],
      ["a list whose items are not an array", { type: "ordered-list", items: null }],
      ["a table whose rows are not arrays", { type: "table", columns: ["h"], rows: "x" }],
      ["a table cell that is not a string", { type: "table", columns: ["h"], rows: [[opaque]] }],
      ["a task list missing items", { type: "task-list" }],
      [
        "a task item missing children",
        { type: "task-list", items: [{ checked: false, inlines: [] }] },
      ],
      ["an unknown block type", { type: "future-block" }],
    ])("throws rather than passing %s", (_label, block) => {
      expect(() => containsOpaqueBlock(blocks([block]))).toThrow();
    });
  });

  it("refuses malformed stored HTML", async () => {
    const { adapter, database } = setup("<ul data-title='");
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
        patch: { content: "new text" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
  });

  it("proceeds for paragraphs, headings, a plain list and a table", async () => {
    const html =
      "<h1>Title</h1><p>para</p><ul><li><p>a</p></li><li><p>b</p></li></ul>" +
      "<table><tr><th>h</th></tr><tr><td>c</td></tr></table>";
    expect(hasOpaque(decodeSeed(html).blocks)).toBe(false);
    const { adapter, database } = setup(html);
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
      patch: { content: "new text" },
    });
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it("proceeds when stored content is empty", async () => {
    const { adapter, database } = setup("");
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
      patch: { content: "new text" },
    });
    expect(database.calls.contentUpdate).toHaveLength(1);
  });

  it("still allows a canonical versioned update that keeps the opaque placeholder", async () => {
    const html =
      '<div data-type="document"><p>text</p><img src="https://example.invalid/a.png"></div>';
    const doc = decodeSeed(html);
    expect(hasOpaque(doc.blocks)).toBe(true);
    const { adapter, database } = setup(html);
    const content = serializeNoteDocumentMarkdown(doc).replace("text", "edited");
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
      patch: { content },
    });
    expect(database.calls.contentUpdate).toHaveLength(1);
    const after = (await database.contentFindByNoteId(NOTE_ID))!;
    expect(after.data).toContain('<img src="https://example.invalid/a.png">');
    expect(after.data).toContain("edited");
  });

  it("keeps the existing refusal message for a titled task list", async () => {
    const { adapter, database } = setup(
      '<div data-type="document"><ul class="checklist" data-title="T"><li class="checklist--item"><p>a</p></li></ul></div>',
    );
    const code = await codeOfAsync(() =>
      adapter.updateNote({
        id: NOTE_ID,
        expectedRevision: revisionToken(NOTE_ID, REVISION_DATE),
        patch: { content: "new text" },
      }),
    );
    expect(code).toBe("unsupported_content");
    expect(database.calls.contentUpdate).toHaveLength(0);
  });
});
