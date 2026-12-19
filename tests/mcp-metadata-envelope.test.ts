/**
 * The MCP client's note decoder on the daemon's actual metadata-only answer.
 *
 * The envelope is not hand-written: the real `handleRpcRequest` produces it,
 * the daemon's response serializer frames it, and the real `NookdSocketClient`
 * decodes it. Before the fix the decoder admitted only ok|locked|oversize|
 * unavailable, so this answer became `service_unavailable`; the daemon's own
 * validator (and `runNotesGetMetadataOnly`) has always allowed it.
 */

import { Buffer } from "node:buffer";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import { NookdSocketClient, type NookdSocketResult } from "../src/mcp/socket-client.js";
import { handleRpcRequest, type RpcHandlerRuntimeLike } from "../src/service/rpc-handler.js";
import {
  createRpcResponseSerializer,
  type RpcNotesGetParams,
} from "../src/service/rpc-protocol.js";
import { createReadWriteNoDeleteServicePolicy } from "../src/service/service-policy.js";

const NOTE = {
  id: "n1",
  title: "Metadata note",
  revision: `rev_${"a".repeat(32)}`,
} as const;

const serializeResponse = createRpcResponseSerializer();

function handlerRuntime(): RpcHandlerRuntimeLike {
  return {
    search: async () => [],
    noteMetadata: async (id: string) => (id === NOTE.id ? NOTE : undefined),
    readNoteLockState: async () => "unlocked" as const,
  };
}

/**
 * A one-exchange stand-in for the daemon socket. Every request frame is
 * answered by the real handler and the real serializer, so the bytes the
 * decoder sees are exactly what the daemon would write for that request id.
 */
class RealHandlerSocket extends Duplex {
  #buffer = Buffer.alloc(0);
  /** The last frame the real handler produced, before it was decoded. */
  captured: Uint8Array | undefined;

  override _read(): void {
    // Nothing to pull: the reply is pushed when the request is written.
  }

  override _write(
    chunk: Buffer,
    _encoding: string,
    callback: (error?: Error | null) => void,
  ): void {
    void (async () => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      if (this.#buffer.length < 4) return;
      const declared = this.#buffer.readUInt32BE(0);
      if (this.#buffer.length < 4 + declared) return;
      const request = JSON.parse(this.#buffer.subarray(4, 4 + declared).toString("utf8")) as {
        id: string;
        params: RpcNotesGetParams;
      };
      const response = await handleRpcRequest(
        { id: request.id, method: "notes.get", params: request.params },
        handlerRuntime(),
        createReadWriteNoDeleteServicePolicy(),
      );
      const frame = serializeResponse(response);
      this.captured = frame;
      this.push(frame);
    })().then(
      () => callback(),
      (error: Error) => callback(error),
    );
  }
}

async function decodeMetadataAnswer(): Promise<{
  readonly result: NookdSocketResult;
  readonly captured: Uint8Array;
  readonly envelope: Record<string, unknown>;
}> {
  const socket = new RealHandlerSocket();
  const client = new NookdSocketClient({
    socketPath: "/nonexistent/nookd.sock",
    connect: async () => socket as unknown as Socket,
  });
  const result = await client.getNote({ id: NOTE.id }, { negotiate: false, metadataOnly: true });
  const captured = socket.captured;
  if (captured === undefined) throw new Error("the real handler produced no frame");
  const declared = Buffer.from(captured).readUInt32BE(0);
  const envelope = JSON.parse(
    Buffer.from(captured)
      .subarray(4, 4 + declared)
      .toString("utf8"),
  ) as Record<string, unknown>;
  return { result, captured, envelope };
}

describe("metadata-only notes.get envelope", () => {
  it("is produced by the real handler with the no-content shape", async () => {
    const { envelope } = await decodeMetadataAnswer();
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toEqual({
      kind: "note",
      note: NOTE,
      contentStatus: "metadata",
    });
    expect(Object.keys(envelope.result as object).sort()).toEqual([
      "contentStatus",
      "kind",
      "note",
    ]);
  });

  it("is accepted by the real MCP decoder", async () => {
    const { result } = await decodeMetadataAnswer();
    expect(result.ok).toBe(true);
    if (!result.ok || result.envelope.result.kind !== "note") throw new Error("expected a note");
    expect(result.envelope.result.contentStatus).toBe("metadata");
    expect(result.envelope.result.markdown).toBeUndefined();
    expect(result.envelope.result.markdownBytes).toBeUndefined();
    expect(result.envelope.result.contentReason).toBeUndefined();
  });

  it("stays strict: a metadata answer carrying content fields is rejected", async () => {
    const { envelope } = await decodeMetadataAnswer();
    const result = envelope.result as Record<string, unknown>;
    const forged = serializeResponseRaw({
      ...envelope,
      result: { ...result, markdown: "", markdownBytes: 0 },
    });
    expect(await decodeRaw(forged)).toEqual({ ok: false, code: "service_unavailable" });
  });

  it("stays strict: a metadata answer carrying a content reason is rejected", async () => {
    const { envelope } = await decodeMetadataAnswer();
    const result = envelope.result as Record<string, unknown>;
    const forged = serializeResponseRaw({
      ...envelope,
      result: { ...result, contentReason: "read_failed" },
    });
    expect(await decodeRaw(forged)).toEqual({ ok: false, code: "service_unavailable" });
  });
});

/** JSON framing only: the daemon serializer would (rightly) refuse these. */
function serializeResponseRaw(envelope: Record<string, unknown>): Uint8Array {
  const payload = Buffer.from(JSON.stringify(envelope), "utf8");
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

async function decodeRaw(frame: Uint8Array): Promise<NookdSocketResult> {
  const socket = new OneFrameSocket(frame);
  const client = new NookdSocketClient({
    socketPath: "/nonexistent/nookd.sock",
    connect: async () => socket as unknown as Socket,
  });
  return client.getNote({ id: NOTE.id }, { negotiate: false, metadataOnly: true });
}

class OneFrameSocket extends Duplex {
  readonly #frame: Uint8Array;
  #sent = false;

  constructor(frame: Uint8Array) {
    super();
    this.#frame = frame;
  }

  override _read(): void {
    if (this.#sent) return;
    this.#sent = true;
    this.push(Buffer.from(this.#frame));
  }

  override _write(
    _chunk: Buffer,
    _encoding: string,
    callback: (error?: Error | null) => void,
  ): void {
    callback();
  }
}
