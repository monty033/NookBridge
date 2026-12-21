/**
 * Stage 5 Task 3 — isolated production service-runtime constructor.
 *
 * This module is the dedicated constructor the Stage 5 `nookd` daemon
 * will use.  It reuses the real-core setup plumbing from the CLI
 * live-login runtime but constrains the public surface and refuses
 * any non-production key backend BEFORE opening persistent storage or
 * importing `@notesnook/core`.
 *
 * Security invariants (Stage 5 service-boundary decision record):
 *
 *   - The constructor MUST fail closed when the supplied
 *     `SecureKeyStore` is not the literal `systemd-credential`
 *     variant with `productionSafe: true`, or when its key material
 *     is absent.  The guard fires before any filesystem touch and
 *     before any dynamic import of the pinned real-core package.
 *   - The returned {@link ServiceRuntime} exposes ONLY:
 *       - `readOnly` — the flattened Stage 3 read-only database;
 *       - `search`, `status`, `listNotebooks`, and `noteMetadata` — bounded
 *         read-only capabilities used by the Slice 2 RPC methods;
 *       - optional bounded local note writes;
 *       - optional approval-gated `requestSync()` backed by the existing
 *         remote-sync coordinator;
 *       - `cleanup()` — the idempotent service-owned teardown hook.
 *     No `Database`, no `user`, no `token`, no `kv`, no raw
 *     `localWrite`, no raw `remoteSync`, no `localConflictObserver`,
 *     no `providerFactory`, no credentials, no bodies, no mutators,
 *     and no generic core-method dispatch is reachable through this
 *     boundary.
 *   - Authentication / provisioning is intentionally absent.  The
 *     service consumes already-provisioned service-owned state; the
 *     upstream auth provider is wired ONLY into the CLI live-login
 *     path and never into the service RPC surface.
 *   - All errors emitted from this module are categorical.  They
 *     never include raw upstream error strings, paths, key bytes,
 *     credential labels, or `cause`/`__context__` details.
 *
 * Lifecycle ownership:
 *
 *   The service owns a single {@link ProductionRuntimeCore} closure
 *   returned by the live-login seam.  Calling `cleanup()` closes the
 *   encrypted persistent storage exactly once and is idempotent
 *   across concurrent and serial invocations.  After `cleanup()`
 *   resolves, every capability call returns a categorical
 *   `service_unavailable`-style error.
 */

import { normaliseStateDir } from "../config/state-dir.js";
import { buildNotebookIndex, type NotebookRecord } from "../settings/notebook-index.js";
import type { SecureKeyStore } from "../keystore/keystore.js";
import type { Logger } from "../logging/logger.js";
import type { NotesnookReadOnlyDatabase } from "../core/notesnook-readonly-adapter.js";
import type { NotesnookRealCoreModule } from "../core/notesnook-core-adapter.js";
import type { SyncUploadPolicy } from "../core/notesnook-sync-coordinator.js";
import type { LiveConflictResolveCapability } from "../core/notesnook-conflict-resolve-live.js";
import type { NotesnookLocalConflictInspector } from "../core/notesnook-local-conflict-projection.js";
import {
  isNotesnookWriteContractError,
  type AppendNoteCommand,
  type CreateNoteCommand,
  type DeleteNoteCommand,
  type NotesnookRevisionToken,
  type UpdateNoteCommand,
} from "../core/notesnook-write-contract.js";
import {
  isNotesnookReadOnlyAdapterError,
  type NotesnookReadOnlyContentDiagnostic,
} from "../core/notesnook-readonly-adapter.js";
import { isNotesnookReadOnlyProjectionError } from "../core/notesnook-readonly-projection.js";
import {
  isNotesnookWriteAdapterError,
  type AppendNoteResult,
  type CreateNoteResult,
  type DeleteNoteResult,
  type UpdateNoteResult,
} from "../core/notesnook-write-adapter.js";
import type { RpcLockedNoteProofResult, RpcNotesPathDiagnosticResult } from "./rpc-protocol.js";
import {
  createProductionRuntimeCore,
  type ProductionRuntimeCore,
} from "../auth/live-login-runtime.js";
import {
  parseExactNotePath,
  exactNotePathBytes,
  resolveExactNotePath,
  diagnoseExactNotePath,
  ExactNotePathError,
  type ExactNotePathInput,
  type ExactNotePathDiagnostic,
  type ExactNotePathResolution,
} from "./exact-note-path-resolver.js";

export type CreateProductionServiceRuntimeOptions = Readonly<{
  stateDir: string;
  /**
   * Production-safe key store.  MUST be the systemd-credential
   * variant with the literal `productionSafe: true`; any other
   * backend is refused categorically before the encrypted store is
   * opened or the real-core package is touched.
   */
  keys: SecureKeyStore;
  logger?: Logger;
  /** Offline test seam; never pass this from a production caller. */
  injectedModule?: NotesnookRealCoreModule;
}>;

/**
 * The bounded service surface.  FROZEN.  Every slot is
 * structurally validated, every method is wrapped so a throwing
 * hostile getter / method body never leaks a `cause` or
 * `__context__` out of the boundary.
 */
export interface ServiceRuntime {
  /**
   * Flattened Stage 3 read-only database.  Distinct from a raw
   * `Database`: only `search`, `status`, `sync`, `listNotebooks`,
   * and `getNoteMetadata` (the read-only allowlist) are reachable
   * through it.
   */
  readonly readOnly: NotesnookReadOnlyDatabase;
  /**
   * Title-only `notes.search` capability.  The bounded query is
   * validated up front; non-string / empty queries fail
   * categorically without ever touching the real-core.
   */
  readonly search: (query: string) => Promise<ReadonlyArray<Readonly<{ title: string }>>>;
  /**
   * Sync status.  `hasUnsyncedChanges: false` does NOT mean nothing is stranded:
   * conflicted rows are excluded from the unsynced set, so a note in conflict is
   * invisible to that flag.  `conflictedCount`, when present, is the number of
   * conflicted notes: a count only, with no titles, ids, revisions, or content.
   * It is bounded by the local conflict cap; a set beyond that cap fails status.
   * When the counter is not wired, the field is ABSENT, meaning "not measured".
   * An absent field is never reported as zero.
   */
  readonly status: () => Promise<
    Readonly<{ lastSynced: number; hasUnsyncedChanges: boolean; conflictedCount?: number }>
  >;
  readonly listNotebooks: () => Promise<
    ReadonlyArray<
      Readonly<{
        id: string;
        title: string;
        parentId?: string;
        dateCreated?: number;
        dateModified?: number;
      }>
    >
  >;
  /** Full hierarchy-proven notebook enumeration for boot-time settings. */
  readonly listNotebooksForSettings?: () => Promise<
    ReadonlyArray<
      Readonly<{
        id: string;
        title: string;
        parentId?: string;
        dateCreated?: number;
        dateModified?: number;
      }>
    >
  >;
  /** Refresh-resolve a notebook id through the full hierarchy projection. */
  readonly resolveNotebookPath?: (notebookId: string) => Promise<string | undefined>;
  readonly noteMetadata: (id: string) => Promise<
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
      }>
    | undefined
  >;
  /**
   * Decided lock state for one note, from metadata-only readers.  Optional:
   * a runtime that cannot answer without reading content omits it, and a
   * metadata-only `notes.get` then fails closed rather than guessing.
   */
  readonly readNoteLockState?: (id: string) => Promise<"locked" | "unlocked">;
  /** Resolve one exact hierarchical note path to an opaque id and revision. */
  readonly resolveNotePath?: (path: ExactNotePathInput) => Promise<ExactNotePathResolution>;
  /** Execute the closed daemon-owned locked-note acceptance proof. */
  readonly lockedNoteProof?: (
    path: ExactNotePathInput,
    authorizedResolution?: ExactNotePathResolution,
  ) => Promise<RpcLockedNoteProofResult>;
  /** Execute the closed, read-only exact-path resolver diagnostic. */
  readonly pathDiagnostic?: (path: ExactNotePathInput) => Promise<RpcNotesPathDiagnosticResult>;
  /** Optional bounded local note creation capability. */
  readonly createNote?: (command: CreateNoteCommand) => Promise<CreateNoteResult>;
  /** Optional bounded local note append capability. */
  readonly appendNote?: (command: AppendNoteCommand) => Promise<AppendNoteResult>;
  /** Optional bounded local note update capability. */
  readonly updateNote?: (command: UpdateNoteCommand) => Promise<UpdateNoteResult>;
  /**
   * Operator-origin variants of create/update.  Same semantics as the
   * MCP variants but the pending marker is stamped `origin:"operator"`.
   * Consumed only by the operator write source; never part of the RPC
   * or `startNookdServer` runtime.
   */
  readonly operatorCreateNote?: (command: CreateNoteCommand) => Promise<CreateNoteResult>;
  readonly operatorUpdateNote?: (command: UpdateNoteCommand) => Promise<UpdateNoteResult>;
  /**
   * Operator-only keep-both conflict resolve. Consumed only by the operator
   * discovery handler; never part of the MCP surface.
   */
  readonly localConflictResolve?: LiveConflictResolveCapability;
  /**
   * Operator-only, read-only conflict inspection. Consumed only by the operator
   * discovery handler; never part of the MCP surface.
   */
  readonly localConflictInspector?: NotesnookLocalConflictInspector;
  /** Optional bounded local single-note delete capability. */
  readonly deleteNote?: (command: DeleteNoteCommand) => Promise<DeleteNoteResult>;
  /** Optional edit-authorized, upload-gated outbound synchronization capability. */
  readonly requestSync?: () => Promise<
    Readonly<{ status: "idle" | "synced" | "failed"; pendingSync: boolean; attempts: number }>
  >;
  /**
   * Idempotent cleanup.  Closes the encrypted persistent storage
   * exactly once and is safe to call concurrently and repeatedly.
   * After cleanup resolves, every `search` call returns a
   * categorical `service_unavailable`-style error.
   */
  readonly cleanup: () => Promise<void>;
}

type ServiceRuntimeSyncPolicyBinder = (policy: SyncUploadPolicy) => boolean;

const serviceRuntimeSyncPolicyBinders = new WeakMap<object, ServiceRuntimeSyncPolicyBinder>();

/**
 * Internal daemon seam. The runtime instance does not expose a policy setter;
 * the first daemon binding wins, and later attempts are refused.
 * This helper is deliberately omitted from the package's public index.
 */
export function bindServiceRuntimeSyncUploadPolicy(
  runtime: object,
  policy: SyncUploadPolicy,
): boolean {
  return serviceRuntimeSyncPolicyBinders.get(runtime)?.(policy) ?? false;
}

/**
 * Construct an isolated production service runtime.
 *
 * Fails closed when:
 *
 *   - `keys.backend !== "systemd-credential"`;
 *   - `keys.productionSafe !== true`;
 *   - `keys.getDatabaseKey()` returns `undefined` or empty;
 *   - the real-core setup seam refuses the supplied options;
 *   - the encrypted persistent storage cannot be opened.
 *
 * Every failure is reported through a rejected promise whose
 * `Error` carries only a categorical message; no upstream detail,
 * no path, no key bytes, no credential label.
 */
export async function createProductionServiceRuntime(
  options: CreateProductionServiceRuntimeOptions,
): Promise<ServiceRuntime> {
  const normalized = normalizeServiceRuntimeOptions(options);
  assertProductionSafeKeyStore(normalized.keys);

  let key: string | undefined;
  try {
    key = normalized.keys.getDatabaseKey();
  } catch {
    throw serviceRuntimeError("service runtime key material is unavailable");
  }
  if (typeof key !== "string" || key.length === 0) {
    throw serviceRuntimeError("service runtime key material is unavailable");
  }

  // The production-safe guard has already passed and the key is
  // present; now hand off to the shared real-core setup seam.
  let core: ProductionRuntimeCore;
  try {
    core = await createProductionRuntimeCore({
      stateDir: normalized.stateDir,
      keys: normalized.keys,
      ...(normalized.logger === undefined ? {} : { logger: normalized.logger }),
      ...(normalized.injectedModule === undefined
        ? {}
        : { injectedModule: normalized.injectedModule }),
      localWriteOrigin: "mcp",
      operatorLocalWrite: true,
    });
  } catch {
    // The seam already normalises every internal failure to a
    // categorical Error; the public envelope is the service-runtime
    // equivalent.  We deliberately do not forward any upstream
    // message or storage detail from inside this try/catch.
    throw serviceRuntimeError("service runtime initialization failed");
  }

  if (core.handle.readOnly === undefined) {
    // Defensive: the real-core seam always produces a read-only
    // surface for production-backed runs, but a legacy injected
    // auth-only fake could omit it.  In that case the service
    // surface cannot satisfy `notes.search` and must fail closed.
    try {
      await core.cleanup();
    } catch {
      // best-effort teardown
    }
    throw serviceRuntimeError("service runtime read-only surface is unavailable");
  }

  return buildServiceRuntime(core);
}

function buildServiceRuntime(core: ProductionRuntimeCore): ServiceRuntime {
  const readOnly: NotesnookReadOnlyDatabase = core.handle.readOnly as NotesnookReadOnlyDatabase;
  const lifecycle = core.lifecycle;
  const cleanupOnce = (() => {
    let inFlight: Promise<void> | undefined;
    return (): Promise<void> => {
      if (inFlight) return inFlight;
      inFlight = core.cleanup();
      return inFlight;
    };
  })();

  const search = async (query: string): Promise<ReadonlyArray<Readonly<{ title: string }>>> => {
    if (lifecycle.isClosed()) {
      throw serviceRuntimeError("service runtime is unavailable");
    }
    if (typeof query !== "string" || query.length === 0) {
      throw serviceRuntimeError("service runtime search query must be a non-empty string");
    }
    let hits;
    try {
      hits = await readOnly.search(query);
    } catch {
      throw serviceRuntimeError("service runtime search failed");
    }
    return hits.map((hit) => Object.freeze({ title: hit.title }));
  };

  const status = async (): Promise<
    Readonly<{ lastSynced: number; hasUnsyncedChanges: boolean; conflictedCount?: number }>
  > => {
    if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
    try {
      // An unwired counter omits the field ("not measured"); it is never zero.
      const counter = core.handle.localConflictCounter;
      const [lastSynced, hasUnsyncedChanges, conflictedCount] = await Promise.all([
        readOnly.lastSynced(),
        readOnly.hasUnsyncedChanges(),
        counter === undefined ? undefined : counter.countLocalConflicts(),
      ]);
      return Object.freeze({
        lastSynced,
        hasUnsyncedChanges,
        ...(conflictedCount === undefined ? {} : { conflictedCount }),
      });
    } catch {
      throw serviceRuntimeError("service runtime status failed");
    }
  };

  const listNotebooks = async (): Promise<
    ReadonlyArray<
      Readonly<{
        id: string;
        title: string;
        dateCreated?: number;
        dateModified?: number;
      }>
    >
  > => {
    if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
    try {
      return Object.freeze(
        (await readOnly.listNotebooks()).map((notebook) => Object.freeze({ ...notebook })),
      );
    } catch {
      throw serviceRuntimeError("service runtime notebook listing failed");
    }
  };

  // Policy paths and discovery visibility use ONLY the strict, complete
  // hierarchy.  The tolerant `listNotebooksWithParents` (root-only fallback,
  // skipped records) is deliberately never consulted here: if the strict source
  // is unavailable, startup and every snapshot fail closed.
  const listNotebooksForSettingsSource = readOnly.listNotebooksWithParentsStrict;
  const listNotebooksForSettings =
    listNotebooksForSettingsSource === undefined
      ? undefined
      : async (): Promise<
          ReadonlyArray<
            Readonly<{
              id: string;
              title: string;
              parentId?: string;
              dateCreated?: number;
              dateModified?: number;
            }>
          >
        > => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
          try {
            return Object.freeze(
              (await listNotebooksForSettingsSource()).map((notebook) =>
                Object.freeze({ ...notebook }),
              ),
            );
          } catch {
            throw serviceRuntimeError("service runtime notebook hierarchy listing failed");
          }
        };

  const resolveNotebookPath =
    listNotebooksForSettings === undefined
      ? undefined
      : async (notebookId: string): Promise<string | undefined> => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
          if (typeof notebookId !== "string" || notebookId.length === 0) return undefined;
          try {
            const records = await listNotebooksForSettings();
            return buildNotebookIndex(records as readonly NotebookRecord[]).resolvePath(notebookId);
          } catch {
            throw serviceRuntimeError("service runtime notebook hierarchy listing failed");
          }
        };

  const noteMetadata = async (
    id: string,
  ): Promise<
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
  > => {
    if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
    if (typeof id !== "string" || id.length === 0)
      throw serviceRuntimeError("service runtime note id is invalid");
    try {
      const note = await readOnly.noteMetadata(id);
      return note === undefined ? undefined : Object.freeze({ ...note });
    } catch {
      throw serviceRuntimeError("service runtime note lookup failed");
    }
  };

  const findNotesByTitle = readOnly.findNotesByTitle;
  const findNoteIdsByNotebook = readOnly.findNoteIdsByNotebook;
  const hasNoteInNotebook = readOnly.hasNoteInNotebook;
  const resolveNotePath =
    listNotebooksForSettings === undefined ||
    findNotesByTitle === undefined ||
    findNoteIdsByNotebook === undefined
      ? undefined
      : async (path: ExactNotePathInput): Promise<ExactNotePathResolution> => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");

          // Validate and extract the title before touching the full notebook
          // hierarchy. Missing titles are definitively not_found; hierarchy
          // enumeration is only needed after a title candidate exists.
          const parsed = parseExactNotePath(path);
          let titleCandidates: Awaited<ReturnType<NonNullable<typeof findNotesByTitle>>>;
          try {
            titleCandidates = await findNotesByTitle(parsed.noteTitle);
          } catch {
            throw serviceRuntimeError("service runtime title search failed");
          }
          if (!Array.isArray(titleCandidates)) {
            throw serviceRuntimeError("service runtime title search failed");
          }
          if (titleCandidates.length === 0) {
            throw new ExactNotePathError("not_found");
          }

          const notebooks =
            parsed.notebookPath === undefined ? [] : await listNotebooksForSettings();
          return resolveExactNotePath(path, {
            notebooks,
            // Reuse the already validated title candidates; positive paths
            // must not perform a second live title search.
            findNotesByTitle: async () => titleCandidates,
            findNoteIdsByNotebook: (notebookId) => findNoteIdsByNotebook(notebookId),
            ...(hasNoteInNotebook === undefined
              ? {}
              : {
                  hasNoteInNotebook: (notebookId: string, noteId: string) =>
                    hasNoteInNotebook(notebookId, noteId),
                }),
            noteMetadata,
          });
        };

  const _exactPathDiagnostic =
    findNotesByTitle === undefined || findNoteIdsByNotebook === undefined
      ? undefined
      : async (path: ExactNotePathInput): Promise<RpcNotesPathDiagnosticResult> => {
          let pathBytes: number;
          let parsed: ReturnType<typeof parseExactNotePath>;
          try {
            pathBytes = exactNotePathBytes(path);
            parsed = parseExactNotePath(path);
          } catch {
            return pathDiagnosticReport(0, {
              title: "unavailable",
              notebook: "unavailable",
              directMembership: "unavailable",
              recursiveMembership: "unavailable",
              revision: "unavailable",
            });
          }

          let titleCandidates: Awaited<ReturnType<NonNullable<typeof findNotesByTitle>>>;
          try {
            titleCandidates = await findNotesByTitle(parsed.noteTitle);
          } catch {
            return pathDiagnosticReport(pathBytes, {
              title: "unavailable",
              notebook: parsed.notebookPath === undefined ? "not_applicable" : "unavailable",
              directMembership: "not_applicable",
              recursiveMembership: "not_applicable",
              revision: "unavailable",
            });
          }
          if (!Array.isArray(titleCandidates) || titleCandidates.length > 256) {
            return pathDiagnosticReport(pathBytes, {
              title: "unavailable",
              notebook: parsed.notebookPath === undefined ? "not_applicable" : "unavailable",
              directMembership: "not_applicable",
              recursiveMembership: "not_applicable",
              revision: "unavailable",
            });
          }
          if (titleCandidates.length === 0) {
            return pathDiagnosticReport(pathBytes, {
              title: "none",
              notebook: parsed.notebookPath === undefined ? "not_applicable" : "not_applicable",
              directMembership: "not_applicable",
              recursiveMembership: "not_applicable",
              revision: "not_applicable",
            });
          }

          let notebooks: Awaited<ReturnType<NonNullable<typeof listNotebooksForSettings>>> = [];
          if (parsed.notebookPath !== undefined) {
            if (listNotebooksForSettings === undefined) {
              return pathDiagnosticReport(pathBytes, {
                title: titleCandidates.length === 1 ? "one" : "multiple",
                notebook: "unavailable",
                directMembership: "not_applicable",
                recursiveMembership: "not_applicable",
                revision: "unavailable",
              });
            }
            try {
              notebooks = await listNotebooksForSettings();
            } catch {
              return pathDiagnosticReport(pathBytes, {
                title: titleCandidates.length === 1 ? "one" : "multiple",
                notebook: "unavailable",
                directMembership: "not_applicable",
                recursiveMembership: "not_applicable",
                revision: "unavailable",
              });
            }
          }

          let contentDiagnostic: NotesnookReadOnlyContentDiagnostic =
            unavailableContentDiagnostic();
          const contentCandidate = titleCandidates.length === 1 ? titleCandidates[0] : undefined;
          if (
            contentCandidate !== undefined &&
            readOnly.noteContentDiagnostic !== undefined &&
            typeof contentCandidate.id === "string"
          ) {
            try {
              contentDiagnostic = await readOnly.noteContentDiagnostic(contentCandidate.id);
            } catch {
              contentDiagnostic = unavailableContentDiagnostic();
            }
          }
          const diagnostic = await diagnoseExactNotePath(path, {
            notebooks,
            findNotesByTitle: async () => titleCandidates,
            findNoteIdsByNotebook: (notebookId) =>
              withDiagnosticTimeout(
                findNoteIdsByNotebook(notebookId),
                PATH_DIAGNOSTIC_MEMBERSHIP_TIMEOUT_MS,
              ),
            ...(hasNoteInNotebook === undefined
              ? {}
              : {
                  hasNoteInNotebook: (notebookId: string, noteId: string) =>
                    withDiagnosticTimeout(
                      hasNoteInNotebook(notebookId, noteId),
                      PATH_DIAGNOSTIC_MEMBERSHIP_TIMEOUT_MS,
                    ),
                }),
            noteMetadata,
          });
          return pathDiagnosticReport(pathBytes, { ...diagnostic, ...contentDiagnostic });
        };

  // The exact-path resolver is optional because it depends on notebook
  // membership capabilities. Prefer its full notebook-stage report when those
  // capabilities are wired; retain the search-backed content report otherwise.
  // The full report is bounded as a whole: title search, notebook listing and
  // membership probes all touch the live database, so a slow run falls back
  // to the search-backed report rather than hanging the operator CLI.
  const searchBackedPathDiagnostic = createSearchBackedPathDiagnostic(readOnly);
  const exactPathDiagnostic = _exactPathDiagnostic;
  const pathDiagnostic =
    exactPathDiagnostic === undefined
      ? searchBackedPathDiagnostic
      : async (path: ExactNotePathInput): Promise<RpcNotesPathDiagnosticResult> => {
          try {
            return await withDiagnosticTimeout(
              exactPathDiagnostic(path),
              PATH_DIAGNOSTIC_TOTAL_TIMEOUT_MS,
            );
          } catch {
            return searchBackedPathDiagnostic(path);
          }
        };

  const localWrite = core.handle.localWrite;
  const buildCreateNote =
    (
      capability: NonNullable<typeof localWrite>,
    ): ((command: CreateNoteCommand) => Promise<CreateNoteResult>) =>
    async (command: CreateNoteCommand): Promise<CreateNoteResult> => {
      if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
      try {
        const result = await capability.createNote(command);
        if (result.operation !== "create") {
          throw serviceRuntimeError("service runtime note creation failed");
        }
        return result;
      } catch (error) {
        if (isServiceRuntimeError(error)) throw error;
        // Categorical write refusals keep their own code, as on update, so a
        // create refused by the pending-queue bound is not reported as an outage.
        if (isNotesnookWriteAdapterError(error) || isNotesnookWriteContractError(error))
          throw error;
        throw serviceRuntimeError("service runtime note creation failed");
      }
    };
  const buildUpdateNote =
    (
      capability: NonNullable<typeof localWrite>,
    ): ((command: UpdateNoteCommand) => Promise<UpdateNoteResult>) =>
    async (command: UpdateNoteCommand): Promise<UpdateNoteResult> => {
      if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
      try {
        const result = await capability.updateNote(
          command as unknown as Parameters<typeof capability.updateNote>[0],
        );
        if (result.operation !== "update") {
          throw serviceRuntimeError("service runtime note update failed");
        }
        return result;
      } catch (error) {
        if (isServiceRuntimeError(error)) throw error;
        if (isNotesnookWriteAdapterError(error) || isNotesnookWriteContractError(error))
          throw error;
        throw serviceRuntimeError("service runtime write failed");
      }
    };
  const createNote = localWrite === undefined ? undefined : buildCreateNote(localWrite);
  // Operator-origin variants: same wrapper semantics, distinct capability.
  // Never handed to the RPC handler or `startNookdServer`.
  const operatorLocalWrite = core.handle.operatorLocalWrite;
  const operatorCreateNote =
    operatorLocalWrite === undefined ? undefined : buildCreateNote(operatorLocalWrite);
  const operatorUpdateNote =
    operatorLocalWrite === undefined ? undefined : buildUpdateNote(operatorLocalWrite);
  const localConflictResolve = core.handle.localConflictResolve;
  const localConflictInspector = core.handle.localConflictInspector;

  const appendNote =
    localWrite === undefined
      ? undefined
      : async (command: AppendNoteCommand): Promise<AppendNoteResult> => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
          try {
            const result = await localWrite.appendNote(command);
            if (result.operation !== "append") {
              throw serviceRuntimeError("service runtime note append failed");
            }
            return result;
          } catch (error) {
            if (isServiceRuntimeError(error)) throw error;
            if (isNotesnookWriteAdapterError(error) || isNotesnookWriteContractError(error))
              throw error;
            throw serviceRuntimeError("service runtime write failed");
          }
        };

  const updateNote = localWrite === undefined ? undefined : buildUpdateNote(localWrite);

  const deleteFn = localWrite?.deleteNote;
  const deleteNote =
    deleteFn === undefined
      ? undefined
      : async (command: DeleteNoteCommand): Promise<DeleteNoteResult> => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
          try {
            const result = await deleteFn(command);
            if (result.operation !== "delete") {
              throw serviceRuntimeError("service runtime note delete failed");
            }
            return result;
          } catch (error) {
            if (isServiceRuntimeError(error)) throw error;
            if (isNotesnookWriteAdapterError(error) || isNotesnookWriteContractError(error))
              throw error;
            throw serviceRuntimeError("service runtime write failed");
          }
        };

  const decidedReadNoteLockState = readOnly.readNoteLockState;
  const proofReadNoteLockState =
    decidedReadNoteLockState ??
    (async (id: string): Promise<"locked" | "unlocked"> => {
      const metadata = await noteMetadata(id);
      if (metadata === undefined) throw serviceRuntimeError("note lock state is unavailable");
      return metadata.locked === true ? "locked" : "unlocked";
    });
  const lockedNoteProof =
    resolveNotePath === undefined || updateNote === undefined || deleteNote === undefined
      ? undefined
      : createLockedNoteProof({
          resolveNotePath,
          readNoteLockState: proofReadNoteLockState,
          updateNote,
          deleteNote,
        });

  const remoteSync = core.handle.remoteSync;
  let syncUploadPolicy: SyncUploadPolicy = "attributed";
  let syncUploadPolicyBound = false;
  const requestSync =
    remoteSync === undefined
      ? undefined
      : async (): Promise<
          Readonly<{
            status: "idle" | "synced" | "failed";
            pendingSync: boolean;
            attempts: number;
          }>
        > => {
          if (lifecycle.isClosed()) throw serviceRuntimeError("service runtime is unavailable");
          try {
            return await remoteSync.requestSync(syncUploadPolicy);
          } catch {
            throw serviceRuntimeError("service runtime sync failed");
          }
        };

  const runtime = Object.freeze({
    readOnly,
    search,
    status,
    listNotebooks,
    ...(listNotebooksForSettings === undefined ? {} : { listNotebooksForSettings }),
    ...(resolveNotebookPath === undefined ? {} : { resolveNotebookPath }),
    noteMetadata,
    ...(decidedReadNoteLockState === undefined
      ? {}
      : { readNoteLockState: (id: string) => decidedReadNoteLockState(id) }),
    ...(resolveNotePath === undefined ? {} : { resolveNotePath }),
    ...(lockedNoteProof === undefined ? {} : { lockedNoteProof }),
    ...(pathDiagnostic === undefined ? {} : { pathDiagnostic }),
    ...(createNote === undefined ? {} : { createNote }),
    ...(appendNote === undefined ? {} : { appendNote }),
    ...(updateNote === undefined ? {} : { updateNote }),
    ...(operatorCreateNote === undefined ? {} : { operatorCreateNote }),
    ...(operatorUpdateNote === undefined ? {} : { operatorUpdateNote }),
    ...(localConflictResolve === undefined ? {} : { localConflictResolve }),
    ...(localConflictInspector === undefined ? {} : { localConflictInspector }),
    ...(deleteNote === undefined ? {} : { deleteNote }),
    ...(requestSync === undefined ? {} : { requestSync }),
    cleanup: cleanupOnce,
  });
  serviceRuntimeSyncPolicyBinders.set(runtime, (policy) => {
    if (syncUploadPolicyBound) return false;
    syncUploadPolicy = policy;
    syncUploadPolicyBound = true;
    return true;
  });
  return runtime;
}

function unavailableContentDiagnostic(): NotesnookReadOnlyContentDiagnostic {
  return Object.freeze({
    contentType: "unavailable",
    htmlPrefix: "unavailable",
    simpleChecklist: "unavailable",
    taskList: "unavailable",
    literalMarkdown: "unavailable",
  });
}

/** Per-call bound on one live membership probe in the operator path diagnostic. */
export const PATH_DIAGNOSTIC_MEMBERSHIP_TIMEOUT_MS = 1500;
/** Whole-run bound on the full operator path diagnostic before falling back. */
export const PATH_DIAGNOSTIC_TOTAL_TIMEOUT_MS = 8000;

/**
 * Bound one live membership probe inside the operator path diagnostic.
 * A timeout rejects, which the diagnostic maps to the categorical
 * `unavailable` stage; the timer is always cleared so a fast probe
 * leaves no pending handle behind.
 */
function withDiagnosticTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = globalThis.setTimeout(() => reject(new Error("diagnostic timeout")), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  });
}

export function createSearchBackedPathDiagnostic(
  readOnly: NotesnookReadOnlyDatabase,
): (path: ExactNotePathInput) => Promise<RpcNotesPathDiagnosticResult> {
  return async (path: ExactNotePathInput): Promise<RpcNotesPathDiagnosticResult> => {
    let pathBytes = 0;
    let parsed: Readonly<{ notebookPath: string | undefined; noteTitle: string }>;
    try {
      pathBytes = exactNotePathBytes(path);
      parsed = parseExactNotePath(path);
    } catch {
      return pathDiagnosticReport(0, {
        title: "unavailable",
        notebook: "unavailable",
        directMembership: "unavailable",
        recursiveMembership: "unavailable",
        revision: "unavailable",
      } satisfies ExactNotePathDiagnostic);
    }

    const unavailableMembership: Pick<
      ExactNotePathDiagnostic,
      "notebook" | "directMembership" | "recursiveMembership" | "revision"
    > = {
      notebook: parsed.notebookPath === undefined ? "not_applicable" : "unavailable",
      directMembership: "not_applicable",
      recursiveMembership: "not_applicable",
      revision: "unavailable",
    };

    let hits: Awaited<ReturnType<NotesnookReadOnlyDatabase["search"]>> | undefined;
    try {
      hits = await Promise.race([
        readOnly.search(parsed.noteTitle),
        new Promise<undefined>((resolve) => {
          globalThis.setTimeout(() => resolve(undefined), 2500);
        }),
      ]);
    } catch {
      hits = undefined;
    }
    if (hits === undefined || !Array.isArray(hits)) {
      return pathDiagnosticReport(pathBytes, {
        title: "unavailable",
        ...unavailableMembership,
      });
    }

    const candidates = hits.filter(
      (hit) => hit.source === "note" && hit.title === parsed.noteTitle,
    );
    const title = candidates.length === 0 ? "none" : candidates.length === 1 ? "one" : "multiple";
    let contentDiagnostic = unavailableContentDiagnostic();
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    if (candidate !== undefined && readOnly.noteContentDiagnostic !== undefined) {
      try {
        const contentResult = await Promise.race([
          readOnly.noteContentDiagnostic(candidate.id),
          new Promise<undefined>((resolve) => {
            globalThis.setTimeout(() => resolve(undefined), 1500);
          }),
        ]);
        if (contentResult !== undefined) contentDiagnostic = contentResult;
      } catch {
        contentDiagnostic = unavailableContentDiagnostic();
      }
    }

    return pathDiagnosticReport(pathBytes, {
      title,
      ...unavailableMembership,
      ...contentDiagnostic,
    });
  };
}

function pathDiagnosticReport(
  pathBytes: number,
  diagnostic: ExactNotePathDiagnostic & Partial<NotesnookReadOnlyContentDiagnostic>,
): RpcNotesPathDiagnosticResult {
  return Object.freeze({
    kind: "path_diagnostic" as const,
    pathBytes,
    ...unavailableContentDiagnostic(),
    ...diagnostic,
  });
}

export type LockedNoteProofDeps = Readonly<{
  resolveNotePath: (path: ExactNotePathInput) => Promise<ExactNotePathResolution>;
  readNoteLockState: (id: string) => Promise<"locked" | "unlocked">;
  updateNote: (command: UpdateNoteCommand) => Promise<unknown>;
  deleteNote: (command: DeleteNoteCommand) => Promise<unknown>;
}>;

const PROOF_REVISION_PATTERN = /^rev_[0-9a-f]{32}$/;

/** A well-formed revision guaranteed to differ from `revision` (last hex digit changed). */
function mismatchedProofRevision(revision: string): NotesnookRevisionToken | undefined {
  if (!PROOF_REVISION_PATTERN.test(revision)) return undefined;
  const last = revision.slice(-1);
  return `${revision.slice(0, -1)}${last === "0" ? "1" : "0"}` as NotesnookRevisionToken;
}

/**
 * Builds the locked-note proof.  The proof must never mutate a note: an
 * unlocked target reports update/delete as `permission_denied` without calling
 * a mutator, and a locked target is probed only with a deliberately
 * mismatched revision, so even an unexpectedly successful probe cannot apply.
 */
export function createLockedNoteProof(
  deps: LockedNoteProofDeps,
): (
  path: ExactNotePathInput,
  authorizedResolution?: ExactNotePathResolution,
) => Promise<RpcLockedNoteProofResult> {
  return async (path, authorizedResolution) => {
    let pathBytes: number;
    try {
      pathBytes = exactNotePathBytes(path);
    } catch {
      pathBytes = 0;
    }
    const report = {
      kind: "locked_note_proof" as const,
      pathBytes,
      read: "service_unavailable" as RpcLockedNoteProofResult["read"],
      update: "service_unavailable" as RpcLockedNoteProofResult["update"],
      delete: "service_unavailable" as RpcLockedNoteProofResult["delete"],
    };
    let resolution: ExactNotePathResolution;
    try {
      parseExactNotePath(path);
      resolution = authorizedResolution ?? (await deps.resolveNotePath(path));
    } catch (error) {
      if (error instanceof ExactNotePathError && error.code === "not_found") {
        return Object.freeze({
          ...report,
          read: "not_found",
          update: "not_found",
          delete: "not_found",
        });
      }
      return Object.freeze(report);
    }

    let isLocked: boolean;
    try {
      isLocked = (await deps.readNoteLockState(resolution.id)) === "locked";
    } catch (error) {
      if (!isVaultLockedReadProofError(error)) return Object.freeze(report);
      isLocked = true;
    }
    if (!isLocked) {
      return Object.freeze({
        ...report,
        read: "ok",
        update: "permission_denied",
        delete: "permission_denied",
      });
    }

    report.read = "vault_locked";
    const probeRevision = mismatchedProofRevision(resolution.expectedRevision);
    if (probeRevision === undefined) return Object.freeze(report);

    try {
      await deps.updateNote({
        id: resolution.id,
        expectedRevision: probeRevision,
        patch: { pinned: resolution.pinned === true },
      });
      report.update = "ok";
    } catch (error) {
      report.update = isVaultLockedWriteProofError(error) ? "vault_locked" : "service_unavailable";
    }
    if (report.update !== "vault_locked") return Object.freeze(report);

    try {
      await deps.deleteNote({ id: resolution.id, expectedRevision: probeRevision });
      report.delete = "ok";
    } catch (error) {
      report.delete = isVaultLockedWriteProofError(error) ? "vault_locked" : "service_unavailable";
    }
    return Object.freeze(report);
  };
}

function isVaultLockedReadProofError(error: unknown): boolean {
  // A locked record is refused on the READ path by the projection, which
  // throws a PROJECTION-owned error with the message `vault_locked`.  Checking
  // only the ADAPTER error class meant that refusal was never recognised as a
  // lock: the proof reported `service_unavailable`, so a working lock was
  // indistinguishable from a broken daemon and could not be demonstrated.
  if (!isNotesnookReadOnlyAdapterError(error) && !isNotesnookReadOnlyProjectionError(error)) {
    return false;
  }
  return error instanceof Error && error.message === "vault_locked";
}

function isVaultLockedWriteProofError(error: unknown): boolean {
  if (!isNotesnookWriteAdapterError(error) && !isNotesnookWriteContractError(error)) return false;
  if (typeof error !== "object" || error === null) return false;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    return descriptor !== undefined && "value" in descriptor && descriptor.value === "vault_locked";
  } catch {
    return false;
  }
}

type NormalizedServiceRuntimeOptions = Readonly<{
  stateDir: string;
  keys: SecureKeyStore;
  logger?: Logger;
  injectedModule?: NotesnookRealCoreModule;
}>;

function normalizeServiceRuntimeOptions(options: unknown): NormalizedServiceRuntimeOptions {
  try {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw serviceRuntimeError("invalid service runtime options");
    }
    const candidate = options as Record<string, unknown>;
    const stateDir = candidate.stateDir;
    if (typeof stateDir !== "string" || stateDir.length === 0) {
      throw serviceRuntimeError("invalid service runtime state directory");
    }
    const keys = candidate.keys;
    if (
      typeof keys !== "object" ||
      keys === null ||
      Array.isArray(keys) ||
      typeof (keys as { getDatabaseKey?: unknown }).getDatabaseKey !== "function"
    ) {
      throw serviceRuntimeError("invalid service runtime key store");
    }
    const logger = candidate.logger;
    if (logger !== undefined && (typeof logger !== "object" || logger === null)) {
      throw serviceRuntimeError("invalid service runtime logger");
    }
    const injectedModule = candidate.injectedModule;
    const normalisedStateDir = normaliseStateDir(stateDir);
    return {
      stateDir: normalisedStateDir,
      keys: keys as SecureKeyStore,
      ...(logger === undefined ? {} : { logger: logger as Logger }),
      ...(injectedModule === undefined
        ? {}
        : { injectedModule: injectedModule as NotesnookRealCoreModule }),
    };
  } catch (error) {
    if (isServiceRuntimeError(error)) throw error;
    throw serviceRuntimeError("invalid service runtime options");
  }
}

/**
 * Production-safe key store guard.
 *
 * Refuses any backend other than `systemd-credential` with the
 * literal `productionSafe: true`.  The discriminator is the
 * authoritative test; the runtime guard exists so a runtime caller
 * that bypasses the discriminated type (e.g. an `as unknown as
 * SecureKeyStore` cast) still cannot start the daemon with a
 * development-file backend.
 */
function assertProductionSafeKeyStore(keys: SecureKeyStore): void {
  try {
    if (keys.backend !== "systemd-credential") {
      throw serviceRuntimeError("service runtime requires a production-safe key store");
    }
    if ((keys as { productionSafe?: unknown }).productionSafe !== true) {
      throw serviceRuntimeError("service runtime requires a production-safe key store");
    }
  } catch (error) {
    if (isServiceRuntimeError(error)) throw error;
    throw serviceRuntimeError("service runtime requires a production-safe key store");
  }
}

function serviceRuntimeError(message: string): Error {
  const error = new Error(message);
  Object.defineProperty(error, "cause", { configurable: true, value: undefined });
  Object.defineProperty(error, "__context__", { configurable: true, value: undefined });
  return error;
}

function isServiceRuntimeError(error: unknown): boolean {
  return error instanceof Error && /^service runtime/.test(error.message);
}
