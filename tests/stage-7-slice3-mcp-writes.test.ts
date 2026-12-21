/**
 * Stage 7 Slice 3 — bounded MCP write surface.
 *
 * This test is intentionally limited to the MCP boundary. Service/runtime
 * authorization and the framed protocol are covered by the existing Slice 3
 * tests; these cases prove only the seven-tool MCP surface and its typed
 * socket-client projection/error seam.
 */

import { Buffer } from "node:buffer";

import { describe, expect, it, vi } from "vitest";

import {
  FORBIDDEN_TOOL_NAMES,
  NOOK_MCP_ALLOWED_TOOL_NAMES,
  buildNookMcpServer,
} from "../src/mcp/nook-mcp-server.js";
import { NookdSocketClient } from "../src/mcp/socket-client.js";
import { toMcpErrorResult } from "../src/mcp/errors.js";

const REVISION = "rev_00000000000000000000000000000001";

type ToolResult = Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>;

type CreateClient = NookdSocketClient & {
  createNote: (params: { title: string; content: string; notebookId?: string }) => Promise<unknown>;
};

function makeClient(): CreateClient {
  const client = new NookdSocketClient({
    socketPath: "/tmp/nook-mcp-slice3-never-used.sock",
    connect: async () => {
      throw new Error("socket must not be touched by this test");
    },
  }) as CreateClient;
  Object.defineProperty(client, "createNote", {
    configurable: true,
    value: vi.fn(),
  });
  return client;
}

function payload(result: ToolResult): Record<string, unknown> {
  const block = result.content[0];
  expect(block?.type).toBe("text");
  if (block?.type !== "text") throw new Error("missing text result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

function schemaFor(name: string): Record<string, unknown> {
  const client = makeClient();
  const tool = buildNookMcpServer({ client }).tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.inputSchema as Record<string, unknown>;
}

describe("Stage 7 Slice 3 — bounded MCP write surface", () => {
  it("never treats hidden or symbol-bearing patches as an empty patch", async () => {
    const client = makeClient();
    const update = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });
    const hidden = Object.defineProperty({}, "secretField", { value: "PATCH_SECRET" });
    for (const patch of [hidden, { [Symbol("PATCH_SECRET")]: true }]) {
      const result = await server.callTool("notesnook_update_note", {
        id: "note-1",
        expectedRevision: REVISION,
        patch,
      });
      expect(payload(result)).toEqual({
        code: "invalid_request",
        message: "Invalid request",
        reason: "invalid_patch",
      });
      expect(JSON.stringify(result)).not.toContain("PATCH_SECRET");
    }
    expect(update).not.toHaveBeenCalled();
  });
  it("categorically refuses a patch getter that throws a hostile proxy", async () => {
    const client = makeClient();
    const update = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("RAW_PROXY");
        },
      },
    );
    const patch = Object.defineProperty({}, "title", {
      enumerable: true,
      get() {
        throw hostile;
      },
    });
    const result = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch,
    });
    expect(payload(result)).toEqual({
      code: "invalid_request",
      message: "Invalid request",
      reason: "invalid_input",
    });
    expect(JSON.stringify(result)).not.toContain("RAW_PROXY");
    expect(update).not.toHaveBeenCalled();
  });
  it("categorically fails malformed update results with throwing accessors", async () => {
    const client = makeClient();
    const update = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });
    update.mockResolvedValueOnce(
      Object.defineProperty({}, "ok", {
        get() {
          throw new Error("RAW_RESULT");
        },
      }) as never,
    );
    const result = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch: { title: "ok" },
    });
    expect(payload(result)).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });
    expect(JSON.stringify(result)).not.toContain("RAW_RESULT");
  });
  it("keeps the optional error reason allowlisted and invalid-request-only", () => {
    const legacy = { code: "invalid_request", message: "Invalid request" };
    expect(
      payload(
        toMcpErrorResult(
          "invalid_request",
          "SECRET/path" as unknown as Parameters<typeof toMcpErrorResult>[1],
        ),
      ),
    ).toEqual(legacy);
    const getter = vi.fn(() => "empty_patch");
    const reason = Object.defineProperty({}, "reason", { get: getter });
    expect(
      payload(
        toMcpErrorResult(
          "invalid_request",
          reason as unknown as Parameters<typeof toMcpErrorResult>[1],
        ),
      ),
    ).toEqual(legacy);
    expect(getter).not.toHaveBeenCalled();
    expect(payload(toMcpErrorResult("service_unavailable", "empty_patch"))).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });
  });
  it("returns bounded update refusal reasons only for update-owned validation and generic rejection", async () => {
    const client = makeClient();
    const updateNote = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });
    const call = (patch: unknown, expectedRevision: unknown = REVISION) =>
      server.callTool("notesnook_update_note", {
        id: "note-1",
        expectedRevision,
        patch,
      } as Record<string, unknown>);

    for (const [patch, reason] of [
      [{}, "empty_patch"],
      [{ deleted: true }, "invalid_patch"],
      [{ content: "bad\u0000text" }, "invalid_patch"],
      [{ listKind: "simple-checklist" }, "non_actionable_patch"],
    ] as const) {
      const result = await call(patch);
      expect(payload(result)).toEqual({
        code: "invalid_request",
        message: "Invalid request",
        reason,
      });
    }
    expect(payload(await call({ title: "ok" }, "bad"))).toEqual({
      code: "invalid_request",
      message: "Invalid request",
      reason: "invalid_input",
    });
    expect(updateNote).not.toHaveBeenCalled();

    updateNote.mockResolvedValueOnce({
      ok: true,
      envelope: {
        id: "rpc-1",
        ok: true,
        result: { kind: "update", id: "note-1", appliedFields: ["content"], contentBytes: 4 },
      },
    });
    const valid = await call({ content: "line\ntext", listKind: "simple-checklist" });
    expect(payload(valid)).toEqual({
      kind: "update",
      id: "note-1",
      appliedFields: ["content"],
      contentBytes: 4,
    });
    expect(updateNote).toHaveBeenCalledTimes(1);

    updateNote.mockRejectedValueOnce(
      Object.assign(new Error("secret-path"), {
        reason: "empty_patch",
        code: "invalid_request",
      }),
    );
    expect(payload(await call({ title: "ok" }))).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });

    updateNote.mockResolvedValueOnce({ ok: false, code: "invalid_request" });
    expect(payload(await call({ title: "ok" }))).toEqual({
      code: "invalid_request",
      message: "Invalid request",
      reason: "request_rejected",
    });
    updateNote.mockResolvedValueOnce({ ok: false, code: "service_unavailable" });
    expect(payload(await call({ title: "ok" }))).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });
    expect(payload(toMcpErrorResult("invalid_request"))).toEqual({
      code: "invalid_request",
      message: "Invalid request",
    });
  });
  it("registers the four reads plus exactly create, append, and update", () => {
    const client = makeClient();
    const server = buildNookMcpServer({ client });

    expect(NOOK_MCP_ALLOWED_TOOL_NAMES).toEqual([
      "notesnook_search_notes",
      "notesnook_status",
      "notesnook_list_notebooks",
      "notesnook_get_note",
      "notesnook_create_note",
      "notesnook_append_note",
      "notesnook_update_note",
      "notesnook_delete_note",
      "notesnook_sync",
    ]);
    expect(server.tools.map((tool) => tool.name)).toEqual(NOOK_MCP_ALLOWED_TOOL_NAMES);
    expect(server.tools).toHaveLength(9);
    expect(server.tools.map((tool) => tool.name)).toContain("notesnook_delete_note");
    expect(FORBIDDEN_TOOL_NAMES).not.toContain("notesnook_delete_note");
  });

  it("advertises closed bounded schemas for all three writes", () => {
    expect(schemaFor("notesnook_create_note")).toMatchObject({
      type: "object",
      required: ["title", "content"],
      additionalProperties: false,
    });
    expect(schemaFor("notesnook_create_note").properties).toEqual({
      title: expect.objectContaining({ type: "string", minLength: 1 }),
      content: expect.objectContaining({ type: "string", minLength: 1 }),
      notebookId: expect.objectContaining({ type: "string", minLength: 1 }),
      listKind: expect.objectContaining({
        type: "string",
        enum: expect.arrayContaining(["simple-checklist", "task-list"]),
      }),
    });

    expect(schemaFor("notesnook_append_note")).toMatchObject({
      type: "object",
      required: ["id", "markdownFragment", "expectedRevision"],
      additionalProperties: false,
    });
    expect(Object.keys(schemaFor("notesnook_append_note").properties as object).sort()).toEqual([
      "expectedRevision",
      "id",
      "listKind",
      "markdownFragment",
    ]);

    expect(schemaFor("notesnook_update_note")).toMatchObject({
      type: "object",
      required: ["id", "expectedRevision", "patch"],
      additionalProperties: false,
    });
    const updateProperties = schemaFor("notesnook_update_note").properties as Record<
      string,
      unknown
    >;
    expect(Object.keys(updateProperties).sort()).toEqual(["expectedRevision", "id", "patch"]);
    expect(updateProperties.patch).toEqual(
      expect.objectContaining({
        type: "object",
        additionalProperties: false,
        minProperties: 1,
      }),
    );
    expect(
      Object.keys((updateProperties.patch as Record<string, unknown>).properties as object).sort(),
    ).toEqual(["content", "favorite", "listKind", "notebookId", "pinned", "tags", "title"]);
  });

  it("returns the opaque revision from bounded note metadata", async () => {
    const client = makeClient();
    Object.defineProperty(client, "getNote", {
      configurable: true,
      value: vi.fn().mockResolvedValue({
        ok: true,
        envelope: {
          id: "rpc-get-1",
          ok: true,
          result: {
            kind: "note",
            note: { id: "note-1", title: "Title", revision: REVISION },
          },
        },
      }),
    });
    const server = buildNookMcpServer({ client });

    const result = await server.callTool("notesnook_get_note", { id: "note-1" });

    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({
      kind: "note",
      note: { id: "note-1", title: "Title", revision: REVISION },
    });
  });

  it("calls typed write methods and projects only safe bounded results", async () => {
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    createNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-1",
        ok: true,
        result: {
          kind: "create",
          id: "note-1",
          titleBytes: 5,
          contentBytes: 4,
          localCommitted: true,
          body: "secret",
        },
      },
    });
    const appendNote = vi.spyOn(client, "appendNote").mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-2",
        ok: true,
        result: { kind: "append", id: "note-1", fragmentBytes: 4 },
      },
    });
    const updateNote = vi.spyOn(client, "updateNote").mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-3",
        ok: true,
        result: { kind: "update", id: "note-1", appliedFields: ["title"], contentBytes: 8 },
      },
    });
    const server = buildNookMcpServer({ client });

    const create = await server.callTool("notesnook_create_note", {
      title: "Title",
      content: "Body",
      notebookId: "nb-1",
    });
    const append = await server.callTool("notesnook_append_note", {
      id: "note-1",
      markdownFragment: "frag",
      expectedRevision: REVISION,
    });
    const update = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch: { title: "New title" },
    });

    expect(create.isError).toBeFalsy();
    expect(payload(create)).toEqual({
      kind: "create",
      id: "note-1",
      titleBytes: 5,
      contentBytes: 4,
    });
    expect(append.isError).toBeFalsy();
    expect(payload(append)).toEqual({ kind: "append", id: "note-1", fragmentBytes: 4 });
    expect(update.isError).toBeFalsy();
    expect(payload(update)).toEqual({
      kind: "update",
      id: "note-1",
      appliedFields: ["title"],
      contentBytes: 8,
    });
    expect(JSON.stringify(create)).not.toContain("secret");
    expect(createNote).toHaveBeenCalledWith({
      title: "Title",
      content: "Body",
      notebookId: "nb-1",
    });
    expect(appendNote).toHaveBeenCalledWith({
      id: "note-1",
      markdownFragment: "frag",
      expectedRevision: REVISION,
    });
    expect(updateNote).toHaveBeenCalledWith({
      id: "note-1",
      expectedRevision: REVISION,
      patch: { title: "New title" },
    });
  });

  it("accepts multi-line update content at the MCP boundary and rejects other controls", async () => {
    const client = makeClient();
    const updateNote = vi.spyOn(client, "updateNote").mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-ml",
        ok: true,
        result: { kind: "update", id: "note-1", appliedFields: ["content"], contentBytes: 30 },
      },
    });
    const server = buildNookMcpServer({ client });
    const multiline = "## H\n\n- [ ] one\r\n\t- [ ] two\n";

    const ok = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch: { content: multiline },
    });
    expect(ok.isError).toBeFalsy();
    expect(updateNote).toHaveBeenCalledTimes(1);
    expect(updateNote).toHaveBeenCalledWith({
      id: "note-1",
      expectedRevision: REVISION,
      patch: { content: multiline },
    });

    for (const bad of ["\u0000", "\u0001", "\u001b", "\u007f"]) {
      const rejected = await server.callTool("notesnook_update_note", {
        id: "note-1",
        expectedRevision: REVISION,
        patch: { content: `a\n${bad}\nb` },
      });
      expect(rejected.isError).toBe(true);
    }
    const badTitle = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch: { title: "a\nb" },
    });
    expect(badTitle.isError).toBe(true);
    expect(updateNote).toHaveBeenCalledTimes(1);
  });

  it("accepts a title-only root-note delete path at the MCP boundary", async () => {
    const client = makeClient();
    const deleteNote = vi.spyOn(client, "deleteNote").mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-delete-root",
        ok: true,
        result: { kind: "delete", id: "root-note" },
      },
    });
    const server = buildNookMcpServer({ client });

    const result = await server.callTool("notesnook_delete_note", { path: "Root Note" });

    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({ path: "Root Note", deleted: true });
    expect(deleteNote).toHaveBeenCalledWith({ path: "Root Note" });
  });

  it("rejects malformed write inputs before invoking the socket client", async () => {
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    const appendNote = vi.spyOn(client, "appendNote");
    const updateNote = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });

    const cases: Array<[string, Record<string, unknown>]> = [
      ["notesnook_create_note", { title: "Title", content: "Body", extra: true }],
      ["notesnook_create_note", { title: "", content: "Body" }],
      [
        "notesnook_append_note",
        { id: "note-1", markdownFragment: "frag", expectedRevision: "bad" },
      ],
      ["notesnook_append_note", { id: "note-1", markdownFragment: "", expectedRevision: REVISION }],
      ["notesnook_update_note", { id: "note-1", expectedRevision: REVISION, patch: {} }],
      [
        "notesnook_update_note",
        { id: "note-1", expectedRevision: REVISION, patch: { deleted: true } },
      ],
      ["notesnook_update_note", { id: "note-1", expectedRevision: REVISION, patch: { title: "" } }],
      // Disallowed control character inside an append fragment must still fail closed.
      [
        "notesnook_append_note",
        { id: "note-1", markdownFragment: "frag\u0000bad", expectedRevision: REVISION },
      ],
    ];
    for (const [name, args] of cases) {
      const result = await server.callTool(name, args);
      expect(result.isError).toBe(true);
      expect(payload(result)).toEqual(
        name === "notesnook_update_note"
          ? {
              code: "invalid_request",
              message: "Invalid request",
              reason:
                args.patch !== null &&
                typeof args.patch === "object" &&
                Object.keys(args.patch).length === 0
                  ? "empty_patch"
                  : "invalid_patch",
            }
          : { code: "invalid_request", message: "Invalid request" },
      );
    }
    expect(createNote).not.toHaveBeenCalled();
    expect(appendNote).not.toHaveBeenCalled();
    expect(updateNote).not.toHaveBeenCalled();
  });

  it("permits structural whitespace in append fragments while still rejecting other control bytes", async () => {
    const client = makeClient();
    const appendNote = vi.spyOn(client, "appendNote");
    appendNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-1",
        ok: true,
        result: { kind: "append", id: "note-1", fragmentBytes: 11 },
      },
    });
    const server = buildNookMcpServer({ client });

    const allowed: string[] = ["\nBounded append.", "line1\r\nline2", "col1\tcol2"];
    for (const markdownFragment of allowed) {
      const result = await server.callTool("notesnook_append_note", {
        id: "note-1",
        markdownFragment,
        expectedRevision: REVISION,
      });
      expect(result.isError).toBeFalsy();
      expect(appendNote).toHaveBeenLastCalledWith({
        id: "note-1",
        markdownFragment,
        expectedRevision: REVISION,
      });
    }

    const blocked: string[] = ["frag\u0000null", "frag\u0007bell", "frag\u001bescape"];
    for (const markdownFragment of blocked) {
      const result = await server.callTool("notesnook_append_note", {
        id: "note-1",
        markdownFragment,
        expectedRevision: REVISION,
      });
      expect(result.isError).toBe(true);
      expect(payload(result)).toEqual({ code: "invalid_request", message: "Invalid request" });
    }
  });

  it("permits structural whitespace in notesnook_create_note content while still rejecting other control bytes", async () => {
    // Live canary: headings, newlines, tabs, four-space nested task lists, and
    // checked/unchecked task markers must all cross the MCP boundary.  NUL and
    // other ASCII controls must remain rejected at every layer.
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    createNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-create-1",
        ok: true,
        result: { kind: "create", id: "note-1", titleBytes: 8, contentBytes: 80 },
      },
    });
    const server = buildNookMcpServer({ client });

    const allowed: string[] = [
      "# Title\n\nbody",
      "line1\nline2\nline3",
      "col1\tcol2",
      "- [ ] unchecked\n- [x] checked",
      "- [ ] parent\n    - [ ] child tab\n        - [ ] grandchild 4-space",
    ];
    for (const content of allowed) {
      const result = await server.callTool("notesnook_create_note", {
        title: "Title",
        content,
      });
      expect(result.isError).toBeFalsy();
      expect(createNote).toHaveBeenLastCalledWith({ title: "Title", content });
    }

    const blocked: string[] = ["line\u0000null", "bell\u0007bad", "esc\u001bbad"];
    for (const content of blocked) {
      const result = await server.callTool("notesnook_create_note", {
        title: "Title",
        content,
      });
      expect(result.isError).toBe(true);
      expect(payload(result)).toEqual({ code: "invalid_request", message: "Invalid request" });
    }
  });

  it("maps socket failures safely and fails closed on malformed envelopes", async () => {
    const client = makeClient();
    const appendNote = vi.spyOn(client, "appendNote");
    const updateNote = vi.spyOn(client, "updateNote");
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    const server = buildNookMcpServer({ client });

    appendNote.mockResolvedValue({ ok: false, code: "stale_revision" });
    const stale = await server.callTool("notesnook_append_note", {
      id: "note-1",
      markdownFragment: "frag",
      expectedRevision: REVISION,
    });
    expect(stale.isError).toBe(true);
    // PR-64 P1-6 — closed vocabulary: `stale_revision` is no longer
    // collapsed into `service_unavailable` at the MCP boundary.
    expect(payload(stale)).toEqual({ code: "stale_revision", message: "Stale revision" });

    updateNote.mockResolvedValue({
      ok: true,
      envelope: { id: "rpc-4", ok: true, result: { kind: "update", id: "note-1" } },
    } as never);
    const malformed = await server.callTool("notesnook_update_note", {
      id: "note-1",
      expectedRevision: REVISION,
      patch: { pinned: true },
    });
    expect(malformed.isError).toBe(true);
    expect(payload(malformed)).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });

    createNote.mockResolvedValue({
      ok: true,
      envelope: { id: "rpc-5", ok: true, result: { kind: "create" } },
    });
    const malformedCreate = await server.callTool("notesnook_create_note", {
      title: "Title",
      content: "Body",
    });
    expect(malformedCreate.isError).toBe(true);
    expect(payload(malformedCreate)).toEqual({
      code: "service_unavailable",
      message: "Service unavailable",
    });
  });

  it("accepts and propagates the closed listKind selector across write tools", async () => {
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    const appendNote = vi.spyOn(client, "appendNote");
    const updateNote = vi.spyOn(client, "updateNote");
    createNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-listKind-create",
        ok: true,
        result: { kind: "create", id: "note-1", titleBytes: 5, contentBytes: 4 },
      },
    });
    appendNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-listKind-append",
        ok: true,
        result: { kind: "append", id: "note-1", fragmentBytes: 4 },
      },
    });
    updateNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-listKind-update",
        ok: true,
        result: { kind: "update", id: "note-1", appliedFields: ["content"] },
      },
    });
    const server = buildNookMcpServer({ client });

    for (const listKind of ["simple-checklist", "task-list"] as const) {
      const created = await server.callTool("notesnook_create_note", {
        title: "Title",
        content: "- [x] done",
        listKind,
      });
      expect(created.isError).toBeFalsy();
      expect(createNote).toHaveBeenLastCalledWith({
        title: "Title",
        content: "- [x] done",
        listKind,
      });

      const appended = await server.callTool("notesnook_append_note", {
        id: "note-1",
        markdownFragment: "- [x] done",
        expectedRevision: REVISION,
        listKind,
      });
      expect(appended.isError).toBeFalsy();
      expect(appendNote).toHaveBeenLastCalledWith({
        id: "note-1",
        markdownFragment: "- [x] done",
        expectedRevision: REVISION,
        listKind,
      });

      const updated = await server.callTool("notesnook_update_note", {
        id: "note-1",
        expectedRevision: REVISION,
        patch: { content: "- [x] done", listKind },
      });
      expect(updated.isError).toBeFalsy();
      expect(updateNote).toHaveBeenLastCalledWith({
        id: "note-1",
        expectedRevision: REVISION,
        patch: { content: "- [x] done", listKind },
      });
    }
  });

  it("rejects an out-of-set listKind at the MCP boundary before invoking the daemon", async () => {
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    const appendNote = vi.spyOn(client, "appendNote");
    const updateNote = vi.spyOn(client, "updateNote");
    const server = buildNookMcpServer({ client });

    for (const [name, args] of [
      ["notesnook_create_note", { title: "T", content: "- [x] done", listKind: "ordered" }],
      [
        "notesnook_append_note",
        {
          id: "note-1",
          markdownFragment: "- [x] done",
          expectedRevision: REVISION,
          listKind: "ordered",
        },
      ],
      [
        "notesnook_update_note",
        {
          id: "note-1",
          expectedRevision: REVISION,
          patch: { content: "- [x] done", listKind: "ordered" },
        },
      ],
    ] as const) {
      const result = await server.callTool(name, args as Record<string, unknown>);
      expect(result.isError).toBe(true);
      expect(payload(result)).toEqual(
        name === "notesnook_update_note"
          ? { code: "invalid_request", message: "Invalid request", reason: "invalid_patch" }
          : { code: "invalid_request", message: "Invalid request" },
      );
    }
    expect(createNote).not.toHaveBeenCalled();
    expect(appendNote).not.toHaveBeenCalled();
    expect(updateNote).not.toHaveBeenCalled();
  });

  it("passes the closed error vocabulary through unchanged (P1-6)", async () => {
    // Every Stage 5 RPC code reaches the MCP boundary as the matching
    // MCP code so the agent receives the same closed semantics the
    // daemon emits.  No silent collapse into `service_unavailable`.
    const client = makeClient();
    const appendNote = vi.spyOn(client, "appendNote");
    const server = buildNookMcpServer({ client });

    const cases = [
      { socket: "stale_revision", mcp: "stale_revision" },
      { socket: "conflict", mcp: "conflict" },
      { socket: "vault_locked", mcp: "vault_locked" },
      { socket: "sync_failed", mcp: "sync_failed" },
      { socket: "permission_denied", mcp: "permission_denied" },
      { socket: "invalid_request", mcp: "invalid_request" },
      { socket: "not_found", mcp: "not_found" },
      { socket: "service_unavailable", mcp: "service_unavailable" },
    ] as const;

    for (const { socket, mcp } of cases) {
      appendNote.mockResolvedValue({ ok: false, code: socket });
      const result = await server.callTool("notesnook_append_note", {
        id: "note-1",
        markdownFragment: "frag",
        expectedRevision: REVISION,
      });
      expect(result.isError).toBe(true);
      expect(payload(result).code).toBe(mcp);
    }
  });

  it("accepts content far above the retired 27,000-byte MCP cap", async () => {
    // Owner ruling (unbounded writes). This is the named test that fails if a
    // 27,000-byte cap is re-added to the MCP schema, the zod shape, or the
    // appendable-Markdown gate: the content below is ~1.6 MB and must reach
    // the socket client whole.
    const client = makeClient();
    const createNote = client.createNote as ReturnType<typeof vi.fn>;
    const content = "A paragraph that is perfectly ordinary Markdown.\n\n".repeat(40_000);
    expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(1_000_000);
    createNote.mockResolvedValue({
      ok: true,
      envelope: {
        id: "rpc-large",
        ok: true,
        result: {
          kind: "create",
          id: "note-1",
          titleBytes: 5,
          contentBytes: Buffer.byteLength(content, "utf8"),
        },
      },
    });
    const server = buildNookMcpServer({ client });

    const result = await server.callTool("notesnook_create_note", {
      title: "Large",
      content,
    });

    expect(createNote).toHaveBeenCalledTimes(1);
    expect((createNote.mock.calls[0]?.[0] as { content: string }).content).toBe(content);
    expect(result.isError).not.toBe(true);
  });
});
