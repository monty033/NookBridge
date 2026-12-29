/**
 * T07 — daemon-owned create/edit/undo transaction runtime.
 *
 * This module is the ONLY orchestration point for operator mutations.
 * It owns:
 *
 *   - trusted preimage capture (a daemon read, never a client-supplied
 *     body);
 *   - the revision guard (`expectedRevision`) evaluated BEFORE any
 *     mutation;
 *   - opaque-reference sentinel validation (via
 *     `parseNoteDocumentMarkdown(..., { preimage })`, so a changed,
 *     moved, deleted, duplicated, or forged sentinel fails before any
 *     write);
 *   - the operation state machine (`prepared → committing → committed →
 *     undone`, plus `aborted` and `unresolved`) over the encrypted
 *     daemon operation store;
 *   - honest revision reporting: every result carries the revision the
 *     daemon actually observed after the write.  Nothing is predicted
 *     and nothing is retried blindly.
 *
 * Failures are categorical.  A failure carries a `code` drawn from the
 * closed RPC error vocabulary so the transport can serialise it; no
 * note body, title, id, path, revision, or upstream cause is ever
 * interpolated into a message.
 */

import { Buffer } from "node:buffer";

import {
  decodeNoteDocumentNative,
  serializeNoteDocumentNative,
} from "../core/note-document-native.js";
import {
  parseNoteDocumentMarkdown,
  serializeNoteDocumentMarkdown,
} from "../core/note-document-markdown.js";
import { isVaultLockedRefusal } from "../core/notesnook-readonly-projection.js";
import { isNotesnookWriteContractError } from "../core/notesnook-write-contract.js";
import type { RpcErrorCode } from "./rpc-protocol.js";
import type { OperatorPeer } from "./operator-server.js";
import type { OperationRecord, OperationState } from "./notes-undo-store.js";
import type { NotesnookListKind } from "../core/notesnook-write-list-intent.js";
import { WRITE_TRANSPORT_BYTES } from "../core/size-limits.js";
import type { NotesnookSyncWarning } from "../core/sync-row-bytes.js";

/** Bounded native stored content envelope. */
export interface OperatorStoredContent {
  readonly type: "html" | "tiptap";
  readonly data: string;
}

/** The daemon-owned read/write seam this runtime depends on. */
export interface OperatorWriteSource {
  /** Bounded create seam; the result is local and returns the actual note id. */
  readonly create?: (command: {
    readonly title: string;
    readonly content: string;
    readonly notebookId?: string;
    readonly listKind?: NotesnookListKind;
  }) => Promise<
    Readonly<{
      id: string;
      titleBytes: number;
      contentBytes: number;
      syncWarning?: NotesnookSyncWarning;
    }>
  >;
  /** Trusted read of the stored native content and its current revision. */
  readonly read: (
    noteId: string,
  ) => Promise<Readonly<{ revision: string; content: OperatorStoredContent }> | undefined>;
  /** Guarded bounded content update; returns the ACTUAL post-commit revision. */
  readonly update: (command: {
    readonly noteId: string;
    readonly expectedRevision: string;
    readonly content: OperatorStoredContent;
  }) => Promise<
    | Readonly<{
        kind: "updated";
        revision: string;
        syncWarning?: NotesnookSyncWarning;
      }>
    | Readonly<{ kind: "conflict" | "locked" | "missing" | "error" }>
    | Readonly<{ kind: "refused"; code: OperatorPreMutationRefusal }>
  >;
}

/**
 * Pre-mutation refusals that keep their own code across the operator boundary.
 * Both are raised before any mutating call, each with a documented remedy
 * (`sync_required`: sync, then retry; `unsupported_content`: the content itself
 * was refused), so neither is an outage and neither leaves an uncertain write.
 */
export type OperatorPreMutationRefusal = "sync_required" | "unsupported_content";

/**
 * Identify a pre-mutation refusal by class identity, never by a `code` field on
 * an arbitrary thrown object.
 */
export function operatorPreMutationRefusal(error: unknown): OperatorPreMutationRefusal | undefined {
  if (!isNotesnookWriteContractError(error)) return undefined;
  return error.code === "sync_required" || error.code === "unsupported_content"
    ? error.code
    : undefined;
}

/** The bounded subset of the encrypted operation store this runtime uses. */
export interface OperatorOperationStore {
  readonly insert: (input: {
    readonly kind: "create" | "edit" | "undo" | "resolve";
    readonly payload: string;
    readonly ttlMs: number;
  }) => Promise<OperationRecord>;
  readonly get: (handle: string, owner?: string) => Promise<OperationRecord>;
  readonly list: (owner?: string) => Promise<ReadonlyArray<OperationRecord>>;
  readonly transition: (
    handle: string,
    expected: OperationState,
    next: OperationState,
    payload?: string,
    owner?: string,
  ) => Promise<OperationRecord>;
}

export type OperatorWriteAuditEvent =
  | "edit.noop"
  | "edit.committed"
  | "edit.conflict"
  | "edit.unresolved"
  | "undo.undone"
  | "undo.conflict";

export interface OperatorWriteRuntimeOptions {
  readonly source: OperatorWriteSource;
  readonly store: OperatorOperationStore;
  /** Daemon-side opaque handle resolution; raw note ids never cross the socket. */
  readonly resolveHandle: (handle: string, peer: OperatorPeer) => string | undefined;
  /** Mint an opaque note handle for a newly-created note. */
  readonly mintHandle?: (noteId: string, peer: OperatorPeer) => string;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly audit?: (event: OperatorWriteAuditEvent) => void;
}

export interface OperatorEditPreimage {
  readonly kind: "preimage";
  readonly id: string;
  readonly revision: string;
  readonly markdown: string;
  readonly contentBytes: number;
}

export interface OperatorEditApplied {
  readonly kind: "edit";
  readonly id: string;
  readonly appliedFields: ReadonlyArray<"content">;
  readonly revision: string;
  readonly contentBytes: number;
  readonly syncWarning?: NotesnookSyncWarning;
}

export interface OperatorCreateApplied {
  readonly kind: "create";
  readonly id: string;
  readonly operationHandle: string;
  readonly titleBytes: number;
  readonly contentBytes: number;
  readonly syncWarning?: NotesnookSyncWarning;
}

export interface OperatorUndoApplied {
  readonly kind: "undo";
  /**
   * Note handle echoed back when the caller supplied one.  A bare
   * `notes undo` addresses the operation alone, and the daemon must
   * never answer with the raw note id, so this is omitted then.
   */
  readonly id?: string;
  readonly appliedFields: ReadonlyArray<"content">;
  readonly revision: string;
  readonly contentBytes: number;
}

export interface OperatorOperationStatus {
  readonly kind: "operation-status";
  readonly operationHandle: string;
  readonly state: OperationState;
}

export interface OperatorOperationList {
  readonly kind: "operation-list";
  readonly handles: ReadonlyArray<string>;
  readonly unresolvedHandles: ReadonlyArray<string>;
}

export interface OperatorWriteRuntime {
  readonly create?: (
    params: Readonly<{
      title: string;
      content: string;
      notebookId?: string;
      listKind?: NotesnookListKind;
    }>,
    peer: OperatorPeer,
  ) => Promise<OperatorCreateApplied>;
  readonly editPreimage: (
    params: Readonly<{ id: string }>,
    peer: OperatorPeer,
  ) => Promise<OperatorEditPreimage>;
  readonly applyEdit: (
    params: Readonly<{ id: string; expectedRevision: string; markdown: string }>,
    peer: OperatorPeer,
  ) => Promise<OperatorEditApplied>;
  readonly applyUndo: (
    params: Readonly<{ id?: string; operationHandle: string; expectedRevision?: string }>,
    peer: OperatorPeer,
  ) => Promise<OperatorUndoApplied>;
  readonly operationStatus: (
    params: Readonly<{ operationHandle: string }>,
    peer: OperatorPeer,
  ) => Promise<OperatorOperationStatus>;
  readonly operationList: (peer: OperatorPeer) => Promise<OperatorOperationList>;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const OPERATION_HANDLE = /^op_[a-f0-9]{64}$/;
const REVISION_TOKEN = /^rev_[0-9a-f]{32}$/;

/**
 * Categorical operator write failure; `code` is from the closed RPC vocabulary.
 *
 * Exported so consumers can identify a failure we raised rather than trusting a
 * `code` field on an arbitrary thrown object.
 */
export class OperatorWriteError extends Error {
  public readonly code: RpcErrorCode;
  public readonly operationHandle?: string;

  constructor(code: RpcErrorCode, operationHandle?: string) {
    super(code);
    this.code = code;
    if (operationHandle !== undefined) this.operationHandle = operationHandle;
  }
}

/**
 * Owner key for a well-formed peer. Anything else is refused, so a peerless
 * caller can never share an owner with, or see the operations of, another.
 */
export function ownerKey(peer: OperatorPeer): string {
  if (
    typeof peer !== "object" ||
    peer === null ||
    !Number.isSafeInteger(peer.uid) ||
    peer.uid < 0 ||
    !Number.isSafeInteger(peer.gid) ||
    peer.gid < 0 ||
    !Array.isArray(peer.groups) ||
    !peer.groups.every((group) => typeof group === "string")
  ) {
    return fail("permission_denied");
  }
  return `${peer.uid}:${peer.gid}:${[...peer.groups].sort().join(",")}`;
}

function fail(code: RpcErrorCode, operationHandle?: string): never {
  throw new OperatorWriteError(code, operationHandle);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function createOperatorWriteRuntime(
  options: OperatorWriteRuntimeOptions,
): OperatorWriteRuntime {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const createSource = options.source.create;
  const mintHandle = options.mintHandle;

  const audit = (event: OperatorWriteAuditEvent): void => {
    try {
      options.audit?.(event);
    } catch {
      // Audit is non-observable and never changes the outcome.
    }
  };

  async function load(noteId: string): Promise<
    Readonly<{
      revision: string;
      document: ReturnType<typeof decodeNoteDocumentNative>["document"];
      context: ReturnType<typeof decodeNoteDocumentNative>["context"];
      content: OperatorStoredContent;
    }>
  > {
    let observed: Awaited<ReturnType<OperatorWriteSource["read"]>>;
    try {
      observed = await options.source.read(noteId);
    } catch (error) {
      // A locked note is a categorical refusal, not a service failure.  Catching
      // every read failure as `service_unavailable` made a working lock
      // indistinguishable from a broken daemon on edit-preimage, apply-edit, and
      // apply-undo.  Every other failure stays generic.
      return fail(isVaultLockedRefusal(error) ? "vault_locked" : "service_unavailable");
    }
    if (observed === undefined) return fail("not_found");
    if (typeof observed.revision !== "string" || !REVISION_TOKEN.test(observed.revision)) {
      return fail("service_unavailable");
    }
    // Owner ruling (unbounded writes): the stored row is no longer refused
    // for its size. The operator transport is still single-frame (framing),
    // so the practical bound on an operator edit is the 64 KiB frame that
    // carries the new Markdown and returns the preimage - not this row gate.
    // The decode gets the write transport bound, like every other write.
    try {
      const decoded = decodeNoteDocumentNative(
        observed.content,
        {
          noteId,
          revision: observed.revision,
        },
        undefined,
        WRITE_TRANSPORT_BYTES,
      );
      return {
        revision: observed.revision,
        document: decoded.document,
        context: decoded.context,
        content: observed.content,
      };
    } catch {
      return fail("service_unavailable");
    }
  }

  function resolve(id: unknown, peer: OperatorPeer): string {
    if (typeof id !== "string" || id.length === 0 || id.length > 256)
      return fail("invalid_request");
    const noteId = options.resolveHandle(id, peer);
    if (typeof noteId !== "string" || noteId.length === 0) return fail("not_found");
    return noteId;
  }

  function mintAt(): number {
    const t = now();
    if (!Number.isSafeInteger(t) || t < 0) return fail("service_unavailable");
    return t;
  }

  const create =
    createSource === undefined || mintHandle === undefined
      ? undefined
      : async (
          params: Readonly<{
            title: string;
            content: string;
            notebookId?: string;
            listKind?: NotesnookListKind;
          }>,
          peer: OperatorPeer,
        ): Promise<OperatorCreateApplied> => {
          const owner = ownerKey(peer);
          let record: OperationRecord;
          try {
            record = await options.store.insert({
              kind: "create",
              payload: JSON.stringify({
                kind: "create",
                owner,
                notebookId: params.notebookId,
                titleBytes: byteLength(params.title),
                contentBytes: byteLength(params.content),
              }),
              ttlMs,
            });
            await options.store.transition(
              record.handle,
              "prepared",
              "committing",
              undefined,
              owner,
            );
          } catch {
            return fail("service_unavailable");
          }
          try {
            const result = await createSource(params);
            const noteHandle = mintHandle(result.id, peer);
            await options.store.transition(
              record.handle,
              "committing",
              "committed",
              JSON.stringify({
                kind: "create",
                owner,
                noteId: result.id,
                titleBytes: result.titleBytes,
                contentBytes: result.contentBytes,
              }),
              owner,
            );
            return {
              kind: "create",
              id: noteHandle,
              operationHandle: record.handle,
              titleBytes: result.titleBytes,
              contentBytes: result.contentBytes,
              ...(result.syncWarning === undefined ? {} : { syncWarning: result.syncWarning }),
            };
          } catch (error) {
            // A pre-mutation refusal wrote nothing: abort the record, as the
            // edit path does for conflict/locked/missing, and keep its code.
            const refusal = operatorPreMutationRefusal(error);
            if (refusal !== undefined) {
              try {
                await options.store.transition(
                  record.handle,
                  "committing",
                  "aborted",
                  undefined,
                  owner,
                );
              } catch {
                // best-effort
              }
              return fail(refusal);
            }
            try {
              await options.store.transition(
                record.handle,
                "committing",
                "unresolved",
                undefined,
                owner,
              );
            } catch {
              // Preserve the original categorical failure.
            }
            return fail("service_unavailable", record.handle);
          }
        };

  const editPreimage = async (
    params: Readonly<{ id: string }>,
    peer: OperatorPeer,
  ): Promise<OperatorEditPreimage> => {
    ownerKey(peer);
    const noteId = resolve(params?.id, peer);
    const { revision, document } = await load(noteId);
    let markdown: string;
    try {
      markdown = serializeNoteDocumentMarkdown(document);
    } catch {
      return fail("service_unavailable");
    }
    return {
      kind: "preimage",
      id: params.id,
      revision,
      markdown,
      contentBytes: byteLength(markdown),
    };
  };

  const applyEdit = async (
    params: Readonly<{ id: string; expectedRevision: string; markdown: string }>,
    peer: OperatorPeer,
  ): Promise<OperatorEditApplied> => {
    ownerKey(peer);
    const noteId = resolve(params?.id, peer);
    if (
      typeof params.expectedRevision !== "string" ||
      !REVISION_TOKEN.test(params.expectedRevision)
    ) {
      return fail("invalid_request");
    }
    if (typeof params.markdown !== "string") return fail("invalid_request");

    const trusted = await load(noteId);
    if (trusted.revision !== params.expectedRevision) return fail("stale_revision");

    let next: ReturnType<typeof decodeNoteDocumentNative>["document"];
    try {
      next = parseNoteDocumentMarkdown(params.markdown, { preimage: trusted.document });
    } catch {
      return fail("invalid_request");
    }

    let encoded: OperatorStoredContent;
    try {
      encoded = serializeNoteDocumentNative(next, {
        context: trusted.context,
        binding: { noteId, revision: trusted.revision },
      }) as OperatorStoredContent;
    } catch {
      return fail("invalid_request");
    }

    // No-change editing performs no write and creates no journal entry.
    if (encoded.type === trusted.content.type && encoded.data === trusted.content.data) {
      audit("edit.noop");
      return {
        kind: "edit",
        id: params.id,
        appliedFields: ["content"],
        revision: trusted.revision,
        contentBytes: byteLength(params.markdown),
      };
    }

    const preimagePayload = JSON.stringify({
      owner: ownerKey(peer),
      noteId,
      revision: trusted.revision,
      content: trusted.content,
    });
    const createdAt = mintAt();
    let record: OperationRecord;
    try {
      record = await options.store.insert({
        kind: "edit",
        payload: preimagePayload,
        ttlMs,
      });
    } catch {
      return fail("service_unavailable");
    }

    try {
      await options.store.transition(
        record.handle,
        "prepared",
        "committing",
        undefined,
        ownerKey(peer),
      );
    } catch {
      return fail("service_unavailable");
    }

    let result: Awaited<ReturnType<OperatorWriteSource["update"]>>;
    try {
      result = await options.source.update({
        noteId,
        expectedRevision: trusted.revision,
        content: encoded,
      });
    } catch {
      // The write may or may not have landed: record the uncertainty and
      // never claim success.  The record is retained for reconciliation.
      try {
        await options.store.transition(
          record.handle,
          "committing",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // best-effort: the prepared record still exists on disk
      }
      audit("edit.unresolved");
      return fail("service_unavailable", record.handle);
    }

    if (result.kind !== "updated") {
      if (result.kind === "conflict") {
        try {
          await options.store.transition(
            record.handle,
            "committing",
            "aborted",
            undefined,
            ownerKey(peer),
          );
        } catch {
          // best-effort
        }
        audit("edit.conflict");
        return fail("conflict");
      }
      if (result.kind === "locked") {
        try {
          await options.store.transition(
            record.handle,
            "committing",
            "aborted",
            undefined,
            ownerKey(peer),
          );
        } catch {
          // best-effort
        }
        return fail("vault_locked");
      }
      if (result.kind === "refused") {
        try {
          await options.store.transition(
            record.handle,
            "committing",
            "aborted",
            undefined,
            ownerKey(peer),
          );
        } catch {
          // best-effort
        }
        return fail(result.code);
      }
      if (result.kind === "missing") {
        try {
          await options.store.transition(
            record.handle,
            "committing",
            "aborted",
            undefined,
            ownerKey(peer),
          );
        } catch {
          // best-effort
        }
        return fail("not_found");
      }
      // A categorical transport/runtime error is NOT proof the write did
      // not land.  Retain the record as unresolved for reconciliation.
      try {
        await options.store.transition(
          record.handle,
          "committing",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // best-effort
      }
      audit("edit.unresolved");
      return fail("service_unavailable", record.handle);
    }

    if (typeof result.revision !== "string" || !REVISION_TOKEN.test(result.revision)) {
      try {
        await options.store.transition(
          record.handle,
          "committing",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // best-effort
      }
      audit("edit.unresolved");
      return fail("service_unavailable", record.handle);
    }

    try {
      await options.store.transition(
        record.handle,
        "committing",
        "committed",
        JSON.stringify({
          owner: ownerKey(peer),
          noteId,
          revision: trusted.revision,
          content: trusted.content,
          postRevision: result.revision,
          createdAt,
        }),
        ownerKey(peer),
      );
    } catch {
      try {
        await options.store.transition(
          record.handle,
          "committing",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // Preserve the categorical failure.
      }
      return fail("service_unavailable", record.handle);
    }
    audit("edit.committed");
    return {
      kind: "edit",
      id: params.id,
      appliedFields: ["content"],
      revision: result.revision,
      contentBytes: byteLength(params.markdown),
      ...(result.syncWarning === undefined ? {} : { syncWarning: result.syncWarning }),
    };
  };

  const applyUndo = async (
    params: Readonly<{ id?: string; operationHandle: string; expectedRevision?: string }>,
    peer: OperatorPeer,
  ): Promise<OperatorUndoApplied> => {
    ownerKey(peer);
    if (
      typeof params.operationHandle !== "string" ||
      !OPERATION_HANDLE.test(params.operationHandle)
    ) {
      return fail("invalid_request");
    }

    let record: OperationRecord;
    try {
      record = await options.store.get(params.operationHandle, ownerKey(peer));
    } catch {
      return fail("not_found");
    }
    if (record.kind !== "edit" || record.state !== "committed") return fail("conflict");

    let payload: { owner?: unknown; noteId?: unknown; content?: unknown; postRevision?: unknown };
    try {
      payload = JSON.parse(record.payload) as {
        noteId?: unknown;
        content?: unknown;
        postRevision?: unknown;
      };
    } catch {
      return fail("service_unavailable");
    }

    // The daemon resolves BOTH the note and the revision it must still
    // match from its own committed record.  A bare `notes undo` holds an
    // opaque operation handle and nothing else — `notes.operation-status`
    // deliberately omits the note reference (D8) — so requiring the
    // caller to resend them would make undo impossible.  A caller that
    // does supply them must agree with the record, so a mismatched or
    // forged value can never retarget the restore.
    if (payload.owner !== ownerKey(peer)) return fail("not_found");
    if (typeof payload.noteId !== "string" || payload.noteId.length === 0) {
      return fail("service_unavailable");
    }
    if (params.id !== undefined && resolve(params.id, peer) !== payload.noteId) {
      return fail("not_found");
    }
    if (typeof payload.postRevision !== "string" || !REVISION_TOKEN.test(payload.postRevision)) {
      return fail("service_unavailable");
    }
    if (params.expectedRevision !== undefined && params.expectedRevision !== payload.postRevision) {
      return fail("invalid_request");
    }
    const noteId = payload.noteId;
    const guard = payload.postRevision;

    const restore = payload.content as OperatorStoredContent | undefined;
    if (
      restore === undefined ||
      (restore.type !== "html" && restore.type !== "tiptap") ||
      typeof restore.data !== "string"
    ) {
      return fail("service_unavailable");
    }

    const trusted = await load(noteId);
    if (trusted.revision !== guard) {
      audit("undo.conflict");
      return fail("conflict");
    }

    let result: Awaited<ReturnType<OperatorWriteSource["update"]>>;
    try {
      result = await options.source.update({
        noteId,
        expectedRevision: trusted.revision,
        content: restore,
      });
    } catch {
      try {
        await options.store.transition(
          record.handle,
          "committed",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // Preserve the original categorical failure.
      }
      return fail("service_unavailable", record.handle);
    }
    if (result.kind === "conflict") {
      audit("undo.conflict");
      return fail("conflict");
    }
    if (result.kind === "locked") return fail("vault_locked");
    if (result.kind === "missing") return fail("not_found");
    // A pre-mutation refusal wrote nothing. Like conflict/locked/missing above,
    // leave the committed record as it is so the undo can be retried.
    if (result.kind === "refused") return fail(result.code);
    if (result.kind !== "updated") {
      try {
        await options.store.transition(
          record.handle,
          "committed",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // Preserve the original categorical failure.
      }
      return fail("service_unavailable", record.handle);
    }
    if (typeof result.revision !== "string" || !REVISION_TOKEN.test(result.revision)) {
      try {
        await options.store.transition(
          record.handle,
          "committed",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // Preserve the categorical failure.
      }
      return fail("service_unavailable", record.handle);
    }

    try {
      await options.store.transition(
        record.handle,
        "committed",
        "undone",
        undefined,
        ownerKey(peer),
      );
    } catch {
      try {
        await options.store.transition(
          record.handle,
          "committed",
          "unresolved",
          undefined,
          ownerKey(peer),
        );
      } catch {
        // Preserve the categorical failure.
      }
      return fail("service_unavailable", record.handle);
    }
    audit("undo.undone");
    return {
      kind: "undo",
      ...(params.id === undefined ? {} : { id: params.id }),
      appliedFields: ["content"],
      revision: result.revision,
      contentBytes: byteLength(restore.data),
    };
  };

  const operationStatus = async (
    params: Readonly<{ operationHandle: string }>,
    peer: OperatorPeer,
  ): Promise<OperatorOperationStatus> => {
    ownerKey(peer);
    if (
      typeof params?.operationHandle !== "string" ||
      !OPERATION_HANDLE.test(params.operationHandle)
    ) {
      return fail("invalid_request");
    }
    let record: OperationRecord;
    try {
      record = await options.store.get(params.operationHandle, ownerKey(peer));
    } catch {
      return fail("not_found");
    }
    let statusPayload: { owner?: unknown };
    try {
      statusPayload = JSON.parse(record.payload) as { owner?: unknown };
    } catch {
      return fail("service_unavailable");
    }
    if (statusPayload.owner !== ownerKey(peer)) return fail("not_found");
    // Deliberately no `id`: the raw database note id must never cross the
    // operator socket (handles are daemon-minted and scoped).
    return {
      kind: "operation-status",
      operationHandle: record.handle,
      state: record.state,
    };
  };

  const operationList = async (peer: OperatorPeer): Promise<OperatorOperationList> => {
    ownerKey(peer);
    let records: ReadonlyArray<OperationRecord>;
    try {
      records = await options.store.list(ownerKey(peer));
    } catch {
      return fail("service_unavailable");
    }
    const owned = records.filter((record) => {
      if (record.state !== "committed" && record.state !== "unresolved") return false;
      try {
        return (JSON.parse(record.payload) as { owner?: unknown }).owner === ownerKey(peer);
      } catch {
        return false;
      }
    });
    const handles = owned
      .filter((record) => record.kind === "edit" && record.state === "committed")
      .map((record) => record.handle);
    const unresolvedHandles = owned
      .filter((record) => record.state === "unresolved")
      .map((record) => record.handle);
    return {
      kind: "operation-list",
      handles,
      unresolvedHandles,
    };
  };

  return Object.freeze({
    ...(create === undefined ? {} : { create }),
    editPreimage,
    applyEdit,
    applyUndo,
    operationStatus,
    operationList,
  });
}
