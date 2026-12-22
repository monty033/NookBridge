/**
 * S1m gate: the `nook-mcp` tool surface of paged reads.
 *
 * Exercises the registered factory end (not the service alone): the published
 * schema and poll wording, the byte-identical under-threshold answer, write
 * invalidation for every mutating tool, and the OD9 stdio buffer wiring.
 */

import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  NOOK_MCP_GET_NOTE_TOOL_NAME,
  NOOK_MCP_TOOL_DEFINITIONS,
  buildNookMcpServer,
} from "../src/mcp/nook-mcp-server.js";
import { MCP_STDIO_MAX_BUFFER_BYTES } from "../src/core/size-limits.js";
import type { NookdSocketResult } from "../src/mcp/socket-client.js";
import {
  ScriptedNoteClient,
  noteMetadata,
  noteOk,
  noteStatus,
} from "./helpers/scripted-note-client.js";

const ROOT = join(import.meta.dirname, "..");
const ID = "n1";
const REVISION = `rev_${"a".repeat(32)}`;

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

function textOf(
  result: Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>,
): string {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected one text block");
  return first.text;
}

function jsonOf(
  result: Awaited<ReturnType<ReturnType<typeof buildNookMcpServer>["callTool"]>>,
): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

const appendOk = {
  ok: true,
  envelope: {
    id: "test",
    ok: true,
    result: { kind: "append", id: ID, fragmentBytes: 4 },
  },
} as never;
const updateOk = {
  ok: true,
  envelope: {
    id: "test",
    ok: true,
    result: { kind: "update", id: ID, appliedFields: ["title"] },
  },
} as never;
const createOk = {
  ok: true,
  envelope: {
    id: "test",
    ok: true,
    result: { kind: "create", id: ID, titleBytes: 3, contentBytes: 5 },
  },
} as never;
const deleteOk = {
  ok: true,
  envelope: {
    id: "test",
    ok: true,
    result: { kind: "delete", id: ID },
  },
} as never;

describe("get_note surface", () => {
  it("publishes paging fields and the poll wording", () => {
    const definition = NOOK_MCP_TOOL_DEFINITIONS.find(
      (tool) => tool.name === NOOK_MCP_GET_NOTE_TOOL_NAME,
    )!;
    const properties = Object.keys(
      (definition.inputSchema as { properties: Record<string, unknown> }).properties,
    );
    expect(properties).toEqual(
      expect.arrayContaining(["id", "page", "section", "handle", "integrityToken"]),
    );
    expect(definition.description).toContain("call this tool again with the same `handle`");
    expect(definition.description).toContain("do not treat preparing as a result");
  });

  it("never advertises task support", () => {
    for (const tool of NOOK_MCP_TOOL_DEFINITIONS) {
      expect(Object.hasOwn(tool, "execution")).toBe(false);
    }
  });

  it("returns the historical whole-note answer byte-identically below the threshold", async () => {
    const note = noteMetadata(ID);
    const markdown = "# small\n\nbody\n";
    const client = new ScriptedNoteClient([noteOk(note, markdown)]);
    const handle = buildNookMcpServer({ client });
    const result = await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID });
    expect(textOf(result)).toBe(
      JSON.stringify({
        kind: "note",
        note,
        contentStatus: "ok",
        markdown,
        markdownBytes: Buffer.byteLength(markdown),
      }),
    );
  });

  it("rejects paging fields it does not know and handle mixed with a selector", async () => {
    const client = new ScriptedNoteClient();
    const handle = buildNookMcpServer({ client });
    expect(
      jsonOf(await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID, nope: 1 })),
    ).toMatchObject({ code: "invalid_request" });
    expect(
      jsonOf(
        await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, {
          id: ID,
          handle: "a".repeat(32),
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    expect(
      jsonOf(await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID, page: -1 })),
    ).toMatchObject({ code: "invalid_request" });
    expect(client.reads).toHaveLength(0);
  });
});

describe("write invalidation", () => {
  async function cachedThenWrite(
    tool: string,
    args: Record<string, unknown>,
    write: never,
  ): Promise<Record<string, unknown>> {
    const note = noteMetadata(ID);
    const client = new ScriptedNoteClient([
      noteOk(note, bigMarkdown()), // cache fill
      noteStatus(note, "oversize"), // the page call after the write
    ]);
    client.pushWrite(write);
    // The refetch the purge triggers stays pending; this test only checks that
    // the page call entered the fetch flow instead of the cache.
    client.pushRead(new Promise<NookdSocketResult>(() => {}));
    const handle = buildNookMcpServer({ client });
    await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID });
    const written = await handle.callTool(tool, args);
    expect(written.isError).not.toBe(true);
    // A cache hit would answer a page; a purge sends the call to the fetch
    // flow (the probe sees an oversize row).
    return jsonOf(await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID, page: 1 }));
  }

  it("purges after notesnook_append_note", async () => {
    const payload = await cachedThenWrite(
      "notesnook_append_note",
      { id: ID, markdownFragment: "more", expectedRevision: REVISION },
      appendOk,
    );
    expect(payload).toMatchObject({ status: "preparing" });
  });

  it("purges after notesnook_update_note", async () => {
    const payload = await cachedThenWrite(
      "notesnook_update_note",
      { id: ID, expectedRevision: REVISION, patch: { title: "new" } },
      updateOk,
    );
    expect(payload).toMatchObject({ status: "preparing" });
  });

  it("purges after notesnook_delete_note", async () => {
    const payload = await cachedThenWrite(
      "notesnook_delete_note",
      { path: "Notebook/Title" },
      deleteOk,
    );
    expect(payload).toMatchObject({ status: "preparing" });
  });

  it("purges after notesnook_create_note reports a cached id", async () => {
    const payload = await cachedThenWrite(
      "notesnook_create_note",
      { title: "new", content: "body" },
      createOk,
    );
    expect(payload).toMatchObject({ status: "preparing" });
  });

  it("serves the cached page when no write happened", async () => {
    const note = noteMetadata(ID);
    const markdown = bigMarkdown();
    const client = new ScriptedNoteClient([noteOk(note, markdown), noteOk(note, markdown)]);
    const handle = buildNookMcpServer({ client });
    await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID });
    const payload = jsonOf(await handle.callTool(NOOK_MCP_GET_NOTE_TOOL_NAME, { id: ID, page: 1 }));
    expect((payload.page as { index: number }).index).toBe(1);
  });
});

describe("stdio transport buffer (OD9)", () => {
  it("constructs the stdio transport with the registry's write transport bound", () => {
    const source = readFileSync(join(ROOT, "src/mcp/cli.ts"), "utf8");
    expect(source).toContain("maxBufferSize: MCP_STDIO_MAX_BUFFER_BYTES");
    // Owner ruling: 256 MiB, so one whole write call fits in one stdio message.
    expect(MCP_STDIO_MAX_BUFFER_BYTES).toBe(268_435_456);
    expect(MCP_STDIO_MAX_BUFFER_BYTES).toBeGreaterThan(10 * 1024 * 1024);
  });
});
