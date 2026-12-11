/**
 * EA-2 — `notes.edit-census` over a synthetic database.
 *
 * Counts only: no body, title, raw id or snippet. The corpus test uses the real
 * production runtime over the synthetic core (the same harness as the EA-1/EA-2
 * reproduction tests), with the production discovery visibility filter: the
 * census counts only what `notes.browse` would list: both hidden classes, a
 * locked note and a note in a notebook whose settings deny `read`, are seeded
 * and must be in no bucket. The read-only proof
 * snapshots the persisted pending-marker set, the operation-record store, every
 * note record and every `notes.get` projection before and after the census.
 */

import { Buffer } from "node:buffer";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PersistentSyncMetadataStateStore } from "../src/core/notesnook-sync-state-store.js";
import { createOperatorWriteSource } from "../src/nookd.js";
import { createDiscoveryVisibility } from "../src/service/discovery-visibility.js";
import { createOperatorWriteRuntime } from "../src/service/notes-operator-write-runtime.js";
import { createNotesUndoStore, type OperationStoreFs } from "../src/service/notes-undo-store.js";
import { handleRpcRequest } from "../src/service/rpc-handler.js";
import {
  createOperatorHandleRegistry,
  createOperatorDiscoveryRuntime,
} from "../src/service/operator-discovery-runtime.js";
import { createOperatorDiscoveryHandler } from "../src/service/operator-discovery-handler.js";
import type { OperatorPeer } from "../src/service/operator-server.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import {
  parseRpcFrame,
  serializeRpcResponse,
  type RpcNotesEditCensusResult,
  type RpcRequest,
} from "../src/service/rpc-protocol.js";
import {
  createNotesEditCensus,
  DEFAULT_EDIT_CENSUS_SPAN_TOKENS,
  MAX_EDIT_CENSUS_NOTES_PER_RUN,
  NotesEditCensusUnavailableError,
} from "../src/service/notes-edit-census.js";
import type * as NoteDocumentMarkdownModule from "../src/core/note-document-markdown.js";
import type * as NoteDocumentNativeModule from "../src/core/note-document-native.js";
import { scanNativeSpans } from "../src/core/note-document-native.js";
import type * as NotesEditCensusModule from "../src/service/notes-edit-census.js";
import type { ServiceRuntime } from "../src/service/service-runtime.js";
import { buildNotebookIndex } from "../src/settings/notebook-index.js";
import { createSettingsEvaluator } from "../src/settings/settings-evaluator.js";
import type { SettingsFile } from "../src/settings/settings-types.js";
import {
  cleanupSyntheticDaemons,
  startDaemon,
  type SeedNote,
} from "./helpers/ea-synthetic-daemon.js";

const serializationStages = (markdownEmission = 0) => ({
  validation: 0,
  reference_check: 0,
  markdown_emission: markdownEmission,
  round_trip: 0,
  unclassified: 0,
});

const OPERATOR: OperatorPeer = {
  uid: 1,
  gid: 2,
  groups: ["nookbridge-operators"],
};

/** One notebook whose settings deny `read`; `n-denied` is its only note. */
const DENIED_NOTEBOOK = { id: "nb-denied", title: "Denied" } as const;
const NOTEBOOK_OF: Readonly<Record<string, string>> = { "n-denied": DENIED_NOTEBOOK.id };

/** Every note readable by default; the lock and the denied notebook hide two. */
const SETTINGS: SettingsFile = {
  version: 1,
  upload: "attributed",
  defaults: { read: true, edit: true, create: true, delete: false },
  overrides: [{ notebooks: [DENIED_NOTEBOOK.title], read: false }],
};

const STRICT = "<p>Synthetic strict body</p>";
/**
 * One ordinary block per paragraph. At the census's default 128-token span
 * budget this body is several spans (each `<p>text</p>` costs three tokens), so
 * the carried state — opaque ordinals, text budget, block records — actually
 * crosses a range boundary. The single-paragraph fixtures above are one span.
 */
const MULTI_BLOCK = Array.from(
  { length: 100 },
  (_, index) => `<p>Synthetic multi-block body ${index}</p>`,
).join("");
const PRESERVED = "<hr>";
const OPAQUE_HEADING = "<h4>Synthetic heading body</h4>";
const SERIALIZER_FALLBACK = '<p contenteditable="false">Synthetic fallback body</p>';
const OVERSIZE = `<p>${"x".repeat(200_000)}</p>`;
/** `new URL` throws inside the decoder: a throw no `fail()` site names. */
const UNCLASSIFIED = '<p><a href="http://[">Synthetic unclassified body</a></p>';

const SEEDS: readonly SeedNote[] = [
  { id: "n-strict", title: "Synthetic strict title", data: STRICT },
  { id: "n-multi", title: "Synthetic multi-block title", data: MULTI_BLOCK },
  { id: "n-preserved", title: "Synthetic preserved title", data: PRESERVED },
  { id: "n-heading", title: "Synthetic heading title", data: OPAQUE_HEADING },
  { id: "n-fallback", title: "Synthetic fallback title", data: SERIALIZER_FALLBACK },
  { id: "n-hostile", title: "Synthetic hostile title", data: "<script>alert(1)</script>" },
  { id: "n-unclassified", title: "Synthetic unclassified title", data: UNCLASSIFIED },
  // Visible to nothing: browse hides a locked note, so the census must too. Its
  // body would otherwise land in the hostile bucket.
  {
    id: "n-hidden",
    title: "Synthetic hidden title",
    data: "<script>alert(2)</script>",
    locked: true,
  },
  // Hidden the other way: unlocked, but in a notebook whose settings deny
  // `read`. Its body would also land in the hostile bucket.
  { id: "n-denied", title: "Synthetic denied title", data: "<script>alert(3)</script>" },
];
const HIDDEN = ["n-denied", "n-hidden"];

/** The four refusal classes, summed. */
const refused = (reasons: RpcNotesEditCensusResult["reasons"]): number =>
  Object.values(reasons).reduce((sum, value) => sum + value, 0);

afterEach(cleanupSyntheticDaemons);

function frame(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

class MemoryFs implements OperationStoreFs {
  readonly files = new Map<string, Uint8Array>();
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

/**
 * The operator handler composed as `nookd` composes it: discovery (browse,
 * search, census) over the production visibility filter, plus the operator
 * write runtime and its operation-record store.
 */
async function censusHarness(
  runtime: ServiceRuntime,
  hierarchy: () => Promise<ReadonlyArray<unknown>> = async () => [DENIED_NOTEBOOK],
) {
  const registry = createOperatorHandleRegistry();
  // The synthetic core has no notebooks; give the production filter one, with
  // `n-denied` directly and only in it.
  const visibility = createDiscoveryVisibility({
    source: {
      ...runtime.readOnly!,
      findNoteIdsByNotebook: async (notebookId: string) =>
        Object.keys(NOTEBOOK_OF).filter((id) => NOTEBOOK_OF[id] === notebookId),
      hasNoteInNotebook: async (notebookId: string, noteId: string) =>
        NOTEBOOK_OF[noteId] === notebookId,
    },
    settingsEvaluator: createSettingsEvaluator(SETTINGS, buildNotebookIndex([DENIED_NOTEBOOK])),
    listNotebooksForSettings: hierarchy,
  });
  // Every snapshot the census reads, by note id.
  const snapshotReads: string[] = [];
  const readOnly = {
    ...runtime.readOnly,
    readNoteSnapshot: (id: string) => {
      snapshotReads.push(id);
      return runtime.readOnly.readNoteSnapshot!(id);
    },
  };
  const discovery = createOperatorDiscoveryRuntime(
    { readOnly } as ServiceRuntime,
    registry,
    visibility,
  );
  const fs = new MemoryFs();
  const source = createOperatorWriteSource({
    operatorCreateNote: runtime.operatorCreateNote,
    operatorUpdateNote: runtime.operatorUpdateNote,
    readOnly: runtime.readOnly,
  });
  if (source === undefined) throw new Error("operator write source unavailable");
  const write = createOperatorWriteRuntime({
    source,
    store: await createNotesUndoStore({ fs, daemonKey: new Uint8Array(32).fill(7) }),
    resolveHandle: (handle, peer) => registry.resolve(handle, peer),
    mintHandle: (noteId, peer) => registry.mint(noteId, peer),
  });
  const handler = createOperatorDiscoveryHandler({ ...discovery, ...write });
  return { registry, handler, fs, snapshotReads };
}

/** Every note id `notes.browse` lists, resolved through the handles it minted. */
async function browsedIds(
  handler: Awaited<ReturnType<typeof censusHarness>>["handler"],
  registry: Awaited<ReturnType<typeof censusHarness>>["registry"],
): Promise<string[]> {
  const response = await handler(
    { id: "browse", method: "notes.browse", params: { limit: 100 } } as RpcRequest,
    OPERATOR,
  );
  if (!response.ok) throw new Error("browse refused");
  const page = response.result as unknown as { notes: Array<{ handle: string }> };
  return page.notes.map((note) => registry.resolve(note.handle, OPERATOR)!).sort();
}

async function callCensus(
  handler: Awaited<ReturnType<typeof censusHarness>>["handler"],
  params: object,
) {
  const response = await handler(
    { id: "census", method: "notes.edit-census", params } as RpcRequest,
    OPERATOR,
  );
  if (!response.ok) throw new Error(`census refused: ${JSON.stringify(response)}`);
  // The production serializer accepts the closed result shape.
  expect(() => serializeRpcResponse(response)).not.toThrow();
  return response.result as unknown as RpcNotesEditCensusResult;
}

describe("EA-2 — the census counts the synthetic corpus", () => {
  it("partitions the corpus exactly into the read projections", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { handler } = await censusHarness(runtime);
    const result = await callCensus(handler, {});

    expect(result.kind).toBe("edit-census");
    expect(result.scope).toBe("corpus");
    expect(result.total).toBe(7);
    expect(result.projection).toEqual({
      strict: 2,
      // EA-4 deleted the opaque-heading fallback: that note is now a strict
      // projection whose heading is a preserved block with readable text.
      strictWithPreservedBlocks: 2,
      opaqueHeadingFallback: 0,
      serializerFallback: 3,
      locked: 0,
      oversize: 0,
      unavailable: 0,
    });
    // The reasons partition exactly the refused notes: three serializer
    // fallbacks, each one class, and nothing for a note that decoded.
    expect(result.reasons).toEqual({ hostile: 1, uninterpretable: 1, limit: 0, unclassified: 1 });
    expect(refused(result.reasons)).toBe(
      result.projection.serializerFallback + result.projection.oversize,
    );
    expect(result.editRefusals).toBe(0);
    expect(result.preservedBlocks).toBe(2);
    expect(result.preservedTaskLists).toBe(0);
    expect(result.cap).toBe(MAX_EDIT_CENSUS_NOTES_PER_RUN);
    expect(result.skipped).toBe(0);
    expect(result.truncated).toBe(false);
    // The multi-block note must actually cross a span boundary at the default
    // budget; otherwise the comparison measures one span and proves nothing
    // about the state carried between ranges.
    expect(
      scanNativeSpans(MULTI_BLOCK, DEFAULT_EDIT_CENSUS_SPAN_TOKENS).spans.length,
    ).toBeGreaterThan(1);
    // The chunked comparison runs over the notes the census already visits:
    // four accept and agree (the single-paragraph notes and the multi-block
    // note), one (the preserved/attr note) is refused after the scan by both
    // sides with the same reason, and two are refused by the scan itself before
    // a span exists.
    expect(result.chunked).toEqual({
      spanTokens: DEFAULT_EDIT_CENSUS_SPAN_TOKENS,
      compared: 5,
      equal: 4,
      different: 0,
      wholeRefused: 0,
      failedAfterScan: 1,
      refusedBoth: 1,
      retried: 0,
      scanRefused: 2,
      notCompared: 0,
    });
    // Counts only: no body, title or raw id crossed into the comparison.
    const wire = JSON.stringify(result);
    expect(wire).not.toContain("Synthetic");
    expect(wire).not.toContain("n-strict");
    expect(wire).not.toContain("alert");
  });

  it("echoes a requested span budget without changing any count", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { handler } = await censusHarness(runtime);
    const baseline = await callCensus(handler, {});
    const measured = await callCensus(handler, { spanTokens: 77 });

    expect(measured.chunked.spanTokens).toBe(77);
    expect(measured.chunked).toEqual({ ...baseline.chunked, spanTokens: 77 });
  });

  it("reports unknown visibility as unavailable, never as an empty corpus", async () => {
    const { runtime } = await startDaemon(SEEDS);
    let loadable = true;
    const { handler, snapshotReads } = await censusHarness(runtime, async () => {
      if (!loadable) throw new Error("synthetic hierarchy failure");
      return [DENIED_NOTEBOOK];
    });
    const browse = await handler(
      { id: "browse", method: "notes.browse", params: { limit: 100 } } as RpcRequest,
      OPERATOR,
    );
    if (!browse.ok) throw new Error("browse refused");
    const handle = (browse.result as unknown as { notes: Array<{ handle: string }> }).notes[0]!
      .handle;

    // The hierarchy can no longer be loaded: visibility is unknown.
    loadable = false;
    snapshotReads.length = 0;
    for (const params of [{}, { id: handle }]) {
      const response = await handler(
        { id: "census", method: "notes.edit-census", params } as RpcRequest,
        OPERATOR,
      );
      expect(response, JSON.stringify(params)).toMatchObject({
        ok: false,
        error: { code: "service_unavailable" },
      });
      expect((response as { result?: unknown }).result).toBeUndefined();
    }
    // Nothing was read, and browse still fails closed to an empty page.
    expect(snapshotReads).toEqual([]);
    const closed = await handler(
      { id: "browse", method: "notes.browse", params: { limit: 100 } } as RpcRequest,
      OPERATOR,
    );
    expect(closed).toMatchObject({ ok: true, result: { notes: [] } });
  });

  it("counts only what browse lists: a locked or denied-notebook note is in no bucket", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { registry, handler, snapshotReads } = await censusHarness(runtime);

    // The production filter hides both from browse: the locked note by its
    // lock, the other by its notebook's `read: false`...
    const visible = await browsedIds(handler, registry);
    for (const id of HIDDEN) expect(visible).not.toContain(id);
    expect(visible).toHaveLength(SEEDS.length - HIDDEN.length);

    // ...and the census counts exactly the browse listing, so neither adds to
    // the total, a projection or a refusal class. Unfiltered it would read
    // total 9, locked 1 and hostile 2 (3 with the locked note unlocked).
    const result = await callCensus(handler, {});
    expect([...new Set(snapshotReads)].sort()).toEqual(visible);
    expect(result.total).toBe(visible.length);
    expect(result.skipped).toBe(0);
    expect(result.projection.locked).toBe(0);
    expect(result.reasons.hostile).toBe(1);
    expect(Object.values(result.projection).reduce((a, b) => a + b, 0)).toBe(visible.length);

    // A handle minted before the note was hidden is refused like a forged one,
    // and the census does not read its snapshot.
    for (const id of HIDDEN) {
      const stale = registry.mint(id, OPERATOR);
      const response = await handler(
        { id: "census", method: "notes.edit-census", params: { id: stale } } as RpcRequest,
        OPERATOR,
      );
      expect(response, id).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(snapshotReads).not.toContain(id);
    }
  });

  it("returns no body, title, raw id or snippet", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { handler } = await censusHarness(runtime);
    const result = await callCensus(handler, {});
    const wire = JSON.stringify(result);

    for (const forbidden of [
      "Synthetic strict body",
      "Synthetic strict title",
      "Synthetic multi-block body",
      "Synthetic multi-block title",
      "Synthetic heading body",
      "Synthetic fallback body",
      "Synthetic hostile title",
      "Synthetic unclassified body",
      "Synthetic hidden title",
      "Synthetic denied title",
      "n-strict",
      "n-multi",
      "n-preserved",
      "n-heading",
      "n-fallback",
      "n-hostile",
      "n-unclassified",
      "n-hidden",
      "n-denied",
    ]) {
      expect(wire).not.toContain(forbidden);
    }
    // Internal refusal reasons stay internal: only class counts cross the wire.
    for (const reason of ["attr_unrecognised", "forbidden_tag", "internal_failure"]) {
      expect(wire).not.toContain(reason);
    }
  });

  it("scopes to one note and echoes only the opaque handle", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { registry, handler } = await censusHarness(runtime);
    const handle = registry.mint("n-fallback", OPERATOR);
    const result = await callCensus(handler, { id: handle });
    const wire = JSON.stringify(result);

    expect(result.scope).toBe("note");
    expect(result.note).toBe(handle);
    expect(result.total).toBe(1);
    expect(result.projection.serializerFallback).toBe(1);
    expect(result.reasons).toEqual({ hostile: 0, uninterpretable: 1, limit: 0, unclassified: 0 });
    expect(wire).not.toContain("n-fallback");
    expect(wire).not.toContain("Synthetic fallback body");
  });

  it("refuses an unknown or forged handle as not_found", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const { handler } = await censusHarness(runtime);
    const response = await handler(
      { id: "census", method: "notes.edit-census", params: { id: "h_forged" } } as RpcRequest,
      OPERATOR,
    );
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("EA-2 — the census is read-only", () => {
  it("leaves the pending markers, operation records, note records and read projections unchanged", async () => {
    // The coordinator loads its persisted queue through this store at startup;
    // capturing the instance lets the test read the durable marker set itself.
    const load = vi.spyOn(PersistentSyncMetadataStateStore.prototype, "load");
    const { runtime, core } = await startDaemon(SEEDS);
    const markerStore = load.mock.contexts[0] as PersistentSyncMetadataStateStore;
    load.mockRestore();
    expect(markerStore).toBeInstanceOf(PersistentSyncMetadataStateStore);
    const { handler, fs } = await censusHarness(runtime);
    const policy = createReadWriteNoDeleteServicePolicy();

    // Give both stores something to lose: one MCP write queues a pending
    // marker, one operator create writes an operation record.
    const mcpCreate = await handleRpcRequest(
      {
        id: "seed-write",
        method: "notes.create",
        params: { title: "Synthetic queued title", content: "synthetic queued body" },
      } as RpcRequest,
      runtime,
      policy,
    );
    expect(mcpCreate.ok, JSON.stringify(mcpCreate)).toBe(true);
    const operatorCreate = await handler(
      {
        id: "seed-operation",
        method: "notes.create",
        params: { title: "Synthetic operator title", content: "synthetic operator body" },
      } as RpcRequest,
      OPERATOR,
    );
    expect(operatorCreate.ok, JSON.stringify(operatorCreate)).toBe(true);

    const markers = () => JSON.stringify(markerStore.load());
    const records = () =>
      JSON.stringify(
        [...fs.files].map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]),
      );
    const markersBefore = markers();
    const recordsBefore = records();
    expect((JSON.parse(markersBefore) as { pending: unknown[] }).pending.length).toBeGreaterThan(0);
    expect(fs.files.size).toBeGreaterThan(0);

    const noteBefore = new Map([...core.notes].map(([id, note]) => [id, { ...note }]));
    const unsyncedBefore = core.state.unsynced;
    const fullRunsBefore = core.state.fullRuns;
    const projectionsBefore = new Map<string, unknown>();
    for (const id of noteBefore.keys()) {
      const response = await handleRpcRequest(
        { id: "before", method: "notes.get", params: { id } } as RpcRequest,
        runtime,
        policy,
      );
      projectionsBefore.set(id, response);
    }

    const first = await callCensus(handler, {});
    const second = await callCensus(handler, {});

    // Observed, not inferred: the durable marker set and every operation-record
    // byte are identical, so a census that queued a marker or wrote, moved or
    // removed a record fails here.
    expect(markers()).toBe(markersBefore);
    expect(records()).toBe(recordsBefore);

    expect(core.notes.size).toBe(noteBefore.size);
    for (const [id, before] of noteBefore) {
      expect(core.notes.get(id)).toEqual(before);
      const response = await handleRpcRequest(
        { id: "after", method: "notes.get", params: { id } } as RpcRequest,
        runtime,
        policy,
      );
      const projection = projectionsBefore.get(id) as { result?: unknown };
      expect(response).toEqual({ ...(projection as object), id: "after" });
    }
    expect(core.state.unsynced).toBe(unsyncedBefore);
    // A census starts no sync: the synthetic syncer counts every full run.
    expect(core.state.fullRuns).toBe(fullRunsBefore);
    // Idempotent: running the census cannot change a projection outcome.
    expect(second).toEqual(first);
  });

  it("classifies locked, oversize and unavailable through the source seam", async () => {
    // The same snapshot shape the production projection returns. A 300 KB body
    // clears the read adapter in the fake but is oversize for the decoder. The
    // locked note is listed as visible but its snapshot refuses the body: the
    // race in which a note is locked between the listing and the read.
    const revision = `rev_${"0".repeat(32)}`;
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [
        { id: "n-locked" },
        { id: "n-oversize" },
        { id: "n-unclassified" },
        { id: "n-unavailable" },
      ],
      readNoteSnapshot: async (id) => {
        if (id === "n-locked") {
          return {
            metadata: { id, locked: true, revision },
            contentRefusal: "locked" as const,
          };
        }
        if (id === "n-oversize") {
          return {
            metadata: { id, locked: false, revision },
            content: { type: "tiptap" as const, data: OVERSIZE },
          };
        }
        if (id === "n-unclassified") {
          return {
            metadata: { id, locked: false, revision },
            content: { type: "tiptap" as const, data: UNCLASSIFIED },
          };
        }
        return undefined;
      },
    });
    const result = await census.corpus();
    expect(result.total).toBe(4);
    expect(result.projection.locked).toBe(1);
    expect(result.projection.oversize).toBe(1);
    expect(result.projection.serializerFallback).toBe(1);
    expect(result.projection.unavailable).toBe(1);
    // At the 1 MiB first-step caps the oversized block decodes strict and
    // is refused only by the markdown bound, so it carries no refusal
    // reason. The URL parser throw is named by no site: unclassified, never
    // uninterpretable. The classes add up to the serializer-fallback notes.
    expect(result.reasons).toEqual({ hostile: 0, uninterpretable: 0, limit: 0, unclassified: 1 });
    expect(refused(result.reasons)).toBe(result.projection.serializerFallback);
  });

  it("keeps the refusal reason when the read-only fallback cannot render the note either", async () => {
    // The decoder refuses the envelope shape; the fallback accepts only html or
    // tiptap, so it throws as well and the note is unavailable. The refusal
    // must still be counted.
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-shape" }],
      readNoteSnapshot: async (id) => ({
        metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
        content: { type: "json", data: "<p>x</p>" },
      }),
    });
    const result = await census.corpus();
    expect(result.projection.unavailable).toBe(1);
    expect(result.reasons).toEqual({ hostile: 0, uninterpretable: 1, limit: 0, unclassified: 0 });
    expect(() => serializeRpcResponse({ id: "r", ok: true, result } as never)).not.toThrow();
  });
});

describe("EA-2 — a scoped census decides visibility for the named note", () => {
  // Live finding: a note `search` and `notes.get` both served was reported
  // `missing` by the scoped census, because the census only looked for it in
  // the listing, and the listing is not the whole corpus.
  const HANDLE = `h_${"a".repeat(24)}`;

  it("measures a note the caller can name even when the listing omits it", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [],
      isNoteVisible: async () => true,
      readNoteSnapshot: async (id) => ({
        metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
        content: { type: "tiptap" as const, data: STRICT },
      }),
    });
    const result = await census.note("n-unlisted", HANDLE);
    expect(result?.scope).toBe("note");
    expect(result?.note).toBe(HANDLE);
    expect(result?.total).toBe(1);
    expect(result?.projection.strict).toBe(1);
  });

  it("reports unknown visibility as unavailable rather than as a missing note", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [],
      isNoteVisible: async () => undefined,
      readNoteSnapshot: async () => {
        throw new Error("a snapshot must not be read for an undecided note");
      },
    });
    await expect(census.note("n-unknown", HANDLE)).rejects.toBeInstanceOf(
      NotesEditCensusUnavailableError,
    );
  });

  it("still reports a hidden note as missing, without reading it", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-hidden" }],
      isNoteVisible: async () => false,
      readNoteSnapshot: async () => {
        throw new Error("a snapshot must not be read for a hidden note");
      },
    });
    await expect(census.note("n-hidden", HANDLE)).resolves.toBeUndefined();
  });

  it("falls back to the listing when the source has no per-note check", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-listed" }],
      readNoteSnapshot: async (id) => ({
        metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
        content: { type: "tiptap" as const, data: STRICT },
      }),
    });
    await expect(census.note("n-absent", HANDLE)).resolves.toBeUndefined();
    await expect(census.note("n-listed", HANDLE)).resolves.toMatchObject({ total: 1 });
  });
});

/**
 * The native chunked tests' former retry fixture: a callout whose own byte
 * cap was reached by its children's text at the old constants. At the 1 MiB
 * first-step caps it decodes on the first fold (`retried: 0` below); both
 * decodes still agree on the document.
 */
const tallPreserved = () => `<h4><span style="color:red">${"note ".repeat(800)}</span></h4>`;
const oversizedCallout = () =>
  `<div data-type="callout" data-variant="info">${`<p>${"word ".repeat(1400)}</p>`.repeat(9)}${tallPreserved().repeat(3)}</div>`;
const retriedFixture = () =>
  `<p>before</p>${tallPreserved()}<p>between</p>${oversizedCallout()}<p>after</p>${tallPreserved()}`;

describe("EA-2 — the chunked comparison is counted", () => {
  const CENSUS_HANDLE = `h_${"c".repeat(24)}`;
  const snapshot = (id: string, data: string, locked = false) => ({
    metadata: { id, locked, revision: `rev_${"0".repeat(32)}` },
    content: { type: "tiptap" as const, data },
  });

  it("partitions every measured note and pins each bucket", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [
        { id: "n-equal" },
        { id: "n-refused-after-scan" },
        { id: "n-scan-refused" },
        { id: "n-retried" },
        { id: "n-locked" },
      ],
      readNoteSnapshot: async (id) => {
        switch (id) {
          case "n-equal":
            return snapshot(id, STRICT);
          // The scan reads every token, then the fold refuses the CRLF that the
          // whole decode also refuses: a failure after the scan, same reason.
          case "n-refused-after-scan":
            return snapshot(id, "<p>a</p>\r\n");
          // The scan raises before any range exists, so nothing was scanned.
          case "n-scan-refused":
            return snapshot(id, "<p>a</p></p>");
          case "n-retried":
            return snapshot(id, retriedFixture());
          default:
            // Locked: policy answers before any envelope is compared.
            return snapshot(id, STRICT, true);
        }
      },
    });

    const result = await census.corpus();

    expect(result.total).toBe(5);
    expect(result.projection.locked).toBe(1);
    expect(result.chunked).toEqual({
      spanTokens: DEFAULT_EDIT_CENSUS_SPAN_TOKENS,
      compared: 3,
      equal: 2,
      different: 0,
      wholeRefused: 0,
      failedAfterScan: 1,
      refusedBoth: 1,
      retried: 0,
      scanRefused: 1,
      notCompared: 1,
    });
    // Every counted note is in exactly one of the three top buckets.
    expect(result.chunked.compared + result.chunked.scanRefused + result.chunked.notCompared).toBe(
      result.total,
    );
    expect(result.chunked.equal + result.chunked.different + result.chunked.failedAfterScan).toBe(
      result.chunked.compared,
    );
    expect(() => serializeRpcResponse({ id: "r", ok: true, result } as never)).not.toThrow();
    // Counts only: the bodies never enter the result.
    const wire = JSON.stringify(result);
    expect(wire).not.toContain("before");
    expect(wire).not.toContain("Synthetic");
  });

  it("uses the requested span budget and echoes it", async () => {
    const seen: number[] = [];
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-budget" }],
      readNoteSnapshot: async (id) => snapshot(id, STRICT),
      compareChunked: (_envelope, _binding, options) => {
        seen.push(options.spanTokens);
        return { scanned: true, equal: true, retried: false };
      },
    });

    expect((await census.corpus(77)).chunked.spanTokens).toBe(77);
    expect((await census.note("n-budget", CENSUS_HANDLE, 88))?.chunked.spanTokens).toBe(88);
    expect(seen).toEqual([77, 88]);
  });

  it("skips the inline comparison over 256 KiB and counts the note notCompared", async () => {
    // The comparison decodes whole + chunked in-process; at the 1 MiB read
    // bound that is seconds on the main thread. Above 262,144 bytes it is
    // skipped (spy stays at zero) while classification still comes from
    // the routed projection.
    let compareCalls = 0;
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-big" }],
      readNoteSnapshot: async (id) => snapshot(id, `<p>${"x".repeat(1_000_000)}</p>`),
      projectStored: async () =>
        ({
          outcome: "strict",
          markdown: "x",
          markdownBytes: 1,
          preservedBlocks: 0,
          preservedTaskLists: 0,
          carriesBody: false,
        }) as never,
      compareChunked: () => {
        compareCalls += 1;
        return { scanned: true, equal: true, retried: false };
      },
    });
    const result = await census.corpus();
    expect(result.projection.strict).toBe(1);
    expect(result.chunked.compared).toBe(0);
    expect(result.chunked.notCompared).toBe(1);
    expect(compareCalls).toBe(0);
  });

  it("measures the comparison gate in bytes, not code units", async () => {
    // 200,007 chars but ~400 KB of UTF-8: a chars-based gate (mutation X3)
    // would run the inline comparison on this row.
    let compareCalls = 0;
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-multibyte" }],
      readNoteSnapshot: async (id) => snapshot(id, `<p>${"é".repeat(200_000)}</p>`),
      projectStored: async () =>
        ({
          outcome: "strict",
          markdown: "x",
          markdownBytes: 1,
          preservedBlocks: 0,
          preservedTaskLists: 0,
          carriesBody: false,
        }) as never,
      compareChunked: () => {
        compareCalls += 1;
        return { scanned: true, equal: true, retried: false };
      },
    });
    const result = await census.corpus();
    expect(result.projection.strict).toBe(1);
    expect(result.chunked.compared).toBe(0);
    expect(result.chunked.notCompared).toBe(1);
    expect(compareCalls).toBe(0);
  });

  it("defaults the budget and refuses a budget that is not a positive whole number", async () => {
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-default" }],
      readNoteSnapshot: async (id) => snapshot(id, STRICT),
      compareChunked: () => ({ scanned: true, equal: true, retried: false }),
    });

    expect((await census.corpus()).chunked.spanTokens).toBe(DEFAULT_EDIT_CENSUS_SPAN_TOKENS);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(census.corpus(bad)).rejects.toBeInstanceOf(RangeError);
      await expect(census.note("n-default", CENSUS_HANDLE, bad)).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("counts a divergence on an accepted chunked side as different", async () => {
    // The real primitive cannot honestly produce this: C4c's contract is that
    // two accepted documents are identical. So no fixture diverges; the
    // aggregation of the one outcome the primitive forbids is pinned with a
    // stub, and the real equal/failed-after-scan/scan-refused/retried rows
    // above come from the primitive itself.
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-diverges" }],
      readNoteSnapshot: async (id) => snapshot(id, STRICT),
      compareChunked: () => ({ scanned: true, equal: false, retried: false }),
    });

    const result = await census.corpus();
    expect(result.chunked).toEqual({
      spanTokens: DEFAULT_EDIT_CENSUS_SPAN_TOKENS,
      compared: 1,
      equal: 0,
      different: 1,
      wholeRefused: 0,
      failedAfterScan: 0,
      refusedBoth: 0,
      retried: 0,
      scanRefused: 0,
      notCompared: 0,
    });
  });

  it("separates a whole-side refusal from a divergence inside different", async () => {
    // Same stub reason: the primitive cannot accept where the whole refused
    // either, so both parity faults are exercised through the aggregation only.
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-whole-refused" }],
      readNoteSnapshot: async (id) => snapshot(id, STRICT),
      compareChunked: () => ({
        scanned: true,
        equal: false,
        whole: "crlf_line_ending",
        retried: false,
      }),
    });

    const result = await census.corpus();
    expect(result.chunked.different).toBe(1);
    expect(result.chunked.wholeRefused).toBe(1);
  });

  it("does not decode a note the large-row route timed out on", async () => {
    // The route answered `undefined`: the slot could not be taken. Decoding the
    // row here to compare it would be the main-thread work the slot exists to
    // prevent, so the note is unavailable and not compared.
    let compared = 0;
    const census = createNotesEditCensus({
      listVisibleNotes: async () => [{ id: "n-deferred" }],
      readNoteSnapshot: async (id) => snapshot(id, STRICT),
      projectStored: async () => undefined,
      compareChunked: () => {
        compared += 1;
        return { scanned: true, equal: true, retried: false };
      },
    });

    const result = await census.corpus();
    expect(result.projection.unavailable).toBe(1);
    expect(result.projection.strict).toBe(0);
    expect(result.chunked).toEqual({
      spanTokens: DEFAULT_EDIT_CENSUS_SPAN_TOKENS,
      compared: 0,
      equal: 0,
      different: 0,
      wholeRefused: 0,
      failedAfterScan: 0,
      refusedBoth: 0,
      retried: 0,
      scanRefused: 0,
      notCompared: 1,
    });
    expect(compared).toBe(0);
  });
});

describe("EA-2 — the census is capped per run", () => {
  it("decodes at most the cap, in listing order, and reports the rest as skipped", async () => {
    expect(MAX_EDIT_CENSUS_NOTES_PER_RUN).toBe(500);
    const extra = 3;
    const listed = Array.from({ length: MAX_EDIT_CENSUS_NOTES_PER_RUN + extra }, (_, i) => ({
      id: `n-${i}`,
    }));
    const reads: string[] = [];
    const census = createNotesEditCensus({
      listVisibleNotes: async () => listed,
      readNoteSnapshot: async (id) => {
        reads.push(id);
        return {
          metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
          content: { type: "tiptap" as const, data: STRICT },
        };
      },
    });
    const result = await census.corpus();

    expect(result.cap).toBe(MAX_EDIT_CENSUS_NOTES_PER_RUN);
    expect(result.total).toBe(MAX_EDIT_CENSUS_NOTES_PER_RUN);
    expect(result.skipped).toBe(extra);
    // The result says so: the later notes in listing order were not measured.
    expect(result.truncated).toBe(true);
    expect(result.projection.strict).toBe(MAX_EDIT_CENSUS_NOTES_PER_RUN);
    // The skipped notes are never read, let alone decoded.
    expect(reads).toEqual(listed.slice(0, MAX_EDIT_CENSUS_NOTES_PER_RUN).map((n) => n.id));
    expect(() => serializeRpcResponse({ id: "r", ok: true, result } as never)).not.toThrow();
  });
});

describe("EA-2 — the reasons bucket counts only refusal reasons", () => {
  it("a whole-document Markdown failure after a clean decode is a serializer fallback, named as unclassified", async () => {
    const MARKDOWN = "../src/core/note-document-markdown.js";
    const strictTwoBlocks = `${STRICT}<p>Synthetic second strict block</p>`;
    const preservedTwoBlocks = `${PRESERVED}<p>Synthetic preserved tail</p>`;
    vi.resetModules();
    vi.doMock(MARKDOWN, async (importOriginal) => {
      const actual = await importOriginal<typeof NoteDocumentMarkdownModule>();
      return {
        ...actual,
        serializeNoteDocumentMarkdown: ((
          document: Parameters<typeof actual.serializeNoteDocumentMarkdown>[0],
        ) => {
          // Native decoding checks each block alone; fail only when the public
          // projection serializes the complete two-block document.
          if (document.blocks.length > 1) throw new Error("synthetic Markdown failure");
          return actual.serializeNoteDocumentMarkdown(document);
        }) as typeof actual.serializeNoteDocumentMarkdown,
      };
    });
    try {
      const { createNotesEditCensus: fresh } = (await import(
        "../src/service/notes-edit-census.js"
      )) as typeof NotesEditCensusModule;
      const census = fresh({
        listVisibleNotes: async () => [{ id: "n-strict" }, { id: "n-preserved" }],
        readNoteSnapshot: async (id) => ({
          metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
          content: {
            type: "tiptap" as const,
            data: id === "n-preserved" ? preservedTwoBlocks : strictTwoBlocks,
          },
        }),
      });
      const result = await census.corpus();
      expect(result.projection.serializerFallback).toBe(2);
      expect(result.reasons).toEqual({ hostile: 0, uninterpretable: 0, limit: 0, unclassified: 0 });
      // `n-preserved` decoded with one preserved block, then fell back. The
      // fallback is counted with its preserved totals, so the census can tell
      // this note apart from one with no preserved content at all.
      expect(result.preservedBlocks).toBe(1);
      // The throw was not the serializer's own shape, so it is unclassified.
      expect(result.serializationRefusals).toEqual({ unclassified: 2 });
      expect(result.serializationStages).toEqual({
        validation: 0,
        reference_check: 0,
        markdown_emission: 0,
        round_trip: 0,
        unclassified: 2,
      });
      expect(result.serializationFallbackWithPreserved).toBe(1);
      expect(result.preservedTaskLists).toBe(0);
    } finally {
      vi.doUnmock(MARKDOWN);
      vi.resetModules();
    }
  });

  it("an edit refusal is counted on its own, never as a decode class", async () => {
    const NATIVE = "../src/core/note-document-native.js";
    vi.resetModules();
    vi.doMock(NATIVE, async (importOriginal) => {
      const actual = await importOriginal<typeof NoteDocumentNativeModule>();
      return {
        ...actual,
        decodeNoteDocumentNative: () => {
          throw new actual.NoteDocumentNativeError("context_references_mismatch");
        },
      };
    });
    try {
      const { createNotesEditCensus: fresh } = (await import(
        "../src/service/notes-edit-census.js"
      )) as typeof NotesEditCensusModule;
      const census = fresh({
        listVisibleNotes: async () => [{ id: "n-strict" }],
        readNoteSnapshot: async (id) => ({
          metadata: { id, locked: false, revision: `rev_${"0".repeat(32)}` },
          content: { type: "tiptap" as const, data: STRICT },
        }),
      });
      const result = await census.corpus();
      expect(result.editRefusals).toBe(1);
      expect(result.reasons).toEqual({ hostile: 0, uninterpretable: 0, limit: 0, unclassified: 0 });
      expect(() => serializeRpcResponse({ id: "r", ok: true, result } as never)).not.toThrow();
    } finally {
      vi.doUnmock(NATIVE);
      vi.resetModules();
    }
  });

  it("the wire refuses a serializer-refusal count that is not a closed code", () => {
    const base = {
      kind: "edit-census",
      scope: "corpus",
      total: 1,
      reasons: { hostile: 0, uninterpretable: 0, limit: 0, unclassified: 0 },
      editRefusals: 0,
      serializationRefusals: {},
      serializationStages: serializationStages(),
      serializationFallbackWithPreserved: 0,
      cap: MAX_EDIT_CENSUS_NOTES_PER_RUN,
      skipped: 0,
      truncated: false,
      projection: {
        strict: 0,
        strictWithPreservedBlocks: 0,
        opaqueHeadingFallback: 0,
        serializerFallback: 1,
        locked: 0,
        oversize: 0,
        unavailable: 0,
      },
      preservedBlocks: 0,
      preservedTaskLists: 0,
      chunked: {
        spanTokens: 4_096,
        compared: 1,
        equal: 1,
        different: 0,
        wholeRefused: 0,
        failedAfterScan: 0,
        refusedBoth: 0,
        retried: 0,
        scanRefused: 0,
        notCompared: 0,
      },
    };
    const envelope = (result: object) => ({ id: "r", ok: true, result }) as never;
    expect(() => serializeRpcResponse(envelope(base))).not.toThrow();
    const encoded = serializeRpcResponse(
      envelope({
        ...base,
        serializationRefusals: { invalid_shape: 1 },
        serializationStages: {
          validation: 0,
          reference_check: 0,
          markdown_emission: 0,
          round_trip: 1,
          unclassified: 0,
        },
      }),
    );
    const decoded = JSON.parse(Buffer.from(encoded.subarray(4)).toString("utf8")) as {
      result: { serializationStages: Record<string, number> };
    };
    expect(decoded.result.serializationStages).toEqual({
      validation: 0,
      reference_check: 0,
      markdown_emission: 0,
      round_trip: 1,
      unclassified: 0,
    });
    // A code outside the closed vocabulary is refused, not named.
    expect(() =>
      serializeRpcResponse(envelope({ ...base, serializationRefusals: { not_a_real_code: 1 } })),
    ).toThrow();
    // A non-count value is refused.
    expect(() =>
      serializeRpcResponse(envelope({ ...base, serializationRefusals: { malformed_link: "x" } })),
    ).toThrow();
    // More refusals than serializer fallbacks is refused.
    expect(() =>
      serializeRpcResponse(envelope({ ...base, serializationRefusals: { malformed_link: 2 } })),
    ).toThrow();
    // More "with preserved" notes than refusals is refused. The preserved
    // count is raised so that only this rule can fire: the preserved-count
    // rule below has its own case.
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationRefusals: { malformed_link: 1 },
          serializationStages: serializationStages(1),
          serializationFallbackWithPreserved: 2,
          preservedBlocks: 2,
        }),
      ),
    ).toThrow();
    // Fewer preserved blocks than preserving notes is refused: every note
    // counted as preserving holds at least one preserved block.
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationRefusals: { malformed_link: 1 },
          serializationStages: serializationStages(1),
          serializationFallbackWithPreserved: 1,
          preservedBlocks: 0,
        }),
      ),
    ).toThrow();
    // A refusal that is counted, with a preserved note behind it, is accepted.
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationRefusals: { malformed_link: 1 },
          serializationStages: serializationStages(1),
          serializationFallbackWithPreserved: 1,
          preservedBlocks: 1,
        }),
      ),
    ).not.toThrow();
    // Every refusal must have exactly one content-free stage assignment.
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationRefusals: { malformed_link: 1 },
          serializationStages: serializationStages(),
        }),
      ),
    ).toThrow();
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationStages: { ...serializationStages(), extra: 0 },
        }),
      ),
    ).toThrow();
    expect(() =>
      serializeRpcResponse(
        envelope({
          ...base,
          serializationStages: {
            validation: 0,
            reference_check: 0,
            markdown_emission: 0,
            round_trip: 0,
          },
        }),
      ),
    ).toThrow();
  });

  it("the wire refuses more refusal reasons than refused projections", () => {
    const base = {
      kind: "edit-census",
      scope: "corpus",
      total: 2,
      reasons: { hostile: 1, uninterpretable: 0, limit: 0, unclassified: 0 },
      editRefusals: 0,
      serializationRefusals: {},
      serializationStages: serializationStages(),
      serializationFallbackWithPreserved: 0,
      cap: MAX_EDIT_CENSUS_NOTES_PER_RUN,
      skipped: 0,
      truncated: false,
      projection: {
        strict: 1,
        strictWithPreservedBlocks: 0,
        opaqueHeadingFallback: 0,
        serializerFallback: 1,
        locked: 0,
        oversize: 0,
        unavailable: 0,
      },
      preservedBlocks: 0,
      preservedTaskLists: 0,
      chunked: {
        spanTokens: 4_096,
        compared: 2,
        equal: 2,
        different: 0,
        wholeRefused: 0,
        failedAfterScan: 0,
        refusedBoth: 0,
        retried: 0,
        scanRefused: 0,
        notCompared: 0,
      },
    };
    const envelope = (result: object) => ({ id: "r", ok: true, result }) as never;
    expect(() => serializeRpcResponse(envelope(base))).not.toThrow();
    expect(() =>
      serializeRpcResponse(envelope({ ...base, reasons: { ...base.reasons, unclassified: 1 } })),
    ).toThrow();
    // An edit refusal is a refused note too: it cannot exceed them either.
    expect(() => serializeRpcResponse(envelope({ ...base, editRefusals: 1 }))).toThrow();
    // The cap is in the result and bounds the count.
    expect(() => serializeRpcResponse(envelope({ ...base, cap: 1 }))).toThrow();
    expect(() =>
      serializeRpcResponse(envelope({ ...base, skipped: 1, truncated: true })),
    ).toThrow();
    expect(() =>
      serializeRpcResponse(envelope({ ...base, cap: 2, skipped: 1, truncated: true })),
    ).not.toThrow();
    const { cap: _cap, ...uncapped } = base;
    expect(() => serializeRpcResponse(envelope(uncapped))).toThrow();
    // `truncated` states the skip; it can neither hide one nor invent one.
    expect(() => serializeRpcResponse(envelope({ ...base, cap: 2, skipped: 1 }))).toThrow();
    expect(() => serializeRpcResponse(envelope({ ...base, truncated: true }))).toThrow();
    const { truncated: _truncated, ...unstated } = base;
    expect(() => serializeRpcResponse(envelope(unstated))).toThrow();
  });
});

describe("EA-2 — the census is RPC-invisible", () => {
  it("is refused by the daemon handler exactly like an unknown method", async () => {
    const { runtime } = await startDaemon(SEEDS);
    const policy = createReadWriteNoDeleteServicePolicy();
    const operator = await handleRpcRequest(
      { id: "r", method: "notes.edit-census", params: {} } as RpcRequest,
      runtime,
      policy,
    );
    const unknown = await handleRpcRequest(
      { id: "r", method: "notes.definitely-not-a-method", params: {} } as unknown as RpcRequest,
      runtime,
      policy,
    );

    expect(operator).toEqual(unknown);
    expect(operator).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect((operator as { result?: unknown }).result).toBeUndefined();
  });

  it("is admitted by the operator parser and refused on the daemon socket allowlist", () => {
    // The shared parser admits the literal so the operator listener can route it.
    const parsed = parseRpcFrame(
      frame({ id: "r", method: "notes.edit-census", params: { id: "h_abcdefghijklmnop" } }),
    );
    expect(parsed.method).toBe("notes.edit-census");

    // The span budget is a closed, positive, bounded whole number.
    expect(
      parseRpcFrame(
        frame({
          id: "r",
          method: "notes.edit-census",
          params: { id: "h_abcdefghijklmnop", spanTokens: 77 },
        }),
      ).params,
    ).toEqual({ id: "h_abcdefghijklmnop", spanTokens: 77 });
    expect(
      parseRpcFrame(frame({ id: "r", method: "notes.edit-census", params: { spanTokens: 1 } }))
        .params,
    ).toEqual({ spanTokens: 1 });
    for (const spanTokens of [0, -1, 1.5, Number.NaN, 30_001]) {
      expect(() =>
        parseRpcFrame(frame({ id: "r", method: "notes.edit-census", params: { spanTokens } })),
      ).toThrow();
    }

    // The daemon handler's structural allowlist is the closed set that does NOT
    // contain it; the connection-level `isOperatorOnlyMethod` refusal follows
    // from membership in OPERATOR_METHODS (pinned by the T10 non-regression).
    expect(() =>
      parseRpcFrame(frame({ id: "r", method: "notes.edit-census", params: { extra: 1 } })),
    ).toThrow();
  });
});
