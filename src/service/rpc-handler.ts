/**
 * Stage 5 Task 5 — `notes.search` RPC handler.
 *
 * This module is the *application* layer that bridges the closed Task 4
 * wire envelopes (`parseRpcFrame` / `serializeRpcResponse`) to the
 * bounded Task 3 {@link ServiceRuntime.search} capability.  It is
 * intentionally tiny:
 *
 *   - Pure: it does not parse frames, does not open sockets, does not
 *     touch the filesystem, does not import `@notesnook/core`, and has
 *     no daemon lifecycle.
 *   - Bounded: the only contract surface it depends on is the
 *     {@link RpcRequest} type produced by the parser and a structurally
 *     narrowed `RpcHandlerRuntimeLike` interface that maps to the
 *     Task 3 {@link ServiceRuntime.search} signature.
 *   - Closed: the response envelope it returns is a frozen,
 *     null-prototype value with only the published own keys — ready
 *     to hand to `serializeRpcResponse` without further validation.
 *   - Safe: every runtime failure is collapsed to the closed
 *     categorical RPC vocabulary, and no raw upstream message,
 *     `cause`, `path`, credential label, or hit field beyond `title`
 *     can cross the boundary.
 *
 * The handler is intentionally permissive on input (because the
 * parser has already validated the request) but it still applies
 * defence-in-depth structural checks so a hostile caller that passes
 * an unparsed object directly cannot smuggle data through.
 */

import { Buffer } from "node:buffer";
import { performance as nodePerformance } from "node:perf_hooks";
import { setImmediate } from "node:timers";
import { TextDecoder } from "node:util";
import {
  STAGE5_RPC_LIMITS,
  type RpcErrorEnvelope,
  type RpcNotesSearchRequest,
  type RpcNotesGetRequest,
  type RpcNotesGetParams,
  type RpcNotesExplicitPathParams,
  type RpcErrorCode,
  type RpcNotesListNotebooksRequest,
  type RpcNotesStatusRequest,
  type RpcNotesCreateRequest,
  type RpcNotesAppendRequest,
  type RpcNotesUpdateRequest,
  type RpcNotesDeleteRequest,
  type RpcNotesLockedNoteProofRequest,
  type RpcNotesPathDiagnosticRequest,
  type RpcNotesSyncRequest,
  type RpcMethod,
  type RpcRequest,
  type RpcAnyResponseEnvelope,
  type RpcResponseEnvelope,
  type RpcSearchHit,
  type RpcSearchResult,
  type RpcStatusResult,
  type RpcListNotebooksResult,
  type RpcCreatedNoteResult,
  type RpcAppendNoteResult,
  type RpcUpdateNoteResult,
  type RpcDeleteNoteResult,
  type RpcLockedNoteProofResult,
  type RpcNotesPathDiagnosticResult,
  type RpcSyncResult,
  type RpcCapabilitiesResult,
  type RpcSuccessEnvelope,
  RPC_ERROR_MESSAGES,
} from "./rpc-protocol.js";
import {
  REQUEST_BODY_BYTES,
  RPC_FRAME_BYTES,
  RESPONSE_BODY_BYTES,
  MAIN_THREAD_ROW_CHARS,
  WORKER_ROUTING_CHARS,
  CHUNKED_SPAN_TOKENS,
  PROJECTION_JOB_BASE_MS,
  PROJECTION_MARKDOWN_BYTES,
  STRUCTURED_PROJECTION_BYTES,
  chunkedReadDeadlineMs,
  projectionJobTimeoutMs,
} from "../core/size-limits.js";
import {
  startStreamingMarkdown,
  StreamingOutputBoundError,
} from "../core/note-html-streaming-markdown.js";
import { NOTE_DOCUMENT_MARKDOWN_HEADER } from "../core/note-document-markdown.js";
import { isNotesnookSyncWarning, type NotesnookSyncWarning } from "../core/sync-row-bytes.js";
import type { ChunkedProjectionOutcome } from "./projection-worker.js";
import type { LargeRowPermit } from "./large-row-gate.js";
import type {
  CreateNoteCommand,
  AppendNoteCommand,
  DeleteNoteCommand,
  NotesnookWriteErrorCode,
  UpdateNoteCommand,
} from "../core/notesnook-write-contract.js";
import type {
  CreateNoteResult,
  AppendNoteResult,
  DeleteNoteResult,
  UpdateNoteResult,
} from "../core/notesnook-write-adapter.js";
import {
  buildNotebookIndex,
  type NotebookRecord,
  type NotebookIndex,
} from "../settings/notebook-index.js";
import {
  ExactNotePathError,
  parseExactNotePath,
  type ExactNotePathInput,
  type ExactNotePathResolution,
} from "./exact-note-path-resolver.js";
import {
  finishNoteProjection,
  prepareNoteProjection,
  type ClassifyNoteContentInput,
  type NoteProjectionClassification,
} from "./note-content-projection.js";
import {
  boundMarkdownProjection,
  projectStoredContent,
  type ProjectStoredContentInput,
  type StoredContentProjection,
} from "./stored-content-projection.js";
import {
  authorizeServiceMethod,
  createReadOnlyServicePolicy,
  type ServicePolicySettingsContext,
  type ServicePolicy,
} from "./service-policy.js";

// Capture every mutable intrinsic up front so a hostile module
// loader cannot swap them out from under the handler.  This is
// mandatory: live `Object.*` calls would leak a hostile module-loader
// mutation into the boundary, and live `Reflect.*` calls would let a
// patched receiver re-enter the handler through traps.
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectSetPrototypeOf = Object.setPrototypeOf;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const arrayIsArray = Array.isArray;
const numberIsFinite = Number.isFinite;
const mathFloor = Math.floor;
const bufferByteLength = Buffer.byteLength;

// ---------------------------------------------------------------------------
// Public runtime contract.
// ---------------------------------------------------------------------------

/**
 * Structural contract for the runtime the handler talks to.  This is
 * deliberately a narrow seam — anything beyond `search()` would
 * widen the RPC surface and must be added through an explicit
 * decision-record amendment.
 *
 * The full {@link ServiceRuntime} from Task 3 satisfies this
 * interface; the tests inject minimal fakes that match it.
 */
export interface RpcHandlerRuntimeLike {
  /**
   * Title-only search.  Returns a Promise of read-only hit objects.
   * Any thrown error is collapsed to the categorical RPC vocabulary
   * before the handler returns.
   */
  readonly search: (query: string) => Promise<ReadonlyArray<Readonly<{ title: string }>>>;
  readonly status?: () => Promise<
    Readonly<{ lastSynced: number; hasUnsyncedChanges: boolean; conflictedCount?: number }>
  >;
  readonly listNotebooks?: () => Promise<
    ReadonlyArray<
      Readonly<{
        id: string;
        title: string;
        dateCreated?: number;
        dateModified?: number;
      }>
    >
  >;
  readonly noteMetadata?: (id: string) => Promise<
    | Readonly<{
        id: string;
        title: string;
        revision?: string;
        dateCreated?: number;
        dateModified?: number;
        notebookId?: string;
        pinned?: boolean;
        favorite?: boolean;
        localOnly?: boolean;
        conflicted?: boolean;
        locked?: boolean;
        notebookAbsenceConfirmed?: boolean;
      }>
    | undefined
  >;
  /**
   * Decided lock state for one note, from metadata-only readers. Absent on
   * runtimes that cannot answer without reading content; a metadata-only
   * `notes.get` then fails closed rather than guessing.
   */
  readonly readNoteLockState?: (id: string) => Promise<"locked" | "unlocked">;
  /** Legacy injected runtimes only; the daemon never supplies a startup index. */
  readonly notebookIndex?: NotebookIndex;
  /** Fresh hierarchy used for authorization and authorized-note snapshot validation. */
  readonly listNotebooksForSettings?: () => Promise<readonly NotebookRecord[]>;
  /**
   * Optional bounded note-read capability, reusing the same read-only
   * projection the operator routes use. Deliberately narrow: only the one
   * method `notes.get` needs is exposed here, not the full `readOnly`
   * adapter surface. It returns a note's metadata and content as one
   * consistent pair; there is no separate content reader to fall back to.
   */
  readonly readOnly?: Readonly<{
    readonly readNoteSnapshot?: (id: string) => Promise<unknown>;
  }>;
  /**
   * Runs the stored-content projection off this thread. Present only when the
   * daemon started a projection worker; absent means "project here", which is
   * what every embedding test runtime does.
   */
  readonly projectionWorker?: Readonly<{
    project(
      input: ProjectStoredContentInput,
      options?: { readonly jobTimeoutMs?: number },
    ): Promise<StoredContentProjection | undefined>;
    /**
     * The chunked read path, when the host provides it. Absent means negotiated
     * large reads keep taking the whole-job `project` path, as they did before
     * the chunked route existed.
     */
    projectChunked?: (
      input: ProjectStoredContentInput,
      options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
    ) => Promise<ChunkedProjectionOutcome>;
  }>;
  /**
   * Size above which a row's projection goes to the worker, in UTF-16 code units
   * of the stored `data` field. Defaults to `WORKER_ROUTING_CHARS`; present so a
   * test can route a row small enough to build.
   */
  readonly workerRoutingChars?: number;
  /**
   * Size above which a read may hold its row on this thread, in UTF-16 code units
   * of the stored `data` field. Defaults to `MAIN_THREAD_ROW_CHARS`; present so a
   * test can exercise the gate with a row small enough to build. Independent of
   * `workerRoutingChars`: routing decides whether to hand a row over, this
   * decides whether a row kept here is large enough to serialise.
   */
  readonly mainThreadRowChars?: number;
  /**
   * How long a read may wait for the slot when the host sets no absolute
   * {@link requestDeadline}. Defaults to {@link DEFAULT_LARGE_ROW_WAIT_MS}.
   */
  readonly largeRowWaitMs?: number;
  /**
   * Absolute deadline for the request being answered, on the same clock as the
   * gate (`performance.now()`). The host that
   * dispatched the request sets it, so a read that parks for the slot waits
   * against the time it actually has rather than a fresh budget measured from
   * the moment it parked.
   */
  readonly requestDeadline?: number;
  /**
   * The one-permit slot a large stored row holds while it is on the main thread:
   * from just before its projection, or from just before the second snapshot of a
   * read that had to park. Absent means no gate: a read takes no permit and
   * behaves as it did before the slot existed, which is what an embedder that
   * never projects large rows wants.
   */
  readonly largeRowSlot?: Readonly<{
    tryAcquire(): LargeRowPermit | undefined;
    /** Waits until the given deadline (`performance.now()`); `undefined` on miss. */
    wait(deadline: number): Promise<LargeRowPermit | undefined>;
  }>;
  /** Refresh resolver backed by the daemon's full notebook hierarchy projection. */
  readonly resolveNotebookPath?: (notebookId: string) => Promise<string | undefined>;
  readonly createNote?: (command: CreateNoteCommand) => Promise<CreateNoteResult>;
  readonly appendNote?: (command: AppendNoteCommand) => Promise<AppendNoteResult>;
  readonly updateNote?: (command: UpdateNoteCommand) => Promise<UpdateNoteResult>;
  readonly deleteNote?: (command: DeleteNoteCommand) => Promise<DeleteNoteResult>;
  /** Optional daemon-side resolver for exact destructive note paths. */
  readonly resolveNotePath?: (path: ExactNotePathInput) => Promise<ExactNotePathResolution>;
  /** Daemon-owned closed locked-note acceptance proof. */
  readonly lockedNoteProof?: (
    path: ExactNotePathInput,
    authorizedResolution?: ExactNotePathResolution,
  ) => Promise<RpcLockedNoteProofResult>;
  /** Daemon-owned closed read-only exact-path diagnostic. */
  readonly pathDiagnostic?: (path: ExactNotePathInput) => Promise<RpcNotesPathDiagnosticResult>;
  readonly requestSync?: () => Promise<
    Readonly<{
      status: "idle" | "synced" | "failed";
      pendingSync: boolean;
      attempts: number;
    }>
  >;
}

// ---------------------------------------------------------------------------
// Public entry point.
// ---------------------------------------------------------------------------

/**
 * The single closed readOnly policy the handler consults when no
 * caller-supplied policy is provided.  Constructed once at module
 * load so every dispatch shares the same frozen object; tests
 * that want to exercise a different policy must pass it
 * explicitly.
 */
const DEFAULT_READ_ONLY_POLICY: ServicePolicy = createReadOnlyServicePolicy();

/**
 * Run a single closed `RpcRequest` against the supplied
 * {@link RpcHandlerRuntimeLike} and return a closed
 * {@link RpcAnyResponseEnvelope}.
 *
 *   - The request MUST already have been validated by
 *     `parseRpcFrame`; defence-in-depth structural checks below
 *     catch the rare case where the handler is called directly with
 *     a hostile shape (unparsed JSON, unknown method, etc.).
 *   - The returned envelope is frozen, null-prototype, and contains
 *     only the documented own keys — safe to feed to
 *     `serializeRpcResponse` without further validation.
 *   - The request id is preserved on every code path.  The parser
 *     has already validated the id, so echoing it cannot leak data
 *     and silently dropping it would make the response useless.
 *   - Runtime errors collapse to `service_unavailable` unless they carry a
 *     write-contract code (see `WRITE_ERROR_TO_RPC`); request
 *     shape errors collapse to `invalid_request`; policy denials
 *     collapse to `permission_denied`.  No raw upstream detail,
 *     `cause`, path, credential label, or note corpus data crosses
 *     the boundary.
 *   - The active authorization policy defaults to the closed
 *     readOnly profile.  Callers that need to inject a different
 *     policy (e.g. tests) can pass an explicit `policy` argument;
 *     the parser, the method union, and the dispatcher do not
 *     change either way.
 *
 * The entire body is wrapped in a top-level categorical boundary so
 * any unexpected error from a hostile request Proxy / getter is
 * normalised to a categorical envelope with a safe id — never a raw
 * throw crossing the handler boundary.
 */
type RpcHandlerResponse<T extends RpcRequest> = T extends RpcNotesSearchRequest
  ? RpcResponseEnvelope
  : RpcAnyResponseEnvelope;

export interface RpcHandlerOptions {
  /** Use the raw-body bound only after the daemon has verified and attached a body. */
  readonly bodyPath?: boolean;
  /**
   * The `notes.get` projection bound for a request that carried `accept`:
   * `min(accept.bodyBytes, RESPONSE_BODY_BYTES)`, computed by the daemon. It applies
   * only to Markdown that can travel as a declared body; Markdown that cannot
   * keeps the single-frame bound. Absent, the projection keeps that bound
   * exactly as before.
   */
  readonly markdownBodyBytes?: number;
  /**
   * Absolute deadline for this request, set by the server that
   * dispatched it. A read that parks for the large row slot waits against this
   * rather than starting a fresh budget when it parks. Absent: the runtime's own
   * deadline, or the default wait.
   */
  readonly requestDeadline?: number;
  /**
   * Extends the dispatching server's request race by `budgetMs` from now. A
   * read knows its row only after the snapshot, so only then can its clock be
   * sized by the note rather than by the transport maximum. Absent: the
   * server's original race stands.
   */
  readonly extendRequestDeadline?: (budgetMs: number) => void;
}

export async function handleRpcRequest<T extends RpcRequest>(
  request: T,
  runtime: RpcHandlerRuntimeLike,
  policy: ServicePolicy = DEFAULT_READ_ONLY_POLICY,
  options: RpcHandlerOptions = {},
): Promise<RpcHandlerResponse<T>> {
  // Safe-id extraction MUST come first: any later failure must echo
  // back something categorical, and the id itself may be hostile.
  // We extract id here so the categorical wrapper below sees a
  // pre-resolved value (already empty-fallback on hostile input).
  const id = extractRequestId(request);
  const markdownBodyBytes = normaliseMarkdownBodyBytes(options.markdownBodyBytes);
  try {
    const structural = validateRequestStructurally(
      request,
      options.bodyPath === true ? REQUEST_BODY_BYTES : STAGE5_RPC_LIMITS.maxContentBytes,
    );
    if (structural.kind === "ok") {
      // Negotiation is deliberately runtime- and policy-independent.
      if (structural.request.method === "notes.capabilities") {
        return runNotesCapabilities(id) as unknown as RpcHandlerResponse<T>;
      }
      // Global operations have no note-specific context.  They still
      // consult an attached evaluator with the empty context, which lets
      // settings defaults decide whether the request is admitted.
      if (
        structural.request.method === "notes.search" ||
        structural.request.method === "notes.status" ||
        structural.request.method === "notes.list_notebooks" ||
        structural.request.method === "notes.path_diagnostic" ||
        structural.request.method === "notes.sync" ||
        policy.evaluator === undefined
      ) {
        const authorization = authorizeServiceMethod(policy, structural.request.method);
        if (!authorization.allowed) {
          return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
        }
        return (await runAuthorizedRpcMethod(
          structural.request,
          runtime,
          id,
          markdownBodyBytes,
          options.requestDeadline,
          options.extendRequestDeadline,
        )) as unknown as RpcHandlerResponse<T>;
      }

      // Notebook paths for this request, taken on first need: a decision that
      // needs no path (a notebook-less create) must not
      // depend on the hierarchy being listable. A snapshot that cannot be
      // listed or built is an availability failure, not a malformed request.
      const notebookPaths = createNotebookPathSource(runtime);

      if (structural.request.method === "notes.get") {
        if ("id" in structural.request.params) {
          const resolved = await resolveNoteSettingsContext(
            structural.request.params.id,
            runtime,
            notebookPaths,
          );
          if (!resolved.ok)
            return buildErrorEnvelope(
              id,
              idFormRefusalCode(resolved.code),
            ) as unknown as RpcHandlerResponse<T>;
          if (!authorizeEveryContext(policy, "notes.get", resolved.contexts)) {
            return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
          }
          return (await runNotesGet(
            structural.request,
            runtime,
            id,
            {
              note: resolved.note,
              basis: resolved.basis,
              // Same code the id form's own authorization failure answers with.
              refusal: "permission_denied",
            },
            markdownBodyBytes,
            options.requestDeadline,
            notebookPaths,
            options.extendRequestDeadline,
          )) as unknown as RpcHandlerResponse<T>;
        }
        const target = exactNotePathInput(structural.request.params);
        const parsedPath = parseExactNotePath(target);
        const context =
          parsedPath.notebookPath === undefined
            ? { noteTitle: parsedPath.noteTitle }
            : { notebookPath: parsedPath.notebookPath, noteTitle: parsedPath.noteTitle };
        const authorization = authorizeServiceMethod(policy, "notes.get", context);
        if (!authorization.allowed)
          return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
        const snapshot = await notebookPaths();
        if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT)
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        const resolution = await resolveNotesGetPath(structural.request.params, runtime);
        if (!resolution.ok)
          return buildErrorEnvelope(id, resolution.code) as unknown as RpcHandlerResponse<T>;
        // Authorizing the caller-supplied path is not enough on its own: the
        // resolver may accept a candidate on search metadata alone. Re-derive
        // the resolved note's ACTUAL notebook context (the same trusted lookup
        // the id form uses) and authorize that too before any content read.
        const actual = await resolveNoteSettingsContext(resolution.id, runtime, notebookPaths);
        if (!actual.ok)
          return buildErrorEnvelope(id, actual.code) as unknown as RpcHandlerResponse<T>;
        if (!authorizeEveryContext(policy, "notes.get", actual.contexts)) {
          // The claimed path passed. Match a missing path's envelope; the
          // resolved metadata and membership probes can still take longer.
          return buildErrorEnvelope(id, "not_found") as unknown as RpcHandlerResponse<T>;
        }
        const pathRequest = objectCreate(null) as Record<string, unknown>;
        pathRequest.id = id;
        pathRequest.method = "notes.get";
        pathRequest.params = objectFreeze(
          Object.assign(
            objectCreate(null),
            { id: resolution.id },
            structural.request.params.metadataOnly === true ? { metadataOnly: true } : {},
          ),
        );
        return (await runNotesGet(
          objectFreeze(pathRequest) as unknown as RpcNotesGetRequest,
          runtime,
          id,
          // The path form answers a denied resolved note as a missing path.
          { note: actual.note, basis: actual.basis, refusal: "not_found" },
          markdownBodyBytes,
          options.requestDeadline,
          notebookPaths,
          options.extendRequestDeadline,
        )) as unknown as RpcHandlerResponse<T>;
      }

      if (structural.request.method === "notes.create") {
        const context = await resolveCreateSettingsContext(
          structural.request.params.notebookId,
          runtime,
          notebookPaths,
        );
        if (!context.ok)
          return buildErrorEnvelope(id, context.code) as unknown as RpcHandlerResponse<T>;
        const authorization = authorizeServiceMethod(policy, "notes.create", context.context);
        if (!authorization.allowed) {
          return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
        }
        return (await runNotesCreate(
          structural.request,
          runtime,
          id,
        )) as unknown as RpcHandlerResponse<T>;
      }

      if (structural.request.method === "notes.delete") {
        const target = exactNotePathInput(structural.request.params);
        const parsedPath = parseExactNotePath(target);
        const settingsContext =
          parsedPath.notebookPath === undefined
            ? { noteTitle: parsedPath.noteTitle }
            : { notebookPath: parsedPath.notebookPath, noteTitle: parsedPath.noteTitle };
        const authorization = authorizeServiceMethod(policy, "notes.delete", settingsContext);
        if (!authorization.allowed) {
          return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
        }
        const snapshot = await notebookPaths();
        if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT)
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        return (await runNotesDelete(
          structural.request,
          runtime,
          id,
          // The path authorization above covered only what the caller claimed.
          // Re-authorize the note the resolver actually produced, over every
          // notebook it is attached to, before anything is mutated.
          async (noteId) => {
            const actual = await resolveNoteSettingsContext(noteId, runtime, notebookPaths);
            if (!actual.ok)
              return actual.code === "service_unavailable" ? "unavailable" : "not_found";
            // Refusal matches a missing path's envelope. Resolving the note and
            // checking its metadata and membership can still take longer.
            return authorizeEveryContext(policy, "notes.delete", actual.contexts)
              ? "allow"
              : "not_found";
          },
        )) as unknown as RpcHandlerResponse<T>;
      }

      if (structural.request.method === "notes.locked_note_proof") {
        if (!authorizeServiceMethod(policy, "notes.locked_note_proof").allowed) {
          return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
        }
        const target = exactNotePathInput(structural.request.params);
        const resolver = runtime.resolveNotePath;
        if (resolver === undefined) {
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        }
        // Authorize on the parsed path BEFORE any lookup: resolving first
        // would let a denied caller distinguish a missing note (not_found)
        // from an existing one (permission_denied).
        let parsedPath: ReturnType<typeof parseExactNotePath>;
        try {
          parsedPath = parseExactNotePath(target);
        } catch {
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        }
        const settingsContext =
          parsedPath.notebookPath === undefined
            ? { noteTitle: parsedPath.noteTitle }
            : { notebookPath: parsedPath.notebookPath, noteTitle: parsedPath.noteTitle };
        for (const method of ["notes.get", "notes.update", "notes.delete"] as const) {
          if (!authorizeServiceMethod(policy, method, settingsContext).allowed) {
            return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
          }
        }
        const snapshot = await notebookPaths();
        if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT)
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        let resolution: ExactNotePathResolution;
        try {
          resolution = await reflectApply(resolver, runtime, [target]);
        } catch (error) {
          if (error instanceof ExactNotePathError && error.code === "not_found") {
            return buildErrorEnvelope(id, "not_found") as unknown as RpcHandlerResponse<T>;
          }
          return buildErrorEnvelope(id, "service_unavailable") as unknown as RpcHandlerResponse<T>;
        }
        const actual = await resolveNoteSettingsContext(resolution.id, runtime, notebookPaths);
        if (!actual.ok)
          return buildErrorEnvelope(id, actual.code) as unknown as RpcHandlerResponse<T>;
        for (const method of ["notes.get", "notes.update", "notes.delete"] as const) {
          if (!authorizeEveryContext(policy, method, actual.contexts)) {
            // The claimed path passed. Refusal matches a missing path by
            // status and side effects, not elapsed time: membership and policy
            // checks do more work than a missing-note lookup.
            return buildErrorEnvelope(id, "not_found") as unknown as RpcHandlerResponse<T>;
          }
        }
        return (await runLockedNoteProof(
          structural.request,
          runtime,
          id,
          resolution,
        )) as unknown as RpcHandlerResponse<T>;
      }

      // Only the two id-keyed write methods reach this block. Operator
      // methods are already refused as `invalid_request` by the structural
      // allowlist above (they must be indistinguishable from unknown
      // methods), so this guard is what narrows the union to requests that
      // carry `params.id` — it is the narrowing, not a second refusal.
      if (
        structural.request.method !== "notes.append" &&
        structural.request.method !== "notes.update"
      ) {
        return buildErrorEnvelope(id, "invalid_request") as unknown as RpcHandlerResponse<T>;
      }
      const resolved = await resolveNoteSettingsContext(
        structural.request.params.id,
        runtime,
        notebookPaths,
      );
      if (!resolved.ok)
        return buildErrorEnvelope(
          id,
          idFormRefusalCode(resolved.code),
        ) as unknown as RpcHandlerResponse<T>;
      if (!authorizeEveryContext(policy, structural.request.method, resolved.contexts)) {
        return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
      }
      if (structural.request.method === "notes.update") {
        // A move is also a write INTO the destination notebook, which the
        // source note's context never covers.  Resolve the destination and
        // apply the same deny-wins rule; an unresolvable destination fails
        // closed rather than being skipped.
        const destinationId = readOwnStringField(
          structural.request.params.patch as unknown as Record<string, unknown>,
          "notebookId",
        );
        if (destinationId !== undefined) {
          const snapshot = await notebookPaths();
          if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT) {
            return buildErrorEnvelope(
              id,
              "service_unavailable",
            ) as unknown as RpcHandlerResponse<T>;
          }
          const destinationPath = await resolveNotebookPathById(runtime, destinationId, snapshot);
          if (destinationPath === undefined) {
            return buildErrorEnvelope(id, "not_found") as unknown as RpcHandlerResponse<T>;
          }
          const noteTitle = readOwnStringField(resolved.note, "title");
          if (
            noteTitle === undefined ||
            !authorizeServiceMethod(policy, "notes.update", {
              notebookPath: destinationPath,
              noteTitle,
            }).allowed
          ) {
            return buildErrorEnvelope(id, "permission_denied") as unknown as RpcHandlerResponse<T>;
          }
        }
      }
      if (structural.request.method === "notes.append") {
        return (await runNotesAppend(
          structural.request,
          runtime,
          id,
        )) as unknown as RpcHandlerResponse<T>;
      }
      return (await runNotesUpdate(
        structural.request,
        runtime,
        id,
      )) as unknown as RpcHandlerResponse<T>;
    }
    return buildErrorEnvelope(id, structural.code) as unknown as RpcHandlerResponse<T>;
  } catch {
    // The two helpers above are themselves hardened, but a hostile
    // Proxy / getter may still raise from a path the defence did not
    // cover.  Treat any such escape as a structural request failure.
    return buildErrorEnvelope(id, "invalid_request") as unknown as RpcHandlerResponse<T>;
  }
}

// ---------------------------------------------------------------------------
// Request validation — defence in depth.
// ---------------------------------------------------------------------------

type StructuralCheck =
  | { readonly kind: "ok"; readonly request: RpcRequest }
  | { readonly kind: "err"; readonly code: "invalid_request" };

/**
 * Re-narrow a (possibly hostile) `RpcRequest` to the closed
 * `RpcNotesSearchRequest` shape.  Any deviation is reported as
 * `invalid_request` so the response envelope cannot smuggle a
 * different method type past the boundary.  Never reads or echoes
 * the request value into the error.
 *
 * Field reads go through `Reflect`-safe, own-property-only access
 * (descriptor-inspected) so a hostile Proxy / getter cannot
 * substitute code or trigger a side effect.  The reconstructed
 * request / params are built with `objectCreate(null, ...)` +
 * captured `objectFreeze`, never with object literals that would
 * carry an `Object.prototype` link.
 */
function validateRequestStructurally(input: unknown, maxContentBytes: number): StructuralCheck {
  if (input === null || typeof input !== "object" || arrayIsArray(input)) {
    return { kind: "err", code: "invalid_request" };
  }
  const record = input as Record<string, unknown>;

  // Each accessor is itself defensive: it accepts an own DATA
  // descriptor only and refuses getters / inherited fields.  A
  // hostile `input.method = { get() { ... } }` shape is rejected
  // before the getter runs.
  const rawMethod = readOwnStringField(record, "method");
  if (
    rawMethod !== "notes.search" &&
    rawMethod !== "notes.status" &&
    rawMethod !== "notes.list_notebooks" &&
    rawMethod !== "notes.get" &&
    rawMethod !== "notes.create" &&
    rawMethod !== "notes.append" &&
    rawMethod !== "notes.update" &&
    rawMethod !== "notes.delete" &&
    rawMethod !== "notes.locked_note_proof" &&
    rawMethod !== "notes.path_diagnostic" &&
    rawMethod !== "notes.sync" &&
    rawMethod !== "notes.capabilities"
  ) {
    return { kind: "err", code: "invalid_request" };
  }

  const rawParams = readOwnObjectField(record, "params");
  if (rawParams === undefined) {
    return { kind: "err", code: "invalid_request" };
  }
  const paramKeys = Object.keys(rawParams);
  let params: Record<string, unknown>;
  if (rawMethod === "notes.search") {
    if (!hasExactKeys(paramKeys, ["query"])) return { kind: "err", code: "invalid_request" };
    const rawQuery = readOwnStringField(rawParams, "query");
    if (rawQuery === undefined) return { kind: "err", code: "invalid_request" };
    params = objectCreate(null) as Record<string, unknown>;
    params.query = rawQuery;
  } else if (rawMethod === "notes.get") {
    const metadataOnlyKey = paramKeys.includes("metadataOnly");
    const selectorKeys = metadataOnlyKey
      ? paramKeys.filter((key) => key !== "metadataOnly")
      : paramKeys;
    if (metadataOnlyKey && rawParams.metadataOnly !== true) {
      return { kind: "err", code: "invalid_request" };
    }
    if (hasExactKeys(selectorKeys, ["id"])) {
      const rawNoteId = readOwnStringField(rawParams, "id");
      if (!isBoundedRpcIdentifier(rawNoteId)) return { kind: "err", code: "invalid_request" };
      params = objectCreate(null) as Record<string, unknown>;
      params.id = rawNoteId;
    } else {
      const hasPath = hasExactKeys(selectorKeys, ["path"]);
      const hasExplicit =
        hasExactKeys(selectorKeys, ["noteTitle"]) ||
        hasExactKeys(selectorKeys, ["notebookPath", "noteTitle"]);
      if (!hasPath && !hasExplicit) return { kind: "err", code: "invalid_request" };
      const candidate = rawParams as unknown as RpcNotesDeleteRequest["params"];
      try {
        const target = exactNotePathInput(candidate);
        parseExactNotePath(target);
        params = objectCreate(null) as Record<string, unknown>;
        if (typeof target === "string") params.path = target;
        else {
          params.noteTitle = target.noteTitle;
          if (target.notebookPath !== undefined) params.notebookPath = target.notebookPath;
        }
      } catch {
        return { kind: "err", code: "invalid_request" };
      }
    }
    if (metadataOnlyKey) params.metadataOnly = true;
  } else if (rawMethod === "notes.create") {
    const allowedCreateShapes: ReadonlyArray<ReadonlyArray<string>> = [
      ["title", "content"],
      ["title", "content", "notebookId"],
      ["title", "content", "listKind"],
      ["title", "content", "notebookId", "listKind"],
    ];
    let createShapeMatched = false;
    for (const shape of allowedCreateShapes) {
      if (hasExactKeys(paramKeys, shape)) {
        createShapeMatched = true;
        break;
      }
    }
    if (!createShapeMatched) return { kind: "err", code: "invalid_request" };
    const rawTitle = readOwnStringField(rawParams, "title");
    const rawContent = readOwnStringField(rawParams, "content");
    if (
      rawTitle === undefined ||
      rawTitle.length === 0 ||
      // Owner ruling: a title is not size-limited below Notesnook. The frame
      // that carries it is the only bound (a title travels inline, never in a
      // body), so this is framing, not a title rule.
      rawTitle.length > RPC_FRAME_BYTES ||
      bufferByteLength(rawTitle, "utf8") > RPC_FRAME_BYTES ||
      hasControlCharacter(rawTitle) ||
      rawContent === undefined ||
      rawContent.length === 0 ||
      rawContent.length > maxContentBytes ||
      bufferByteLength(rawContent, "utf8") > maxContentBytes ||
      hasDisallowedControlCharacter(rawContent)
    ) {
      return { kind: "err", code: "invalid_request" };
    }
    params = objectCreate(null) as Record<string, unknown>;
    params.title = rawTitle;
    params.content = rawContent;
    if (paramKeys.includes("notebookId")) {
      const rawNotebookId = readOwnStringField(rawParams, "notebookId");
      if (
        rawNotebookId === undefined ||
        rawNotebookId.length === 0 ||
        rawNotebookId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        bufferByteLength(rawNotebookId, "utf8") > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
        hasControlCharacter(rawNotebookId)
      ) {
        return { kind: "err", code: "invalid_request" };
      }
      params.notebookId = rawNotebookId;
    }
    if (paramKeys.includes("listKind")) {
      const rawListKind = readOwnStringField(rawParams, "listKind");
      if (rawListKind !== "simple-checklist" && rawListKind !== "task-list") {
        return { kind: "err", code: "invalid_request" };
      }
      params.listKind = rawListKind;
    }
  } else if (rawMethod === "notes.append") {
    const allowedAppendShapes: ReadonlyArray<ReadonlyArray<string>> = [
      ["id", "markdownFragment", "expectedRevision"],
      ["id", "markdownFragment", "expectedRevision", "listKind"],
    ];
    let appendShapeMatched = false;
    for (const shape of allowedAppendShapes) {
      if (hasExactKeys(paramKeys, shape)) {
        appendShapeMatched = true;
        break;
      }
    }
    if (!appendShapeMatched) return { kind: "err", code: "invalid_request" };
    const rawNoteId = readOwnStringField(rawParams, "id");
    const rawFragment = readOwnStringField(rawParams, "markdownFragment");
    const rawRevision = readOwnStringField(rawParams, "expectedRevision");
    if (
      !isBoundedRpcIdentifier(rawNoteId) ||
      rawFragment === undefined ||
      rawFragment.length === 0 ||
      rawFragment.length > maxContentBytes ||
      bufferByteLength(rawFragment, "utf8") > maxContentBytes ||
      hasDisallowedControlCharacter(rawFragment) ||
      !isRevisionToken(rawRevision)
    ) {
      return { kind: "err", code: "invalid_request" };
    }
    params = objectCreate(null) as Record<string, unknown>;
    params.id = rawNoteId;
    params.markdownFragment = rawFragment;
    params.expectedRevision = rawRevision;
    if (paramKeys.includes("listKind")) {
      const rawListKind = readOwnStringField(rawParams, "listKind");
      if (rawListKind !== "simple-checklist" && rawListKind !== "task-list") {
        return { kind: "err", code: "invalid_request" };
      }
      params.listKind = rawListKind;
    }
  } else if (rawMethod === "notes.update") {
    if (!hasExactKeys(paramKeys, ["id", "expectedRevision", "patch"])) {
      return { kind: "err", code: "invalid_request" };
    }
    const rawNoteId = readOwnStringField(rawParams, "id");
    const rawRevision = readOwnStringField(rawParams, "expectedRevision");
    const rawPatch = readOwnObjectField(rawParams, "patch");
    if (
      !isBoundedRpcIdentifier(rawNoteId) ||
      !isRevisionToken(rawRevision) ||
      rawPatch === undefined
    ) {
      return { kind: "err", code: "invalid_request" };
    }

    const patchKeys = Object.keys(rawPatch);
    if (patchKeys.length === 0) return { kind: "err", code: "invalid_request" };
    const patch = objectCreate(null) as Record<string, unknown>;
    for (const key of patchKeys) {
      if (
        key !== "title" &&
        key !== "content" &&
        key !== "notebookId" &&
        key !== "tags" &&
        key !== "pinned" &&
        key !== "favorite" &&
        key !== "listKind"
      ) {
        return { kind: "err", code: "invalid_request" };
      }
      const value = readOwnDataField(rawPatch, key);
      if (value === undefined) return { kind: "err", code: "invalid_request" };
      if (key === "title") {
        // Framing only: the title travels in the request frame.
        if (!isBoundedRpcText(value, RPC_FRAME_BYTES)) {
          return { kind: "err", code: "invalid_request" };
        }
      } else if (key === "content") {
        if (!isBoundedRpcContent(value, maxContentBytes)) {
          return { kind: "err", code: "invalid_request" };
        }
      } else if (key === "notebookId") {
        if (!isBoundedRpcIdentifier(value)) return { kind: "err", code: "invalid_request" };
      } else if (key === "tags") {
        const cleanTags = normaliseRpcTags(value);
        if (cleanTags === undefined) return { kind: "err", code: "invalid_request" };
        patch.tags = cleanTags;
        continue;
      } else if (key === "listKind") {
        if (value !== "simple-checklist" && value !== "task-list") {
          return { kind: "err", code: "invalid_request" };
        }
      } else if (typeof value !== "boolean") {
        return { kind: "err", code: "invalid_request" };
      }
      patch[key] = value;
    }
    objectFreeze(patch);
    params = objectCreate(null) as Record<string, unknown>;
    params.id = rawNoteId;
    params.expectedRevision = rawRevision;
    params.patch = patch;
  } else if (
    rawMethod === "notes.delete" ||
    rawMethod === "notes.locked_note_proof" ||
    rawMethod === "notes.path_diagnostic"
  ) {
    const hasPath = hasExactKeys(paramKeys, ["path"]);
    const hasExplicitTitle =
      hasExactKeys(paramKeys, ["noteTitle"]) ||
      hasExactKeys(paramKeys, ["notebookPath", "noteTitle"]);
    if (!hasPath && !hasExplicitTitle) {
      return { kind: "err", code: "invalid_request" };
    }
    params = objectCreate(null) as Record<string, unknown>;
    if (hasPath) {
      const rawPath = readOwnStringField(rawParams, "path");
      if (!isBoundedRpcText(rawPath, STAGE5_RPC_LIMITS.maxQueryBytes)) {
        return { kind: "err", code: "invalid_request" };
      }
      params.path = rawPath;
    } else {
      const rawTitle = readOwnStringField(rawParams, "noteTitle");
      const rawNotebookPath = readOwnStringField(rawParams, "notebookPath");
      if (
        !isBoundedRpcText(rawTitle, STAGE5_RPC_LIMITS.maxTitleBytes) ||
        (paramKeys.length === 2 &&
          !isBoundedRpcText(rawNotebookPath, STAGE5_RPC_LIMITS.maxQueryBytes))
      ) {
        return { kind: "err", code: "invalid_request" };
      }
      params.noteTitle = rawTitle;
      if (paramKeys.length === 2) params.notebookPath = rawNotebookPath;
    }
  } else if (rawMethod === "notes.sync") {
    if (!hasExactKeys(paramKeys, [])) return { kind: "err", code: "invalid_request" };
    params = objectCreate(null) as Record<string, unknown>;
  } else {
    if (!hasExactKeys(paramKeys, [])) return { kind: "err", code: "invalid_request" };
    params = objectCreate(null) as Record<string, unknown>;
  }
  objectFreeze(params);

  const request = objectFreeze(
    objectCreate(null, {
      id: {
        value: readOwnStringField(record, "id") ?? "",
        enumerable: true,
        configurable: false,
        writable: false,
      },
      method: {
        value: rawMethod as RpcMethod,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      params: { value: params, enumerable: true, configurable: false, writable: false },
    }) as unknown as RpcRequest,
  );
  return { kind: "ok", request };
}

function hasExactKeys(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  return expected.every((key) => actual.includes(key));
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Markdown fragments may contain structural whitespace; other controls remain invalid. */
function hasDisallowedControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const revisionTokenPattern = /^rev_[0-9a-f]{32}$/;
/**
 * Every write-contract code and the RPC category it crosses the boundary as.
 * Typed as a full Record so a new `NotesnookWriteErrorCode` without a row fails
 * tsc. Errors whose own `code` is not in this table stay `service_unavailable`.
 */
const WRITE_ERROR_TO_RPC: Readonly<Record<NotesnookWriteErrorCode, RpcErrorCode>> = objectFreeze({
  invalid_input: "invalid_request",
  too_large: "too_large",
  unsupported_content: "unsupported_content",
  unsupported_patch_field: "invalid_request",
  stale_revision: "stale_revision",
  conflict: "conflict",
  vault_locked: "vault_locked",
  sync_failed: "sync_failed",
  sync_required: "sync_required",
  local_sync_marker_failed: "local_sync_marker_failed",
});

function isRevisionToken(value: string | undefined): value is string {
  return value !== undefined && revisionTokenPattern.test(value);
}

function isBoundedRpcText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxBytes &&
    bufferByteLength(value, "utf8") <= maxBytes &&
    !hasControlCharacter(value)
  );
}

/** Note content is multi-line Markdown: tab/LF/CR are allowed, other controls are not. */
function isBoundedRpcContent(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxBytes &&
    bufferByteLength(value, "utf8") <= maxBytes &&
    !hasDisallowedControlCharacter(value)
  );
}

function isBoundedRpcIdentifier(value: unknown): value is string {
  return isBoundedRpcText(value, STAGE5_RPC_LIMITS.maxIdentifierBytes);
}

function readOwnDataField(record: Record<string, unknown>, key: string): unknown | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

/**
 * A cheap size signal for the stored document, read without trusting it.
 *
 * The projection is the only thing that can say whether a note fits, and finding
 * that out costs a full decode. A read that is going to be sent to the worker
 * anyway is sent there before decoding rather than after: this measures the
 * stored field's length, which is an upper bound on the decode's input and needs
 * no parsing. A hostile or unusual envelope reports 0, which keeps it on the
 * main thread, where the existing refusal paths already handle it.
 */
function storedDocumentChars(envelope: unknown): number {
  if (typeof envelope !== "object" || envelope === null) return 0;
  try {
    const data = readOwnDataField(envelope as Record<string, unknown>, "data");
    return typeof data === "string" ? data.length : 0;
  } catch {
    return 0;
  }
}

/**
 * UTF-8 byte length of the envelope's `data` field, or 0 when it has none.
 * Used to derive this read's time budgets: decode cost is roughly linear in
 * the stored bytes, so the deadline scales with this measure.
 */
function storedDocumentBytes(envelope: unknown): number {
  if (typeof envelope !== "object" || envelope === null) return 0;
  try {
    const data = readOwnDataField(envelope as Record<string, unknown>, "data");
    return typeof data === "string" ? bufferByteLength(data, "utf8") : 0;
  } catch {
    return 0;
  }
}

function normaliseRpcTags(value: unknown): readonly string[] | undefined {
  try {
    if (!arrayIsArray(value)) return undefined;
    const lengthDescriptor = objectGetOwnPropertyDescriptor(value, "length");
    if (
      lengthDescriptor === undefined ||
      !("value" in lengthDescriptor) ||
      typeof lengthDescriptor.value !== "number" ||
      !numberIsFinite(lengthDescriptor.value) ||
      mathFloor(lengthDescriptor.value) !== lengthDescriptor.value ||
      lengthDescriptor.value <= 0 ||
      lengthDescriptor.value > 16
    ) {
      return undefined;
    }
    const tags: string[] = [];
    for (let index = 0; index < lengthDescriptor.value; index += 1) {
      const entry = readOwnDataField(value as unknown as Record<string, unknown>, String(index));
      if (!isBoundedRpcIdentifier(entry)) return undefined;
      tags.push(entry);
    }
    objectSetPrototypeOf(tags, null);
    return objectFreeze(tags);
  } catch {
    return undefined;
  }
}

function mapRuntimeError(error: unknown, id: string): RpcAnyResponseEnvelope | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return undefined;
  }
  const code = readOwnStringField(error as Record<string, unknown>, "code");
  if (
    code === undefined ||
    objectGetOwnPropertyDescriptor(WRITE_ERROR_TO_RPC, code) === undefined
  ) {
    return undefined;
  }
  return buildErrorEnvelope(id, WRITE_ERROR_TO_RPC[code as NotesnookWriteErrorCode]);
}

async function runAuthorizedRpcMethod(
  request: RpcRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
  markdownBodyBytes?: number,
  requestDeadline?: number,
  extendRequestDeadline?: (budgetMs: number) => void,
): Promise<RpcAnyResponseEnvelope> {
  switch (request.method) {
    case "notes.capabilities":
      return runNotesCapabilities(id);
    case "notes.search":
      return runNotesSearch(request, runtime, id);
    case "notes.status":
      return runNotesStatus(request, runtime, id);
    case "notes.list_notebooks":
      return runNotesListNotebooks(request, runtime, id);
    case "notes.get":
      return runNotesGet(
        request,
        runtime,
        id,
        undefined,
        markdownBodyBytes,
        requestDeadline,
        undefined,
        extendRequestDeadline,
      );
    case "notes.create":
      return runNotesCreate(request, runtime, id);
    case "notes.append":
      return runNotesAppend(request, runtime, id);
    case "notes.update":
      return runNotesUpdate(request, runtime, id);
    case "notes.delete":
      return runNotesDelete(request, runtime, id);
    case "notes.locked_note_proof":
      return runLockedNoteProof(request, runtime, id);
    case "notes.path_diagnostic":
      return runPathDiagnostic(request, runtime, id);
    case "notes.sync":
      return runNotesSync(request, runtime, id);
    // T04 — the MCP endpoint does not reach this branch for operator
    // methods: the structural allowlist refuses them with
    // `invalid_request` first, and the check above refuses them again
    // if that allowlist is ever widened.  Kept as the final
    // defence-in-depth refusal.
    case "notes.get-view":
    case "notes.edit-preimage":
    case "notes.apply-edit":
    case "notes.apply-undo":
    case "notes.operation-status":
    case "notes.operation-list":
    case "notes.approve-upload":
    case "notes.browse":
    case "notes.search-operator":
    case "notes.edit-census":
    case "notes.resolve-conflict":
    case "notes.inspect-conflict":
    case "notes.abandon-resolve":
      return buildErrorEnvelope(id, "permission_denied");
  }
}

type SettingsContextResolution =
  | {
      readonly ok: true;
      readonly contexts: readonly ServicePolicySettingsContext[];
      readonly note: Record<string, unknown>;
      readonly basis: AuthorisationBasis;
    }
  | { readonly ok: false; readonly code: "not_found" | "service_unavailable" };

/**
 * An id-form request reaches the policy only after the note is looked up, so
 * a note-specific `not_found` would tell a caller whether an id exists before
 * authorization. Every note lookup refusal becomes `permission_denied`;
 * only the daemon-wide notebook snapshot and a missing lookup capability stay
 * `service_unavailable`. Refused requests have no side effects, while elapsed
 * time can still differ because a found note needs membership probes.
 */
function idFormRefusalCode(
  code: "not_found" | "service_unavailable",
): "permission_denied" | "service_unavailable" {
  return code === "not_found" ? "permission_denied" : code;
}

async function resolveNoteSettingsContext(
  noteId: string,
  runtime: RpcHandlerRuntimeLike,
  notebookPaths: NotebookPathSource,
): Promise<SettingsContextResolution> {
  // The notebook hierarchy is daemon-wide state, so it is resolved before the
  // note is looked up.  An unavailable snapshot then answers the same way for
  // every id-form request -- an existing note and an unknown one alike -- and
  // keeps `service_unavailable` meaning "retry", instead of turning an outage
  // into a refusal whose shape depends on whether the note exists.
  const snapshot = await notebookPaths();
  if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT) {
    return { ok: false, code: "service_unavailable" };
  }

  const fn = readRuntimeMethod(runtime, "noteMetadata");
  if (fn === undefined) return { ok: false, code: "service_unavailable" };

  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [noteId]);
  } catch {
    // The production runtime wraps every read-only metadata lookup failure
    // generically (`service-runtime.ts`), so this handler cannot distinguish a
    // per-note failure from a daemon-wide one. Refusing both like a missing
    // note is the deliberate trade: a transient lookup failure becomes
    // indistinguishable from an absent note on this route. An oracle that
    // answers "this id exists" is the worse of the two.
    return { ok: false, code: "not_found" };
  }
  if (raw === undefined) return { ok: false, code: "not_found" };
  const note = normaliseNoteMetadata(raw);
  // A malformed record is refused like a missing note.
  if (note === undefined) return { ok: false, code: "not_found" };

  const rawRecord = raw as Record<string, unknown>;
  const noteTitle = readOwnStringField(note, "title");
  if (noteTitle === undefined) return { ok: false, code: "not_found" };

  // The authoritative set of directly-attached notebooks.  `notebookId`
  // stays supported for metadata that only ever carried one; a present but
  // malformed set is a refusal, never a reason to fall back to it.
  const enumerated = readOwnIdArrayField(rawRecord, "notebookIds");
  if (enumerated.kind === "invalid") return { ok: false, code: "not_found" };
  const singleNotebookId = readOwnStringField(note, "notebookId");
  const notebookIds =
    enumerated.kind === "present"
      ? enumerated.ids
      : singleNotebookId === undefined
        ? []
        : [singleNotebookId];

  if (notebookIds.length === 0) {
    // A note is treated as living in the reserved `<root>` context only
    // when the projection POSITIVELY confirmed it belongs to no
    // notebook.  A missing notebook id without that confirmation
    // (lookup unavailable, capped, or incomplete) stays `not_found`.
    // The flag is read from the raw record, never from the normalised
    // note, so it cannot leak into the client-visible response.
    if (readOwnBooleanField(rawRecord, "notebookAbsenceConfirmed") !== true) {
      return { ok: false, code: "not_found" };
    }
    const basis = authorisationBasis(rawRecord, noteTitle, []);
    return { ok: true, contexts: [{ noteTitle }], note, basis };
  }

  // Fail closed when the enumeration could not be trusted as the whole set:
  // authorizing over a partial set silently skips a denied notebook.
  if (readOwnBooleanField(rawRecord, "notebookMembershipComplete") === false) {
    return { ok: false, code: "not_found" };
  }

  const contexts: ServicePolicySettingsContext[] = [];
  const resolvedNotebookPaths: string[] = [];
  for (const notebookId of notebookIds) {
    const notebookPath = await resolveNotebookPathById(runtime, notebookId, snapshot);
    if (notebookPath === undefined || hasControlCharacter(notebookPath)) {
      return { ok: false, code: "not_found" };
    }
    resolvedNotebookPaths.push(notebookPath);
    contexts.push({ notebookPath, noteTitle });
  }
  const basis = authorisationBasis(rawRecord, noteTitle, resolvedNotebookPaths);
  return { ok: true, contexts, note, basis };
}

/**
 * The metadata values an authorization decision rests on, reduced to
 * comparable scalars. `notes.get` authorizes on one read and then reads the
 * note again as a snapshot; if any of these differ between the two, the
 * decision no longer describes the note being returned.
 */
type AuthorisationBasis = Readonly<{
  noteTitle: string;
  /** Order-independent: authorization is deny-wins over the whole set. */
  resolvedNotebookPaths: string;
  notebookId: string | undefined;
  /** Order-independent: authorization is deny-wins over the whole set. */
  notebookIds: string | undefined;
  notebookMembershipComplete: boolean | undefined;
  notebookAbsenceConfirmed: boolean | undefined;
  locked: boolean | undefined;
}>;

function normaliseOrderIndependentSet(values: readonly string[]): string {
  // Notebook ids and resolved paths reject control characters, so newline is
  // an unambiguous separator after sorting.
  return [...values].sort().join("\n");
}

function authorisationBasis(
  record: Record<string, unknown>,
  noteTitle: string,
  resolvedNotebookPaths: readonly string[],
): AuthorisationBasis {
  const enumerated = readOwnIdArrayField(record, "notebookIds");
  return objectFreeze({
    noteTitle,
    resolvedNotebookPaths: normaliseOrderIndependentSet(resolvedNotebookPaths),
    notebookId: readOwnStringField(record, "notebookId"),
    notebookIds:
      enumerated.kind === "absent"
        ? undefined
        : enumerated.kind === "invalid"
          ? "\u0000invalid"
          : normaliseOrderIndependentSet(enumerated.ids),
    notebookMembershipComplete: readOwnBooleanField(record, "notebookMembershipComplete"),
    notebookAbsenceConfirmed: readOwnBooleanField(record, "notebookAbsenceConfirmed"),
    locked: readOwnBooleanField(record, "locked"),
  });
}

function sameAuthorisationBasis(a: AuthorisationBasis, b: AuthorisationBasis): boolean {
  return (
    a.noteTitle === b.noteTitle &&
    a.resolvedNotebookPaths === b.resolvedNotebookPaths &&
    a.notebookId === b.notebookId &&
    a.notebookIds === b.notebookIds &&
    a.notebookMembershipComplete === b.notebookMembershipComplete &&
    a.notebookAbsenceConfirmed === b.notebookAbsenceConfirmed &&
    a.locked === b.locked
  );
}

/**
 * Rebuild the policy inputs from the locked note metadata and its locked
 * hierarchy paths. A path missing from that snapshot cannot validate the
 * earlier authorization.
 */
function snapshotAuthorisationBasis(
  record: Record<string, unknown>,
  note: Record<string, unknown>,
  notebookPathSnapshot: unknown,
): AuthorisationBasis | undefined {
  const noteTitle = readOwnStringField(note, "title");
  if (noteTitle === undefined) return undefined;

  const enumerated = readOwnIdArrayField(record, "notebookIds");
  if (enumerated.kind === "invalid") return undefined;
  const singleNotebookId = readOwnStringField(note, "notebookId");
  const notebookIds =
    enumerated.kind === "present"
      ? enumerated.ids
      : singleNotebookId === undefined
        ? []
        : [singleNotebookId];

  if (notebookIds.length === 0) {
    if (readOwnBooleanField(record, "notebookAbsenceConfirmed") !== true) return undefined;
    if (!arrayIsArray(notebookPathSnapshot) || notebookPathSnapshot.length !== 0) return undefined;
    return authorisationBasis(record, noteTitle, []);
  }
  if (readOwnBooleanField(record, "notebookMembershipComplete") === false) return undefined;
  const resolvedNotebookPaths = pathsFromLockedSnapshot(notebookPathSnapshot, notebookIds);
  if (resolvedNotebookPaths === undefined) return undefined;
  return authorisationBasis(record, noteTitle, resolvedNotebookPaths);
}

/** Validate a complete id-to-path mapping before comparing its order-free set. */
function pathsFromLockedSnapshot(
  value: unknown,
  notebookIds: readonly string[],
): readonly string[] | undefined {
  if (!arrayIsArray(value) || value.length !== notebookIds.length) return undefined;
  const pathsById = new Map<string, string>();
  for (const item of value) {
    if (item === null || typeof item !== "object" || arrayIsArray(item)) return undefined;
    const entry = item as Record<string, unknown>;
    const notebookId = readOwnStringField(entry, "notebookId");
    const path = readOwnStringField(entry, "path");
    if (
      notebookId === undefined ||
      !notebookIds.includes(notebookId) ||
      path === undefined ||
      path.length === 0 ||
      hasControlCharacter(path) ||
      pathsById.has(notebookId)
    ) {
      return undefined;
    }
    pathsById.set(notebookId, path);
  }
  if (pathsById.size !== notebookIds.length) return undefined;
  return notebookIds.map((notebookId) => pathsById.get(notebookId)!);
}

/**
 * A note whose context was already authorized for `notes.get`, with the code
 * to refuse with if the snapshot disagrees. That is the code this route's
 * authorization failure already answers with, so a context change between
 * the two reads is indistinguishable from the denial it would have been.
 */
type PreAuthorisedNote = Readonly<{
  note: Record<string, unknown>;
  basis: AuthorisationBasis;
  refusal: "permission_denied" | "not_found";
}>;

type CreateSettingsContextResolution =
  | { readonly ok: true; readonly context: ServicePolicySettingsContext }
  | { readonly ok: false; readonly code: "not_found" | "service_unavailable" };

async function resolveCreateSettingsContext(
  notebookId: string | undefined,
  runtime: RpcHandlerRuntimeLike,
  notebookPaths: NotebookPathSource,
): Promise<CreateSettingsContextResolution> {
  // A notebook-less create has no note-specific context.  The evaluator
  // receives its empty context so the configured default still applies, and
  // no notebook path is needed — so no hierarchy listing is taken.
  if (notebookId === undefined) return { ok: true, context: {} };
  const snapshot = await notebookPaths();
  if (snapshot === UNAVAILABLE_NOTEBOOK_SNAPSHOT) {
    return { ok: false, code: "service_unavailable" };
  }
  const notebookPath = await resolveNotebookPathById(runtime, notebookId, snapshot);
  if (notebookPath === undefined || hasControlCharacter(notebookPath)) {
    return { ok: false, code: "not_found" };
  }
  return { ok: true, context: { notebookPath } };
}

/**
 * Deny-wins across a note's whole notebook membership: a single denying
 * notebook refuses the operation, so enumeration order can never decide the
 * outcome.
 */
function authorizeEveryContext(
  policy: ServicePolicy,
  method: string,
  contexts: readonly ServicePolicySettingsContext[],
): boolean {
  for (const context of contexts) {
    if (!authorizeServiceMethod(policy, method, context).allowed) return false;
  }
  return true;
}

/**
 * Availability sentinel for a notebook snapshot that could not be taken. It is
 * deliberately distinct from `undefined`, which means "this runtime has no
 * listing capability" and keeps the legacy cached-index path.
 */
const UNAVAILABLE_NOTEBOOK_SNAPSHOT = Symbol("unavailable-notebook-snapshot");

/** Notebook paths for one request: taken on first need, then reused. */
type NotebookPathSource = () => Promise<
  NotebookIndex | undefined | typeof UNAVAILABLE_NOTEBOOK_SNAPSHOT
>;

function createNotebookPathSource(runtime: RpcHandlerRuntimeLike): NotebookPathSource {
  let snapshot: ReturnType<NotebookPathSource> | undefined;
  return () => (snapshot ??= takeNotebookSnapshot(runtime));
}

/**
 * Take the one notebook snapshot a settings-authorized request is decided on.
 * A listing or build failure is an availability failure: the caller refuses
 * categorically rather than deciding on paths that may predate a rename.
 */
async function takeNotebookSnapshot(
  runtime: RpcHandlerRuntimeLike,
): Promise<NotebookIndex | undefined | typeof UNAVAILABLE_NOTEBOOK_SNAPSHOT> {
  const listNotebooks = readRuntimeMethod(runtime, "listNotebooksForSettings");
  if (listNotebooks === undefined) return undefined;
  let records: unknown;
  try {
    records = await reflectApply(listNotebooks, runtime, []);
  } catch {
    return UNAVAILABLE_NOTEBOOK_SNAPSHOT;
  }
  try {
    return buildNotebookIndex(records as readonly NotebookRecord[]);
  } catch {
    return UNAVAILABLE_NOTEBOOK_SNAPSHOT;
  }
}

/**
 * Resolve only from the request snapshot when supplied. Cached-index fallback
 * is retained solely for legacy injected runtimes without a listing capability.
 */
async function resolveNotebookPathById(
  runtime: RpcHandlerRuntimeLike,
  notebookId: string,
  notebookSnapshot: NotebookIndex | undefined,
): Promise<string | undefined> {
  if (notebookSnapshot !== undefined) return notebookSnapshot.resolvePath(notebookId);
  const cached = resolveTrustedNotebookPath(runtime, notebookId);
  if (cached !== undefined) return hasControlCharacter(cached) ? undefined : cached;
  const refreshResolver = readRuntimeMethod(runtime, "resolveNotebookPath");
  if (refreshResolver === undefined) return undefined;
  try {
    const refreshed = await reflectApply(refreshResolver, runtime, [notebookId]);
    return typeof refreshed === "string" && !hasControlCharacter(refreshed) ? refreshed : undefined;
  } catch {
    return undefined;
  }
}

function resolveTrustedNotebookPath(
  runtime: RpcHandlerRuntimeLike,
  notebookId: string,
): string | undefined {
  try {
    const runtimeDescriptor = objectGetOwnPropertyDescriptor(runtime, "notebookIndex");
    if (
      runtimeDescriptor === undefined ||
      !("value" in runtimeDescriptor) ||
      runtimeDescriptor.value === null ||
      typeof runtimeDescriptor.value !== "object"
    ) {
      return undefined;
    }
    const index = runtimeDescriptor.value as object;
    const resolverDescriptor = objectGetOwnPropertyDescriptor(index, "resolvePath");
    if (
      resolverDescriptor === undefined ||
      !("value" in resolverDescriptor) ||
      typeof resolverDescriptor.value !== "function"
    ) {
      return undefined;
    }
    const path = reflectApply(resolverDescriptor.value, index, [notebookId]);
    if (typeof path !== "string" || path.length === 0 || hasControlCharacter(path))
      return undefined;
    return path;
  } catch {
    return undefined;
  }
}

type IdArrayRead =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "present"; readonly ids: readonly string[] };

/**
 * Read an owned array of notebook ids.
 *
 * Only `absent` may fall back to the scalar `notebookId`.  A field that is
 * PRESENT but malformed is `invalid`, and the caller must fail closed: falling
 * back there would authorize on a set the projection widened for a reason.
 */
function readOwnIdArrayField(record: Record<string, unknown>, key: string): IdArrayRead {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = objectGetOwnPropertyDescriptor(record, key);
  } catch {
    return { kind: "invalid" };
  }
  if (descriptor === undefined) return { kind: "absent" };
  if (!("value" in descriptor)) return { kind: "invalid" };
  const value = descriptor.value;
  if (!arrayIsArray(value) || value.length === 0) return { kind: "invalid" };
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) return { kind: "invalid" };
    if (entry.length > STAGE5_RPC_LIMITS.maxIdentifierBytes) return { kind: "invalid" };
    if (hasControlCharacter(entry)) return { kind: "invalid" };
    if (!ids.includes(entry)) ids.push(entry);
  }
  return { kind: "present", ids };
}

/**
 * Read a closed string own-field from a record.  Returns `undefined`
 * when the field is missing, the wrong type, inherited, an accessor
 * descriptor, or otherwise unsafe.  The descriptor is fetched through
 * captured intrinsics so a live `Object.getOwnPropertyDescriptor`
 * mutation cannot smuggle a hostile descriptor past the boundary.
 */
function readOwnStringField(record: Record<string, unknown>, key: string): string | undefined {
  try {
    // Captured intrinsic descriptor lookup prevents inherited fields
    // and rejects accessors before any getter can run.
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [record, key]);
    if (descriptor === undefined || descriptor === null || !("value" in descriptor)) {
      return undefined;
    }
    return typeof descriptor.value === "string" ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read a closed object own-field (a plain non-array object) from a
 * record.  Returns `undefined` when the field is missing, the wrong
 * type, inherited, an accessor, an array, or `null`.  Used by
 * structural validation to safely pull `params` before reading the
 * nested `query` field.
 */
function readOwnObjectField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  try {
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [record, key]);
    if (descriptor === undefined || descriptor === null || !("value" in descriptor)) {
      return undefined;
    }
    const value = descriptor.value;
    if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Extract the request id for echo-back.  When the input is structurally
 * hostile, we fall back to a frozen empty string; the response envelope
 * still has a non-empty id when the request itself was a sane
 * `RpcNotesSearchRequest`, and the serializer will reject an empty
 * id downstream — so the empty-fallback exists only to keep the
 * envelope self-consistent, never to leak the hostile input.
 *
 * The id lookup is descriptor-based so an accessor on the request
 * itself cannot substitute a sensitive value for the id.
 */
function extractRequestId(input: unknown): string {
  try {
    if (input === null || typeof input !== "object" || arrayIsArray(input)) {
      return "";
    }
    const id = readOwnStringField(input as Record<string, unknown>, "id");
    return id ?? "";
  } catch {
    return "";
  }
}

async function runNotesCreate(
  request: RpcNotesCreateRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "createNote");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");

  const commandRecord = objectCreate(null) as Record<string, unknown>;
  commandRecord.title = request.params.title;
  commandRecord.content = request.params.content;
  if (request.params.notebookId !== undefined) {
    commandRecord.notebookId = request.params.notebookId;
  }
  // Forward the optional listKind selector verbatim — the contract
  // plan defaults it to `simple-checklist` when omitted so the wire
  // surface never sees `undefined`.
  if (request.params.listKind !== undefined) {
    commandRecord.listKind = request.params.listKind;
  }
  const command = objectFreeze(commandRecord) as unknown as CreateNoteCommand;

  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [command]);
  } catch (error) {
    return mapRuntimeError(error, id) ?? buildErrorEnvelope(id, "service_unavailable");
  }

  const result = normaliseCreatedNoteResult(raw);
  if (result === undefined) return buildErrorEnvelope(id, "service_unavailable");
  return buildResultSuccessEnvelope(id, result);
}

async function runNotesAppend(
  request: RpcNotesAppendRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "appendNote");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");

  const commandRecord = objectCreate(null) as Record<string, unknown>;
  commandRecord.id = request.params.id;
  commandRecord.markdownFragment = request.params.markdownFragment;
  commandRecord.expectedRevision = request.params.expectedRevision;
  if (request.params.listKind !== undefined) {
    commandRecord.listKind = request.params.listKind;
  }
  const command = objectFreeze(commandRecord) as unknown as AppendNoteCommand;

  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [command]);
  } catch (error) {
    return mapRuntimeError(error, id) ?? buildErrorEnvelope(id, "service_unavailable");
  }
  const result = normaliseAppendedNoteResult(raw);
  if (result === undefined) return buildErrorEnvelope(id, "service_unavailable");
  return buildResultSuccessEnvelope(id, result);
}

async function runNotesUpdate(
  request: RpcNotesUpdateRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "updateNote");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  if (
    Object.keys(request.params.patch).length === 1 &&
    readOwnDataField(request.params.patch as Record<string, unknown>, "listKind") !== undefined
  ) {
    return buildErrorEnvelope(id, "invalid_request");
  }

  const patchRecord = objectCreate(null) as Record<string, unknown>;
  const parsedPatch = request.params.patch;
  for (const field of [
    "title",
    "content",
    "notebookId",
    "tags",
    "pinned",
    "favorite",
    "listKind",
  ] as const) {
    const value = readOwnDataField(parsedPatch as Record<string, unknown>, field);
    if (value !== undefined) patchRecord[field] = value;
  }
  const commandRecord = objectCreate(null) as Record<string, unknown>;
  commandRecord.id = request.params.id;
  commandRecord.expectedRevision = request.params.expectedRevision;
  commandRecord.patch = objectFreeze(patchRecord);
  const command = objectFreeze(commandRecord) as unknown as UpdateNoteCommand;

  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [command]);
  } catch (error) {
    return mapRuntimeError(error, id) ?? buildErrorEnvelope(id, "service_unavailable");
  }
  const result = normaliseUpdatedNoteResult(raw);
  if (result === undefined) return buildErrorEnvelope(id, "service_unavailable");
  return buildResultSuccessEnvelope(id, result);
}

function exactNotePathInput(
  params: RpcNotesDeleteRequest["params"] | RpcNotesGetRequest["params"],
): ExactNotePathInput {
  if ("path" in params) return params.path;
  // `metadataOnly` is a read modifier, not part of the path address.
  const explicit = params as RpcNotesExplicitPathParams;
  return {
    ...(explicit.notebookPath === undefined ? {} : { notebookPath: explicit.notebookPath }),
    noteTitle: explicit.noteTitle,
  };
}

async function runNotesDelete(
  request: RpcNotesDeleteRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
  authorizeResolved?: (noteId: string) => Promise<"allow" | "not_found" | "unavailable">,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "deleteNote");
  const resolvePath = readRuntimeMethod(runtime, "resolveNotePath");
  if (fn === undefined || resolvePath === undefined)
    return buildErrorEnvelope(id, "service_unavailable");
  const target = exactNotePathInput(request.params);
  let resolution: ExactNotePathResolution;
  try {
    resolution = (await reflectApply(resolvePath, runtime, [target])) as ExactNotePathResolution;
  } catch (error) {
    if (error instanceof ExactNotePathError) {
      if (error.code === "invalid_path" || error.code === "ambiguous") {
        return buildErrorEnvelope(id, "invalid_request");
      }
      if (error.code === "not_found") return buildErrorEnvelope(id, "not_found");
      return buildErrorEnvelope(id, "service_unavailable");
    }
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (authorizeResolved !== undefined) {
    const verdict = await authorizeResolved(resolution.id);
    if (verdict === "not_found") return buildErrorEnvelope(id, "not_found");
    if (verdict === "unavailable") return buildErrorEnvelope(id, "service_unavailable");
  }
  const commandRecord = objectCreate(null) as Record<string, unknown>;
  commandRecord.id = resolution.id;
  commandRecord.expectedRevision = resolution.expectedRevision;
  const command = objectFreeze(commandRecord) as unknown as DeleteNoteCommand;
  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [command]);
  } catch (error) {
    return mapRuntimeError(error, id) ?? buildErrorEnvelope(id, "service_unavailable");
  }
  if (raw === null || typeof raw !== "object" || arrayIsArray(raw)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const record = raw as Record<string, unknown>;
  const operation = readOwnStringField(record, "operation");
  const noteId = readOwnStringField(record, "id");
  const localCommitted = readOwnBooleanField(record, "localCommitted");
  const remoteSynced = readOwnBooleanField(record, "remoteSynced");
  const pendingSync = readOwnBooleanField(record, "pendingSync");
  if (
    operation !== "delete" ||
    noteId === undefined ||
    noteId !== resolution.id ||
    localCommitted !== true ||
    remoteSynced !== false ||
    pendingSync !== true ||
    noteId.length === 0 ||
    noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    bufferByteLength(noteId, "utf8") > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    hasControlCharacter(noteId)
  ) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "delete", enumerable: true, configurable: false, writable: false },
      id: { value: noteId, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcDeleteNoteResult;
  return buildResultSuccessEnvelope(id, result);
}

async function runLockedNoteProof(
  request: RpcNotesLockedNoteProofRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
  authorizedResolution?: ExactNotePathResolution,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "lockedNoteProof");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  const target = exactNotePathInput(request.params);
  let raw: unknown;
  try {
    raw = await reflectApply(
      fn,
      runtime,
      authorizedResolution === undefined ? [target] : [target, authorizedResolution],
    );
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (raw === null || typeof raw !== "object" || arrayIsArray(raw)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const record = raw as Record<string, unknown>;
  const kind = readOwnStringField(record, "kind");
  const pathBytes = readOwnNumberField(record, "pathBytes");
  const read = readOwnStringField(record, "read");
  const update = readOwnStringField(record, "update");
  const remove = readOwnStringField(record, "delete");
  const codes = ["vault_locked", "ok", "not_found", "permission_denied", "service_unavailable"];
  if (
    kind !== "locked_note_proof" ||
    pathBytes === undefined ||
    !Number.isSafeInteger(pathBytes) ||
    pathBytes < 0 ||
    pathBytes > STAGE5_RPC_LIMITS.maxQueryBytes ||
    read === undefined ||
    update === undefined ||
    remove === undefined ||
    !codes.includes(read) ||
    !codes.includes(update) ||
    !codes.includes(remove)
  ) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "locked_note_proof", enumerable: true, configurable: false, writable: false },
      pathBytes: { value: pathBytes, enumerable: true, configurable: false, writable: false },
      read: { value: read, enumerable: true, configurable: false, writable: false },
      update: { value: update, enumerable: true, configurable: false, writable: false },
      delete: { value: remove, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcLockedNoteProofResult;
  return buildResultSuccessEnvelope(id, result);
}

/**
 * Operator-listener entry point for `notes.path_diagnostic`.  The daemon
 * surface refuses the method by policy; the operator listener has already
 * authorized the peer before it calls this, so no service policy is consulted
 * here.  Request validation and result shaping are shared with the handler.
 */
export async function runOperatorPathDiagnostic(
  request: RpcNotesPathDiagnosticRequest,
  runtime: RpcHandlerRuntimeLike,
): Promise<RpcAnyResponseEnvelope> {
  const id = extractRequestId(request);
  try {
    const structural = validateRequestStructurally(request, STAGE5_RPC_LIMITS.maxContentBytes);
    if (structural.kind !== "ok" || structural.request.method !== "notes.path_diagnostic") {
      return buildErrorEnvelope(id, "invalid_request");
    }
    return await runPathDiagnostic(structural.request, runtime, id);
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
}

async function runPathDiagnostic(
  request: RpcNotesPathDiagnosticRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "pathDiagnostic");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  const target = exactNotePathInput(request.params);
  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, [target]);
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (raw === null || typeof raw !== "object" || arrayIsArray(raw)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const record = raw as Record<string, unknown>;
  const kind = readOwnStringField(record, "kind");
  const pathBytes = readOwnNumberField(record, "pathBytes");
  const title = readOwnStringField(record, "title");
  const notebook = readOwnStringField(record, "notebook");
  const directMembership = readOwnStringField(record, "directMembership");
  const recursiveMembership = readOwnStringField(record, "recursiveMembership");
  const revision = readOwnStringField(record, "revision");
  const contentType = readOwnStringField(record, "contentType");
  const htmlPrefix = readOwnStringField(record, "htmlPrefix");
  const simpleChecklist = readOwnStringField(record, "simpleChecklist");
  const taskList = readOwnStringField(record, "taskList");
  const literalMarkdown = readOwnStringField(record, "literalMarkdown");
  const titleStatuses = ["none", "one", "multiple", "unavailable"];
  const stageStatuses = ["present", "absent", "unavailable", "not_applicable"];
  const revisionStatuses = ["valid", "invalid", "unavailable", "not_applicable"];
  if (
    kind !== "path_diagnostic" ||
    pathBytes === undefined ||
    !Number.isSafeInteger(pathBytes) ||
    pathBytes < 0 ||
    pathBytes > STAGE5_RPC_LIMITS.maxQueryBytes ||
    title === undefined ||
    !titleStatuses.includes(title) ||
    notebook === undefined ||
    !stageStatuses.includes(notebook) ||
    directMembership === undefined ||
    !stageStatuses.includes(directMembership) ||
    recursiveMembership === undefined ||
    !stageStatuses.includes(recursiveMembership) ||
    revision === undefined ||
    !revisionStatuses.includes(revision) ||
    contentType === undefined ||
    !["tiptap", "other", "unavailable"].includes(contentType) ||
    htmlPrefix === undefined ||
    !stageStatuses.slice(0, 3).includes(htmlPrefix) ||
    simpleChecklist === undefined ||
    !stageStatuses.slice(0, 3).includes(simpleChecklist) ||
    taskList === undefined ||
    !stageStatuses.slice(0, 3).includes(taskList) ||
    literalMarkdown === undefined ||
    !stageStatuses.slice(0, 3).includes(literalMarkdown)
  ) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "path_diagnostic", enumerable: true, configurable: false, writable: false },
      pathBytes: { value: pathBytes, enumerable: true, configurable: false, writable: false },
      title: { value: title, enumerable: true, configurable: false, writable: false },
      notebook: { value: notebook, enumerable: true, configurable: false, writable: false },
      directMembership: {
        value: directMembership,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      recursiveMembership: {
        value: recursiveMembership,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      revision: { value: revision, enumerable: true, configurable: false, writable: false },
      contentType: { value: contentType, enumerable: true, configurable: false, writable: false },
      htmlPrefix: { value: htmlPrefix, enumerable: true, configurable: false, writable: false },
      simpleChecklist: {
        value: simpleChecklist,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      taskList: {
        value: taskList,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      literalMarkdown: {
        value: literalMarkdown,
        enumerable: true,
        configurable: false,
        writable: false,
      },
    }),
  ) as RpcNotesPathDiagnosticResult;
  return buildResultSuccessEnvelope(id, result);
}

async function runNotesSync(
  _request: RpcNotesSyncRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "requestSync");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");

  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, []);
  } catch (error) {
    return mapRuntimeError(error, id) ?? buildErrorEnvelope(id, "service_unavailable");
  }
  if (raw === null || typeof raw !== "object" || arrayIsArray(raw)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const record = raw as Record<string, unknown>;
  const status = readOwnStringField(record, "status");
  const pendingSync = readOwnBooleanField(record, "pendingSync");
  const attempts = readOwnNumberField(record, "attempts");
  if (
    (status !== "idle" && status !== "synced" && status !== "failed") ||
    pendingSync === undefined ||
    attempts === undefined ||
    !Number.isSafeInteger(attempts) ||
    attempts < 0 ||
    attempts > 8
  ) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (status === "failed") {
    // Only the exact refusal code is carried; anything else stays generic.
    return buildErrorEnvelope(
      id,
      readOwnStringField(record, "errorCode") === "unapproved_pending"
        ? "unapproved_pending"
        : "sync_failed",
    );
  }
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "sync", enumerable: true, configurable: false, writable: false },
      status: { value: status, enumerable: true, configurable: false, writable: false },
      pendingSync: {
        value: pendingSync,
        enumerable: true,
        configurable: false,
        writable: false,
      },
      attempts: { value: attempts, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcSyncResult;
  return buildResultSuccessEnvelope(id, result);
}

async function runNotesStatus(
  _request: RpcNotesStatusRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "status");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, []);
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (raw === null || typeof raw !== "object" || arrayIsArray(raw)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const status = raw as Record<string, unknown>;
  const lastSynced = readOwnNumberField(status, "lastSynced");
  const hasUnsyncedChanges = readOwnBooleanField(status, "hasUnsyncedChanges");
  // An absent conflictedCount means "not measured" and is omitted. A present
  // but invalid value fails closed; it is never coerced to zero.
  const conflictedCountPresent = hasOwnField(status, "conflictedCount");
  const conflictedCount = conflictedCountPresent
    ? readOwnNumberField(status, "conflictedCount")
    : undefined;
  if (
    lastSynced === undefined ||
    hasUnsyncedChanges === undefined ||
    (conflictedCountPresent &&
      (conflictedCount === undefined ||
        !Number.isSafeInteger(conflictedCount) ||
        conflictedCount < 0))
  ) {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  const descriptors: PropertyDescriptorMap = {
    kind: { value: "status", enumerable: true, configurable: false, writable: false },
    lastSynced: { value: lastSynced, enumerable: true, configurable: false, writable: false },
    hasUnsyncedChanges: {
      value: hasUnsyncedChanges,
      enumerable: true,
      configurable: false,
      writable: false,
    },
  };
  if (conflictedCount !== undefined) {
    descriptors.conflictedCount = {
      value: conflictedCount,
      enumerable: true,
      configurable: false,
      writable: false,
    };
  }
  const result = objectFreeze(objectCreate(null, descriptors)) as RpcStatusResult;
  return buildResultSuccessEnvelope(id, result);
}

async function runNotesListNotebooks(
  _request: RpcNotesListNotebooksRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  const fn = readRuntimeMethod(runtime, "listNotebooks");
  if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  let raw: unknown;
  try {
    raw = await reflectApply(fn, runtime, []);
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (!arrayIsArray(raw)) return buildErrorEnvelope(id, "service_unavailable");
  const notebooks: Array<unknown> = [];
  const bound =
    raw.length < STAGE5_RPC_LIMITS.maxSearchHits ? raw.length : STAGE5_RPC_LIMITS.maxSearchHits;
  for (let index = 0; index < bound; index += 1) {
    const summary = normaliseNotebook(raw[index]);
    if (summary !== undefined) notebooks.push(summary);
  }
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "notebooks", enumerable: true, configurable: false, writable: false },
      notebooks: {
        value: Object.freeze(notebooks),
        enumerable: true,
        configurable: false,
        writable: false,
      },
    }),
  ) as RpcListNotebooksResult;
  return buildResultSuccessEnvelope(id, result);
}

/**
 * Resolve a path-form `notes.get` request to its opaque note id. Error
 * mapping mirrors `notes.delete`: invalid_path and ambiguous are caller
 * errors, not_found is categorical, and everything else fails closed.
 */
async function resolveNotesGetPath(
  params: RpcNotesGetParams,
  runtime: RpcHandlerRuntimeLike,
): Promise<{ ok: true; id: string } | { ok: false; code: RpcErrorCode }> {
  const resolver = readRuntimeMethod(runtime, "resolveNotePath");
  // The production runtime omits this capability when the shared title-index
  // or strict-hierarchy prerequisite is unavailable. On the settings-evaluated
  // route the notebook snapshot has already been taken before this point; on
  // the direct-policy route it has not, so treat this as daemon-wide either
  // way.
  if (resolver === undefined) return { ok: false, code: "service_unavailable" };
  let resolution: ExactNotePathResolution;
  try {
    const target = exactNotePathInput(params as RpcNotesDeleteRequest["params"]);
    resolution = (await reflectApply(resolver, runtime, [target])) as ExactNotePathResolution;
  } catch (error) {
    if (error instanceof ExactNotePathError) {
      if (error.code === "not_found") return { ok: false, code: "not_found" };
      if (error.code === "ambiguous" || error.code === "invalid_path")
        return { ok: false, code: "invalid_request" };
    }
    // Residual, and deliberately not closed here: where a title with no
    // candidate at all is `not_found`, several candidate-dependent failures
    // answer `service_unavailable` instead. A candidate record that cannot be
    // read, a membership probe that throws or returns something invalid, and a
    // fallback notebook enumeration that fails all arrive here as
    // `source_unavailable`. The notebook hierarchy the resolver fetches again
    // after it has found candidates arrives by another route -- the preflight
    // check above covers only the fetch made before the path is resolved, so a
    // first fetch that succeeds and a second that fails propagates a generic
    // error -- and lands on the same answer. Either way it tells the caller
    // its title produced candidates; it does not tell it a note exists at the
    // path asked for, and it selects and mutates nothing.
    //
    // Skipping an unverified candidate is not safe in general. Where several
    // candidates compete, dropping the one that could not be verified lets a
    // surviving candidate be treated as unique, so a path the resolver would
    // call ambiguous can resolve to the wrong note and then be read or
    // deleted. It would be safe only for the authoritative read the resolver
    // performs once it has established exactly one candidate, which is a
    // narrower change than this one; until then the difference stays.
    return { ok: false, code: "service_unavailable" };
  }
  if (typeof resolution?.id !== "string" || resolution.id.length === 0)
    return { ok: false, code: "service_unavailable" };
  return { ok: true, id: resolution.id };
}

async function runNotesGet(
  request: RpcNotesGetRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
  authorised?: PreAuthorisedNote,
  markdownBodyBytes?: number,
  requestDeadline?: number,
  notebookPaths?: NotebookPathSource,
  extendRequestDeadline?: (budgetMs: number) => void,
): Promise<RpcAnyResponseEnvelope> {
  // Path-form requests reach here directly when no settings evaluator is
  // configured (the evaluator branch rewrites them to an id first). Resolve
  // the exact path with the same error mapping as notes.delete.
  let noteId: string;
  if ("id" in request.params) {
    noteId = request.params.id;
  } else {
    const resolved = await resolveNotesGetPath(request.params, runtime);
    if (!resolved.ok) return buildErrorEnvelope(id, resolved.code);
    noteId = resolved.id;
  }
  // Metadata-only read: same authorization basis, no content read and no
  // projection. Answered before any snapshot so a legacy id-less row is never
  // handed to core's preProcess.
  if ((request.params as { metadataOnly?: unknown }).metadataOnly === true) {
    return runNotesGetMetadataOnly(
      runtime,
      id,
      noteId,
      authorised,
      authorised?.refusal ?? "not_found",
      notebookPaths,
    );
  }
  let note: Record<string, unknown>;
  let read: BoundedNoteRead;
  const snapshotFn = readNoteSnapshotMethod(runtime);
  if (snapshotFn === undefined) {
    // No snapshot slot: the metadata still comes from the lookup, but the body
    // is never fetched by a second, unlocked call.
    let resolvedNote = authorised?.note;
    if (resolvedNote === undefined) {
      const fn = readRuntimeMethod(runtime, "noteMetadata");
      if (fn === undefined) return buildErrorEnvelope(id, "service_unavailable");
      let raw: unknown;
      try {
        raw = await reflectApply(fn, runtime, [noteId]);
      } catch {
        // The production runtime wraps note lookup failures generically, so a
        // failed read is indistinguishable here from an absent note. Keep the
        // refusal identical rather than exposing an existence oracle; the cost
        // is that on this route a transient failure reads as a missing note.
        return buildErrorEnvelope(id, "not_found");
      }
      if (raw === undefined) return buildErrorEnvelope(id, "not_found");
      resolvedNote = normaliseNoteMetadata(raw);
      if (resolvedNote === undefined) return buildErrorEnvelope(id, "not_found");
    }
    note = resolvedNote;
    read =
      readOwnBooleanField(note, "locked") === true
        ? { contentStatus: "locked" }
        : { contentStatus: "unavailable", contentReason: "reader_unavailable" };
  } else {
    // One call returns the note and its body together, taken under the shared
    // database lock, so the revision reported is the revision of the body.
    // Everything below is derived from it; nothing re-reads the note — except
    // after a wait for the large row slot, where re-reading is the point: the
    // second snapshot re-checks the revision and the lock.
    const refusal = authorised?.refusal ?? "not_found";
    const loadSnapshot = async (): Promise<LoadedNoteSnapshot | RpcAnyResponseEnvelope> => {
      let snapshot: unknown;
      try {
        snapshot = await reflectApply(snapshotFn, runtime.readOnly, [noteId]);
      } catch {
        // See the lookup above: a failed read is refused like a missing note.
        return buildErrorEnvelope(id, refusal);
      }
      if (snapshot === null || typeof snapshot !== "object") {
        return buildErrorEnvelope(id, refusal);
      }
      const record = snapshot as Record<string, unknown>;
      const metadata = readOwnDataField(record, "metadata");
      const snapshotNote = normaliseNoteMetadata(metadata);
      if (snapshotNote === undefined) return buildErrorEnvelope(id, refusal);
      // The authorization above rested on an earlier read. If what it depended
      // on has moved, it no longer covers this note: refuse as a denial would.
      if (authorised !== undefined) {
        const snapshotBasis = snapshotAuthorisationBasis(
          metadata as Record<string, unknown>,
          snapshotNote,
          readOwnDataField(record, "notebookPathSnapshot"),
        );
        if (
          snapshotBasis === undefined ||
          !sameAuthorisationBasis(authorised.basis, snapshotBasis)
        ) {
          return buildErrorEnvelope(id, refusal);
        }
      }
      return {
        kind: "loaded",
        note: snapshotNote,
        contentRefusal: readOwnDataField(record, "contentRefusal"),
        content: readOwnDataField(record, "content"),
      };
    };

    const slot = readLargeRowSlot(runtime);
    const rowBudget = readMainThreadRowBudget(runtime);

    // One snapshot, reduced to the view this read works from. The row travels
    // with it; a read that has to park drops it before the wait, which is also
    // what makes that read take a second snapshot.
    const inspect = async (): Promise<RpcAnyResponseEnvelope | SnapshotView> => {
      const loaded = await loadSnapshot();
      if (!isLoadedNoteSnapshot(loaded)) return loaded;
      return {
        kind: "view",
        note: loaded.note,
        contentRefusal: loaded.contentRefusal,
        content: loaded.content,
        large: storedDocumentChars(loaded.content) > rowBudget,
      };
    };

    const first = await inspect();
    if (!isSnapshotView(first)) return first;
    // The row is known now, so this request's clock is sized by the note: its
    // chunked budget plus one whole-job allowance and the usual margin. A
    // larger deadline the server already set is never shortened.
    const rowBytes = storedDocumentBytes(first.content);
    const sizeScaledDeadline =
      clockNow() + chunkedReadDeadlineMs(rowBytes) + PROJECTION_JOB_BASE_MS + 2_000;
    const originalDeadline = readRequestDeadline(runtime, requestDeadline);
    const alreadyPassed = originalDeadline <= clockNow();
    const readDeadline = alreadyPassed
      ? originalDeadline
      : Math.max(originalDeadline, sizeScaledDeadline);
    if (!alreadyPassed) {
      try {
        extendRequestDeadline?.(readDeadline - clockNow());
      } catch {
        // A host that cannot extend its race keeps the original one.
      }
    }

    // Policy before the gate: a locked note and a refused envelope are decided
    // from metadata, so they neither wait for a permit nor take one. Reading the
    // row first would let a locked note that still carries content wait behind
    // every large read and then answer `read_failed` instead of `locked`.
    const refuses =
      first.contentRefusal !== undefined || readOwnBooleanField(first.note, "locked") === true;
    if (!first.large || refuses || slot === undefined) {
      note = first.note;
      read = await readBoundedNoteContent(
        runtime,
        first.contentRefusal,
        first.content,
        noteId,
        note,
        id,
        markdownBodyBytes,
        readDeadline,
      );
      return noteReadEnvelope(id, note, read);
    }

    const deadline = readRequestDeadline(runtime, requestDeadline);
    let permit = slot.tryAcquire();
    const waited = permit === undefined;
    if (permit === undefined) {
      // Park without the row. A read that gets the permit straight away keeps
      // it: dropping it there would cost a second snapshot on every large read.
      // The re-read is keyed on this drop, so removing it cannot pass unnoticed.
      dropSnapshotRow(first);
      permit = await slot.wait(deadline);
      if (permit === undefined) {
        note = first.note;
        read = { contentStatus: "unavailable", contentReason: "read_failed" };
        return noteReadEnvelope(id, note, read);
      }
    }
    // Released exactly once, whether the read finishes, returns early or throws:
    // the gate is idempotent, but a permit released twice is a permit whose
    // lifetime nobody can reason about from the call sites.
    let released = false;
    const releasePermit = (): void => {
      if (released) return;
      released = true;
      permit?.release();
    };
    try {
      // A permit that arrives after this request's own deadline is a permit for
      // an answer nobody is waiting for: doing the work would occupy the slot,
      // the mutex and the worker for a response the server has already dropped.
      if (waited && clockNow() >= deadline) {
        note = first.note;
        read = { contentStatus: "unavailable", contentReason: "read_failed" };
        return noteReadEnvelope(id, note, read);
      }
      // The row this read parked with is gone, which is what makes it re-read:
      // the snapshot it dropped may have been written or locked during the wait,
      // and `inspect` re-checks both. A read that took the permit straight away
      // still has its row and does not pay for a second one.
      let view = first;
      // Keyed on the row being gone, not on `waited`. Keyed on `waited` alone the
      // drop could be deleted and only one test would notice — the one that watches
      // whether the row is still reachable once the wait begins. Keyed like this,
      // deleting the drop also serves the parked snapshot, which several tests see.
      if (first.content === undefined) {
        const second = await inspect();
        if (!isSnapshotView(second)) return second;
        view = second;
        // The note shrank under the wait: this read re-took it precisely to find
        // that out, and a row that no longer needs the slot must not hold it —
        // the next read would wait behind a row that is not there.
        if (!second.large) releasePermit();
      }
      note = view.note;
      read = await readBoundedNoteContent(
        runtime,
        view.contentRefusal,
        view.content,
        noteId,
        note,
        id,
        markdownBodyBytes,
        deadline,
      );
      return noteReadEnvelope(id, note, read);
    } finally {
      releasePermit();
    }
  }
  return noteReadEnvelope(id, note, read);
}

/**
 * The body-framed projection bound, or `undefined` for the single-frame read.
 * Never above `RESPONSE_BODY_BYTES` whatever the caller passed; a value that is not
 * a positive safe integer is treated as no offer rather than guessed at.
 */
function normaliseMarkdownBodyBytes(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return undefined;
  return value > RESPONSE_BODY_BYTES ? RESPONSE_BODY_BYTES : value;
}

type BoundedNoteRead = {
  readonly contentStatus: "ok" | "locked" | "oversize" | "unavailable" | "metadata";
  readonly contentReason?: "reader_unavailable" | "read_failed";
  readonly markdown?: string;
  readonly markdownBytes?: number;
};

/**
 * Bounded Markdown projection of the content half of a note snapshot, for
 * `notes.get`. Nothing here reads the database: the snapshot already holds the
 * body that belongs to the revision in `note`.
 *
 * The decision order (and every category) lives in
 * `note-content-projection.ts`, shared with the edit census so the census
 * partitions the corpus exactly the way a read does. The decode and Markdown
 * half of it is `stored-content-projection.ts`, which is the part that can run
 * off this thread.
 */
/** Tokens one inline streaming slice consumes before it yields. */
const STREAM_SLICE_TOKENS = 262_144;

/**
 * The streaming projection on this thread, in slices, yielding between them so
 * one large note cannot hold the event loop. It is the answer when no worker
 * could project the row, and it returns a classification for every envelope:
 * one that cannot be rendered at all is `unavailable`, exactly as before.
 */
async function streamProjectionInSlices(
  input: ClassifyNoteContentInput,
): Promise<NoteProjectionClassification> {
  const nothing = { preservedBlocks: 0, preservedTaskLists: 0 } as const;
  const envelope = input.envelope;
  if (typeof envelope !== "object" || envelope === null) {
    return { outcome: "unavailable", ...nothing };
  }
  const record = envelope as Record<string, unknown>;
  const type = readOwnDataField(record, "type");
  const data = readOwnDataField(record, "data");
  if ((type !== "tiptap" && type !== "html") || typeof data !== "string") {
    return { outcome: "unavailable", ...nothing };
  }
  try {
    const handle = startStreamingMarkdown(data, {
      maxOutputBytes: input.bodyMarkdownBytes ?? PROJECTION_MARKDOWN_BYTES,
    });
    while (!handle.step(STREAM_SLICE_TOKENS)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return finishNoteProjection(
      input,
      boundMarkdownProjection(
        { outcome: "serializer_fallback", ...nothing },
        handle.take(),
        input.bodyMarkdownBytes,
      ),
    );
  } catch (error) {
    if (error instanceof StreamingOutputBoundError) {
      return { outcome: "oversize", ...nothing };
    }
    return { outcome: "unavailable", ...nothing };
  }
}

async function readBoundedNoteContent(
  runtime: RpcHandlerRuntimeLike,
  contentRefusal: unknown,
  envelope: unknown,
  noteId: string,
  note: Record<string, unknown>,
  requestId: string,
  bodyMarkdownBytes?: number,
  requestDeadline?: number,
): Promise<BoundedNoteRead> {
  const classifyInput = {
    contentRefusal,
    envelope,
    noteId,
    note,
    requestId,
    ...(bodyMarkdownBytes === undefined ? {} : { bodyMarkdownBytes }),
  };
  const prepared = prepareNoteProjection(classifyInput);
  if (prepared.kind === "locked") return { contentStatus: "locked" };
  if (prepared.kind === "unavailable") {
    return { contentStatus: "unavailable", contentReason: "read_failed" };
  }
  // Two reads go to the worker. One offered to take its Markdown as a declared
  // body: it already holds the one thing a large projection competes for, and it
  // is the retry a first attempt produced. The other is the first attempt of a
  // document large enough that projecting it here would hold the event loop —
  // without it, a large read would be decoded on this thread to discover it does
  // not fit, and only then be retried in the worker, which would leave the main
  // thread blocked exactly as before.
  let worker;
  try {
    worker = runtime.projectionWorker;
  } catch {
    // A host that cannot even be read is no host: the read takes the inline path.
    worker = undefined;
  }
  const largeDocument = storedDocumentChars(envelope) > readWorkerRoutingChars(runtime);
  const negotiated = bodyMarkdownBytes !== undefined;
  const rowBytes = storedDocumentBytes(envelope);
  // Routing, not refusal: the chunked structured path is used only inside the
  // size its spans were measured at. Above it the whole-job path projects the
  // note, and its streaming fallback renders it in linear time.
  const chunkedEligible = rowBytes <= STRUCTURED_PROJECTION_BYTES;
  // Read the chunked entry point guarded, like every other port read above: a
  // replacement port whose getter throws is treated as having no chunked path,
  // and the read takes the whole-job path below.
  let projectChunked:
    | ((
        input: ProjectStoredContentInput,
        options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
      ) => Promise<ChunkedProjectionOutcome>)
    | undefined;
  try {
    projectChunked = worker?.projectChunked;
  } catch {
    projectChunked = undefined;
  }
  let classification;
  if (
    worker !== undefined &&
    negotiated &&
    largeDocument &&
    chunkedEligible &&
    projectChunked !== undefined
  ) {
    // A negotiated large read is projected span by span in the worker, under a
    // whole-read deadline. The deadline scales with the row because decode cost
    // is linear, and it is clamped to the time left before this request's
    // deadline, so it can never outlive the request the daemon already
    // budgeted for (see chunkedReadDeadlineMs and negotiatedReadTimeoutMs).
    const deadlineMs = Math.min(
      chunkedReadDeadlineMs(rowBytes),
      readRequestDeadline(runtime, requestDeadline) - clockNow(),
    );
    let outcome: ChunkedProjectionOutcome | undefined;
    if (deadlineMs > 0) {
      try {
        outcome = await projectChunked(prepared.input, {
          spanTokens: CHUNKED_SPAN_TOKENS,
          deadlineMs,
        });
      } catch {
        // The host answers a miss by rejecting with its categorical unavailable
        // error; a replacement host could throw anything. Either way this read
        // has no second path: it is the negotiated retry, below.
        outcome = undefined;
      }
    }
    if (outcome !== undefined) {
      const strict = chunkedStrictProjection(prepared.input, outcome);
      if (strict !== undefined) {
        classification = finishNoteProjection(classifyInput, strict);
      } else {
        // The strict decode or a span's serializer refused it. The verdict is
        // made here, after the last span, and the answer is today's whole-job
        // projection — including its read-only fallback — unchanged. Timing:
        // the chunked deadline above covers only the chunked phase; this
        // fallback is a second full projection. It runs under a per-call job
        // timeout equal to the time left before this request's deadline
        // (the server's request race still bounds the answer, and drops it
        // rather than cancelling the job), so a refused read's worst-case
        // wall is the chunked phase plus the whole job, inside the one
        // negotiated request budget. Scan and span jobs keep the host's
        // global per-job timeout.
        let projection;
        const fallbackMs = readRequestDeadline(runtime, requestDeadline) - clockNow();
        if (fallbackMs > 0) {
          try {
            projection = await worker.project(prepared.input, { jobTimeoutMs: fallbackMs });
          } catch {
            projection = undefined;
          }
        }
        if (projection !== undefined) {
          classification = finishNoteProjection(classifyInput, projection);
        }
      }
    }
    if (classification === undefined) {
      // No time left is a deadline, not a size: the server has already stopped
      // waiting for this answer.
      if (readRequestDeadline(runtime, requestDeadline) <= clockNow()) {
        return { contentStatus: "unavailable", contentReason: "read_failed" };
      }
      // The chunked path missed or refused (worker unavailable or a span the
      // structured fold could not take). The note is not refused for it: the
      // streaming projection renders it in slices on this thread, yielding
      // between them, so the event loop stays responsive.
      classification = await streamProjectionInSlices(classifyInput);
    }
  } else if (worker !== undefined && (bodyMarkdownBytes !== undefined || largeDocument)) {
    let projection;
    try {
      projection = await worker.project(prepared.input, {
        jobTimeoutMs: projectionJobTimeoutMs(rowBytes),
      });
    } catch {
      // The host promises not to reject, but a replacement host could. A worker
      // that throws is the same categorical miss as one that dies.
      projection = undefined;
    }
    if (projection !== undefined) {
      classification = finishNoteProjection(classifyInput, projection);
    } else if (readRequestDeadline(runtime, requestDeadline) <= clockNow()) {
      return { contentStatus: "unavailable", contentReason: "read_failed" };
    } else {
      // No worker answer is not a refused note: stream it here in slices.
      classification = await streamProjectionInSlices(classifyInput);
    }
  } else {
    classification = finishNoteProjection(classifyInput, projectStoredContent(prepared.input));
  }
  if (classification.outcome === "locked") return { contentStatus: "locked" };
  if (classification.outcome === "oversize") return { contentStatus: "oversize" };
  if (classification.outcome === "unavailable") {
    return { contentStatus: "unavailable", contentReason: "read_failed" };
  }
  return {
    contentStatus: "ok",
    markdown: classification.markdown ?? "",
    markdownBytes: classification.markdownBytes ?? 0,
  };
}

const chunkedTextDecoder = new TextDecoder();

/**
 * The strict projection of a finished chunked read, assembled on this thread
 * from its span pieces — or `undefined` when the strict path refused, in which
 * case the caller takes the whole-job path (with its fallback) exactly as a
 * whole-job read does today.
 *
 * The verdict is only made here, with every span in hand: a native refusal
 * (`ok:false`) or any span whose serializer produced no Markdown refuses the
 * strict path. The pieces join by C0 — each piece sheds its trailing newlines
 * and contributes one, no separator is invented at a boundary — and the
 * document header is restored, so the result is the whole-note Markdown.
 * Writing the body straight from the piece buffers is the later C5 slice; this
 * slice joins them into the string every consumer already takes. The bound
 * tail is the shared `boundMarkdownProjection` in `stored-content-projection.ts`,
 * the same helper the whole-job projection ends in, so the two cannot drift;
 * all this caller chooses is the outcome and the preserved counts (an empty
 * piece list is the empty document: no Markdown, as the whole path answers).
 */
function chunkedStrictProjection(
  input: ProjectStoredContentInput,
  outcome: ChunkedProjectionOutcome,
): StoredContentProjection | undefined {
  if (!outcome.ok) return undefined;
  const decoded: string[] = [];
  for (const piece of outcome.pieces) {
    if (piece.markdown === undefined) return undefined;
    decoded.push(`${chunkedTextDecoder.decode(piece.markdown).replace(/\n+$/, "")}\n`);
  }
  const markdown = decoded.length === 0 ? "" : NOTE_DOCUMENT_MARKDOWN_HEADER + decoded.join("");
  const preservedBlocks = outcome.record.preservedBlocks;
  return boundMarkdownProjection(
    {
      outcome: preservedBlocks > 0 ? "strict_with_preserved_blocks" : "strict",
      preservedBlocks,
      preservedTaskLists: outcome.record.preservedTaskLists,
    },
    markdown,
    input.bodyMarkdownBytes,
  );
}

/**
 * The row budget this read routes by. A runtime that names one is obeyed, so a
 * test can route a small row; anything else — absent, not a positive integer,
 * unreachable — is the registry value.
 */
function readMainThreadRowBudget(runtime: RpcHandlerRuntimeLike): number {
  try {
    const declared = runtime.mainThreadRowChars;
    if (typeof declared === "number" && Number.isSafeInteger(declared) && declared > 0)
      return declared;
  } catch {
    // A port that cannot be read is no override.
  }
  return MAIN_THREAD_ROW_CHARS;
}

/** A snapshot reduced to what the read still uses — across its wait, the row is not one of them. */
type SnapshotView = {
  readonly kind: "view";
  readonly note: Record<string, unknown>;
  readonly contentRefusal: unknown;
  /** Dropped before a wait, so this read holds no large row across it. */
  content?: unknown;
  readonly large: boolean;
};

/**
 * Let go of a row this read is about to wait for. Its caller keys the second
 * snapshot on the row being gone, so this and the re-read cannot drift apart.
 */
function dropSnapshotRow(view: SnapshotView): void {
  view.content = undefined;
}

/** A snapshot that passed the revision and authorisation checks. */
type LoadedNoteSnapshot = {
  readonly kind: "loaded";
  readonly note: Record<string, unknown>;
  readonly contentRefusal: unknown;
  readonly content: unknown;
};

function isSnapshotView(value: RpcAnyResponseEnvelope | SnapshotView): value is SnapshotView {
  return (value as { kind?: unknown }).kind === "view";
}

function isLoadedNoteSnapshot(
  value: LoadedNoteSnapshot | RpcAnyResponseEnvelope,
): value is LoadedNoteSnapshot {
  return (value as { kind?: unknown }).kind === "loaded";
}

/** Fallback wait for the slot when a host supplies neither a deadline nor a budget. */
const DEFAULT_LARGE_ROW_WAIT_MS = 8_000;

/**
 * Absolute deadline of the request being answered: the host's when it set one,
 * otherwise this runtime's own, otherwise `clockNow()` plus the fallback wait.
 * Something always comes back, so every read has a deadline to wait against.
 */
function readRequestDeadline(runtime: RpcHandlerRuntimeLike, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) return override;
  try {
    const value = runtime.requestDeadline;
    if (typeof value === "number" && Number.isFinite(value)) return value;
  } catch {
    // A host that cannot be read gets the default budget below.
  }
  return clockNow() + readLargeRowWaitMs(runtime);
}

/** How long a read may wait for the large row slot when the host sets no deadline. */
function readLargeRowWaitMs(runtime: RpcHandlerRuntimeLike): number {
  try {
    const value = runtime.largeRowWaitMs;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  } catch {
    // Fall through to the default.
  }
  return DEFAULT_LARGE_ROW_WAIT_MS;
}

/**
 * The clock the large row gate counts on. `performance.now()` rather than
 * `Date.now()`: a deadline is a duration, and the wall clock can step under a
 * waiting read.
 */
function clockNow(): number {
  return nodePerformance.now();
}

/** Stored-row size above which a read's projection is handed to the worker. */
function readWorkerRoutingChars(runtime: RpcHandlerRuntimeLike): number {
  try {
    const value = runtime.workerRoutingChars;
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  } catch {
    // Fall through to the registry value.
  }
  return WORKER_ROUTING_CHARS;
}

/**
 * The large row slot, or nothing when this runtime has none.
 *
 * A slot that cannot even be read is no slot: the read proceeds ungated rather
 * than failing, because the gate exists to bound memory, not to admit requests.
 */
function readLargeRowSlot(runtime: RpcHandlerRuntimeLike): RpcHandlerRuntimeLike["largeRowSlot"] {
  try {
    const slot = runtime.largeRowSlot;
    if (
      slot === undefined ||
      typeof slot.tryAcquire !== "function" ||
      typeof slot.wait !== "function"
    ) {
      return undefined;
    }
    return slot;
  } catch {
    return undefined;
  }
}

/**
 * The success envelope for a `notes.get` answer: the note, its content status
 * and, when the body was produced, the Markdown and its byte count.
 *
 * Separate from the read because the read can be finished in more than one
 * place: a large read that cannot get the large row slot before its deadline
 * answers `unavailable` without having projected anything, and both answers are
 * built the same way.
 */
/**
 * The metadata-only `notes.get` answer (OD7/S1m): the same authorisation and
 * lock rules as a content read, but no content is read or projected.
 *
 * It re-reads the note metadata and re-checks the authorisation basis the
 * caller was authorised on (when the caller went through note-level
 * authorisation), then asks the decided lock rule. That rule reads the note,
 * the content row by id and the vault relations only, so even a legacy id-less
 * row is never handed to core's `preProcess`.
 */
async function runNotesGetMetadataOnly(
  runtime: RpcHandlerRuntimeLike,
  id: string,
  noteId: string,
  authorised: PreAuthorisedNote | undefined,
  refusal: "permission_denied" | "not_found",
  notebookPaths: NotebookPathSource | undefined,
): Promise<RpcAnyResponseEnvelope> {
  let note: Record<string, unknown> | undefined;
  if (authorised !== undefined && notebookPaths !== undefined) {
    // Same second look the content path takes: the authorisation decision must
    // still describe the note being answered.
    const rechecked = await resolveNoteSettingsContext(noteId, runtime, notebookPaths);
    if (!rechecked.ok) {
      return buildErrorEnvelope(
        id,
        rechecked.code === "service_unavailable" ? "service_unavailable" : refusal,
      );
    }
    if (!sameAuthorisationBasis(authorised.basis, rechecked.basis)) {
      return buildErrorEnvelope(id, refusal);
    }
    note = rechecked.note;
  } else {
    const metadataFn = readRuntimeMethod(runtime, "noteMetadata");
    if (metadataFn === undefined) return buildErrorEnvelope(id, "service_unavailable");
    let raw: unknown;
    try {
      raw = await reflectApply(metadataFn, runtime, [noteId]);
    } catch {
      return buildErrorEnvelope(id, refusal);
    }
    if (raw === undefined) return buildErrorEnvelope(id, refusal);
    note = normaliseNoteMetadata(raw);
    if (note === undefined) return buildErrorEnvelope(id, refusal);
  }

  const lockFn = readRuntimeMethod(runtime, "readNoteLockState");
  if (lockFn === undefined) return buildErrorEnvelope(id, "service_unavailable");
  let lockState: unknown;
  try {
    lockState = await reflectApply(lockFn, runtime, [noteId]);
  } catch {
    return noteReadEnvelope(id, note, {
      contentStatus: "unavailable",
      contentReason: "read_failed",
    });
  }
  if (lockState === "locked") return noteReadEnvelope(id, note, { contentStatus: "locked" });
  if (lockState !== "unlocked") {
    return noteReadEnvelope(id, note, {
      contentStatus: "unavailable",
      contentReason: "read_failed",
    });
  }
  return noteReadEnvelope(id, note, { contentStatus: "metadata" });
}

function noteReadEnvelope(
  id: string,
  note: Record<string, unknown>,
  read: BoundedNoteRead,
): RpcAnyResponseEnvelope {
  const { contentStatus, contentReason, markdown, markdownBytes } = read;
  const descriptors: PropertyDescriptorMap = {
    kind: { value: "note", enumerable: true, configurable: false, writable: false },
    note: { value: note, enumerable: true, configurable: false, writable: false },
    contentStatus: {
      value: contentStatus,
      enumerable: true,
      configurable: false,
      writable: false,
    },
  };
  if (contentReason !== undefined) {
    descriptors.contentReason = {
      value: contentReason,
      enumerable: true,
      configurable: false,
      writable: false,
    };
  }
  if (contentStatus === "ok") {
    descriptors.markdown = {
      value: markdown,
      enumerable: true,
      configurable: false,
      writable: false,
    };
    descriptors.markdownBytes = {
      value: markdownBytes,
      enumerable: true,
      configurable: false,
      writable: false,
    };
  }
  const result = objectFreeze(objectCreate(null, descriptors));
  return buildResultSuccessEnvelope(id, result);
}

function readNoteSnapshotMethod(
  runtime: RpcHandlerRuntimeLike,
): ((id: string) => Promise<unknown>) | undefined {
  try {
    const readOnly = runtime.readOnly;
    return readOnly !== undefined && typeof readOnly.readNoteSnapshot === "function"
      ? readOnly.readNoteSnapshot
      : undefined;
  } catch {
    return undefined;
  }
}

function readRuntimeMethod(
  runtime: RpcHandlerRuntimeLike,
  key:
    | "status"
    | "listNotebooks"
    | "noteMetadata"
    | "readNoteLockState"
    | "createNote"
    | "appendNote"
    | "updateNote"
    | "deleteNote"
    | "resolveNotePath"
    | "resolveNotebookPath"
    | "listNotebooksForSettings"
    | "lockedNoteProof"
    | "pathDiagnostic"
    | "requestSync",
): ((...args: unknown[]) => unknown) | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(runtime, key);
    if (
      descriptor === undefined ||
      !("value" in descriptor) ||
      typeof descriptor.value !== "function"
    ) {
      return undefined;
    }
    return descriptor.value as (...args: unknown[]) => unknown;
  } catch {
    return undefined;
  }
}

// Fails closed: a throwing descriptor read counts as present, so the caller
// then rejects the value instead of silently omitting it.
function hasOwnField(record: Record<string, unknown>, key: string): boolean {
  try {
    return objectGetOwnPropertyDescriptor(record, key) !== undefined;
  } catch {
    return true;
  }
}

function readOwnNumberField(record: Record<string, unknown>, key: string): number | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    const value = descriptor.value;
    return typeof value === "number" && numberIsFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function readOwnBooleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  try {
    const descriptor = objectGetOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return typeof descriptor.value === "boolean" ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function normaliseNotebook(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = readOwnStringField(record, "id");
  const title = readOwnStringField(record, "title");
  if (
    id === undefined ||
    title === undefined ||
    id.length === 0 ||
    title.length === 0 ||
    id.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    title.length > STAGE5_RPC_LIMITS.maxTitleBytes ||
    hasControlCharacter(id) ||
    hasControlCharacter(title)
  )
    return undefined;
  const output = objectCreate(null) as Record<string, unknown>;
  output.id = id;
  output.title = title;
  const dateCreated = readOwnNumberField(record, "dateCreated");
  const dateModified = readOwnNumberField(record, "dateModified");
  if (dateCreated !== undefined) output.dateCreated = dateCreated;
  if (dateModified !== undefined) output.dateModified = dateModified;
  return objectFreeze(output);
}

type SyncWarningRead =
  | Readonly<{ readonly ok: true; readonly value?: NotesnookSyncWarning }>
  | Readonly<{ readonly ok: false }>;

function readSyncWarning(record: Record<string, unknown>): SyncWarningRead {
  if (!hasOwnField(record, "syncWarning")) return { ok: true };
  const value = readOwnStringField(record, "syncWarning");
  if (!isNotesnookSyncWarning(value)) return { ok: false };
  return { ok: true, value };
}

function normaliseCreatedNoteResult(value: unknown): RpcCreatedNoteResult | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (readOwnStringField(record, "operation") !== "create") return undefined;
  const noteId = readOwnStringField(record, "id");
  const titleBytes = readOwnNumberField(record, "titleBytes");
  const contentBytes = readOwnNumberField(record, "contentBytes");
  const syncWarning = readSyncWarning(record);
  if (
    noteId === undefined ||
    noteId.length === 0 ||
    noteId.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    bufferByteLength(noteId, "utf8") > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    hasControlCharacter(noteId) ||
    titleBytes === undefined ||
    contentBytes === undefined ||
    !syncWarning.ok
  ) {
    return undefined;
  }
  const descriptors: PropertyDescriptorMap = {
    kind: { value: "create", enumerable: true, configurable: false, writable: false },
    id: { value: noteId, enumerable: true, configurable: false, writable: false },
    titleBytes: {
      value: titleBytes,
      enumerable: true,
      configurable: false,
      writable: false,
    },
    contentBytes: {
      value: contentBytes,
      enumerable: true,
      configurable: false,
      writable: false,
    },
  };
  if (syncWarning.value !== undefined) {
    descriptors.syncWarning = {
      value: syncWarning.value,
      enumerable: true,
      configurable: false,
      writable: false,
    };
  }
  return objectFreeze(objectCreate(null, descriptors)) as RpcCreatedNoteResult;
}

function normaliseAppendedNoteResult(value: unknown): RpcAppendNoteResult | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (readOwnStringField(record, "operation") !== "append") return undefined;
  const id = readOwnStringField(record, "id");
  const fragmentBytes = readOwnNumberField(record, "contentBytes");
  const syncWarning = readSyncWarning(record);
  if (
    id === undefined ||
    id.length === 0 ||
    id.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    bufferByteLength(id, "utf8") > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    hasControlCharacter(id) ||
    fragmentBytes === undefined ||
    !syncWarning.ok
  ) {
    return undefined;
  }
  const descriptors: PropertyDescriptorMap = {
    kind: { value: "append", enumerable: true, configurable: false, writable: false },
    id: { value: id, enumerable: true, configurable: false, writable: false },
    fragmentBytes: {
      value: fragmentBytes,
      enumerable: true,
      configurable: false,
      writable: false,
    },
  };
  if (syncWarning.value !== undefined) {
    descriptors.syncWarning = {
      value: syncWarning.value,
      enumerable: true,
      configurable: false,
      writable: false,
    };
  }
  return objectFreeze(objectCreate(null, descriptors)) as RpcAppendNoteResult;
}

function normaliseUpdatedNoteResult(value: unknown): RpcUpdateNoteResult | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (readOwnStringField(record, "operation") !== "update") return undefined;
  const id = readOwnStringField(record, "id");
  const fields = readOwnDataField(record, "appliedFields");
  if (
    id === undefined ||
    id.length === 0 ||
    id.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    bufferByteLength(id, "utf8") > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    hasControlCharacter(id) ||
    !arrayIsArray(fields) ||
    fields.length === 0 ||
    fields.length > 6
  ) {
    return undefined;
  }
  const allowed = ["title", "content", "notebookId", "tags", "pinned", "favorite"];
  const cleanFields: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = readOwnDataField(fields as unknown as Record<string, unknown>, String(index));
    if (typeof field !== "string" || !allowed.includes(field) || cleanFields.includes(field)) {
      return undefined;
    }
    cleanFields.push(field);
  }
  objectSetPrototypeOf(cleanFields, null);
  objectFreeze(cleanFields);
  const contentBytes = readOwnNumberField(record, "contentBytes");
  const syncWarning = readSyncWarning(record);
  if (!syncWarning.ok) return undefined;
  const result = objectCreate(null) as Record<string, unknown>;
  result.kind = "update";
  result.id = id;
  result.appliedFields = cleanFields;
  if (contentBytes !== undefined) result.contentBytes = contentBytes;
  if (syncWarning.value !== undefined) result.syncWarning = syncWarning.value;
  return objectFreeze(result) as unknown as RpcUpdateNoteResult;
}

function normaliseNoteMetadata(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || arrayIsArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = readOwnStringField(record, "id");
  const title = readOwnStringField(record, "title");
  let revision: string | undefined;
  try {
    const revisionDescriptor = objectGetOwnPropertyDescriptor(record, "revision");
    if (revisionDescriptor !== undefined) {
      if (!("value" in revisionDescriptor) || typeof revisionDescriptor.value !== "string") {
        return undefined;
      }
      revision = revisionDescriptor.value;
    }
  } catch {
    return undefined;
  }
  if (
    id === undefined ||
    title === undefined ||
    id.length === 0 ||
    title.length === 0 ||
    id.length > STAGE5_RPC_LIMITS.maxIdentifierBytes ||
    // Owner ruling: a title is bounded by the frame that carries it, never by
    // a 256-byte rule. This normaliser gates append/update authorization too,
    // so a note with a longer title must stay addressable.
    title.length > RPC_FRAME_BYTES ||
    hasControlCharacter(id) ||
    hasControlCharacter(title) ||
    (revision !== undefined && !isRevisionToken(revision))
  )
    return undefined;
  const output = objectCreate(null) as Record<string, unknown>;
  output.id = id;
  output.title = title;
  if (revision !== undefined) output.revision = revision;
  for (const key of ["dateCreated", "dateModified"] as const) {
    const value = readOwnNumberField(record, key);
    if (value !== undefined) output[key] = value;
  }
  const notebookId = readOwnStringField(record, "notebookId");
  if (
    notebookId !== undefined &&
    notebookId.length > 0 &&
    notebookId.length <= STAGE5_RPC_LIMITS.maxIdentifierBytes &&
    !hasControlCharacter(notebookId)
  ) {
    output.notebookId = notebookId;
  }
  for (const key of ["pinned", "favorite", "localOnly", "conflicted", "locked"] as const) {
    const value = readOwnBooleanField(record, key);
    if (value !== undefined) output[key] = value;
  }
  return objectFreeze(output);
}

function runNotesCapabilities(id: string): RpcAnyResponseEnvelope {
  const result = objectFreeze(
    objectCreate(null, {
      kind: { value: "capabilities", enumerable: true, configurable: false, writable: false },
      protocol: { value: 2, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcCapabilitiesResult;
  return buildResultSuccessEnvelope(id, result);
}

function buildResultSuccessEnvelope(
  id: string,
  result:
    | RpcCapabilitiesResult
    | RpcStatusResult
    | RpcListNotebooksResult
    | {
        readonly kind: "note";
        readonly note: Record<string, unknown>;
        readonly contentStatus: "ok" | "locked" | "oversize" | "unavailable";
        readonly markdown?: string;
        readonly markdownBytes?: number;
      }
    | RpcCreatedNoteResult
    | RpcAppendNoteResult
    | RpcUpdateNoteResult
    | RpcDeleteNoteResult
    | RpcLockedNoteProofResult
    | RpcNotesPathDiagnosticResult
    | RpcSyncResult,
): RpcAnyResponseEnvelope {
  return objectFreeze(
    objectCreate(null, {
      id: { value: id, enumerable: true, configurable: false, writable: false },
      ok: { value: true, enumerable: true, configurable: false, writable: false },
      result: { value: result, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcAnyResponseEnvelope;
}

// ---------------------------------------------------------------------------
// Runtime invocation.
// ---------------------------------------------------------------------------

async function runNotesSearch(
  request: RpcNotesSearchRequest,
  runtime: RpcHandlerRuntimeLike,
  id: string,
): Promise<RpcAnyResponseEnvelope> {
  // Validate the runtime structurally before invoking it.  A Proxy /
  // non-function / missing search() should never reach a real call.
  // The structural check itself is wrapped because a hostile Proxy
  // trap can throw from inside the descriptor probe.
  let callable: RpcHandlerRuntimeLike | undefined;
  try {
    callable = isCallableRuntime(runtime) ? runtime : undefined;
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (callable === undefined) {
    return buildErrorEnvelope(id, "service_unavailable");
  }

  // Pull the search function out through the SAME data descriptor
  // the structural check inspected — never via plain property access,
  // which a hostile / stateful getter could mutate between checks
  // and invocations to substitute code.  Captured
  // `Reflect.getOwnPropertyDescriptor` + captured `Reflect.apply`
  // freezes the function value to the descriptor seen at inspection
  // time.
  let searchFn: unknown;
  try {
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, callable, [callable, "search"]);
    if (descriptor === undefined || descriptor === null) {
      return buildErrorEnvelope(id, "service_unavailable");
    }
    if (!("value" in descriptor)) {
      return buildErrorEnvelope(id, "service_unavailable");
    }
    searchFn = descriptor.value;
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
  if (typeof searchFn !== "function") {
    return buildErrorEnvelope(id, "service_unavailable");
  }

  let rawHits: unknown;
  try {
    // Invoke the captured function with the original runtime as
    // `this` so any expected binding (rare, but possible) survives.
    rawHits = await reflectApply(searchFn as (...args: unknown[]) => unknown, callable, [
      request.params.query,
    ]);
  } catch {
    // The runtime already normalises its own internal errors to
    // categorical messages; the handler must never echo them.
    return buildErrorEnvelope(id, "service_unavailable");
  }

  if (!arrayIsArray(rawHits)) {
    return buildErrorEnvelope(id, "service_unavailable");
  }

  // Wrap success-envelope construction so a hostile hit / array
  // Proxy can never let a raw throw escape the handler boundary.
  try {
    return buildSuccessEnvelope(id, rawHits);
  } catch {
    return buildErrorEnvelope(id, "service_unavailable");
  }
}

/**
 * Structural defence for the runtime.  Refuse:
 *
 *   - non-objects / arrays / `null`;
 *   - objects whose `search` is missing, inherited, defined via a
 *     getter descriptor (a hostile Proxy-getter trap would intercept
 *     a plain `.search` read but produce a data descriptor that
 *     leaks through this static check), or not a function;
 *   - objects whose prototype is not `Object.prototype`, so a
 *     hostile prototype-smuggling Proxy or class instance cannot
 *     reach the trust boundary.
 *
 * Any deviation collapses the response to `service_unavailable` and
 * the runtime is never invoked.  All descriptor probes go through
 * captured intrinsics so a live `Object.*` mutation cannot smuggle
 * data past the boundary.
 */
function isCallableRuntime(runtime: unknown): runtime is RpcHandlerRuntimeLike {
  try {
    if (runtime === null || typeof runtime !== "object" || arrayIsArray(runtime)) {
      return false;
    }
    // Captured prototype lookup prevents a live Object.* mutation from
    // substituting a misleading prototype.  Proxy traps may still run,
    // so this entire probe is categorical and never escapes.
    const proto = reflectApply(objectGetPrototypeOf, Object, [runtime]);
    if (proto !== objectPrototype && proto !== null) {
      return false;
    }
    const record = runtime as Record<string, unknown>;
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [record, "search"]);
    if (descriptor === undefined || descriptor === null || !("value" in descriptor)) {
      return false;
    }
    return typeof descriptor.value === "function";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Envelope construction.
// ---------------------------------------------------------------------------

/**
 * Build the success envelope.  Hits are normalised to plain
 * `{ title: string }` own-field objects; the bound
 * `STAGE5_RPC_LIMITS.maxSearchHits` is enforced fail-closed (extra
 * hits are silently truncated).  The notes array, each hit, the
 * result, and the envelope itself are all frozen on a null
 * prototype so a hostile inherited getter cannot smuggle data
 * back out.
 *
 * Hostile arrays / Proxies whose `length` or index accessors throw
 * are tolerated: callers wrap this helper in a try/catch and map
 * construction failure to `service_unavailable`.
 */
function buildSuccessEnvelope(id: string, rawHits: ReadonlyArray<unknown>): RpcAnyResponseEnvelope {
  // Probe `length` and `String(index)` own-property presence through
  // captured intrinsics; fall back silently on any deviation.  We
  // do NOT rely on `rawHits.length` (which a hostile Proxy can make
  // throw) — we read the length descriptor first.
  const length = readArrayLength(rawHits);

  // Build the array with intrinsic `length` tracking, then null the
  // prototype / freeze once every slot is filled.  A hand-rolled
  // `Object.create(null)` array lacks `length` plumbing so we
  // cannot rely on it for bound tracking.
  const cleanNotes: RpcSearchHit[] = [];
  const limit = STAGE5_RPC_LIMITS.maxSearchHits;
  const bound = length < limit ? length : limit;
  for (let index = 0; index < bound; index += 1) {
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [
      rawHits,
      String(index),
    ]);
    if (descriptor === undefined || descriptor === null || !("value" in descriptor)) continue;
    const hit: unknown = descriptor.value;
    const title = normaliseHit(hit);
    if (title === undefined) continue;
    cleanNotes[index] = objectFreeze(
      objectCreate(null, {
        title: { value: title, enumerable: true, configurable: false, writable: false },
      }),
    ) as RpcSearchHit;
  }
  objectSetPrototypeOf(cleanNotes, null);
  objectFreeze(cleanNotes);

  const result: RpcSearchResult = objectFreeze(
    objectCreate(null, {
      kind: { value: "search", enumerable: true, configurable: false, writable: false },
      notes: { value: cleanNotes, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcSearchResult;

  const success: RpcSuccessEnvelope = objectFreeze(
    objectCreate(null, {
      id: { value: id, enumerable: true, configurable: false, writable: false },
      ok: { value: true, enumerable: true, configurable: false, writable: false },
      result: { value: result, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcSuccessEnvelope;

  return success;
}

/**
 * Read the `length` of an array-like value via the captured
 * `Reflect.get` so a hostile Proxy whose length-getter throws cannot
 * escape the boundary.  The caller is responsible for treating an
 * out-of-range length as 0 (i.e. empty result) when an envelope
 * cannot be safely constructed; this helper never throws.
 */
function readArrayLength(rawHits: ReadonlyArray<unknown>): number {
  try {
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, rawHits, [rawHits, "length"]);
    if (descriptor === undefined || descriptor === null) return 0;
    if (!("value" in descriptor)) return 0;
    const value = descriptor.value;
    if (typeof value !== "number" || !numberIsFinite(value) || value < 0) return 0;
    return mathFloor(value);
  } catch {
    return 0;
  }
}

/**
 * Coerce a runtime hit into a plain `string` title.  The hit is
 * expected to expose a string `title` own-property; anything else is
 * dropped silently.  A hostile object with inherited getters /
 * `Proxy` traps cannot smuggle data through this helper because we
 * only read through `Reflect`-safe, own-property-only access.  The
 * descriptor probe is captured-intrinsic so a live
 * `Object.getOwnPropertyDescriptor` mutation cannot smuggle a
 * hostile descriptor past the boundary.
 */
function normaliseHit(value: unknown): string | undefined {
  try {
    if (value === null || typeof value !== "object" || arrayIsArray(value)) {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    // Read only an own data descriptor. Accessor descriptors are
    // rejected without invoking their getter.
    const descriptor = reflectApply(objectGetOwnPropertyDescriptor, Object, [record, "title"]);
    if (descriptor === undefined || descriptor === null || !("value" in descriptor)) {
      return undefined;
    }
    const title = descriptor.value;
    return typeof title === "string" ? title : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build a closed error envelope.  Only the published categorical
 * vocabulary is allowed at the call sites; the message is the
 * canonical (non-sensitive) per-code message and is never derived
 * from the runtime / request value.  The envelope and the
 * `error` payload are frozen on a null prototype so a hostile
 * inherited getter cannot smuggle data back out.
 */
function buildErrorEnvelope(
  id: string,
  code:
    | "invalid_request"
    | "busy"
    | "too_large"
    | "permission_denied"
    | "service_unavailable"
    | "stale_revision"
    | "conflict"
    | "sync_failed"
    | "vault_locked"
    | "not_found"
    | "local_sync_marker_failed"
    | "unapproved_pending"
    | "unsupported_content"
    | "sync_required",
): RpcAnyResponseEnvelope {
  // One table, not two. `serializeRpcResponse` refuses an envelope whose
  // message is not exactly the protocol's fixed string for its code, so a
  // second copy here is a trap: a mismatched word turns a categorical refusal
  // into a failed serialization and a dropped connection.
  const message = RPC_ERROR_MESSAGES[code];

  const error: RpcErrorEnvelope["error"] = objectFreeze(
    objectCreate(null, {
      code: { value: code, enumerable: true, configurable: false, writable: false },
      message: {
        value: message,
        enumerable: true,
        configurable: false,
        writable: false,
      },
    }),
  ) as RpcErrorEnvelope["error"];

  const envelope: RpcErrorEnvelope = objectFreeze(
    objectCreate(null, {
      id: { value: id, enumerable: true, configurable: false, writable: false },
      ok: { value: false, enumerable: true, configurable: false, writable: false },
      error: { value: error, enumerable: true, configurable: false, writable: false },
    }),
  ) as RpcErrorEnvelope;

  return envelope;
}
