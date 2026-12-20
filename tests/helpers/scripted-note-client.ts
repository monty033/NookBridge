/**
 * A scripted `NookdSocketClient` for the S1m MCP-layer tests.
 *
 * It is a real instance of the class (the server factory checks `instanceof`)
 * whose `getNote` and write methods are answered from per-test queues instead
 * of a socket. Every call is recorded so a test can assert exactly which
 * daemon requests the MCP layer made, in order, including whether the read was
 * allowed to negotiate a response body.
 *
 * A note read that fits one daemon frame is round-tripped through the real
 * `NookdSocketClient` decoder before it is returned: the scripted result is
 * serialized with the daemon's own response serializer and decoded by the same
 * wire decoder the proxy runs in production. A scripted status the decoder
 * does not admit therefore fails the test instead of passing silently (the S1m
 * `metadata` regression). Content above the single-frame bound is returned as
 * scripted: in production it arrives as a response body, which this helper
 * models as the already-assembled result.
 */

import { Buffer } from "node:buffer";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

import {
  NookdSocketClient,
  type NookdSocketFailure,
  type NookdSocketResult,
} from "../../src/mcp/socket-client.js";
import { RPC_RESPONSE_BYTES } from "../../src/core/size-limits.js";
import {
  createRpcResponseSerializer,
  RPC_ERROR_MESSAGES,
  type RpcNotesGetParams,
  type RpcNotesAppendParams,
  type RpcNotesCreateParams,
  type RpcNotesDeleteParams,
  type RpcNotesUpdateParams,
  type RpcNoteMetadata,
} from "../../src/service/rpc-protocol.js";

export interface RecordedNoteRead {
  readonly params: RpcNotesGetParams;
  readonly negotiate: boolean;
  readonly metadataOnly: boolean;
}

export type ScriptedReply = NookdSocketResult | Promise<NookdSocketResult>;

export function noteMetadata(id: string, extra: Partial<RpcNoteMetadata> = {}): RpcNoteMetadata {
  return { id, title: `title ${id}`, revision: `rev_${"a".repeat(32)}`, ...extra };
}

export function noteOk(
  note: RpcNoteMetadata,
  markdown: string,
  markdownBytes = Buffer.byteLength(markdown, "utf8"),
): NookdSocketResult {
  return {
    ok: true,
    envelope: {
      id: "test",
      ok: true,
      result: { kind: "note", note, contentStatus: "ok", markdown, markdownBytes },
    } as never,
  };
}

export function noteStatus(
  note: RpcNoteMetadata,
  contentStatus: "locked" | "oversize" | "unavailable" | "metadata",
  contentReason?: "reader_unavailable" | "read_failed",
): NookdSocketResult {
  if (contentStatus === "metadata" && contentReason !== undefined) {
    throw new Error("scripted client: a metadata answer carries no content reason");
  }
  return {
    ok: true,
    envelope: {
      id: "test",
      ok: true,
      result: {
        kind: "note",
        note,
        contentStatus,
        ...(contentReason === undefined ? {} : { contentReason }),
      },
    } as never,
  };
}

/** The answer the daemon gives a `metadataOnly` notes.get. */
export function noteMetadataOnly(note: RpcNoteMetadata): NookdSocketResult {
  return noteStatus(note, "metadata");
}

const serializeResponse = createRpcResponseSerializer();

/** The daemon's wire frame for one scripted result. */
function wireFrame(reply: NookdSocketResult, requestId: string): Uint8Array {
  if (reply.ok) {
    return serializeResponse({ id: requestId, ok: true, result: reply.envelope.result });
  }
  return serializeResponse({
    id: requestId,
    ok: false,
    error: { code: reply.code, message: RPC_ERROR_MESSAGES[reply.code] },
  });
}

/**
 * A one-exchange stand-in for the daemon socket: it answers the request frame
 * with one serialized reply carrying the request's own id.
 */
class OneShotReplySocket extends Duplex {
  readonly #reply: NookdSocketResult;
  #buffer = Buffer.alloc(0);

  constructor(reply: NookdSocketResult) {
    super();
    this.#reply = reply;
  }

  override _read(): void {
    // Nothing to pull: the one reply is pushed when the request is written.
  }

  override _write(
    chunk: Buffer,
    _encoding: string,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      if (this.#buffer.length < 4) return callback();
      const declared = this.#buffer.readUInt32BE(0);
      if (this.#buffer.length < 4 + declared) return callback();
      const request = JSON.parse(this.#buffer.subarray(4, 4 + declared).toString("utf8")) as {
        id?: unknown;
      };
      if (typeof request.id !== "string") throw new Error("scripted client: request has no id");
      this.push(wireFrame(this.#reply, request.id));
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

/** Whether the reply can travel as one daemon frame (and so be decoded). */
function fitsOneFrame(reply: NookdSocketResult): boolean {
  if (!reply.ok) return true;
  const result = reply.envelope.result;
  return !(
    result.kind === "note" &&
    result.contentStatus === "ok" &&
    (result.markdownBytes ?? Number.POSITIVE_INFINITY) > RPC_RESPONSE_BYTES
  );
}

/** The scripted reply after the real wire decoder has accepted it. */
async function decodeLikeTheProxy(reply: NookdSocketResult): Promise<NookdSocketResult> {
  const decoder = new NookdSocketClient({
    socketPath: "/nonexistent/nookd.sock",
    connect: async () => new OneShotReplySocket(reply) as unknown as Socket,
  });
  const decoded = await decoder.getNote("scripted", { negotiate: false });
  if (!decoded.ok && reply.ok) {
    throw new Error(`scripted client: the real decoder rejected the reply (${decoded.code})`);
  }
  return decoded;
}

export function noteFailure(code: NookdSocketFailure): NookdSocketResult {
  return { ok: false, code };
}

export type WriteReply =
  | { readonly method: "append"; readonly params: RpcNotesAppendParams }
  | { readonly method: "update"; readonly params: RpcNotesUpdateParams }
  | { readonly method: "create"; readonly params: RpcNotesCreateParams }
  | { readonly method: "delete"; readonly params: RpcNotesDeleteParams };

export interface RecordedWrite {
  readonly method: WriteReply["method"];
  readonly params: Record<string, unknown>;
}

export class ScriptedNoteClient extends NookdSocketClient {
  readonly reads: RecordedNoteRead[] = [];
  readonly writes: RecordedWrite[] = [];
  readonly #readQueue: ScriptedReply[];
  readonly #writeQueue: ScriptedReply[];

  constructor(readReplies: ScriptedReply[] = [], writeReplies: ScriptedReply[] = []) {
    super({
      socketPath: "/nonexistent/nookd.sock",
      connect: async () => {
        throw new Error("scripted client never connects");
      },
    });
    this.#readQueue = [...readReplies];
    this.#writeQueue = [...writeReplies];
  }

  pushRead(reply: ScriptedReply): void {
    this.#readQueue.push(reply);
  }

  pushWrite(reply: ScriptedReply): void {
    this.#writeQueue.push(reply);
  }

  #nextRead(): ScriptedReply {
    const reply = this.#readQueue.shift();
    if (reply === undefined) throw new Error("scripted client: unexpected notes.get");
    return reply;
  }

  #nextWrite(method: RecordedWrite["method"], params: Record<string, unknown>): NookdSocketResult {
    this.writes.push({ method, params });
    const reply = this.#writeQueue.shift();
    if (reply === undefined) throw new Error("scripted client: unexpected write");
    if (reply instanceof Promise) throw new Error("scripted client: async write reply unsupported");
    return reply;
  }

  override async getNote(
    params: string | RpcNotesGetParams,
    options: { readonly negotiate?: boolean; readonly metadataOnly?: boolean } = {},
  ): Promise<NookdSocketResult> {
    this.reads.push({
      params: typeof params === "string" ? { id: params } : params,
      negotiate: options.negotiate !== false,
      metadataOnly: options.metadataOnly === true,
    });
    const reply = await this.#nextRead();
    return fitsOneFrame(reply) ? decodeLikeTheProxy(reply) : reply;
  }

  override async appendNote(params: RpcNotesAppendParams): Promise<NookdSocketResult> {
    return this.#nextWrite("append", params as unknown as Record<string, unknown>);
  }

  override async updateNote(params: RpcNotesUpdateParams): Promise<NookdSocketResult> {
    return this.#nextWrite("update", params as unknown as Record<string, unknown>);
  }

  override async createNote(params: RpcNotesCreateParams): Promise<NookdSocketResult> {
    return this.#nextWrite("create", params as unknown as Record<string, unknown>);
  }

  override async deleteNote(params: RpcNotesDeleteParams): Promise<NookdSocketResult> {
    return this.#nextWrite("delete", params as unknown as Record<string, unknown>);
  }
}
