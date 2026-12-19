/**
 * S0b / issue #366 — bridge-written rows carry core block ids.
 *
 * `@notesnook/core`'s `Content.findByNoteId` runs `preProcess` on unlocked
 * rows: with no `data-block-id` substring anywhere it inserts block ids and
 * **persists** the rewrite. Bridge rows carried no ids, so a plain read
 * performed a local write and enlarged the row before admission measured it.
 * The write paths now emit core's sequential scheme themselves (legacy codec
 * whole-document assignment; native serializer fresh-run assignment with
 * preserved runs byte-identical), so `preProcess` is a no-op on
 * bridge-written rows.
 *
 * This file gates that property against the **vendored real core** — not a
 * replica: parity against core's own `insertBlockIds`, and round trips
 * through a real core `Database` (in-memory SQLite, core's own plugins)
 * asserting `findByNoteId` leaves `data`, `synced` and `dateModified`
 * untouched and issues no collection update. Fixtures are invented; no live
 * daemon, socket, account or `var/` state is involved.
 */

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SqliteDialect } from "@streetwriters/kysely";
import Database from "better-sqlite3-multiple-ciphers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database as CoreDatabase, getContentFromData } from "@notesnook/core";

import { withBlockIds } from "../src/core/block-ids.js";
import {
  decodeNoteDocumentNative,
  serializeNoteDocumentNative,
} from "../src/core/note-document-native.js";
import {
  NOTE_DOCUMENT_MARKDOWN_HEADER,
  parseNoteDocumentMarkdown,
} from "../src/core/note-document-markdown.js";
import { DETERMINISTIC_MARKDOWN_CODEC } from "../src/core/notesnook-write-codec.js";
import {
  createNotesnookWriteAdapter,
  isNotesnookWriteAdapterError,
  type NotesnookStoredContent,
  type NotesnookWriteDatabase,
} from "../src/core/notesnook-write-adapter.js";
import {
  createRevisionToken,
  type NotesnookRevisionToken,
} from "../src/core/notesnook-write-contract.js";
import type { NoteDocumentV1 } from "../src/core/note-document.js";

const requireCjs = createRequire(import.meta.url);
const betterTrigram = requireCjs("sqlite-better-trigram") as { getLoadablePath: () => string };
const fts5Html = requireCjs("sqlite3-fts5-html") as { getLoadablePath: () => string };

type CoreDb = InstanceType<typeof CoreDatabase>;

/** In-memory storage stub: the content paths exercised here never encrypt. */
function memoryStorage(): Record<string, unknown> {
  const store = new Map<string, unknown>();
  return {
    write: async (key: string, value: unknown) => {
      store.set(key, value);
    },
    writeMulti: async (entries: readonly (readonly [string, unknown])[]) => {
      for (const [key, value] of entries) store.set(key, value);
    },
    readMulti: async (keys: readonly string[]) =>
      keys.filter((key) => store.has(key)).map((key) => [key, store.get(key)]),
    read: async (key: string) => store.get(key),
    remove: async (key: string) => {
      store.delete(key);
    },
    removeMulti: async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    },
    clear: async () => {
      store.clear();
    },
    getAllKeys: async () => [...store.keys()],
    encrypt: async () => {
      throw new Error("encrypt unavailable in test storage");
    },
    encryptMulti: async () => {
      throw new Error("encrypt unavailable in test storage");
    },
    decrypt: async () => {
      throw new Error("decrypt unavailable in test storage");
    },
    decryptMulti: async () => {
      throw new Error("decrypt unavailable in test storage");
    },
    deriveCryptoKey: async () => undefined,
    hash: async () => "test-hash",
    getCryptoKey: async () => undefined,
    generateCryptoKey: async () => {
      throw new Error("generateCryptoKey unavailable in test storage");
    },
  };
}

function closedFs(): Record<string, unknown> {
  const cancellable = {
    execute: async () => undefined,
    cancel: async () => undefined,
  };
  return {
    downloadFile: async () => cancellable,
    uploadFile: async () => cancellable,
    readEncrypted: async () => undefined,
    writeEncryptedBase64: async () => undefined,
    deleteFile: async () => false,
    exists: async () => false,
    bulkExists: async () => [],
    getUploadedFileSize: async () => 0,
    clearFileStorage: async () => undefined,
    hashBase64: async () => ({ hash: "test-hash", type: "sha256" }),
  };
}

/**
 * Boot a real vendored core Database over in-memory SQLite with the same
 * extensions the production dialect loads. Core installs its own
 * `SqliteBooleanPlugin` inside `createDatabase`; the dialect factory mirrors
 * `live-login-runtime` (the bootstrap callback is upstream's own and is not
 * forwarded as a connection hook).
 */
async function bootCore(): Promise<{
  readonly db: CoreDb;
  readonly sqlite: readonly InstanceType<typeof Database>[];
  readonly updates: () => number;
  readonly resetUpdateCount: () => void;
}> {
  const sqlite: InstanceType<typeof Database>[] = [];
  const db = new CoreDatabase();
  db.setup({
    sqliteOptions: {
      dialect: (name: string) => {
        if (name !== "notesnook" && name !== "notesnook-logs") {
          throw new Error("unsupported test database");
        }
        const database = new Database(":memory:");
        database.loadExtension(betterTrigram.getLoadablePath());
        database.loadExtension(fts5Html.getLoadablePath());
        sqlite.push(database);
        return new SqliteDialect({ database });
      },
      journalMode: "WAL",
      synchronous: "normal",
    },
    storage: memoryStorage(),
    fs: closedFs(),
    compressor: {
      compress: async (data: string) => data,
      decompress: async (data: string) => data,
    },
    batchSize: 100,
  } as never);
  await db.init();
  // Structural spy: `findByNoteId` persists a rewrite through
  // `content.collection.update`. Count every call from here on.
  let updateCount = 0;
  const collection = (db.content as unknown as { collection: { update: unknown } }).collection;
  const originalUpdate = collection.update as (...args: unknown[]) => Promise<unknown>;
  collection.update = async (...args: unknown[]) => {
    updateCount += 1;
    return Reflect.apply(originalUpdate, collection, args) as Promise<unknown>;
  };
  return {
    db,
    sqlite,
    updates: () => updateCount,
    resetUpdateCount: () => {
      updateCount = 0;
    },
  };
}

interface RawRow {
  readonly data: string;
  readonly synced: unknown;
  readonly dateModified: unknown;
}

/** Plugin-shaped raw row read (no `preProcess`): the bytes actually stored. */
async function rawRow(db: CoreDb, noteId: string): Promise<RawRow> {
  const row = await db
    .sql()
    .selectFrom("content")
    .select(["data", "synced", "dateModified"])
    .where("noteId", "==", noteId)
    .executeTakeFirstOrThrow();
  return row as RawRow;
}

function stripBlockIds(html: string): string {
  return html.replace(/ data-block-id="[^"]*"/g, "");
}

function coreInsertBlockIds(idLessHtml: string): string {
  return getContentFromData("tiptap", idLessHtml).insertBlockIds();
}

/** The bridge id assignment must equal core's own, byte for byte. */
function expectCoreParity(bridgeHtml: string): void {
  expect(bridgeHtml).toContain("data-block-id");
  expect(bridgeHtml).toBe(coreInsertBlockIds(stripBlockIds(bridgeHtml)));
}

// ---------------------------------------------------------------------------
// Recording write seam over the real adapter (production codec wired in).
// ---------------------------------------------------------------------------

const NOTE_ID = "0123456789abcdef0123456789abcdef";
const CONTENT_ID = "fedcba9876543210fedcba9876543210";

function makeRecordingSeam() {
  const seam = {
    title: "Fixture",
    dateEdited: 1_700_000_000_000,
    stored: { type: "tiptap", data: "<p>seed</p>" } as NotesnookStoredContent,
    added: [] as { title: string; content: NotesnookStoredContent }[],
    written: [] as NotesnookStoredContent[],
    revision(): NotesnookRevisionToken {
      return createRevisionToken({ id: NOTE_ID, dateEdited: seam.dateEdited });
    },
    database(): NotesnookWriteDatabase {
      return {
        note: async () => ({
          id: NOTE_ID,
          title: seam.title,
          contentId: CONTENT_ID,
          dateEdited: seam.dateEdited,
          pinned: false,
          favorite: false,
          conflicted: false,
          locked: false,
          tags: [],
        }),
        contentFindByNoteId: async () => ({
          id: CONTENT_ID,
          noteId: NOTE_ID,
          type: seam.stored.type,
          data: seam.stored.data,
          locked: false,
        }),
        notesAdd: async (input: { title: string; content: NotesnookStoredContent }) => {
          seam.added.push(input);
          seam.stored = input.content;
          return NOTE_ID;
        },
        notesUpdate: async () => undefined,
        notesTouch: async (_ids: readonly string[], dateEdited: number) => {
          seam.dateEdited = dateEdited;
        },
        contentAdd: async () => CONTENT_ID,
        contentUpdateByNoteId: async (partial: Record<string, unknown>) => {
          const next = {
            type: partial["type"] as NotesnookStoredContent["type"],
            data: partial["data"] as string,
          };
          seam.written.push(next);
          seam.stored = next;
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
      } as unknown as NotesnookWriteDatabase;
    },
  };
  return seam;
}

type RecordingSeam = ReturnType<typeof makeRecordingSeam>;

function adapterFor(seam: RecordingSeam) {
  return createNotesnookWriteAdapter({
    source: seam.database(),
    codec: DETERMINISTIC_MARKDOWN_CODEC,
  });
}

async function writeRowToCore(
  db: CoreDb,
  title: string,
  content: NotesnookStoredContent,
): Promise<string> {
  const id = await db.notes.add({
    title,
    content: { id: "", noteId: "", type: content.type, data: content.data },
  } as never);
  return id as unknown as string;
}

/**
 * The S0b round-trip assertion: a bridge-written row read back through core
 * `findByNoteId` is byte-identical, with `synced` and `dateModified`
 * unchanged and no collection update issued (structurally, via the spy —
 * not just by byte comparison).
 */
async function expectNoRewrite(
  core: Awaited<ReturnType<typeof bootCore>>,
  noteId: string,
  expectedData: string,
): Promise<void> {
  const before = await rawRow(core.db, noteId);
  expect(before.data).toBe(expectedData);
  core.resetUpdateCount();
  const found = await core.db.content.findByNoteId(noteId);
  expect(found?.data).toBe(expectedData);
  const after = await rawRow(core.db, noteId);
  expect(after).toEqual(before);
  expect(core.updates()).toBe(0);
}

// ---------------------------------------------------------------------------
// Parity: legacy codec emission == core insertBlockIds on the id-less form.
// ---------------------------------------------------------------------------

describe("block-id parity — legacy codec vs core insertBlockIds", () => {
  const fixtures: ReadonlyArray<readonly [string, string]> = [
    [
      "flat prose",
      "Alpha paragraph with several words in it.\n\nSecond paragraph follows here.\n\nThird one closes the set.",
    ],
    ["tiny paragraphs", Array.from({ length: 40 }, () => "x").join("\n\n")],
    ["headings", "# Top\n\n## Middle\n\n### Deep\n\nBody text."],
    ["plain lists", "- one\n- two\n- three\n\n1. first\n2. second"],
    [
      "nested checklist (deep)",
      "- [ ] parent\n\t- [ ] child A\n\t- [x] child B\n\t\t- [ ] grandchild",
    ],
    ["table", "Before.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter."],
    ["fenced code", "```js\nconst x = 1 < 2;\n```"],
    ["blockquote", "> quoted line\n> second line"],
    ["horizontal rule", "above\n\n---\n\nbelow"],
    ["single paragraph", "just one paragraph here"],
    ["empty document", ""],
    ["multi-line paragraph", "line one\nline two\nline three"],
  ];

  for (const [label, markdown] of fixtures) {
    it(`matches core byte for byte: ${label}`, () => {
      const encoded = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(markdown);
      expectCoreParity(encoded.data);
    });
  }

  it("assigns ids on img/iframe-shaped HTML exactly as core does", () => {
    // The legacy codec emits no media; preserved/native contexts can carry
    // these shapes, and the shared transform must still match core.
    const html =
      '<div data-type="document"><p>lead</p><img src="nn://img" alt="a" /><iframe src="https://example.invalid/embed"></iframe><img src="nn://bare"></div>';
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
  });

  it("preserves comments and quoted > in attribute values", () => {
    const html = '<p title="a>b">x</p><!-- kept --><p>y</p>';
    const out = withBlockIds(html);
    expect(out).toContain("<!-- kept -->");
    expect(out).toContain('<p title="a>b" data-block-id="p1">x</p>');
  });

  it("never numbers tag-shaped text inside script (review case), exactly as core", () => {
    const html = '<script>var s="<p>x</p>";</script><p>after</p>';
    expect(withBlockIds(html)).toBe(
      '<script>var s="<p>x</p>";</script><p data-block-id="p1">after</p>',
    );
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
  });

  it("never numbers tag-shaped text inside style, exactly as core", () => {
    const html = '<style>.a{content:"<p>x</p>"}</style><p>after</p>';
    expect(withBlockIds(html)).toBe(
      '<style>.a{content:"<p>x</p>"}</style><p data-block-id="p1">after</p>',
    );
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
  });

  it("treats title as raw text and script/style case-insensitively, as core does", () => {
    for (const html of [
      "<title><p>x</p></title><p>after</p>",
      '<SCRIPT>var s="<p>x</p>";</SCRIPT><p>after</p>',
      '<Script type="text/javascript">var s="<p>x</p>";</Script><p>after</p>',
    ]) {
      expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
      expect(withBlockIds(html)).toContain('<p data-block-id="p1">after</p>');
    }
  });

  it("does not advance the counter for tags inside raw text", () => {
    const html = "<p>before</p><script><p>in</p></script><p>after</p>";
    expect(withBlockIds(html)).toBe(
      '<p data-block-id="p1">before</p><script><p>in</p></script><p data-block-id="p2">after</p>',
    );
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
  });

  it("a self-closing script starts no raw run, as in core", () => {
    const html = "<script/>after<script><p>x</p></script><p>real</p>";
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
    expect(withBlockIds(html)).toContain('<p data-block-id="p1">real</p>');
  });

  it("raw-text terminators match htmlparser2 exactly on all 12 malformed probes (r2-N1)", () => {
    // Reviewer probes (raw-extra): a raw run ends only at `</name` followed
    // by `>` or htmlparser2 whitespace [ \t\n\f\r] — vendored Tokenizer.js
    // stateInSpecialTag/isWhitespace. `/` resets the match (raw continues);
    // \v and NBSP are not htmlparser2 whitespace; `<script / >` and friends
    // are self-closing opens (InSelfClosingTag ignores the whitespace), so
    // no raw run starts. Numbering (the assigned id sequence) must match
    // core on every case; byte equality holds except where core's
    // HTMLRewriter re-render drops close-tag whitespace or appends its EOF
    // `/>` flush artifact (cases 1-4, 12 — numbering identical there).
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      // [html, byteEqualToCore]
      ["<script>a</script\v><p>after</p>", false],
      ["<script>a</script\f><p>after</p>", false],
      ["<script>a</script\u00a0><p>after</p>", false],
      ["<script>a</script\r><p>after</p>", false],
      ["<script>a</script/><p>after</p><p>second</p></script><p>real</p>", true],
      ["<title>a</title/><p>after</p></title><p>real</p>", true],
      ["<script / ><p>after</p>", true],
      ["<script/ ><p>after</p>", true],
      ['<script src="x" / ><p>after</p>', true],
      ["<style / ><p>after</p>", true],
      ["<title / ><p>after</p>", true],
      ["<script>a</script\t/>x<p>after</p>", false],
    ];
    const idsOf = (html: string): string =>
      [...html.matchAll(/data-block-id="([^"]*)"/g)].map((m) => m[1]).join(",");
    for (const [html, byteEqual] of cases) {
      const mine = withBlockIds(html);
      const core = coreInsertBlockIds(html);
      expect(idsOf(mine), html).toBe(idsOf(core));
      if (byteEqual) expect(mine, html).toBe(core);
    }
    // Exact pins for the load-bearing spellings.
    expect(withBlockIds("<script>a</script\v><p>after</p>")).not.toContain("data-block-id");
    expect(withBlockIds("<script>a</script/><p>after</p><p>second</p></script><p>real</p>")).toBe(
      '<script>a</script/><p>after</p><p>second</p></script><p data-block-id="p1">real</p>',
    );
    expect(withBlockIds("<script / ><p>after</p>")).toBe(
      '<script/><p data-block-id="p1">after</p>',
    );
  });

  it("textarea is not raw text in core's parser: tags inside are numbered, as core numbers them", () => {
    // The raw-text set was checked against vendored core (htmlparser2):
    // script/style/title are raw; textarea content is parsed as markup.
    const html = "<textarea><p>x</p></textarea><p>after</p>";
    expect(withBlockIds(html)).toBe(coreInsertBlockIds(html));
    expect(withBlockIds(html)).toContain('<p data-block-id="p1">x</p>');
    expect(withBlockIds(html)).toContain('<p data-block-id="p2">after</p>');
  });
});

// ---------------------------------------------------------------------------
// Parity: native serializer fresh emission == core insertBlockIds.
// ---------------------------------------------------------------------------

describe("block-id parity — native serializer fresh emission vs core", () => {
  const binding = { noteId: "parity-note", revision: "parity-revision" };

  function freshNative(data: string): void {
    expectCoreParity(data);
  }

  it("matches core for a direct document (headings, deep quote, lists, code, table, rule, callout)", () => {
    const doc: NoteDocumentV1 = {
      version: 1,
      blocks: [
        { type: "heading", level: 2, inlines: [{ text: "Heading" }] },
        {
          type: "blockquote",
          blocks: [
            { type: "blockquote", blocks: [{ type: "paragraph", inlines: [{ text: "deep" }] }] },
          ],
        },
        {
          type: "bullet-list",
          items: [
            {
              inlines: [{ text: "outer" }],
              blocks: [{ type: "paragraph", inlines: [{ text: "inner" }] }],
            },
          ],
        },
        {
          type: "task-list",
          kind: "task-list",
          items: [
            {
              checked: true,
              inlines: [{ text: "done" }],
              children: [{ checked: false, inlines: [{ text: "child" }], children: [] }],
            },
          ],
        },
        { type: "code-block", language: "js", text: "const x = 1;" },
        { type: "table", columns: ["a", "b"], rows: [["1", "2"]] },
        { type: "horizontal-rule" },
        {
          type: "callout",
          variant: "info",
          blocks: [{ type: "paragraph", inlines: [{ text: "note" }] }],
        },
        { type: "paragraph", inlines: [{ text: "line one\nline two" }] },
      ],
    };
    freshNative(serializeNoteDocumentNative(doc, { binding }).data);
  });

  it("matches core for versioned-markdown shapes (table directive, callout, lists)", () => {
    const cases = [
      "before\n\n---\n\nafter",
      "> first quoted\n>\n> second quoted",
      ":::nookbridge callout info\ninside the callout\n:::",
      "# Title\n\n---\n\n> quoted\n\n:::nookbridge callout warning\nheads up\n\n---\n\nafter rule\n:::",
      ':::nookbridge table\n{"columns":["Owner"],"rows":[["Ada"]]}\n:::\n',
      "- [ ] one\n- [x] two\n",
    ];
    for (const body of cases) {
      const text = body.endsWith("\n") ? body : `${body}\n`;
      const document = parseNoteDocumentMarkdown(`${NOTE_DOCUMENT_MARKDOWN_HEADER}\n${text}`);
      freshNative(serializeNoteDocumentNative(document, { binding }).data);
    }
  });

  it("keeps preserved runs byte-identical while fresh runs carry continuing ids", () => {
    // A styled paragraph decodes to a preserved (opaque/aligned) run; its
    // neighbouring edit is fresh and must carry an id, the preserved bytes
    // must not move.
    const preserved = '<p><span style="color:red">Keep me</span></p>';
    const decoded = decodeNoteDocumentNative(
      { type: "tiptap", data: `<div data-type="document">${preserved}<p>before</p></div>` },
      binding,
    );
    const edited: NoteDocumentV1 = {
      version: 1,
      blocks: [decoded.document.blocks[0]!, { type: "paragraph", inlines: [{ text: "after" }] }],
    };
    const out = serializeNoteDocumentNative(edited, {
      context: decoded.context,
      binding,
    }).data;
    expect(out).toContain(preserved);
    expect(out).toContain('<p data-block-id="p1">after</p>');
  });

  it("direct-API corner (Finding 2): id-less preserved segments + only a fresh hr compose no substring", () => {
    // Pins the documented precondition boundary: decoded from hand-built
    // id-less bytes (not a findByNoteId snapshot), preserved segments carry
    // no ids and the only fresh content is a horizontal rule (not a tagged
    // element), so the composed row contains no "data-block-id" substring
    // and core would rewrite it on first read. Production contexts cannot
    // reach this shape (see the precondition test below); this pins the
    // corner so the claim's boundary is executed, not just documented.
    const idLess =
      '<div data-type="document"><p><span style="color:red">Keep</span></p><p>before</p></div>';
    const decoded = decodeNoteDocumentNative({ type: "tiptap", data: idLess }, binding);
    const edited: NoteDocumentV1 = {
      version: 1,
      blocks: [decoded.document.blocks[0]!, { type: "horizontal-rule" }],
    };
    const out = serializeNoteDocumentNative(edited, {
      context: decoded.context,
      binding,
    }).data;
    expect(out).not.toContain("data-block-id");
    expect(out).toContain('<p><span style="color:red">Keep</span></p>');
    // The fingerprint-unchanged fast path is the same corner: original
    // id-less bytes come back verbatim.
    const unchanged = serializeNoteDocumentNative(decoded.document, {
      context: decoded.context,
      binding,
    });
    expect(unchanged.data).toBe(idLess);
  });
});

// ---------------------------------------------------------------------------
// Real-core round trips, one per write path.
// ---------------------------------------------------------------------------

describe("block-id round trip — real core Database", () => {
  let core: Awaited<ReturnType<typeof bootCore>>;

  beforeAll(async () => {
    core = await bootCore();
  }, 120_000);

  afterAll(async () => {
    try {
      await (core.db as unknown as { close?: () => Promise<void> }).close?.();
    } catch {
      // best-effort teardown; in-memory databases die with the process
    }
    for (const database of core.sqlite) {
      try {
        database.close();
      } catch {
        // already closed
      }
    }
  });

  it("control: an id-less row IS rewritten by findByNoteId (harness is non-vacuous)", async () => {
    const idLess = '<div data-type="document"><p>control</p></div>';
    const noteId = await writeRowToCore(core.db, "control", { type: "tiptap", data: idLess });
    core.resetUpdateCount();
    const found = await core.db.content.findByNoteId(noteId);
    expect(found?.data).toBe(coreInsertBlockIds(idLess));
    expect(core.updates()).toBeGreaterThan(0);
  });

  it("legacy create: bridge row reads back byte-identical, no update issued", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({
      title: "Legacy create",
      content: "# Heading\n\nBody paragraph.\n\n- [ ] todo\n- plain\n",
    });
    const written = seam.added[0]?.content;
    if (written === undefined) throw new Error("captured create missing");
    const noteId = await writeRowToCore(core.db, "Legacy create", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("legacy update: fresh codec data reads back byte-identical", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({ title: "Legacy update", content: "first body\n" });
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: seam.revision(),
      patch: { content: "second body with **marks**\n\n- item\n" },
    });
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured update missing");
    const noteId = await writeRowToCore(core.db, "Legacy update", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("versioned create: native row reads back byte-identical", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({
      title: "Versioned create",
      content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\n# Native\n\n- [ ] task\n\n> quoted\n`,
    });
    const written = seam.added[0]?.content;
    if (written === undefined) throw new Error("captured versioned create missing");
    const noteId = await writeRowToCore(core.db, "Versioned create", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("versioned update: native row reads back byte-identical", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({
      title: "Versioned update",
      content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nfirst native body\n`,
    });
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: seam.revision(),
      patch: { content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\nsecond native body\n\n- [x] done\n` },
    });
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured versioned update missing");
    const noteId = await writeRowToCore(core.db, "Versioned update", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("native envelope update (operator edit shape): row reads back byte-identical", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({
      title: "Envelope",
      content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\noriginal envelope body\n`,
    });
    // The operator runtime encodes through the native serializer and hands
    // the envelope to the adapter as `storedContent` (nookd.ts source).
    const envelope = serializeNoteDocumentNative(
      parseNoteDocumentMarkdown(`${NOTE_DOCUMENT_MARKDOWN_HEADER}\noperator edited body\n`),
      { binding: { noteId: NOTE_ID, revision: "fixture-revision" } },
    );
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: seam.revision(),
      patch: { storedContent: envelope },
    });
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured envelope update missing");
    expect(written.data).toBe(envelope.data);
    const noteId = await writeRowToCore(core.db, "Envelope", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("append onto a bridge row: composed row reads back byte-identical", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({ title: "Append", content: "first paragraph\n" });
    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "second paragraph\n\n- [ ] appended task",
      expectedRevision: seam.revision(),
    });
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured append missing");
    const noteId = await writeRowToCore(core.db, "Append", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("append onto an id-less legacy row (fake seam stands in for core's pre-read): composed row reads back byte-identical in core", async () => {
    const seam = makeRecordingSeam();
    seam.stored = { type: "tiptap", data: '<div data-type="document"><p>legacy</p></div>' };
    const adapter = adapterFor(seam);
    await adapter.appendNote({
      id: NOTE_ID,
      markdownFragment: "appended",
      expectedRevision: seam.revision(),
    });
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured append missing");
    expect(written.data).toBe(
      '<div data-type="document" data-block-id="div1"><p data-block-id="p2">legacy</p><p data-block-id="p3">appended</p></div>',
    );
    const noteId = await writeRowToCore(core.db, "Append legacy", written);
    await expectNoRewrite(core, noteId, written.data);
  });

  it("production precondition (Finding 2): versioned update decoded from a findByNoteId snapshot composes a no-op row", async () => {
    // The seam's stored-content read delegates to the real core
    // findByNoteId, exactly as production wiring does
    // (notesnook-write-wiring.ts contentFindByNoteId). Core rewrites the
    // id-less stored row at that pre-read, so the context the adapter
    // decodes from already carries ids in its preserved segments.
    const seam = makeRecordingSeam();
    const idLess = '<div data-type="document"><p>one</p><p>before</p></div>';
    const realId = await writeRowToCore(core.db, "Precondition", {
      type: "tiptap",
      data: idLess,
    });
    const base = seam.database();
    const productionSeam = {
      ...base,
      contentFindByNoteId: async () => {
        const found = await core.db.content.findByNoteId(realId);
        if (found === undefined) throw new Error("precondition row missing");
        return {
          id: CONTENT_ID,
          noteId: NOTE_ID,
          type: found.type,
          data: found.data,
          locked: false,
        };
      },
    } as unknown as NotesnookWriteDatabase;
    const adapter = createNotesnookWriteAdapter({
      source: productionSeam,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    await adapter.updateNote({
      id: NOTE_ID,
      expectedRevision: seam.revision(),
      patch: { content: `${NOTE_DOCUMENT_MARKDOWN_HEADER}\none\n\nafter\n` },
    });
    // Precondition evidence: the adapter's pre-read itself rewrote the
    // stored row in core before any decode saw it.
    const rawAfterRead = await rawRow(core.db, realId);
    expect(rawAfterRead.data).toContain("data-block-id");
    const written = seam.written.at(-1);
    if (written === undefined) throw new Error("captured precondition update missing");
    // The unchanged paragraph survives as its rewritten preserved bytes;
    // the fresh paragraph continues numbering after the ids present in the
    // composed row (div1, p2 — the replaced paragraph's rewritten p3 is not
    // part of the composition and does not reserve a number).
    expect(written.data).toContain('<p data-block-id="p2">one</p>');
    expect(written.data).toContain('<p data-block-id="p3">after</p>');
    await core.db.content.updateByNoteId(
      { type: written.type, data: written.data } as never,
      realId,
    );
    await expectNoRewrite(core, realId, written.data);
  });
});

// ---------------------------------------------------------------------------
// Append numbering derivation (brief S0b rule, over the final HTML).
// ---------------------------------------------------------------------------

describe("append numbering — continue, never restart, never duplicate", () => {
  function appendedIds(data: string): string[] {
    return [...data.matchAll(/data-block-id="([^"]*)"/g)].map((m) => m[1] as string);
  }

  function append(storedType: "tiptap" | "html", storedData: string, fragment: string): string {
    return DETERMINISTIC_MARKDOWN_CODEC.appendMarkdownToStoredContent({
      storedType,
      storedData,
      markdownFragment: fragment,
    }).data;
  }

  it("id-less existing row: numbering runs 1..N in document order over the final HTML", () => {
    const out = append("tiptap", '<div data-type="document"><p>one</p><p>two</p></div>', "three");
    expect(out).toBe(
      '<div data-type="document" data-block-id="div1"><p data-block-id="p2">one</p><p data-block-id="p3">two</p><p data-block-id="p4">three</p></div>',
    );
  });

  it("app-id-only row: foreign ids preserved verbatim, new ids continue from the sequential max (0)", () => {
    const out = append(
      "tiptap",
      '<div data-type="document" data-block-id="aBc123XY"><p data-block-id="xYz9_-Qw">one</p></div>',
      "two",
    );
    expect(out).toContain('<div data-type="document" data-block-id="aBc123XY">');
    expect(out).toContain('<p data-block-id="xYz9_-Qw">one</p>');
    expect(out).toContain('<p data-block-id="p1">two</p>');
    expect(new Set(appendedIds(out)).size).toBe(appendedIds(out).length);
  });

  it("mixed row: sequential numbering continues from the maximum, never restarts at 1", () => {
    const out = append(
      "tiptap",
      '<div data-type="document" data-block-id="foreign9"><p data-block-id="p7">seven</p><p>eight</p></div>',
      "nine",
    );
    expect(out).toContain('<p data-block-id="p7">seven</p>');
    expect(out).toContain('<p data-block-id="p8">eight</p>');
    expect(out).toContain('<p data-block-id="p9">nine</p>');
    expect(new Set(appendedIds(out)).size).toBe(appendedIds(out).length);
  });

  it("nested tags count in open-tag (document) order", () => {
    const out = append(
      "tiptap",
      '<div data-type="document"><blockquote><p>quoted</p></blockquote></div>',
      "- [ ] task",
    );
    expect(out).toBe(
      '<div data-type="document" data-block-id="div1"><blockquote data-block-id="blockquote2"><p data-block-id="p3">quoted</p></blockquote><ul class="simple-checklist" data-block-id="ul4"><li class="simple-checklist--item"><p data-block-id="p5">task</p></li></ul></div>',
    );
  });

  it("html-typed stored content: numbering over the concatenated HTML", () => {
    const out = append("html", "<p>kept</p>", "added");
    expect(out).toBe('<p data-block-id="p1">kept</p><p data-block-id="p2">added</p>');
  });

  it("pre-existing duplicate foreign ids are preserved; newly assigned ids still collide with none of them", () => {
    const out = append(
      "tiptap",
      '<div data-type="document"><p data-block-id="p1">a</p><p data-block-id="p1">b</p></div>',
      "c",
    );
    // Both foreign p1 keepers survive verbatim; assignment continues after
    // the sequential maximum (1): the div takes 2, the new paragraph 3.
    expect(out).toContain('<p data-block-id="p1">a</p><p data-block-id="p1">b</p>');
    expect(out).toContain('<p data-block-id="p3">c</p>');
  });
});

// ---------------------------------------------------------------------------
// Admission measures the emitted (id-carrying) form. Bound values unchanged.
// ---------------------------------------------------------------------------

describe("admission measures the id-carrying emitted form", () => {
  it("legacy create refuses when only the block ids push the row over the admission bound", async () => {
    // 32,000 tiny paragraphs: the id-less stored form fits 262,144, the
    // id-carrying form (what is actually written and pushed) does not.
    const markdown = Array.from({ length: 32_000 }, () => "x").join("\n\n");
    const encoded = DETERMINISTIC_MARKDOWN_CODEC.encodeMarkdown(markdown);
    expect(Buffer.byteLength(stripBlockIds(encoded.data), "utf8")).toBeLessThanOrEqual(262_144);
    expect(Buffer.byteLength(encoded.data, "utf8")).toBeGreaterThan(262_144);

    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    let code: string | undefined;
    try {
      await adapter.createNote({ title: "Boundary", content: markdown });
    } catch (error) {
      code = isNotesnookWriteAdapterError(error)
        ? (error as unknown as { code: string }).code
        : "unexpected";
    }
    expect(code).toBe("too_large");
    expect(seam.added).toHaveLength(0);
  });

  it("legacy create still admits a row whose id-carrying form fits", async () => {
    const seam = makeRecordingSeam();
    const adapter = adapterFor(seam);
    await adapter.createNote({
      title: "Fits",
      content: Array.from({ length: 1_000 }, () => "x").join("\n\n"),
    });
    expect(seam.added).toHaveLength(1);
  });

  it("native serializer refuses when only the block ids push the row over the emit bound", () => {
    // 17,000 eight-char paragraphs: id-less data fits 262,144, id-carrying
    // does not. The serializer's emit bound measures the assembled
    // (id-carrying) envelope, so this refuses `document_too_large`.
    const doc: NoteDocumentV1 = {
      version: 1,
      blocks: Array.from({ length: 17_000 }, () => ({
        type: "paragraph" as const,
        inlines: [{ text: "xxxxxxxx" }],
      })),
    };
    let reason: unknown;
    try {
      serializeNoteDocumentNative(doc, { binding: { noteId: "n", revision: "r" } });
    } catch (error) {
      reason = (error as { reason?: unknown }).reason;
    }
    expect(reason).toBe("document_too_large");
  });
});

// ---------------------------------------------------------------------------
// Finding 2 source pin: every production native-emit context is decoded
// from a findByNoteId snapshot. The adapter link is additionally pinned
// behaviourally by the real-DB precondition test above; the operator chain
// (nookd source.read -> readNoteSnapshot -> readOperatorNoteContent ->
// contentFindByNoteIdFn bound from source.content.findByNoteId) is pinned
// structurally here, in the style of the existing source-boundary tests.
// ---------------------------------------------------------------------------

describe("production precondition — native contexts come from findByNoteId snapshots", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const readSource = (relative: string): string => readFileSync(join(here, "..", relative), "utf8");

  it("adapter update reads stored content before decoding it for the versioned branch", () => {
    const adapter = readSource("src/core/notesnook-write-adapter.ts");
    const updateStart = adapter.indexOf("async updateNote");
    expect(updateStart).toBeGreaterThan(-1);
    const readAt = adapter.indexOf(
      "const stored = await this.#readStoredContentForWrite(observed);",
      updateStart,
    );
    const decodeAt = adapter.indexOf("const trusted = decodeNoteDocumentNative(", updateStart);
    expect(readAt).toBeGreaterThan(-1);
    expect(decodeAt).toBeGreaterThan(readAt);
  });

  it("write wiring binds the seam read to core findByNoteId", () => {
    const wiring = readSource("src/core/notesnook-write-wiring.ts");
    expect(wiring).toContain("snapshot.content.findByNoteId(safeNoteId)");
  });

  it("operator snapshot chain reaches core findByNoteId", () => {
    const nookd = readSource("src/nookd.ts");
    expect(nookd).toContain("const readSnapshot = readOnly.readNoteSnapshot;");
    const factory = readSource("src/core/notesnook-live-factory.ts");
    const snapshotAt = factory.indexOf("const readNoteSnapshot =");
    expect(snapshotAt).toBeGreaterThan(-1);
    expect(factory.slice(snapshotAt, snapshotAt + 2_500)).toContain("readOperatorNoteContent(");
    const projection = readSource("src/core/notesnook-readonly-projection.ts");
    const operatorAt = projection.indexOf("readOperatorNoteContent: async");
    expect(operatorAt).toBeGreaterThan(-1);
    expect(projection.slice(operatorAt, operatorAt + 600)).toContain("contentFindByNoteIdFn");
    expect(projection).toContain("readOptionalContentFindByNoteId");
    expect(projection).toContain('"findByNoteId",');
  });
});
