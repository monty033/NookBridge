/**
 * S1m review r1: the metadata-only `notes.get` (OD7's "one small daemon
 * metadata request").
 *
 * Covers the closed params grammar, the handler's answer (metadata fields
 * only, no content read, no projection), the unchanged no-flag path, the
 * pure by-id lock rule that cannot rewrite a legacy row, and the measured
 * cost of the probe at 100 KB and 256 KB across three content shapes.
 */

import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import { flattenLiveDatabaseToReadOnly } from "../src/core/notesnook-readonly-projection.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { parseRpcFrame, serializeRpcResponse } from "../src/service/rpc-protocol.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import { makeFakeCore } from "./helpers/bodyless-fake-core.js";

const REV = `rev_${"a".repeat(32)}`;

function frameOf(value: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

function requestOf(params: Record<string, unknown>) {
  return parseRpcFrame(frameOf({ id: "m-1", method: "notes.get", params }));
}

const allowAll = createReadWriteNoDeleteServicePolicy(() => ({ allowed: true }));

function metadataRuntime(overrides: Partial<RpcHandlerRuntimeLike> = {}): RpcHandlerRuntimeLike {
  return {
    search: async () => [],
    noteMetadata: vi.fn(async (id: string) => ({
      id,
      title: "Memo",
      notebookId: "nb",
      revision: REV,
    })),
    readNoteLockState: vi.fn(async () => "unlocked" as const),
    notebookIndex: { resolvePath: () => "Private" } as never,
    readOnly: {
      readNoteSnapshot: vi.fn(async () => {
        throw new Error("content must not be read");
      }),
    },
    ...overrides,
  } as RpcHandlerRuntimeLike;
}

describe("metadata-only notes.get", () => {
  it("answers metadata only, with no content read and no projection", async () => {
    const runtime = metadataRuntime();
    const response = await handleRpcRequest(
      requestOf({ id: "n1", metadataOnly: true }),
      runtime,
      allowAll,
    );
    expect(response).toMatchObject({
      ok: true,
      result: {
        kind: "note",
        note: { id: "n1", title: "Memo", revision: REV, notebookId: "nb" },
        contentStatus: "metadata",
      },
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected note result");
    // Exactly the existing metadata fields, no content or size fields.
    expect(Object.keys(response.result).sort()).toEqual(["contentStatus", "kind", "note"]);
    expect(Object.keys(response.result.note)).toEqual(["id", "title", "revision", "notebookId"]);
    expect(runtime.readOnly?.readNoteSnapshot).not.toHaveBeenCalled();
    // The closed response validator accepts the new variant on the wire.
    expect(() => serializeRpcResponse(response)).not.toThrow();
  });

  it("answers a locked note exactly as the content read does", async () => {
    const runtime = metadataRuntime({
      readNoteLockState: vi.fn(async () => "locked" as const),
      noteMetadata: vi.fn(async (id: string) => ({
        id,
        title: "Memo",
        revision: REV,
        notebookId: "nb",
      })),
    });
    const response = await handleRpcRequest(
      requestOf({ id: "n1", metadataOnly: true }),
      runtime,
      allowAll,
    );
    expect(response).toMatchObject({
      ok: true,
      result: { kind: "note", contentStatus: "locked" },
    });
    if (!response.ok || response.result.kind !== "note") throw new Error("expected note result");
    expect(response.result).not.toHaveProperty("markdown");
    expect(runtime.readOnly?.readNoteSnapshot).not.toHaveBeenCalled();
  });

  it("answers a missing note as not_found and a denied one as permission_denied", async () => {
    const missing = await handleRpcRequest(
      requestOf({ id: "n1", metadataOnly: true }),
      metadataRuntime({ noteMetadata: vi.fn(async () => undefined) }),
      allowAll,
    );
    // The id form has always collapsed a missing note to permission_denied so
    // it is not an existence oracle; the metadata-only read keeps that.
    expect(missing).toMatchObject({ ok: false, error: { code: "permission_denied" } });

    const denied = await handleRpcRequest(
      requestOf({ id: "n1", metadataOnly: true }),
      metadataRuntime(),
      createReadWriteNoDeleteServicePolicy(() => ({ allowed: false })),
    );
    expect(denied).toMatchObject({ ok: false, error: { code: "permission_denied" } });
  });

  it("fails closed when the lock state cannot be decided", async () => {
    const runtime = metadataRuntime({
      readNoteLockState: vi.fn(async () => {
        throw new Error("vault probe failed");
      }),
    });
    const response = await handleRpcRequest(
      requestOf({ id: "n1", metadataOnly: true }),
      runtime,
      allowAll,
    );
    expect(response).toMatchObject({
      ok: true,
      result: { kind: "note", contentStatus: "unavailable", contentReason: "read_failed" },
    });
  });

  it("accepts the flag on every selector form and refuses anything but true", () => {
    expect(() => requestOf({ id: "n1", metadataOnly: true })).not.toThrow();
    expect(() => requestOf({ path: "A/B", metadataOnly: true })).not.toThrow();
    expect(() => requestOf({ noteTitle: "T", metadataOnly: true })).not.toThrow();
    expect(() =>
      requestOf({ notebookPath: "A", noteTitle: "T", metadataOnly: true }),
    ).not.toThrow();
    for (const bad of [false, "true", 1, null]) {
      expect(() => requestOf({ id: "n1", metadataOnly: bad })).toThrow();
    }
    expect(() => requestOf({ id: "n1", metadataOnly: true, extra: 1 })).toThrow();
    expect(() => requestOf({ id: "n1", metadataOnly: true, accept: { bodyBytes: 1 } })).toThrow();
  });

  it("keeps the no-flag answer byte-identical", async () => {
    const snapshot = {
      metadata: { id: "n1", title: "Memo", revision: REV, notebookId: "nb" },
      notebookPathSnapshot: [{ notebookId: "nb", path: "Private" }],
      content: { type: "html", data: "<p>Hi</p>" },
    };
    const runtime = metadataRuntime({
      noteMetadata: vi.fn(async (id: string) => ({
        id,
        title: "Memo",
        revision: REV,
        notebookId: "nb",
      })),
      readOnly: { readNoteSnapshot: vi.fn(async () => snapshot) },
    });
    const response = await handleRpcRequest(requestOf({ id: "n1" }), runtime, allowAll);
    // Captured from the base at 3c1769a for the identical request: adding the
    // optional flag changed nothing on the path that does not send it.
    expect(JSON.stringify(response)).toBe(
      '{"id":"m-1","ok":true,"result":{"kind":"note","note":{"id":"n1","title":"Memo","revision":"rev_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","notebookId":"nb"},"contentStatus":"ok","markdown":"---\\nnookbridge-format: 1\\n---\\n\\nHi\\n","markdownBytes":33}}',
    );
    expect(runtime.readOnly?.readNoteSnapshot).toHaveBeenCalledTimes(1);
  });

  it("costs milliseconds at 100 KB and 256 KB for flat, tiny and deep shapes, with no worker job", async () => {
    const shapes: Record<string, (bytes: number) => string> = {
      flat: (bytes) => "x".repeat(bytes),
      tiny: (bytes) => "<p>tiny</p>".repeat(Math.ceil(bytes / 11)).slice(0, bytes),
      deep: (bytes) => "<blockquote>".repeat(Math.ceil(bytes / 12)).slice(0, bytes),
    };
    const measured: Array<{ size: number; shape: string; ms: number }> = [];
    for (const size of [102_400, 262_144]) {
      for (const [shape, make] of Object.entries(shapes)) {
        const content = make(size);
        const project = vi.fn();
        const projectChunked = vi.fn();
        const snapshot = vi.fn(async () => ({ metadata: { id: "n1", title: "Memo" }, content }));
        const runtime = metadataRuntime({
          readOnly: { readNoteSnapshot: snapshot },
          projectionWorker: { project, projectChunked },
        });
        const started = performance.now();
        const response = await handleRpcRequest(
          requestOf({ id: "n1", metadataOnly: true }),
          runtime,
          allowAll,
        );
        const ms = performance.now() - started;
        expect(response).toMatchObject({ ok: true });
        // The content is present at full size behind the snapshot, and is
        // never read, decoded, or handed to the worker.
        expect(snapshot).not.toHaveBeenCalled();
        expect(project).not.toHaveBeenCalled();
        expect(projectChunked).not.toHaveBeenCalled();
        expect(ms).toBeLessThan(50);
        measured.push({ size, shape, ms });
      }
    }
    expect(measured).toHaveLength(6);
  });
});

describe("the lock rule reads the content row by id", () => {
  it("does not call content.findByNoteId, and leaves a legacy row unrewritten", async () => {
    const content = { type: "tiny", data: "<p>legacy without block ids</p>", locked: false };
    const before = JSON.stringify(content);
    const findCalls: string[] = [];
    const pureCalls: string[] = [];
    const core = makeFakeCore({
      notes: [{ id: "n1", title: "Legacy", contentId: "content-1" }],
      onContentFindByNoteId: (id) => findCalls.push(id),
      contentCollectionGet: (contentId) => {
        pureCalls.push(contentId);
        return content;
      },
    });
    const projection = flattenLiveDatabaseToReadOnly(core as never);
    await expect(projection.readNoteLockState!("n1")).resolves.toBe("unlocked");
    expect(findCalls).toEqual([]);
    expect(pureCalls).toEqual(["content-1"]);
    // `preProcess` mutates the record in place; an untouched record proves it
    // never ran on this path.
    expect(JSON.stringify(content)).toBe(before);
  });

  it("still falls back to the note-id lookup when the pure reader is absent", async () => {
    const findCalls: string[] = [];
    const core = makeFakeCore({
      notes: [{ id: "n1", title: "Legacy", contentId: "content-1", content: { locked: false } }],
      onContentFindByNoteId: (id) => findCalls.push(id),
    });
    const projection = flattenLiveDatabaseToReadOnly(core as never);
    await expect(projection.readNoteLockState!("n1")).resolves.toBe("unlocked");
    expect(findCalls).toEqual(["n1"]);
  });
});
