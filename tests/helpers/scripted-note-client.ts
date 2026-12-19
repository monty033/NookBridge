/**
 * A scripted `NookdSocketClient` for the S1m MCP-layer tests.
 *
 * It is a real instance of the class (the server factory checks `instanceof`)
 * whose `getNote` and write methods are answered from per-test queues instead
 * of a socket. Every call is recorded so a test can assert exactly which
 * daemon requests the MCP layer made, in order, including whether the read was
 * allowed to negotiate a response body.
 */

import { Buffer } from "node:buffer";

import {
  NookdSocketClient,
  type NookdSocketFailure,
  type NookdSocketResult,
} from "../../src/mcp/socket-client.js";
import type {
  RpcNotesGetParams,
  RpcNotesAppendParams,
  RpcNotesCreateParams,
  RpcNotesDeleteParams,
  RpcNotesUpdateParams,
  RpcNoteMetadata,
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
  contentStatus: "locked" | "oversize" | "unavailable",
  contentReason?: "reader_unavailable" | "read_failed",
): NookdSocketResult {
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
    return this.#nextRead();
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
