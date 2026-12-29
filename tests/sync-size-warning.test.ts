/**
 * Issue #379 — the additive sync-size warning.
 *
 * A write is never refused for size. When the produced Notesnook content row
 * (P, the serialized collector row) is larger than `NOTESNOOK_ROW_BYTES`, the
 * successful create/append/update result carries `syncWarning:
 * "may_exceed_sync_limit"` and the note is still saved. Exactly at the
 * limit there is no warning, so ordinary results stay unchanged.
 *
 * These tests pin the boundary at the adapter, the composition, and through a
 * real nookd + real framed socket + real nook-mcp handlers. The real-core
 * round-trip test also asserts the warning on a real over-limit write.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createNotesnookWriteAdapter,
  measureAdmissionSyncRow,
  type NotesnookStoredContent,
  type NotesnookWriteDatabase,
  type NotesnookWriteMarkdownCodec,
} from "../src/core/notesnook-write-adapter.js";
import { createNotesnookLocalWriteComposition } from "../src/core/notesnook-write-composition.js";
import { createRevisionToken } from "../src/core/notesnook-write-contract.js";
import { SyncCoordinator } from "../src/core/notesnook-sync-coordinator.js";
import { NOTESNOOK_ROW_BYTES } from "../src/core/size-limits.js";
import { SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT } from "../src/core/sync-row-bytes.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { formatNotesResult } from "../src/operator/notes-cli.js";
import { OperatorSocketClient } from "../src/operator/operator-socket-client.js";
import { createNotesCommandRuntimeFromOperatorSocket } from "../src/operator/notes-production-runtime.js";
import { createOperatorDiscoveryHandler } from "../src/service/operator-discovery-handler.js";
import {
  createOperatorDiscoveryRuntime,
  createOperatorHandleRegistry,
} from "../src/service/operator-discovery-runtime.js";
import {
  createOperatorWriteRuntime,
  type OperatorStoredContent,
} from "../src/service/notes-operator-write-runtime.js";
import { createNotesUndoStore, type OperationStoreFs } from "../src/service/notes-undo-store.js";
import { startOperatorSocketServer } from "../src/service/operator-socket-server.js";
import type { DiscoveryVisibility } from "../src/service/discovery-visibility.js";
import type { ServiceRuntime } from "../src/service/service-runtime.js";
import {
  startNookdServer,
  type NookdServerHandle,
  type NookdServerRuntime,
} from "../src/service/nookd-server.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";

const DATE = 1_700_000_000_000;
const CREATE_ID = "0".repeat(24);
const LIMIT = NOTESNOOK_ROW_BYTES;

interface FakeNote {
  id: string;
  title: string;
  contentId: string;
  dateEdited: number;
}

interface FakeContent {
  id: string;
  noteId: string;
  type: "tiptap" | "html";
  data: string;
}

function createFakeDatabase() {
  const notes = new Map<string, FakeNote>();
  const content = new Map<string, FakeContent>();
  const calls = {
    add: [] as NotesnookStoredContent[],
    contentUpdate: [] as string[],
    update: [] as Record<string, unknown>[],
  };
  let counter = 0;
  const nextId = (prefix: string): string => {
    counter += 1;
    return `${prefix}${String(counter).padStart(24 - prefix.length, "0")}`;
  };
  const database = {
    note: async (id: string) => {
      const found = notes.get(id);
      if (found === undefined) return undefined;
      return {
        id: found.id,
        title: found.title,
        contentId: found.contentId,
        dateEdited: found.dateEdited,
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        tags: [],
      };
    },
    contentFindByNoteId: async (noteId: string) => {
      const found = [...content.values()].find((entry) => entry.noteId === noteId);
      if (found === undefined) return undefined;
      return {
        id: found.id,
        noteId: found.noteId,
        type: found.type,
        data: found.data,
        locked: false,
      };
    },
    notesAdd: async (input: { title: string; content: NotesnookStoredContent }) => {
      calls.add.push(input.content);
      const id = nextId("note");
      const contentId = nextId("cont");
      notes.set(id, { id, title: input.title, contentId, dateEdited: DATE });
      content.set(contentId, {
        id: contentId,
        noteId: id,
        type: input.content.type,
        data: input.content.data,
      });
      return id;
    },
    notesUpdate: async (ids: string[], partial: Record<string, unknown>) => {
      calls.update.push(partial);
      for (const id of ids) {
        const found = notes.get(id);
        if (found !== undefined && typeof partial["title"] === "string") {
          found.title = partial["title"];
        }
      }
    },
    notesTouch: async (ids: string[], dateEdited: number) => {
      for (const id of ids) {
        const found = notes.get(id);
        if (found !== undefined) found.dateEdited = dateEdited;
      }
    },
    notesDelete: async (id: string) => {
      notes.delete(id);
      for (const [key, entry] of content) if (entry.noteId === id) content.delete(key);
    },
    contentAdd: async () => nextId("cont"),
    contentUpdateByNoteId: async (partial: Record<string, unknown>, ...ids: string[]) => {
      calls.contentUpdate.push(...ids);
      for (const id of ids) {
        for (const entry of content.values()) {
          if (entry.noteId !== id) continue;
          if (typeof partial["data"] === "string") entry.data = partial["data"];
          if (partial["type"] === "tiptap" || partial["type"] === "html") {
            entry.type = partial["type"];
          }
        }
      }
    },
    notebookExists: async () => true,
    notebookNotes: async () => [],
    notebookAddNote: async () => undefined,
    notebookRemoveNote: async () => undefined,
    tagExists: async () => true,
    tagAdd: async () => "tag-id",
    relationAdd: async () => undefined,
    relationRemove: async () => undefined,
    relationListForNote: async () => [],
  };
  return {
    database: database as unknown as NotesnookWriteDatabase,
    notes,
    content,
    calls,
    seed(data = ""): string {
      const id = nextId("note");
      const contentId = nextId("cont");
      notes.set(id, { id, title: "Seeded", contentId, dateEdited: DATE });
      content.set(contentId, { id: contentId, noteId: id, type: "tiptap", data });
      return id;
    },
    contentFor(noteId: string): FakeContent {
      const found = [...content.values()].find((entry) => entry.noteId === noteId);
      if (found === undefined) throw new Error("fixture content missing");
      return found;
    },
    revisionOf(noteId: string): ReturnType<typeof createRevisionToken> {
      const found = notes.get(noteId);
      if (found === undefined) throw new Error("fixture note missing");
      return createRevisionToken({ id: noteId, dateEdited: found.dateEdited });
    },
  };
}

/** Stored data whose admission-replica P is exactly `target`. */
function dataAtRowBytes(
  target: number,
  context: { readonly id: string; readonly noteId: string; readonly dateEdited: number },
): string {
  const overhead = measureAdmissionSyncRow({ type: "tiptap", data: "" }, context);
  const data = "a".repeat(target - overhead);
  expect(measureAdmissionSyncRow({ type: "tiptap", data }, context)).toBe(target);
  return data;
}

function codecReturning(next: () => string): NotesnookWriteMarkdownCodec {
  return {
    encodeMarkdown: () => ({ type: "tiptap" as const, data: next() }),
    appendMarkdownToStoredContent: (input) => ({
      type: input.storedType,
      data: next(),
    }),
  };
}

describe("sync-size warning — adapter boundary (create, append, update)", () => {
  it.each([
    ["at the limit", LIMIT, false],
    ["one byte over", LIMIT + 1, true],
  ])("create %s", async (_label, target, warned) => {
    const fake = createFakeDatabase();
    const data = dataAtRowBytes(target, {
      id: CREATE_ID,
      noteId: CREATE_ID,
      dateEdited: DATE,
    });
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => data),
    });

    const result = await adapter.createNote({ title: "Size", content: "x" });
    expect(result.localCommitted).toBe(true);
    expect(result.syncRowBytes).toBe(target);
    expect(Object.hasOwn(result, "syncWarning")).toBe(warned);
    expect(result.syncWarning).toBe(warned ? SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT : undefined);
    // Saved and readable back through the seam.
    expect(fake.notes.has(result.id)).toBe(true);
    expect(fake.contentFor(result.id).data).toBe(data);
  });

  it.each([
    ["at the limit", LIMIT, false],
    ["one byte over", LIMIT + 1, true],
  ])("append %s", async (_label, target, warned) => {
    const fake = createFakeDatabase();
    const noteId = fake.seed("<p>seed</p>");
    const stored = fake.contentFor(noteId);
    const data = dataAtRowBytes(target, {
      id: stored.id,
      noteId,
      dateEdited: DATE,
    });
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => data),
    });

    const result = await adapter.appendNote({
      id: noteId,
      markdownFragment: "fragment",
      expectedRevision: fake.revisionOf(noteId),
    });
    expect(result.localCommitted).toBe(true);
    expect(result.syncRowBytes).toBe(target);
    expect(Object.hasOwn(result, "syncWarning")).toBe(warned);
    expect(result.syncWarning).toBe(warned ? SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT : undefined);
    // Saved and readable back through the seam.
    expect(fake.contentFor(noteId).data).toBe(data);
  });

  it.each([
    ["at the limit", LIMIT, false],
    ["one byte over", LIMIT + 1, true],
  ])("update %s", async (_label, target, warned) => {
    const fake = createFakeDatabase();
    const noteId = fake.seed("");
    const stored = fake.contentFor(noteId);
    const data = dataAtRowBytes(target, {
      id: stored.id,
      noteId,
      dateEdited: DATE,
    });
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => data),
    });

    const result = await adapter.updateNote({
      id: noteId,
      expectedRevision: fake.revisionOf(noteId),
      patch: { content: "replacement" },
    });
    expect(result.localCommitted).toBe(true);
    expect(result.syncRowBytes).toBe(target);
    expect(Object.hasOwn(result, "syncWarning")).toBe(warned);
    expect(result.syncWarning).toBe(warned ? SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT : undefined);
    // Saved and readable back through the seam.
    expect(fake.contentFor(noteId).data).toBe(data);
  });

  it("metadata-only update has no warning", async () => {
    const fake = createFakeDatabase();
    const noteId = fake.seed("<p>seed</p>");
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => "<p>unused</p>"),
    });
    const result = await adapter.updateNote({
      id: noteId,
      expectedRevision: fake.revisionOf(noteId),
      patch: { title: "Renamed" },
    });
    expect(result.syncRowBytes).toBeUndefined();
    expect(Object.hasOwn(result, "syncWarning")).toBe(false);
  });
});

describe("sync-size warning — composition", () => {
  it("relays the warning, keeps P internal, and leaves ordinary results unchanged", async () => {
    const fake = createFakeDatabase();
    const context = { id: CREATE_ID, noteId: CREATE_ID, dateEdited: DATE };
    let targetData = dataAtRowBytes(LIMIT, context);
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => targetData),
    });
    const coordinator = new SyncCoordinator({
      executor: () => ({ status: "confirmed" }),
      now: () => 1000,
    });
    const composition = createNotesnookLocalWriteComposition({
      adapter,
      coordinator,
      origin: "mcp",
    });

    const ordinary = await composition.createNote({ title: "Ordinary", content: "body" });
    expect(Object.hasOwn(ordinary, "syncRowBytes")).toBe(false);
    expect(Object.hasOwn(ordinary, "syncWarning")).toBe(false);

    targetData = dataAtRowBytes(LIMIT + 1, context);
    const warned = await composition.createNote({ title: "Over", content: "body" });
    expect(Object.hasOwn(warned, "syncRowBytes")).toBe(false);
    expect(warned.syncWarning).toBe(SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT);
    expect(coordinator.snapshot().pending.at(-1)).toMatchObject({
      noteId: warned.id,
      syncRowBytes: LIMIT + 1,
    });
  });
});

describe("sync-size warning — nookctl output", () => {
  it("plain write results stay unchanged; a warning prints the caveat", () => {
    expect(formatNotesResult({ kind: "created" })).toBe("nookctl notes: created\n");
    expect(formatNotesResult({ kind: "updated" })).toBe("nookctl notes: updated\n");
    for (const kind of ["created", "updated"] as const) {
      const text = formatNotesResult({
        kind,
        syncWarning: SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT,
      });
      expect(text).toContain(`nookctl notes: ${kind}\n`);
      expect(text).toMatch(/may/i);
      expect(text).toMatch(/split/i);
      expect(text).toMatch(/hosted/i);
    }
  });
});

describe("sync-size warning — nookctl create/edit over a real operator socket", () => {
  class MemoryFs implements OperationStoreFs {
    files = new Map<string, Uint8Array>();
    async list(limit: number) {
      return [...this.files.keys()].slice(0, limit);
    }
    async read(name: string, limit: number) {
      const bytes = this.files.get(name)!;
      if (bytes.length > limit) throw Error("oversize");
      return bytes.slice();
    }
    async writeExclusive(name: string, bytes: Uint8Array) {
      if (this.files.has(name)) throw Error("exists");
      this.files.set(name, bytes.slice());
    }
    async syncFile() {}
    async rename(from: string, to: string) {
      this.files.set(to, this.files.get(from)!);
      this.files.delete(from);
    }
    async syncDirectory() {}
    async remove(name: string) {
      this.files.delete(name);
    }
  }

  it("returns success plus the warning for create and edit through the real operator socket", async () => {
    const NOTE_ID = "note-op-warning-1";
    const NEW_NOTE_ID = "note-op-warning-new";
    const REVISION_1 = `rev_${"1".repeat(32)}`;
    const REVISION_2 = `rev_${"2".repeat(32)}`;
    const state: { revision: string; content: OperatorStoredContent } = {
      revision: REVISION_1,
      content: {
        type: "tiptap",
        data: '<div data-type="document"><p>before</p></div>',
      },
    };
    const readOnly = {
      listNotes: async () => [{ id: NOTE_ID, title: "Warn note" }],
      search: async () => [],
      noteMetadata: async (id: string) =>
        id === NOTE_ID ? { id, title: "Warn note", revision: state.revision } : undefined,
    } as unknown as ServiceRuntime["readOnly"];
    const visibility: DiscoveryVisibility = {
      listNotes: () => readOnly.listNotes(),
      searchHits: async () => [],
      filterNotebooks: async <T extends Readonly<{ id: string }>>(
        notebooks: ReadonlyArray<T>,
      ): Promise<ReadonlyArray<T>> => Object.freeze([...notebooks]),
      isNoteVisible: async (id: string) => id === NOTE_ID,
    };
    const registry = createOperatorHandleRegistry({ now: () => 1000 });
    const discovery = createOperatorDiscoveryRuntime(
      { readOnly } as ServiceRuntime,
      registry,
      visibility,
    );
    const store = await createNotesUndoStore({
      fs: new MemoryFs(),
      daemonKey: new Uint8Array(32).fill(9),
      now: () => 1000,
    });
    const write = createOperatorWriteRuntime({
      store,
      resolveHandle: (handle, peer) => registry.resolve(handle, peer),
      mintHandle: (noteId, peer) => registry.mint(noteId, peer),
      now: () => 1000,
      ttlMs: 60_000,
      source: {
        create: async () => ({
          id: NEW_NOTE_ID,
          titleBytes: 12,
          contentBytes: 21,
          syncWarning: SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT,
        }),
        read: async (noteId) =>
          noteId === NOTE_ID
            ? { revision: state.revision, content: { ...state.content } }
            : undefined,
        update: async (command) => {
          if (command.noteId !== NOTE_ID) return { kind: "missing" as const };
          if (command.expectedRevision !== state.revision) return { kind: "conflict" as const };
          state.content = { ...command.content };
          state.revision = state.revision === REVISION_1 ? REVISION_2 : REVISION_1;
          return {
            kind: "updated" as const,
            revision: state.revision,
            syncWarning: SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT,
          };
        },
      },
    });
    const handler = createOperatorDiscoveryHandler({ ...discovery, ...write });
    const dir = await mkdtemp(join(tmpdir(), "nb-op-warning-"));
    const socketPath = join(dir, "operator.sock");
    let server: Awaited<ReturnType<typeof startOperatorSocketServer>> | undefined;
    try {
      server = await startOperatorSocketServer({
        socketPath,
        socketPathRoot: tmpdir(),
        resolvePeer: () => ({ uid: 1, gid: 2, groups: ["nookbridge-operators"] }),
        authorize: (method) => ({ allowed: true, method }),
        handle: handler,
      });
      const client = new OperatorSocketClient({ socketPath });
      const runtime = createNotesCommandRuntimeFromOperatorSocket(client, {
        createBody: async () => ({ kind: "edited", markdown: "# Warned note\n\nbody\n" }),
        editBody: async (markdown) => ({
          kind: "edited",
          markdown: markdown.replace("before", "after"),
        }),
      });

      const created = await runtime.create({});
      expect(created).toEqual({
        kind: "created",
        syncWarning: SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT,
      });
      expect(formatNotesResult(created)).toContain("nookctl notes: created\nwarning:");

      const page = await runtime.browse({});
      if (page.kind !== "page") throw new Error(`expected page, got ${page.kind}`);
      const handle = page.notes[0]!.handle;
      const updated = await runtime.edit({ handle });
      expect(updated).toEqual({
        kind: "updated",
        syncWarning: SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT,
      });
      expect(formatNotesResult(updated)).toContain("nookctl notes: updated\nwarning:");
    } finally {
      if (server !== undefined) await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("sync-size warning — real nookd, real socket, real nook-mcp handlers", () => {
  it("returns the warning on create, append and update over a real socket and leaves ordinary results unchanged", async () => {
    const fake = createFakeDatabase();
    const contextFor = (noteId: string) => ({
      id: fake.contentFor(noteId).id,
      noteId,
      dateEdited: DATE,
    });
    let nextData = dataAtRowBytes(LIMIT, {
      id: CREATE_ID,
      noteId: CREATE_ID,
      dateEdited: DATE,
    });
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: codecReturning(() => nextData),
    });
    const coordinator = new SyncCoordinator({
      executor: () => ({ status: "confirmed" }),
      now: () => 1000,
    });
    const composition = createNotesnookLocalWriteComposition({
      adapter,
      coordinator,
      origin: "mcp",
    });
    const runtime = {
      cleanup: async () => undefined,
      search: async () => [],
      noteMetadata: async (id: string) => {
        const note = fake.notes.get(id);
        if (note === undefined) return undefined;
        return { id, title: note.title, notebookAbsenceConfirmed: true };
      },
      createNote: (command: Parameters<typeof composition.createNote>[0]) =>
        composition.createNote(command),
      appendNote: (command: Parameters<typeof composition.appendNote>[0]) =>
        composition.appendNote(command),
      updateNote: (command: Parameters<typeof composition.updateNote>[0]) =>
        composition.updateNote(command),
    } as unknown as NookdServerRuntime;

    const socketDir = await mkdtemp(join(tmpdir(), "nb-sync-warning-"));
    let handle: NookdServerHandle | undefined;
    try {
      handle = await startNookdServer({
        socketPath: join(socketDir, "nookd.sock"),
        runtime,
        policy: createReadWriteNoDeleteServicePolicy(() => ({ allowed: true })),
      });
      const mcp = buildNookMcpServer({
        client: new NookdSocketClient({ socketPath: join(socketDir, "nookd.sock") }),
      });
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await mcp.callTool(name, args);
        const block = result.content[0];
        if (block?.type !== "text") throw new Error("missing text result");
        return JSON.parse(block.text) as Record<string, unknown>;
      };

      // Ordinary create at exactly the limit: byte-identical old shape.
      const ordinary = await call("notesnook_create_note", { title: "At limit", content: "x" });
      expect(ordinary).toEqual({
        kind: "create",
        id: expect.any(String),
        titleBytes: 8,
        contentBytes: 1,
      });

      // One byte over, through the body path (content > one frame): warning,
      // and the note is saved.
      nextData = dataAtRowBytes(LIMIT + 1, {
        id: CREATE_ID,
        noteId: CREATE_ID,
        dateEdited: DATE,
      });
      const over = await call("notesnook_create_note", {
        title: "Over",
        content: "x".repeat(30_000),
      });
      expect(over.code).toBeUndefined();
      expect(over.syncWarning).toBe(SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT);
      expect(String(over.syncWarningMessage)).toMatch(/may/i);
      expect(String(over.syncWarningMessage)).toMatch(/split/i);
      expect(String(over.syncWarningMessage)).toMatch(/hosted/i);
      expect(String(over.syncWarningMessage)).toMatch(/as stored/i);
      expect(String(over.syncWarningMessage)).toMatch(/hold up other changes waiting to sync/i);
      const noteId = over.id;
      if (typeof noteId !== "string") throw new Error("create returned no id");
      expect(fake.notes.has(noteId)).toBe(true);
      expect(fake.contentFor(noteId).data).toBe(nextData);

      // Append on the single-frame path: the composed row stays over.
      nextData = dataAtRowBytes(LIMIT + 1, contextFor(noteId));
      const appended = await call("notesnook_append_note", {
        id: noteId,
        markdownFragment: "more",
        expectedRevision: fake.revisionOf(noteId),
      });
      expect(appended.code).toBeUndefined();
      expect(appended.syncWarning).toBe(SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT);
      expect(fake.contentFor(noteId).data).toBe(nextData);

      // Update on the single-frame path, on a seedable note (empty stored
      // content): still warns and saves.
      const updateNoteId = fake.seed("");
      nextData = dataAtRowBytes(LIMIT + 1, contextFor(updateNoteId));
      const updated = await call("notesnook_update_note", {
        id: updateNoteId,
        expectedRevision: fake.revisionOf(updateNoteId),
        patch: { content: "rewritten" },
      });
      expect(updated.code).toBeUndefined();
      expect(updated.syncWarning).toBe(SYNC_WARNING_MAY_EXCEED_SYNC_LIMIT);
      expect(fake.contentFor(updateNoteId).data).toBe(nextData);

      // A small update result has no warning field at all.
      const smallNoteId = fake.seed("");
      nextData = "<p>small</p>";
      const small = await call("notesnook_update_note", {
        id: smallNoteId,
        expectedRevision: fake.revisionOf(smallNoteId),
        patch: { content: "small" },
      });
      expect(small).toEqual({
        kind: "update",
        id: smallNoteId,
        appliedFields: ["content"],
        contentBytes: 5,
      });
    } finally {
      if (handle !== undefined) await handle.close();
      await rm(socketDir, { recursive: true, force: true });
    }
  }, 60_000);
});
