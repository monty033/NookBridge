/** Regression coverage for exact-path notes.get across RPC and MCP boundaries. */
import { describe, expect, it, vi } from "vitest";
import { TextDecoder } from "node:util";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";
import { ExactNotePathError } from "../src/service/exact-note-path-resolver.js";
import { snapshotFrom } from "./helpers/note-snapshot.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { buildNookMcpServer } from "../src/mcp/nook-mcp-server.js";
import {
  STAGE5_RPC_LIMITS,
  serializeRpcResponse,
  type RpcRequest,
  type RpcResponseEnvelope,
} from "../src/service/rpc-protocol.js";

const request = (params: Record<string, unknown>) =>
  ({ id: "get-1", method: "notes.get", params }) as unknown as RpcRequest;
const memoMetadata = async (id: string) => ({ id, title: "Memo", notebookId: "nb" });
// The snapshot slot, built from a content reader the way the live factory does.
const slot = (
  reader: (id: string) => Promise<unknown>,
  metadata: (id: string) => Promise<unknown> = memoMetadata,
  notebookPathSnapshot?: (
    metadata: unknown,
  ) => Promise<readonly { notebookId: string; path: string }[] | undefined>,
) => ({ readNoteSnapshot: snapshotFrom(metadata, reader, notebookPathSnapshot) });
const runtime = (overrides: Partial<RpcHandlerRuntimeLike> = {}): RpcHandlerRuntimeLike => ({
  search: async () => [],
  noteMetadata: memoMetadata,
  resolveNotePath: async () => ({
    id: "opaque",
    expectedRevision: "rev_0123456789abcdef0123456789abcdef",
  }),
  // Mirrors the trusted index shape resolveTrustedNotebookPath reads: the
  // resolved note's real notebook is "Private" regardless of the caller's path.
  notebookIndex: { resolvePath: () => "Private" } as never,
  readOnly: slot(vi.fn(async () => ({ type: "html" as const, data: "<p>Hello</p>" }))),
  ...overrides,
});

describe("notes.get exact path", () => {
  it("resolves a path, authorizes its notebook context, and returns bounded content", async () => {
    const reader = vi.fn(async () => ({ type: "html" as const, data: "<p>Hello</p>" }));
    const resolveNotePath = vi.fn(async () => ({
      id: "opaque",
      expectedRevision: "rev_0123456789abcdef0123456789abcdef",
    }));
    const r = runtime({
      resolveNotePath,
      readOnly: slot(reader, memoMetadata, async () => [{ notebookId: "nb", path: "Private" }]),
    });
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      r,
      createReadWriteNoDeleteServicePolicy(() => ({ allowed: true })),
    );
    expect(resolveNotePath).toHaveBeenCalledWith("Private/Memo");
    expect(reader).toHaveBeenCalledWith("opaque");
    expect(response).toMatchObject({ ok: true, result: { kind: "note", contentStatus: "ok" } });
    expect(response.ok && response.result.kind === "note" && response.result.markdown).toContain(
      "Hello",
    );
    if (!response.ok) throw new Error("expected successful note result");
    expect(response.result).not.toHaveProperty("contentReason");
  });
  it("does not read locked path-resolved notes", async () => {
    const reader = vi.fn(async () => ({ type: "html" as const, data: "<p>Hello</p>" }));
    const lockedMetadata = async (id: string) => ({
      id,
      title: "Memo",
      notebookId: "nb",
      locked: true,
    });
    const r = runtime({
      noteMetadata: lockedMetadata,
      readOnly: slot(reader, lockedMetadata),
    });
    const response = await handleRpcRequest(request({ path: "Private/Memo" }), r);
    expect(response).toMatchObject({ ok: true, result: { contentStatus: "locked" } });
    expect(response.ok && response.result.kind === "note" && "markdown" in response.result).toBe(
      false,
    );
    expect(
      response.ok && response.result.kind === "note" && "markdownBytes" in response.result,
    ).toBe(false);
    expect(reader).not.toHaveBeenCalled();
    if (!response.ok) throw new Error("expected successful locked result");
    expect(response.result).not.toHaveProperty("contentReason");
  });
  it("reports reader_unavailable when the content reader is absent", async () => {
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({ readOnly: {} }),
    );
    expect(
      response.ok && response.result.kind === "note" ? response.result : undefined,
    ).toMatchObject({ contentStatus: "unavailable", contentReason: "reader_unavailable" });
    if (!response.ok) throw new Error("expected successful unavailable result");
    expect(response.result).not.toHaveProperty("markdown");
    expect(response.result).not.toHaveProperty("markdownBytes");
  });
  it("reports reader_unavailable when the reader capability getter throws", async () => {
    const readOnly = {};
    Object.defineProperty(readOnly, "readNoteSnapshot", {
      get() {
        throw new Error("CAPABILITY_SECRET/private");
      },
    });
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({ readOnly }),
    );
    expect(response).toMatchObject({
      ok: true,
      result: { contentStatus: "unavailable", contentReason: "reader_unavailable" },
    });
    expect(JSON.stringify(response)).not.toContain("CAPABILITY_SECRET");
    if (!response.ok) throw new Error("expected successful unavailable result");
    expect(response.result).not.toHaveProperty("markdown");
    expect(response.result).not.toHaveProperty("markdownBytes");
  });
  it("reports read_failed without exposing thrown reader details", async () => {
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({
        readOnly: slot(async () => {
          throw new Error("secret");
        }),
      }),
    );
    expect(
      response.ok && response.result.kind === "note" ? response.result : undefined,
    ).toMatchObject({ contentStatus: "unavailable", contentReason: "read_failed" });
    expect(JSON.stringify(response)).not.toContain("secret");
    if (!response.ok) throw new Error("expected successful unavailable result");
    expect(response.result).not.toHaveProperty("markdown");
    expect(response.result).not.toHaveProperty("markdownBytes");
  });
  it("withholds oversize content without a reason or byte count", async () => {
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({
        readOnly: slot(async () => ({
          type: "html",
          data: `<p>${"x".repeat(STAGE5_RPC_LIMITS.maxResponseBytes + 1)}</p>`,
        })),
      }),
    );
    expect(response).toMatchObject({ ok: true, result: { contentStatus: "oversize" } });
    if (!response.ok) throw new Error("expected successful oversize result");
    for (const key of ["contentReason", "markdown", "markdownBytes"])
      expect(response.result).not.toHaveProperty(key);
  });
  it("classifies malformed reader envelopes as read_failed, not a guessed exception category", async () => {
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({
        readOnly: slot(async () => ({ type: "unknown", data: "SECRET" })),
      }),
    );
    expect(response).toMatchObject({
      ok: true,
      result: { contentStatus: "unavailable", contentReason: "read_failed" },
    });
    expect(JSON.stringify(response)).not.toContain("SECRET");
  });
  it.each([
    ["not_found", "not_found"],
    ["ambiguous", "invalid_request"],
  ] as const)("maps resolver %s", async (code, expected) => {
    const r = runtime({
      resolveNotePath: async () => {
        throw new ExactNotePathError(code as "not_found" | "ambiguous");
      },
    });
    expect(await handleRpcRequest(request({ path: "Private/Memo" }), r)).toMatchObject({
      ok: false,
      error: { code: expected },
    });
  });
  it("returns ok with empty markdown for a title-only note and survives serialization", async () => {
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({
        readOnly: slot(async () => ({ type: "html" as const, data: "" })),
      }),
    );
    expect(response).toMatchObject({
      ok: true,
      result: { kind: "note", contentStatus: "ok", markdown: "", markdownBytes: 0 },
    });
    const frame = serializeRpcResponse(response as RpcResponseEnvelope);
    const wire = JSON.parse(new TextDecoder().decode(frame.subarray(4))) as {
      result?: Record<string, unknown>;
    };
    expect(wire.result).toMatchObject({
      contentStatus: "ok",
      markdown: "",
      markdownBytes: 0,
    });
  });
  it("rejects mixed or empty path/id forms", async () => {
    for (const params of [{}, { id: "opaque", path: "Private/Memo" }, { notebookPath: "Private" }])
      expect(await handleRpcRequest(request(params), runtime())).toMatchObject({
        ok: false,
        error: { code: "invalid_request" },
      });
  });
  it("denies based on the resolved path context before content read", async () => {
    const reader = vi.fn();
    const evaluate = vi.fn((_op: string, context: { notebookPath?: string }) => ({
      allowed: context.notebookPath !== "Private",
    }));
    const response = await handleRpcRequest(
      request({ path: "Private/Memo" }),
      runtime({ readOnly: slot(reader) }),
      createReadWriteNoDeleteServicePolicy(evaluate as never),
    );
    expect(response).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    expect(reader).not.toHaveBeenCalled();
  });

  it("refuses a path denied inside the snapshot even if it is allowed again afterward", async () => {
    let listings = 0;
    const hierarchySnapshots = [
      [{ id: "nb", title: "Public" }],
      [{ id: "nb", title: "Private" }],
      [{ id: "nb", title: "Public" }],
    ] as const;
    const listNotebooksForSettings = vi.fn(async () => {
      const result = hierarchySnapshots[listings];
      listings += 1;
      return result ?? hierarchySnapshots[2];
    });
    const noteMetadata = vi.fn(async (id: string) => ({ id, title: "Memo", notebookId: "nb" }));
    const reader = vi.fn(async () => ({ type: "html" as const, data: "<p>Body</p>" }));
    const notebookPathSnapshot = async (metadata: unknown) => {
      const records = await listNotebooksForSettings();
      const notebookId = (metadata as { notebookId?: unknown }).notebookId;
      if (typeof notebookId !== "string") return undefined;
      const notebook = records.find((record) => record.id === notebookId);
      return notebook === undefined ? undefined : [{ notebookId, path: notebook.title }];
    };
    const response = await handleRpcRequest(
      request({ path: "Public/Memo" }),
      runtime({
        noteMetadata,
        readOnly: slot(reader, noteMetadata, notebookPathSnapshot),
        listNotebooksForSettings,
      }),
      createReadWriteNoDeleteServicePolicy((_operation, context) => ({
        allowed: context.notebookPath !== "Private",
      })),
    );

    // The path form answers a denied resolved note like a missing path.
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(JSON.stringify(response)).not.toContain("Body");
    // First listing authorizes Public; the snapshot itself sees Private. The
    // handler must compare that locked path without taking a third listing.
    expect(listings).toBe(2);
  });

  it("denies when a permitted path resolves to a note actually in a denied notebook", async () => {
    // The caller asks for "Public/Memo" (permitted), but the resolver returns a
    // note whose real notebook is "Private" (denied). Authorization must follow
    // the resolved note, not the caller's claim, and never read content.
    const reader = vi.fn(async () => ({ type: "html" as const, data: "<p>Secret</p>" }));
    const evaluate = vi.fn((_op: string, context: { notebookPath?: string }) => ({
      allowed: context.notebookPath !== "Private",
    }));
    const response = await handleRpcRequest(
      request({ path: "Public/Memo" }),
      runtime({ readOnly: slot(reader) }),
      createReadWriteNoDeleteServicePolicy(evaluate as never),
    );
    // The refusal is shaped like a missing path, not like a denied one: the
    // caller already named the path, so answering "denied" here would say a
    // note exists under it where a path with no note answers "not found".
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(reader).not.toHaveBeenCalled();
  });

  it("with a settings evaluator, refuses a resolved note that is in no notebook without reading it", async () => {
    // Deliberate, documented behavior until a reserved `<root>` notebook
    // context exists: an unconfirmed notebook context must never be treated
    // as permission to read, matching notes.get by id.
    const reader = vi.fn(async () => ({ type: "html" as const, data: "<p>Root</p>" }));
    const response = await handleRpcRequest(
      request({ path: "Memo" }),
      runtime({
        noteMetadata: async (id) => ({ id, title: "Memo" }),
        readOnly: slot(reader, async (id) => ({ id, title: "Memo" })),
      }),
      createReadWriteNoDeleteServicePolicy((() => ({ allowed: true })) as never),
    );
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(reader).not.toHaveBeenCalled();
  });

  it("MCP get schema and dispatch accepts the exact path alternative", async () => {
    const client = new NookdSocketClient({ socketPath: "/nonexistent/nookd.sock" });
    const getNote = vi
      .spyOn(client, "getNote")
      .mockResolvedValue({ ok: false, code: "not_found" } as Awaited<
        ReturnType<NookdSocketClient["getNote"]>
      >);
    const server = buildNookMcpServer({ client });
    const result = await server.callTool("notesnook_get_note", { path: "Private/Memo" });
    expect(result.isError).toBe(true);
    expect(getNote).toHaveBeenCalledWith({ path: "Private/Memo" }, { negotiate: false });
    expect(
      (await server.callTool("notesnook_get_note", { notebookPath: "Private", noteTitle: "Memo" }))
        .isError,
    ).toBe(true);
    expect(getNote).toHaveBeenLastCalledWith(
      { notebookPath: "Private", noteTitle: "Memo" },
      { negotiate: false },
    );
    const callsBeforeMixed = getNote.mock.calls.length;
    expect(
      (await server.callTool("notesnook_get_note", { id: "x", path: "Private/Memo" })).isError,
    ).toBe(true);
    // A mixed id+path request is refused before it ever reaches the daemon.
    expect(getNote.mock.calls.length).toBe(callsBeforeMixed);
  });
});
