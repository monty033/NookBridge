/**
 * Paged note reads for `nook-mcp`: cache, revalidation, preparing handles.
 *
 * The daemon surface this uses is exactly `notes.get`. A read without an
 * `accept` offer is the metadata probe: it answers the note's metadata
 * (lock flag, revision) and either its Markdown (small rows) or `oversize`
 * (rows above the non-negotiated bound) without projecting them. A read with
 * negotiation is the fetch that fills the cache.
 *
 * Before any cached page is served, one probe re-checks the note: existence,
 * lock state, read policy (the daemon authorizes the read) and revision. A
 * locked, denied or missing note purges the entry and answers categorically;
 * a changed revision purges it and starts a fresh fetch, so pages of two
 * revisions are never mixed.
 */

import { Buffer } from "node:buffer";

import {
  MCP_PAGING_THRESHOLD_BYTES,
  MCP_PAGE_BYTES,
  MCP_OUTLINE_MAX_ENTRIES,
} from "../core/size-limits.js";
import type { RpcNotesGetParams } from "../service/rpc-protocol.js";
import type { NookMcpErrorCode } from "./errors.js";
import {
  NoteContentCache,
  type CachedNoteMetadata,
  type NoteCacheEntry,
  type NoteCacheLimits,
} from "./note-cache.js";
import {
  buildIntegrityToken,
  cutPages,
  extractOutline,
  sha256Hex,
  type OutlineIndex,
  type PageSpan,
} from "./paging.js";
import { PreparingFetches, type PreparingOutcome, type PreparingPoll } from "./preparing.js";
import type { NookdSocketFailure, NookdSocketResult } from "./socket-client.js";

/** The one daemon operation this layer uses. */
export interface NoteDaemonClient {
  getNote(
    params: string | RpcNotesGetParams,
    options?: { readonly negotiate?: boolean; readonly metadataOnly?: boolean },
  ): Promise<NookdSocketResult>;
}

/** The arguments `notesnook_get_note` accepts. */
export interface GetNoteArguments {
  readonly id?: unknown;
  readonly path?: unknown;
  readonly notebookPath?: unknown;
  readonly noteTitle?: unknown;
  readonly page?: unknown;
  readonly section?: unknown;
  readonly handle?: unknown;
  readonly integrityToken?: unknown;
}

interface ParsedSelector {
  readonly id?: string;
  readonly path?: string;
  readonly notebookPath?: string;
  readonly noteTitle?: string;
}

interface ParsedGetNote {
  readonly selector: ParsedSelector;
  readonly selectorKey: string;
  readonly page?: number;
  readonly section?: number;
  readonly integrityToken?: string;
}

/** One tool answer before MCP result wrapping. */
export type NoteReadAnswer =
  | { readonly kind: "result"; readonly payload: unknown }
  | { readonly kind: "error"; readonly code: NookMcpErrorCode };

export interface NoteReadServiceOptions {
  readonly client: NoteDaemonClient;
  readonly clock?: () => number;
  readonly cacheLimits?: Partial<NoteCacheLimits>;
  readonly handleTtlMs?: number;
  readonly pollAfterMs?: number;
  readonly maxConcurrentFetches?: number;
  readonly maxQueuedFetches?: number;
  readonly randomHandle?: () => string;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function selectorParams(selector: ParsedSelector): RpcNotesGetParams {
  if (selector.id !== undefined) return { id: selector.id };
  if (selector.path !== undefined) return { path: selector.path };
  if (selector.notebookPath !== undefined && selector.noteTitle !== undefined) {
    return { notebookPath: selector.notebookPath, noteTitle: selector.noteTitle };
  }
  return { noteTitle: selector.noteTitle as string };
}

function selectorKeyOf(selector: ParsedSelector): string {
  if (selector.id !== undefined) return `id:${selector.id}`;
  if (selector.path !== undefined) return `path:${selector.path}`;
  if (selector.notebookPath !== undefined) {
    return `title:${selector.notebookPath}\u0000${selector.noteTitle ?? ""}`;
  }
  return `title:\u0000${selector.noteTitle ?? ""}`;
}

function isNoteMetadata(value: unknown): value is CachedNoteMetadata {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { title?: unknown }).title === "string"
  );
}

function socketCodeToMcp(code: NookdSocketFailure): NookMcpErrorCode {
  switch (code) {
    case "invalid_request":
      return "invalid_request";
    case "too_large":
      return "too_large";
    case "permission_denied":
      return "permission_denied";
    case "stale_revision":
      return "stale_revision";
    case "conflict":
      return "conflict";
    case "sync_failed":
      return "sync_failed";
    case "vault_locked":
      return "vault_locked";
    case "not_found":
      return "not_found";
    case "local_sync_marker_failed":
      return "local_sync_marker_failed";
    case "unapproved_pending":
      return "unapproved_pending";
    case "unsupported_content":
      return "unsupported_content";
    case "sync_required":
      return "sync_required";
    default:
      return "service_unavailable";
  }
}

interface Projected {
  readonly note: CachedNoteMetadata;
  readonly markdown: string;
  readonly markdownBytes: number;
  readonly markdownSha256: string;
  readonly revision?: string;
  readonly integrityToken: string;
  readonly outline: OutlineIndex;
  readonly pages: readonly PageSpan[];
}

function project(note: CachedNoteMetadata, markdown: string): Projected {
  const markdownBytes = Buffer.byteLength(markdown, "utf8");
  const markdownSha256 = sha256Hex(markdown);
  const pages = cutPages(markdown, MCP_PAGE_BYTES);
  const outline = extractOutline(markdown, pages, MCP_OUTLINE_MAX_ENTRIES);
  return {
    note,
    markdown,
    markdownBytes,
    markdownSha256,
    ...(note.revision === undefined ? {} : { revision: note.revision }),
    integrityToken: buildIntegrityToken(note.id, note.revision, markdownBytes, markdownSha256),
    outline,
    pages,
  };
}

type Revalidation =
  | { readonly kind: "serve" }
  | { readonly kind: "locked"; readonly note: CachedNoteMetadata }
  | { readonly kind: "gone"; readonly code: NookMcpErrorCode }
  | { readonly kind: "changed" }
  | { readonly kind: "unavailable" };

interface FetchContext {
  readonly params: RpcNotesGetParams;
  readonly startedAt: number;
}

export class NoteReadService {
  readonly #client: NoteDaemonClient;
  readonly #cache: NoteContentCache;
  readonly #preparing: PreparingFetches<FetchContext>;
  readonly #clock: () => number;
  /** note id → time of the last successful MCP write, to discard stale fetches. */
  readonly #writtenAt = new Map<string, number>();

  constructor(options: NoteReadServiceOptions) {
    this.#clock = options.clock ?? Date.now;
    this.#client = options.client;
    this.#cache = new NoteContentCache({
      clock: this.#clock,
      ...(options.cacheLimits === undefined ? {} : { limits: options.cacheLimits }),
    });
    this.#preparing = new PreparingFetches<FetchContext>({
      clock: this.#clock,
      ...(options.handleTtlMs === undefined ? {} : { handleTtlMs: options.handleTtlMs }),
      ...(options.pollAfterMs === undefined ? {} : { pollAfterMs: options.pollAfterMs }),
      ...(options.maxConcurrentFetches === undefined
        ? {}
        : { maxConcurrent: options.maxConcurrentFetches }),
      ...(options.maxQueuedFetches === undefined ? {} : { maxQueued: options.maxQueuedFetches }),
      ...(options.randomHandle === undefined ? {} : { randomHandle: options.randomHandle }),
      load: (selectorKey, context) => this.#load(selectorKey, context),
    });
  }

  /** Exposed for tests and for the static no-disk guard. */
  get cache(): NoteContentCache {
    return this.#cache;
  }

  /** A successful MCP write to `noteId` invalidates its cached page. */
  invalidate(noteId: string): void {
    this.#cache.purge(noteId);
    this.#writtenAt.set(noteId, this.#clock());
  }

  async getNote(args: GetNoteArguments): Promise<NoteReadAnswer> {
    const parsed = parseGetNoteArguments(args);
    if (!parsed.ok) return { kind: "error", code: "invalid_request" };
    if (parsed.value.handle !== undefined) return this.#poll(parsed.value.handle);
    return this.#serveSelector(parsed.value);
  }

  async #serveSelector(request: ParsedGetNote): Promise<NoteReadAnswer> {
    const cached =
      request.selector.id !== undefined
        ? this.#cache.get(request.selector.id)
        : this.#cache.find(request.selectorKey);
    if (cached !== undefined) {
      const revalidation = await this.#revalidate(cached, request.selector, request.selectorKey);
      if (revalidation.kind === "serve") return this.#serve(cached, request);
      if (revalidation.kind === "locked") {
        return {
          kind: "result",
          payload: { kind: "note", note: revalidation.note, contentStatus: "locked" },
        };
      }
      if (revalidation.kind === "gone") return { kind: "error", code: revalidation.code };
      if (revalidation.kind === "unavailable") {
        return { kind: "error", code: "service_unavailable" };
      }
      // changed: the entry is purged; start a fresh fetch directly, since the
      // note is already known to need the negotiated read.
      if (revalidation.kind === "changed") return this.#startFetch(request);
    }
    return this.#probeAndServe(request);
  }

  #startFetch(request: ParsedGetNote): NoteReadAnswer {
    return this.#startFetchFor(request.selectorKey, selectorParams(request.selector));
  }

  #startFetchFor(selectorKey: string, params: RpcNotesGetParams): NoteReadAnswer {
    const startedAt = this.#clock();
    const poll = this.#preparing.start(selectorKey, { params, startedAt });
    // The waiting set is bounded; a full queue is an availability answer,
    // never an unbounded allocation.
    if (poll.status === "refused") return { kind: "error", code: "service_unavailable" };
    return { kind: "result", payload: preparingPayload(poll) };
  }

  /**
   * First read of an uncached note. One non-negotiated `notes.get` decides:
   * a small answer is served exactly as before, a large one starts the
   * background negotiated fetch and answers `preparing`.
   */
  async #probeAndServe(request: ParsedGetNote): Promise<NoteReadAnswer> {
    const params = selectorParams(request.selector);
    let result: NookdSocketResult;
    try {
      result = await this.#client.getNote(params, { negotiate: false });
    } catch {
      return { kind: "error", code: "service_unavailable" };
    }
    if (!result.ok) return { kind: "error", code: socketCodeToMcp(result.code) };
    const value = result.envelope.result;
    if (value.kind !== "note" || !isNoteMetadata(value.note)) {
      return { kind: "error", code: "service_unavailable" };
    }
    // Only the per-page revalidation asks for a metadata-only answer. A
    // content read that gets one has nothing to serve or measure.
    if (value.contentStatus === "metadata") {
      return { kind: "error", code: "service_unavailable" };
    }
    if (value.contentStatus === "locked" || value.note.locked === true) {
      return {
        kind: "result",
        payload: { kind: "note", note: value.note, contentStatus: "locked" },
      };
    }
    if (value.contentStatus === "ok" && typeof value.markdown === "string") {
      const markdownBytes = Buffer.byteLength(value.markdown, "utf8");
      if (markdownBytes <= MCP_PAGING_THRESHOLD_BYTES) {
        if (request.page !== undefined || request.section !== undefined) {
          return { kind: "error", code: "invalid_request" };
        }
        return {
          kind: "result",
          payload: {
            kind: "note",
            note: value.note,
            contentStatus: "ok",
            markdown: value.markdown,
            markdownBytes,
          },
        };
      }
      const projected = project(value.note, value.markdown);
      const entry = this.#retain(projected, request.selectorKey);
      if (entry === undefined) return { kind: "error", code: "too_large" };
      return this.#serve(entry, request);
    }
    if (value.contentStatus === "oversize") {
      // The row needs the negotiated read. Fetch it in the background and
      // answer at once with a handle.
      return this.#startFetch(request);
    }
    // Every other status keeps the historical passthrough shape.
    return {
      kind: "result",
      payload: {
        kind: "note",
        note: value.note,
        contentStatus: value.contentStatus,
        ...(value.contentReason === undefined ? {} : { contentReason: value.contentReason }),
      },
    };
  }

  #retain(projected: Projected, selectorKey: string): NoteCacheEntry | undefined {
    return this.#cache.put({
      noteId: projected.note.id,
      note: projected.note,
      markdown: projected.markdown,
      markdownBytes: projected.markdownBytes,
      markdownSha256: projected.markdownSha256,
      ...(projected.revision === undefined ? {} : { revision: projected.revision }),
      integrityToken: projected.integrityToken,
      outline: projected.outline,
      pages: projected.pages,
      selectorKeys: [selectorKey],
    });
  }

  async #load(selectorKey: string, context: FetchContext): Promise<PreparingOutcome> {
    const params = context.params;
    const startedAt = context.startedAt;
    let result: NookdSocketResult;
    try {
      result = await this.#client.getNote(params);
    } catch {
      return { kind: "error", code: "service_unavailable" };
    }
    if (!result.ok) return { kind: "error", code: result.code };
    const value = result.envelope.result;
    if (value.kind !== "note" || !isNoteMetadata(value.note)) {
      return { kind: "error", code: "service_unavailable" };
    }
    // Only the per-page revalidation asks for a metadata-only answer; a
    // negotiated content fetch that gets one has no content to cache.
    if (value.contentStatus === "metadata") {
      return { kind: "error", code: "service_unavailable" };
    }
    if (value.contentStatus === "locked" || value.note.locked === true) {
      return { kind: "note", note: value.note, contentStatus: "locked" };
    }
    if (value.contentStatus !== "ok" || typeof value.markdown !== "string") {
      if (value.contentStatus === "unavailable") {
        return {
          kind: "note",
          note: value.note,
          contentStatus: "unavailable",
          ...(value.contentReason === undefined ? {} : { contentReason: value.contentReason }),
        };
      }
      return { kind: "note", note: value.note, contentStatus: "oversize" };
    }
    // A write that committed while this fetch was in flight wins: never put
    // pre-write bytes back into the cache.
    const writtenAt = this.#writtenAt.get(value.note.id);
    if (writtenAt !== undefined && writtenAt >= startedAt) {
      return { kind: "error", code: "stale_revision" };
    }
    const projected = project(value.note, value.markdown);
    if (this.#retain(projected, selectorKey) === undefined) {
      return { kind: "error", code: "too_large" };
    }
    return { kind: "ready", noteId: value.note.id };
  }

  async #revalidate(
    entry: NoteCacheEntry,
    selector: ParsedSelector,
    selectorKey: string,
  ): Promise<Revalidation> {
    const params = selector.id !== undefined ? { id: entry.noteId } : selectorParams(selector);
    let result: NookdSocketResult;
    try {
      // One small metadata request: the daemon answers lock state, existence,
      // the authorised/visible outcome and the revision without reading or
      // projecting content, and its lock rule uses pure by-id readers so a
      // legacy id-less row is not rewritten.
      result = await this.#client.getNote(params, { negotiate: false, metadataOnly: true });
    } catch {
      return { kind: "unavailable" };
    }
    if (!result.ok) {
      if (result.code === "not_found") {
        this.#cache.purge(entry.noteId);
        return { kind: "gone", code: "not_found" };
      }
      if (result.code === "permission_denied") {
        this.#cache.purge(entry.noteId);
        return { kind: "gone", code: "permission_denied" };
      }
      if (result.code === "vault_locked") {
        this.#cache.purge(entry.noteId);
        return { kind: "gone", code: "vault_locked" };
      }
      return { kind: "unavailable" };
    }
    const value = result.envelope.result;
    if (value.kind !== "note" || !isNoteMetadata(value.note)) return { kind: "unavailable" };
    const note = value.note;
    if (note.id !== entry.noteId) {
      // The selector now names another note; stop serving this one for it.
      this.#cache.forgetSelector(selectorKey);
      return { kind: "changed" };
    }
    if (note.locked === true || value.contentStatus === "locked") {
      this.#cache.purge(entry.noteId);
      return { kind: "locked", note };
    }
    if (value.contentStatus === "unavailable") return { kind: "unavailable" };
    // Bind the answer to the cached bytes: the revision first, the exact
    // Markdown hash only when the daemon actually sent content. Neither
    // available means the entry cannot be proven current: fail closed.
    if (entry.revision !== undefined && note.revision !== undefined) {
      if (entry.revision !== note.revision) {
        this.#cache.purge(entry.noteId);
        return { kind: "changed" };
      }
    } else if (value.contentStatus === "ok" && typeof value.markdown === "string") {
      if (sha256Hex(value.markdown) !== entry.markdownSha256) {
        this.#cache.purge(entry.noteId);
        return { kind: "changed" };
      }
    } else {
      this.#cache.purge(entry.noteId);
      return { kind: "changed" };
    }
    return { kind: "serve" };
  }

  #serve(entry: NoteCacheEntry, request: ParsedGetNote): NoteReadAnswer {
    if (request.integrityToken !== undefined && request.integrityToken !== entry.integrityToken) {
      return { kind: "result", payload: { kind: "note", status: "stale" } };
    }
    if (entry.markdownBytes <= MCP_PAGING_THRESHOLD_BYTES) {
      if (request.page !== undefined || request.section !== undefined) {
        return { kind: "error", code: "invalid_request" };
      }
      return {
        kind: "result",
        payload: {
          kind: "note",
          note: entry.note,
          contentStatus: "ok",
          markdown: entry.markdown,
          markdownBytes: entry.markdownBytes,
        },
      };
    }
    const pageCount = entry.pages.length;
    let index = request.page ?? 0;
    if (request.section !== undefined) {
      const section = entry.outline.entries[request.section];
      if (section === undefined) return { kind: "error", code: "invalid_request" };
      index = section.page;
    }
    if (index >= pageCount) return { kind: "error", code: "invalid_request" };
    const span = entry.pages[index]!;
    return {
      kind: "result",
      payload: {
        kind: "note",
        note: entry.note,
        contentStatus: "ok",
        markdownBytes: entry.markdownBytes,
        integrityToken: entry.integrityToken,
        outline: {
          entries: entry.outline.entries,
          totalHeadings: entry.outline.totalHeadings,
          truncated: entry.outline.truncated,
        },
        page: {
          index,
          pageCount,
          bytes: span.bytes,
          markdown: entry.markdown.slice(span.start, span.end),
        },
      },
    };
  }

  async #poll(handle: string): Promise<NoteReadAnswer> {
    const poll = this.#preparing.poll(handle);
    if (poll.status === "preparing") {
      return { kind: "result", payload: preparingPayload(poll) };
    }
    if (poll.status === "expired") {
      return { kind: "result", payload: { kind: "note", status: "expired" } };
    }
    if (poll.status === "error") {
      return { kind: "error", code: socketCodeToMcp(poll.code) };
    }
    if (poll.status === "refused") return { kind: "error", code: "service_unavailable" };
    if (poll.status === "note") {
      return {
        kind: "result",
        payload: {
          kind: "note",
          note: poll.note,
          contentStatus: poll.contentStatus,
          ...(poll.contentReason === undefined ? {} : { contentReason: poll.contentReason }),
        },
      };
    }
    // ready: revalidate by id, then serve page 0 from the entry.
    const entry = this.#cache.get(poll.noteId);
    if (entry === undefined) {
      return { kind: "result", payload: { kind: "note", status: "expired" } };
    }
    const revalidation = await this.#revalidate(entry, { id: entry.noteId }, `id:${entry.noteId}`);
    if (revalidation.kind === "locked") {
      return {
        kind: "result",
        payload: { kind: "note", note: revalidation.note, contentStatus: "locked" },
      };
    }
    if (revalidation.kind === "gone") return { kind: "error", code: revalidation.code };
    if (revalidation.kind === "unavailable") {
      return { kind: "error", code: "service_unavailable" };
    }
    if (revalidation.kind === "changed") {
      return this.#startFetchFor(`id:${entry.noteId}`, { id: entry.noteId });
    }
    return this.#serve(entry, {
      selector: { id: entry.noteId },
      selectorKey: `id:${entry.noteId}`,
    });
  }
}

function preparingPayload(poll: PreparingPoll): unknown {
  if (poll.status !== "preparing") return { kind: "note", status: "expired" };
  return {
    kind: "note",
    status: "preparing",
    handle: poll.handle,
    phase: poll.phase,
    pollAfterMs: poll.pollAfterMs,
  };
}

type ParsedArguments =
  | { readonly ok: true; readonly value: ParsedGetNote & { readonly handle?: string } }
  | { readonly ok: false };

function parseGetNoteArguments(args: GetNoteArguments): ParsedArguments {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { ok: false };
  const record = args as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = [
    "id",
    "path",
    "notebookPath",
    "noteTitle",
    "page",
    "section",
    "handle",
    "integrityToken",
  ];
  if (keys.some((key) => !allowed.includes(key))) return { ok: false };

  const handle = record.handle;
  if (handle !== undefined) {
    if (
      keys.length !== 1 ||
      typeof handle !== "string" ||
      handle.length === 0 ||
      handle.length > 64
    ) {
      return { ok: false };
    }
    return { ok: true, value: { handle, selector: {}, selectorKey: "" } };
  }

  const page = record.page;
  if (page !== undefined && !isNonNegativeInteger(page)) return { ok: false };
  const section = record.section;
  if (section !== undefined && !isNonNegativeInteger(section)) return { ok: false };
  if (page !== undefined && section !== undefined) return { ok: false };
  const integrityToken = record.integrityToken;
  if (
    integrityToken !== undefined &&
    (typeof integrityToken !== "string" || !/^[0-9a-f]{32}$/.test(integrityToken))
  ) {
    return { ok: false };
  }

  const id = record.id;
  const path = record.path;
  const noteTitle = record.noteTitle;
  const notebookPath = record.notebookPath;
  const selectorKeys = keys.filter((key) =>
    ["id", "path", "notebookPath", "noteTitle"].includes(key),
  );
  let selector: ParsedSelector;
  if (selectorKeys.length === 1 && selectorKeys[0] === "id") {
    if (typeof id !== "string" || id.length === 0) return { ok: false };
    selector = { id };
  } else if (selectorKeys.length === 1 && selectorKeys[0] === "path") {
    if (typeof path !== "string" || path.length === 0) return { ok: false };
    selector = { path };
  } else if (selectorKeys.length === 1 && selectorKeys[0] === "noteTitle") {
    if (typeof noteTitle !== "string" || noteTitle.length === 0) return { ok: false };
    selector = { noteTitle };
  } else if (
    selectorKeys.length === 2 &&
    selectorKeys.includes("notebookPath") &&
    selectorKeys.includes("noteTitle")
  ) {
    if (
      typeof notebookPath !== "string" ||
      notebookPath.length === 0 ||
      typeof noteTitle !== "string" ||
      noteTitle.length === 0
    ) {
      return { ok: false };
    }
    selector = { notebookPath, noteTitle };
  } else {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      selector,
      selectorKey: selectorKeyOf(selector),
      ...(page === undefined ? {} : { page }),
      ...(section === undefined ? {} : { section }),
      ...(integrityToken === undefined ? {} : { integrityToken }),
    },
  };
}
