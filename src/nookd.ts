/**
 * `nookd` process entry point.
 *
 * The daemon has one explicit production startup form:
 * `nookd --config <absolute-config-path>`.  It composes the validated
 * service config, the systemd credential store, the bounded production
 * runtime, and the Unix server.  No other startup form may select defaults.
 */

import { readFileSync } from "node:fs";
import process from "node:process";
import { resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkServiceConfig,
  formatCheckReport,
  loadServiceConfig,
  SERVICE_CONFIG_BACKEND,
  SERVICE_CONFIG_CREDENTIAL_NAME,
  SERVICE_CONFIG_SETTINGS_BACKENDS,
  SERVICE_CONFIG_ALLOWED_METHODS,
  type LoadServiceConfigOptions,
  type LoadServiceConfigResult,
  type ServiceConfig,
  type ServiceConfigSettingsBackend,
} from "./config/service-config.js";
import {
  createSystemdCredentialKeyStore,
  NOOKBRIDGE_DB_KEY_LABEL,
  type CreateSystemdCredentialKeyStoreOptions,
} from "./keystore/systemd-credential-keystore.js";
import type { SecureKeyStore } from "./keystore/keystore.js";
import {
  bindServiceRuntimeSyncUploadPolicy,
  createProductionServiceRuntime,
  type CreateProductionServiceRuntimeOptions,
  type ServiceRuntime,
} from "./service/service-runtime.js";
import {
  startNookdServer,
  type NookdServerHandle,
  type NookdServerRuntime,
  type StartNookdServerOptions,
} from "./service/nookd-server.js";
import { DEFAULT_SERVICE_ABUSE_BOUNDS } from "./service/service-abuse-bounds.js";
import {
  MAIN_THREAD_ROW_CHARS,
  PROJECTION_WORKER_OLD_GENERATION_MB,
  PROJECTION_WORKER_STACK_MB,
  PROJECTION_WORKER_YOUNG_GENERATION_MB,
  WORKER_ROUTING_CHARS,
} from "./core/size-limits.js";
import { resolveGroupId } from "./service/socket-group-resolver.js";
import { createLogger } from "./logging/logger.js";
import {
  assertProjectionWorkerEntry,
  createProjectionWorkerHost,
  type ProjectionWorkerHost,
  type ProjectionWorkerHostOptions,
} from "./service/projection-worker.js";
import type {
  ProjectStoredContentInput,
  StoredContentProjection,
} from "./service/stored-content-projection.js";
import type { RpcMethod } from "./service/rpc-protocol.js";
import { createLargeRowGate } from "./service/large-row-gate.js";
import { createStoredProjectionRoute } from "./service/stored-projection-route.js";
import { projectStoredContent } from "./service/stored-content-projection.js";
import { asRevisionToken } from "./core/notesnook-write-contract.js";
import { NotesnookReadOnlyProjectionError } from "./core/notesnook-readonly-projection.js";
import { createServicePolicyFromMethods, type ServicePolicy } from "./service/service-policy.js";
import {
  buildNotebookIndex,
  type NotebookIndex,
  type NotebookRecord,
} from "./settings/notebook-index.js";
import { createOperatorDiscoveryHandler } from "./service/operator-discovery-handler.js";
import { createOperatorRefusalLog } from "./service/operator-refusal.js";
import { runOperatorPathDiagnostic } from "./service/rpc-handler.js";
import {
  createOperatorDiscoveryRuntime,
  createOperatorHandleRegistry,
  operatorPeerKey,
} from "./service/operator-discovery-runtime.js";
import {
  createOperatorWriteRuntime,
  operatorPreMutationRefusal,
  type OperatorWriteSource,
} from "./service/notes-operator-write-runtime.js";
import { createOperatorConflictResolveRuntime } from "./service/notes-conflict-resolve-runtime.js";
import { createOperatorConflictInspectRuntime } from "./service/notes-conflict-inspect-runtime.js";
import { createNotesUndoStore, type OperationStoreFs } from "./service/notes-undo-store.js";
import {
  createOperationStoreFs,
  deriveOperationStoreKey,
} from "./service/notes-operation-store-fs.js";
import { configureOpaquePlaceholderKey } from "./core/note-document-native.js";
import { createOperatorAuthorizer } from "./service/operator-authorizer.js";
import {
  DEFAULT_OPERATOR_SOCKET_MODE,
  validateSocketMode,
} from "./service/operator-socket-server.js";
import {
  createImplicitOperatorAccessPolicy,
  createSystemPrincipalDirectory,
  describeOperatorAccessFailure,
  parseOperatorAccessConfig,
  resolveOperatorAccess,
  type OperatorAccessConfig,
  type OperatorAccessPolicy,
  type PrincipalDirectory,
} from "./service/operator-capabilities.js";
import {
  createOperatorUploadApprovalRuntime,
  type OperatorUploadApprovalCoordinator,
} from "./service/operator-upload-approval-runtime.js";
import {
  FAIL_CLOSED_DISCOVERY_VISIBILITY,
  createDiscoveryVisibility,
} from "./service/discovery-visibility.js";
import { createSettingsEvaluator } from "./settings/settings-evaluator.js";
import { loadSettings } from "./settings/settings-loader.js";

const freeze = Object.freeze;

/** Leave this much of the request deadline for framing and the reply. */
const PROJECTION_WORKER_DEADLINE_MARGIN_MS = 2_000;
const defineProperty = Object.defineProperty;
const isArray = Array.isArray;
const reflectApply = Reflect.apply;
const reflectGet = Reflect.get;
const reflectOwnKeys = Reflect.ownKeys;

export {
  createNookdServer,
  startNookdServer,
  type NookdServerHandle,
  type NookdServerRuntime,
  type StartNookdServerOptions,
} from "./service/nookd-server.js";

export {
  SERVICE_CONFIG_BACKEND,
  SERVICE_CONFIG_CREDENTIAL_NAME,
  SERVICE_CONFIG_ERROR_CATEGORIES,
  ServiceConfigError,
  checkServiceConfig,
  formatCheckReport,
  isServiceConfigError,
  loadServiceConfig,
  type LoadServiceConfigOptions,
  type LoadServiceConfigResult,
  type ServiceConfig,
  type ServiceConfigCheckReport,
  type ServiceConfigErrorCategory,
  type ServiceConfigStat,
} from "./config/service-config.js";

export { SERVICE_CONFIG_READ_POLICY } from "./config/service-config.js";

export type NookdOutputStream = Readonly<{ write: (chunk: string) => unknown }>;
export type NookdCliOutput = Readonly<{
  stdout: NookdOutputStream;
  stderr: NookdOutputStream;
}>;

export type NookdStartupRuntime = Pick<ServiceRuntime, "search" | "cleanup"> &
  Partial<
    Pick<
      ServiceRuntime,
      | "readOnly"
      | "status"
      | "listNotebooks"
      | "noteMetadata"
      | "readNoteLockState"
      | "createNote"
      | "appendNote"
      | "updateNote"
      | "operatorCreateNote"
      | "operatorUpdateNote"
      | "localConflictResolve"
      | "localConflictInspector"
      | "deleteNote"
      | "resolveNotePath"
      | "pathDiagnostic"
      | "lockedNoteProof"
      | "requestSync"
      | "listNotebooksForSettings"
      | "resolveNotebookPath"
    >
  > & {
    /** Shared coordinator capability used by the operator approval method. */
    readonly operatorUploadApproval?: OperatorUploadApprovalCoordinator;
  };

type OperatorWriteSourceInputs = Readonly<{
  operatorCreateNote: NookdStartupRuntime["operatorCreateNote"];
  operatorUpdateNote: NookdStartupRuntime["operatorUpdateNote"];
  readOnly: ServiceRuntime["readOnly"] | undefined;
}>;

/**
 * Build the operator write source from the operator-origin note variants so
 * every operator-initiated pending marker carries `origin:"operator"`.
 * Returns `undefined` (operator writes unavailable) unless both variants and
 * the read-only surface are present; it never falls back to the MCP variants.
 */
export function createOperatorWriteSource(
  inputs: OperatorWriteSourceInputs,
): OperatorWriteSource | undefined {
  const { operatorCreateNote, operatorUpdateNote, readOnly } = inputs;
  if (operatorCreateNote === undefined || operatorUpdateNote === undefined) return undefined;
  if (readOnly === undefined) return undefined;
  return {
    create: operatorCreateNote,
    read: async (noteId: string) => {
      // One snapshot, so the revision an edit is preconditioned on is the
      // revision of the content it was built from.  A refused body (locked, or
      // unreadable) throws, as the separate content read did.
      const readSnapshot = readOnly.readNoteSnapshot;
      if (readSnapshot === undefined) return undefined;
      const snapshot = await readSnapshot(noteId);
      if (snapshot === undefined) return undefined;
      const revision = snapshot.metadata.revision;
      if (typeof revision !== "string" || revision.length === 0) return undefined;
      if ("contentRefusal" in snapshot) {
        throw snapshot.contentRefusal === "locked"
          ? new NotesnookReadOnlyProjectionError("vault_locked")
          : new Error("content unavailable");
      }
      return { revision, content: snapshot.content };
    },
    update: async (command: {
      readonly noteId: string;
      readonly expectedRevision: string;
      readonly content: { readonly type: "tiptap" | "html"; readonly data: string };
    }) => {
      let updated: Awaited<ReturnType<typeof operatorUpdateNote>>;
      try {
        updated = await operatorUpdateNote({
          id: command.noteId,
          expectedRevision: asRevisionToken(command.expectedRevision),
          patch: { storedContent: command.content },
        });
      } catch (error) {
        const refusal = operatorPreMutationRefusal(error);
        if (refusal !== undefined) return { kind: "refused", code: refusal };
        const code =
          error !== null && typeof error === "object"
            ? (error as { readonly code?: unknown }).code
            : undefined;
        if (code === "stale_revision" || code === "conflict") return { kind: "conflict" };
        if (code === "vault_locked") return { kind: "locked" };
        return { kind: "error" };
      }
      // Honest revision reporting: read back what the daemon actually
      // stored rather than predicting the next token.
      const after = await readOnly.noteMetadata(command.noteId);
      const revision = after?.revision;
      if (typeof revision !== "string" || revision.length === 0) return { kind: "error" };
      return {
        kind: "updated",
        revision,
        ...(updated.syncWarning === undefined ? {} : { syncWarning: updated.syncWarning }),
      };
    },
  };
}

/** Narrow seams for testing composition without replacing production defaults. */
export type NookdStartupFactories = Readonly<{
  loadConfig: (path: string, options?: LoadServiceConfigOptions) => LoadServiceConfigResult;
  createKeyStore: (options: CreateSystemdCredentialKeyStoreOptions) => SecureKeyStore;
  createRuntime: (options: CreateProductionServiceRuntimeOptions) => Promise<NookdStartupRuntime>;
  readSettingsFile: (path: string) => string;
  startServer: (options: StartNookdServerOptions) => Promise<NookdServerHandle>;
  /**
   * Offline test seam for the operator store's filesystem. Production omits it, so the
   * store keeps using the real state directory. A test that must reach the operator
   * wiring without touching live state supplies an in-memory implementation.
   */
  createOperationStoreFs?: (directory: string) => OperationStoreFs;
  /**
   * Offline test seam for the user/group lookup that validates `operatorAccess`.
   * Production omits it and reads the system passwd and group files.
   */
  createPrincipalDirectory?: () => PrincipalDirectory;
  /**
   * Offline test seam for the projection worker entry check. Production omits it
   * and looks for the entry beside this module.
   */
  assertProjectionWorkerEntry?: () => void;
  /**
   * Offline test seam for the projection worker host. Production omits it and
   * constructs the real host with the registry's heap limits; this exists so a
   * test can observe the options the daemon actually passes.
   */
  createProjectionWorkerHost?: (options: ProjectionWorkerHostOptions) => ProjectionWorkerHost;
}>;

/**
 * The operator socket's permission bits.  `operator-socket-server` creates it with its
 * own default and nookd does not override it; the access validator needs the value to
 * decide whether a grant can be reached at all.  Imported, not restated, so the two
 * cannot drift.
 */
const OPERATOR_SOCKET_MODE = validateSocketMode(DEFAULT_OPERATOR_SOCKET_MODE);

export type NookdStartupOptions = Readonly<{
  configPath: string;
  /** Config-loader seam/options; never supplies credentials or overrides. */
  configOptions?: LoadServiceConfigOptions;
  /** Offline test seams; omitted by the real entry point. */
  factories?: NookdStartupFactories;
  /** Explicit settings path is a test-only seam; production uses systemd credentials. */
  settingsPath?: string;
  /**
   * Live keep-both resolve and abandon stay off unless this is exactly true. The shipped
   * entry point sets it; a daemon started without it refuses both methods with
   * service_unavailable, so the gate can close the surface again without removing code.
   */
  liveConflictResolve?: boolean;
}>;

/**
 * The gate for live conflict resolve and abandon. Returns the capability only when the
 * caller opted in, so a default daemon never builds the operator conflict runtime.
 */
export function gateLiveConflictResolve<T>(
  enabled: boolean | undefined,
  capability: T | undefined,
): T | undefined {
  return enabled === true ? capability : undefined;
}

/** Which optional capabilities the daemon built, and never anything else. */
export type StartupCapabilityInput = Readonly<{
  liveConflictResolveRequested: boolean;
  serviceConflictResolve: boolean;
  operatorStore: boolean;
  operatorWrite: boolean;
  operatorConflictResolve: boolean;
  conflictInspect: boolean;
  uploadApproval: boolean;
}>;

/**
 * The startup capability record.
 *
 * A refusal reply cannot distinguish "this daemon did not build that surface"
 * from "this surface refused you", and both look like `service_unavailable` from
 * outside. This record answers that at startup. It carries booleans and one
 * event name: no ids, handles, titles, paths or content, so it is safe to log.
 */
export function startupCapabilityRecord(
  input: StartupCapabilityInput,
): Readonly<Record<string, string | boolean>> {
  return freeze({
    event: "startup.capabilities",
    liveConflictResolveRequested: input.liveConflictResolveRequested,
    serviceConflictResolve: input.serviceConflictResolve,
    operatorStore: input.operatorStore,
    operatorWrite: input.operatorWrite,
    operatorConflictResolve: input.operatorConflictResolve,
    conflictInspect: input.conflictInspect,
    uploadApproval: input.uploadApproval,
  });
}

export const NOOKD_STARTUP_ERROR_CATEGORIES = freeze([
  "invalid_arguments",
  "configuration",
  "credentials",
  "settings_invalid",
  "runtime",
  "server",
] as const);
export type NookdStartupErrorCategory = (typeof NOOKD_STARTUP_ERROR_CATEGORIES)[number];

const NOOKD_STARTUP_ERROR_MESSAGES: Readonly<Record<NookdStartupErrorCategory, string>> = freeze({
  invalid_arguments: "nookd startup arguments are invalid",
  configuration: "nookd configuration startup failed",
  credentials: "nookd credential directory or startup failed",
  settings_invalid: "nookd settings startup failed",
  runtime: "nookd runtime startup failed",
  server: "nookd server startup failed",
});
const NOOKD_STARTUP_ERROR_MARKERS = new WeakSet<object>();

/** Public startup failures contain only a closed categorical message. */
export class NookdStartupError extends Error {
  declare readonly category: NookdStartupErrorCategory;

  constructor(category: NookdStartupErrorCategory, _message: string) {
    const safeCategory = isStartupCategory(category) ? category : "runtime";
    super(NOOKD_STARTUP_ERROR_MESSAGES[safeCategory]);
    defineProperty(this, "name", {
      configurable: false,
      enumerable: false,
      value: "NookdStartupError",
      writable: false,
    });
    defineProperty(this, "message", {
      configurable: false,
      enumerable: false,
      value: NOOKD_STARTUP_ERROR_MESSAGES[safeCategory],
      writable: false,
    });
    defineProperty(this, "category", {
      configurable: false,
      enumerable: true,
      value: safeCategory,
      writable: false,
    });
    defineProperty(this, "cause", { configurable: true, value: undefined });
    defineProperty(this, "__context__", { configurable: true, value: undefined });
    NOOKD_STARTUP_ERROR_MARKERS.add(this);
  }
}

const HELP =
  "Usage: nookd --help\n       nookd --check-config <absolute-config-path>\n       nookd --config <absolute-config-path>\n";
const CONFIGURATION_UNAVAILABLE =
  "nookd: invalid startup arguments; refusing to use implicit defaults\n";
const INVALID_CONFIG_ARGUMENT =
  "nookd: invalid configuration argument; refusing to inspect an unvalidated path\n";

const PRODUCTION_STARTUP_FACTORIES: NookdStartupFactories = freeze({
  loadConfig: (path, options) => loadServiceConfig(path, options),
  createKeyStore: (options) => createSystemdCredentialKeyStore(options),
  createRuntime: (options) => createProductionServiceRuntime(options),
  assertProjectionWorkerEntry: () => assertProjectionWorkerEntry(),
  readSettingsFile: (path) => readFileSync(path, "utf8"),
  startServer: (options) => startNookdServer(options),
});

/**
 * Compose and start the only permitted production daemon runtime.
 *
 * The config is loaded exactly once.  The credential label is fixed in this
 * module and the credential directory comes only from systemd's process
 * environment.  Runtime cleanup is wrapped once so both bind failure and
 * every later shutdown release resources exactly once.
 */
export async function startNookd(options: NookdStartupOptions): Promise<NookdServerHandle> {
  try {
    return await startNookdInternal(options);
  } catch (error) {
    const category = getSafeStartupCategory(error);
    if (category !== undefined) throw startupError(category);
    throw startupError("runtime");
  }
}

async function startNookdInternal(options: NookdStartupOptions): Promise<NookdServerHandle> {
  let configPath: string;
  let configOptions: LoadServiceConfigOptions | undefined;
  let factories: NookdStartupFactories;
  let settingsPath: string | undefined;
  // Captured once, like every other startup option, so a hostile getter cannot answer
  // differently at the point of use.
  let liveConflictResolveOption: boolean;
  try {
    if (typeof options !== "object" || options === null || isArray(options)) {
      throw startupError("invalid_arguments", "nookd startup arguments are invalid");
    }
    configPath = options.configPath;
    if (
      typeof configPath !== "string" ||
      hasControlCharacter(configPath) ||
      !isAbsolute(configPath) ||
      resolve(configPath) !== configPath
    ) {
      throw startupError("invalid_arguments", "nookd startup requires an absolute config path");
    }
    configOptions = options.configOptions;
    factories = options.factories ?? PRODUCTION_STARTUP_FACTORIES;
    settingsPath = options.settingsPath;
    liveConflictResolveOption = options.liveConflictResolve === true;
    if (
      settingsPath !== undefined &&
      (typeof settingsPath !== "string" ||
        hasControlCharacter(settingsPath) ||
        !isAbsolute(settingsPath) ||
        resolve(settingsPath) !== settingsPath)
    ) {
      throw startupError("invalid_arguments", "nookd settings path is invalid");
    }
  } catch (error) {
    const category = getSafeStartupCategory(error);
    throw startupError(category ?? "invalid_arguments");
  }

  // Before a store, socket or credential is opened: a package that omits the
  // worker entry fails here, where a failure leaves nothing behind, rather than
  // one read at a time falling back inline later. Nothing else has run yet, so
  // the store never has to be closed behind it.
  try {
    const refused = (
      factories.assertProjectionWorkerEntry ?? assertProjectionWorkerEntry
    )() as unknown;
    // A seam that returns a promise would otherwise pass this check while doing
    // its work later, so a refusal that arrives asynchronously escapes startup.
    if (typeof (refused as { then?: unknown } | undefined)?.then === "function") {
      throw new Error("projection worker entry check must be synchronous");
    }
  } catch {
    throw startupError("runtime");
  }

  let config: ServiceConfig;
  let policy: ServicePolicy;
  try {
    const loaded =
      configOptions === undefined
        ? factories.loadConfig(configPath)
        : factories.loadConfig(configPath, configOptions);
    // Defense in depth: the loader has already validated the config
    // before returning, but the `factories.loadConfig` seam is callable
    // by hostile tests/scripts.  Re-validate the result here so a
    // service-boundary caller can never forward an unsafe injected
    // config object (hostile getters, wrong backend/credential labels,
    // non-canonical paths, etc.) into createRuntime / startServer.
    config = narrowLoadedServiceConfig(loaded);
    // Policy construction is intentionally deferred until the settings evaluator
    // and trusted notebook index have both been built below.
  } catch {
    throw startupError("configuration", "nookd configuration startup failed");
  }

  // Per-principal operator access.  A present block must resolve through the
  // system user/group database; a principal that does not, is privileged, or
  // could never reach the socket refuses startup.  Only the closed code and the
  // entry index are logged - never the principal or the config.  An absent block
  // builds the implicit policy, resolving the base group's gid where the
  // directory can supply it, so an effective-group operator still matches.
  const accessDirectory = (factories.createPrincipalDirectory ?? createSystemPrincipalDirectory)();
  let operatorAccess: OperatorAccessPolicy | undefined;
  if (config.operatorAccess !== undefined) {
    try {
      operatorAccess = await resolveOperatorAccess({
        config: config.operatorAccess,
        socketGroup: config.socketGroup,
        socketMode: OPERATOR_SOCKET_MODE,
        serviceUid: process.geteuid?.(),
        directory: accessDirectory,
      });
    } catch (error) {
      // Code and entry index only: an index locates the entry in the config
      // without naming the principal.
      const failure = describeOperatorAccessFailure(error);
      createLogger({ bindings: { component: "nookd" } }).error("operator access refused", {
        code: failure.code,
        entryIndex: failure.entryIndex,
      });
      throw startupError("configuration", "nookd configuration startup failed");
    }
  } else {
    operatorAccess = await createImplicitOperatorAccessPolicy({ directory: accessDirectory });
  }

  let credentialsDirectory: string | undefined;
  try {
    credentialsDirectory = process.env.CREDENTIALS_DIRECTORY;
  } catch {
    throw startupError("credentials", "nookd credential directory is unavailable");
  }
  if (!isSystemdCredentialsDirectory(credentialsDirectory)) {
    throw startupError("credentials", "nookd credential directory is unavailable");
  }

  const resolvedSettingsPath = settingsPath ?? `${credentialsDirectory}/nookbridge-settings`;
  let settingsText: string;
  let settings: ReturnType<typeof loadSettings>;
  try {
    settingsText = factories.readSettingsFile(resolvedSettingsPath);
    if (typeof settingsText !== "string") throw new Error("invalid settings text");
    settings = loadSettings(JSON.parse(settingsText) as unknown);
  } catch {
    throw startupError("settings_invalid", "nookd settings startup failed");
  }

  let keys: SecureKeyStore;
  try {
    keys = factories.createKeyStore({
      credentialsDirectory,
      credentialName: NOOKBRIDGE_DB_KEY_LABEL,
    });
  } catch {
    throw startupError("credentials", "nookd credential startup failed");
  }

  // Placeholder tokens are keyed from the database key; a store without one
  // keeps the per-process random key.
  try {
    const material = keys.getDatabaseKey();
    configureOpaquePlaceholderKey(typeof material === "string" ? material : undefined);
  } catch {
    configureOpaquePlaceholderKey(undefined);
  }

  let status: NookdStartupRuntime["status"];
  let listNotebooks: NookdStartupRuntime["listNotebooks"];
  let noteMetadata: NookdStartupRuntime["noteMetadata"];
  let runtimeReadNoteLockState: NookdStartupRuntime["readNoteLockState"];
  let createNote: NookdStartupRuntime["createNote"];
  let appendNote: NookdStartupRuntime["appendNote"];
  let updateNote: NookdStartupRuntime["updateNote"];
  let operatorCreateNote: NookdStartupRuntime["operatorCreateNote"];
  let operatorUpdateNote: NookdStartupRuntime["operatorUpdateNote"];
  let localConflictResolve: NookdStartupRuntime["localConflictResolve"];
  let localConflictInspector: NookdStartupRuntime["localConflictInspector"];
  let deleteNote: NookdStartupRuntime["deleteNote"];
  let resolveNotePath: NookdStartupRuntime["resolveNotePath"];
  let pathDiagnostic: NookdStartupRuntime["pathDiagnostic"];
  let lockedNoteProof: NookdStartupRuntime["lockedNoteProof"];
  let requestSync: NookdStartupRuntime["requestSync"];
  let runtimeCleanup: NookdStartupRuntime["cleanup"] | undefined;
  let readOnly: ServiceRuntime["readOnly"] | undefined;
  let listNotebooksForSettings: NonNullable<NookdStartupRuntime["listNotebooksForSettings"]>;
  let resolveNotebookPath: NookdStartupRuntime["resolveNotebookPath"];
  let operatorUploadApproval: NookdStartupRuntime["operatorUploadApproval"];
  let notebookIndex: NotebookIndex;
  // Hoisted out of the settings try-block: the operator authorizer needs it to
  // decide per-notebook overrides, and it would otherwise be block-scoped.
  let settingsEvaluator: ReturnType<typeof createSettingsEvaluator> | undefined;
  let settingsPhase = false;
  try {
    const runtime = await factories.createRuntime({ stateDir: config.stateDir, keys });
    if (typeof runtime !== "object" || runtime === null) {
      throw new Error("invalid service runtime");
    }
    const capturedReadOnly = runtime.readOnly;
    const capturedSearch = runtime.search;
    const capturedStatus = runtime.status;
    const capturedListNotebooks = runtime.listNotebooks;
    const capturedNoteMetadata = runtime.noteMetadata;
    const capturedReadNoteLockState = runtime.readNoteLockState;
    const capturedCreateNote = runtime.createNote;
    const capturedAppendNote = runtime.appendNote;
    const capturedUpdateNote = runtime.updateNote;
    const capturedOperatorCreateNote = runtime.operatorCreateNote;
    const capturedOperatorUpdateNote = runtime.operatorUpdateNote;
    const capturedLocalConflictResolve = runtime.localConflictResolve;
    const capturedLocalConflictInspector = runtime.localConflictInspector;
    const capturedDeleteNote = runtime.deleteNote;
    const capturedResolveNotePath = runtime.resolveNotePath;
    const capturedPathDiagnostic = runtime.pathDiagnostic;
    const capturedLockedNoteProof = runtime.lockedNoteProof;
    const capturedRequestSync = runtime.requestSync;
    const capturedListNotebooksForSettings = runtime.listNotebooksForSettings;
    const capturedResolveNotebookPath = runtime.resolveNotebookPath;
    const capturedOperatorUploadApproval = runtime.operatorUploadApproval;
    const capturedCleanup = runtime.cleanup;
    if (
      (capturedReadOnly !== undefined &&
        (typeof capturedReadOnly !== "object" ||
          capturedReadOnly === null ||
          typeof capturedReadOnly.listNotes !== "function" ||
          typeof capturedReadOnly.search !== "function")) ||
      typeof capturedSearch !== "function" ||
      typeof capturedCleanup !== "function" ||
      (capturedStatus !== undefined && typeof capturedStatus !== "function") ||
      (capturedListNotebooks !== undefined && typeof capturedListNotebooks !== "function") ||
      (capturedNoteMetadata !== undefined && typeof capturedNoteMetadata !== "function") ||
      (capturedReadNoteLockState !== undefined &&
        typeof capturedReadNoteLockState !== "function") ||
      (capturedCreateNote !== undefined && typeof capturedCreateNote !== "function") ||
      (capturedAppendNote !== undefined && typeof capturedAppendNote !== "function") ||
      (capturedUpdateNote !== undefined && typeof capturedUpdateNote !== "function") ||
      (capturedOperatorCreateNote !== undefined &&
        typeof capturedOperatorCreateNote !== "function") ||
      (capturedOperatorUpdateNote !== undefined &&
        typeof capturedOperatorUpdateNote !== "function") ||
      (capturedLocalConflictResolve !== undefined &&
        typeof capturedLocalConflictResolve !== "object") ||
      (capturedLocalConflictInspector !== undefined &&
        typeof capturedLocalConflictInspector.inspectConflict !== "function") ||
      (capturedDeleteNote !== undefined && typeof capturedDeleteNote !== "function") ||
      (capturedResolveNotePath !== undefined && typeof capturedResolveNotePath !== "function") ||
      (capturedPathDiagnostic !== undefined && typeof capturedPathDiagnostic !== "function") ||
      (capturedLockedNoteProof !== undefined && typeof capturedLockedNoteProof !== "function") ||
      (capturedRequestSync !== undefined && typeof capturedRequestSync !== "function") ||
      typeof capturedListNotebooksForSettings !== "function" ||
      (capturedResolveNotebookPath !== undefined &&
        typeof capturedResolveNotebookPath !== "function") ||
      (capturedOperatorUploadApproval !== undefined &&
        (typeof capturedOperatorUploadApproval !== "object" ||
          capturedOperatorUploadApproval === null ||
          typeof capturedOperatorUploadApproval.approvePending !== "function" ||
          typeof capturedOperatorUploadApproval.blockingSummary !== "function"))
    ) {
      throw new Error("invalid service runtime");
    }
    const syncPolicyBound = bindServiceRuntimeSyncUploadPolicy(runtime, settings.upload);
    if (capturedRequestSync !== undefined && !syncPolicyBound) {
      throw new Error("invalid service runtime");
    }
    readOnly = capturedReadOnly;
    status = capturedStatus;
    listNotebooks = capturedListNotebooks;
    noteMetadata = capturedNoteMetadata;
    runtimeReadNoteLockState = capturedReadNoteLockState;
    createNote = capturedCreateNote;
    appendNote = capturedAppendNote;
    updateNote = capturedUpdateNote;
    operatorCreateNote = capturedOperatorCreateNote;
    operatorUpdateNote = capturedOperatorUpdateNote;
    localConflictResolve = capturedLocalConflictResolve;
    localConflictInspector = capturedLocalConflictInspector;
    deleteNote = capturedDeleteNote;
    resolveNotePath = capturedResolveNotePath;
    pathDiagnostic = capturedPathDiagnostic;
    lockedNoteProof = capturedLockedNoteProof;
    requestSync = capturedRequestSync;
    listNotebooksForSettings = capturedListNotebooksForSettings;
    resolveNotebookPath = capturedResolveNotebookPath;
    operatorUploadApproval = capturedOperatorUploadApproval;
    runtimeCleanup = capturedCleanup;

    settingsPhase = true;
    const notebookRecords = await listNotebooksForSettings();
    if (!Array.isArray(notebookRecords)) throw new Error("invalid notebook hierarchy");
    const notebookIds = new Set<string>();
    for (const notebook of notebookRecords) {
      if (typeof notebook.id !== "string") throw new Error("invalid notebook hierarchy");
      notebookIds.add(notebook.id);
    }
    for (const notebook of notebookRecords) {
      if (notebook.parentId !== undefined && !notebookIds.has(notebook.parentId)) {
        throw new Error("incomplete notebook hierarchy");
      }
    }
    notebookIndex = buildNotebookIndex(notebookRecords as readonly NotebookRecord[]);
    settingsEvaluator = createSettingsEvaluator(settings, notebookIndex);
    policy = createServicePolicyFromMethods(config.readPolicy, settingsEvaluator);
  } catch {
    if (runtimeCleanup !== undefined) await swallowCleanup(onceAsync(runtimeCleanup));
    throw startupError(
      settingsPhase ? "settings_invalid" : "runtime",
      settingsPhase ? "nookd settings startup failed" : "nookd runtime startup failed",
    );
  }

  if (runtimeCleanup === undefined) throw startupError("runtime", "nookd runtime startup failed");

  // One long-lived worker for the stored-content projection, owned here so its
  // lifetime and its audit sink belong to the daemon. The worker itself starts at
  // the first job, which is also when the derived key is read; a handover that
  // cannot be made fails that job rather than minting a key of its own. Its death
  // is recorded categorically: the reason, never a message.
  const projectionWorkerLogger = createLogger({ bindings: { component: "nookd" } });
  const createWorkerHost = factories.createProjectionWorkerHost ?? createProjectionWorkerHost;
  const projectionWorker = createWorkerHost({
    // The worker is a second V8 heap inside the daemon's cgroup; without these
    // it inherits an old-space default larger than the whole service is allowed
    // to use, so a runaway decode takes the daemon down with it instead of
    // dying alone as a `heap` worker death. Staging values: #337/C6 re-measures.
    resourceLimits: {
      maxOldGenerationSizeMb: PROJECTION_WORKER_OLD_GENERATION_MB,
      maxYoungGenerationSizeMb: PROJECTION_WORKER_YOUNG_GENERATION_MB,
      stackSizeMb: PROJECTION_WORKER_STACK_MB,
    },
    audit: (event) => projectionWorkerLogger.info("projection worker exited", { ...event }),
    // This bounds one projection, not the request: the margin covers framing and
    // the reply that travels back after it. A job can also wait in the queue
    // behind earlier jobs, and that wait is not charged to its own clock.
    jobTimeoutMs: Math.max(
      1_000,
      DEFAULT_SERVICE_ABUSE_BOUNDS.requestTimeoutMs - PROJECTION_WORKER_DEADLINE_MARGIN_MS,
    ),
  });
  // One permit for a large stored row, process-wide. A read holds it until its
  // answer is built: from just before its projection if it got the permit straight
  // away, from just before its second snapshot if it had to park first.
  //
  // The gate bounds the rows held under the permit, which is one. It does not bound
  // the rows in flight — every read fetches and measures its row before it can take
  // the permit, and reads fetch in parallel, so any number of rows can be mid-fetch.
  // What keeps a row out of the wait is the read's own drop before it parks; the
  // census keeps its row instead, because it has no snapshot to retake. The one
  // copy that can outlive a permit is a worker's: a timed-out projection settles
  // before `terminate()` finishes, so the dying worker still holds it for a while.
  //
  // The deadline a read's wait uses is the one the server derived for that specific
  // request, so the wait cannot outlast the request that is waiting for it; failing
  // that, `DEFAULT_LARGE_ROW_WAIT_MS`. `largeRowWaitMs` below goes only to the census
  // route, where it is the only budget there is.
  //
  // The slot bounds the wait, not the work after it: once a read has the permit
  // its projection runs under the worker's own deadline, and its answer can still
  // arrive after the request was abandoned. Bounding that too would mean cancelling
  // a job mid-projection; the server drops the response either way.
  const largeRowSlot = createLargeRowGate();
  const largeRowWaitMs = Math.max(
    1_000,
    DEFAULT_SERVICE_ABUSE_BOUNDS.requestTimeoutMs - PROJECTION_WORKER_DEADLINE_MARGIN_MS,
  );
  // The same route the read path takes, for the paths that hold no snapshot of
  // their own to retake: the edit census classifies each visible note the way a
  // read would, under the same slot and the same budget.
  const storedProjectionRoute = createStoredProjectionRoute(
    {
      worker: { project: (input) => projectionWorker.project(input) },
      slot: largeRowSlot,
      waitMs: largeRowWaitMs,
      // Routing and slot budgets are different questions; the census must route
      // where a read routes even though it gates where a read gates.
      routingChars: WORKER_ROUTING_CHARS,
      slotChars: MAIN_THREAD_ROW_CHARS,
    },
    projectStoredContent,
  );
  const cleanup = onceAsync(async () => {
    try {
      await projectionWorker.shutdown();
    } finally {
      await runtimeCleanup();
    }
  });

  // One visibility filter decides every discovery title: ordinary MCP
  // notes.search / notes.list_notebooks and operator browse / search.  Notebook
  // paths and ancestry come from one fresh listNotebooksForSettings snapshot per
  // request, never the boot-time index; a missing visibility input yields the
  // fail-closed filter (empty results), never the raw unfiltered runtime.
  const discoveryVisibility =
    readOnly === undefined || settingsEvaluator === undefined
      ? FAIL_CLOSED_DISCOVERY_VISIBILITY
      : createDiscoveryVisibility({
          source: readOnly,
          settingsEvaluator,
          listNotebooksForSettings,
        });
  const visibleSearch: NookdServerRuntime["search"] = async (query) =>
    freeze(
      (await discoveryVisibility.searchHits(query)).map((hit) => freeze({ title: hit.title })),
    );
  const rawListNotebooks = listNotebooks;
  const visibleListNotebooks =
    rawListNotebooks === undefined
      ? undefined
      : async (): Promise<
          ReturnType<typeof rawListNotebooks> extends Promise<infer R> ? R : never
        > => discoveryVisibility.filterNotebooks(await rawListNotebooks());

  const serverRuntime: NookdServerRuntime = freeze({
    search: visibleSearch,
    ...(status === undefined ? {} : { status }),
    ...(visibleListNotebooks === undefined ? {} : { listNotebooks: visibleListNotebooks }),
    ...(noteMetadata === undefined ? {} : { noteMetadata }),
    ...(runtimeReadNoteLockState === undefined
      ? {}
      : { readNoteLockState: runtimeReadNoteLockState }),
    ...(createNote === undefined ? {} : { createNote }),
    ...(appendNote === undefined ? {} : { appendNote }),
    ...(updateNote === undefined ? {} : { updateNote }),
    ...(deleteNote === undefined ? {} : { deleteNote }),
    ...(requestSync === undefined ? {} : { requestSync }),
    ...(resolveNotePath === undefined ? {} : { resolveNotePath }),
    ...(pathDiagnostic === undefined ? {} : { pathDiagnostic }),
    ...(lockedNoteProof === undefined ? {} : { lockedNoteProof }),
    // Bounded notes.get read: expose ONLY the one snapshot method, never the
    // full read-only adapter surface or a separate content reader.
    ...(readOnly?.readNoteSnapshot === undefined
      ? {}
      : {
          readOnly: freeze({
            readNoteSnapshot: readOnly.readNoteSnapshot.bind(readOnly),
          }),
        }),
    listNotebooksForSettings,
    projectionWorker: freeze({
      project: (
        input: ProjectStoredContentInput,
        options?: { readonly jobTimeoutMs?: number },
      ): Promise<StoredContentProjection | undefined> => projectionWorker.project(input, options),
      projectChunked: (
        input: ProjectStoredContentInput,
        options?: { readonly spanTokens?: number; readonly deadlineMs?: number },
      ) => projectionWorker.projectChunked(input, options),
    }),
    largeRowSlot: freeze({
      tryAcquire: () => largeRowSlot.tryAcquire(),
      wait: (deadline: number) => largeRowSlot.wait(deadline),
    }),
    cleanup,
  });

  const operatorHandles = createOperatorHandleRegistry();

  // T07 — the daemon-owned operation store and mutation runtime.
  //
  // The store holds encrypted native preimages, so its key is derived from
  // the daemon's own key material with a domain-separated HKDF rather than
  // reusing the database key directly.  Startup stays best-effort: if the
  // private store directory cannot be prepared we serve reads and leave
  // mutations categorically unavailable, instead of failing the whole
  // daemon (the MCP surface must keep working).
  let operatorStore: Awaited<ReturnType<typeof createNotesUndoStore>> | undefined;
  let operatorWrite: ReturnType<typeof createOperatorWriteRuntime> | undefined;
  let operatorConflictResolve: ReturnType<typeof createOperatorConflictResolveRuntime> | undefined;
  // The operator source is built from the operator-origin variants only; it
  // never falls back to the MCP `createNote` / `updateNote`.
  const operatorSource = createOperatorWriteSource({
    operatorCreateNote,
    operatorUpdateNote,
    readOnly,
  });
  if (operatorSource !== undefined) {
    try {
      const databaseKey = keys.getDatabaseKey();
      if (typeof databaseKey === "string" && databaseKey.length > 0) {
        const operationsDirectory = resolve(config.stateDir, "operations");
        const injectStoreFs = factories.createOperationStoreFs;
        const operationsFs =
          injectStoreFs === undefined
            ? createOperationStoreFs(operationsDirectory)
            : injectStoreFs(operationsDirectory);
        operatorStore = await createNotesUndoStore({
          fs: operationsFs,
          daemonKey: deriveOperationStoreKey(databaseKey),
        });
        operatorWrite = createOperatorWriteRuntime({
          store: operatorStore,
          resolveHandle: (handle, peer) => operatorHandles.resolve(handle, peer),
          mintHandle: (noteId, peer) => operatorHandles.mint(noteId, peer),
          source: operatorSource,
        });
        const gatedConflictResolve = gateLiveConflictResolve(
          liveConflictResolveOption,
          localConflictResolve,
        );
        if (gatedConflictResolve !== undefined) {
          operatorConflictResolve = createOperatorConflictResolveRuntime({
            capability: gatedConflictResolve,
            store: operatorStore,
            resolveHandle: (handle, peer) => operatorHandles.resolve(handle, peer),
          });
        }
      }
    } catch {
      operatorStore = undefined;
      operatorWrite = undefined;
      operatorConflictResolve = undefined;
    }
  }

  // Read-only inspection needs no operation store, so it is built apart from the
  // store's try block. It needs the inspector and the lock reader, and refuses
  // without the lock reader rather than reading content unchecked.
  const readNoteLockState = readOnly?.readNoteLockState;
  const operatorConflictInspect =
    localConflictInspector === undefined || readNoteLockState === undefined
      ? undefined
      : createOperatorConflictInspectRuntime({
          inspector: localConflictInspector,
          readNoteLockState,
          resolveHandle: (handle, peer) => operatorHandles.resolve(handle, peer),
        });

  // One categorical line naming the optional capabilities this daemon actually
  // built. It is booleans only — no ids, titles, paths or content — and it is
  // the difference between "the surface refused you" and "the surface is not
  // there", which the reply codes alone cannot distinguish.
  createLogger({ bindings: { component: "nookd" } }).info(
    "startup capabilities",
    startupCapabilityRecord({
      liveConflictResolveRequested: liveConflictResolveOption,
      serviceConflictResolve: localConflictResolve !== undefined,
      operatorStore: operatorStore !== undefined,
      operatorWrite: operatorWrite !== undefined,
      operatorConflictResolve: operatorConflictResolve !== undefined,
      conflictInspect: operatorConflictInspect !== undefined,
      uploadApproval: operatorUploadApproval !== undefined,
    }),
  );

  // One bounded record per refusal, saying whether the daemon never built the
  // runtime or built it and the call threw. The reply code cannot say that.
  const refusalLogger = createLogger({ bindings: { component: "nookd" } });
  const operatorRefusalLog = createOperatorRefusalLog({
    emit: (record) =>
      record.method === "operator.request.refused.suppressed"
        ? refusalLogger.info("operator refusals suppressed", record)
        : refusalLogger.info("operator request refused", record),
  });

  const operator =
    readOnly === undefined
      ? undefined
      : {
          socketPath: resolve(dirname(config.socketPath), "operator.sock"),
          refusalLog: operatorRefusalLog,
          // The production authorizer: admission, the operator capability for
          // mutations, the lock context, and the notebook policy.
          authorize: createOperatorAuthorizer({
            access: operatorAccess,
            // One line per principal-gate decision: the matched principal's index
            // and the family, nothing about the request.
            audit: (record) =>
              refusalLogger.info("operator access decision", {
                principalIndex: record.principalIndex,
                family: record.family,
              }),
            resolveHandle: (handle, peer) => operatorHandles.resolve(handle, peer),
            // A bare apply-undo names only an operation handle, so the note it
            // targets is resolved from the daemon's own committed record -
            // otherwise the seam would see no target and skip the lock check.
            resolveOperationNoteId: async (operationHandle, peer) => {
              if (operatorStore === undefined) return undefined;
              try {
                const record = await operatorStore.get(operationHandle, operatorPeerKey(peer));
                const payload = JSON.parse(record.payload) as { noteId?: unknown; owner?: unknown };
                if (payload.owner !== operatorPeerKey(peer)) return undefined;
                return typeof payload.noteId === "string" && payload.noteId.length > 0
                  ? payload.noteId
                  : undefined;
              } catch {
                return undefined;
              }
            },
            readNoteLockState: readOnly.readNoteLockState,
            readNoteNotebookPath: async (noteId) => {
              const metadata = await readOnly.noteMetadata(noteId);
              const notebookId = (metadata as { notebookId?: unknown } | undefined)?.notebookId;
              if (typeof notebookId !== "string" || notebookId.length === 0) return undefined;
              return resolveNotebookPath?.(notebookId);
            },
            // The operator seam decides deny-wins over every notebook the note
            // is attached to, including the ones only enumeration discovers.
            // Unknown or truncated membership returns undefined, which the
            // seam treats as a refusal rather than a skip.
            readNoteNotebookPaths: async (noteId) => {
              const metadata = await readOnly.noteMetadata(noteId);
              const record = metadata as
                | {
                    notebookId?: unknown;
                    notebookIds?: unknown;
                    notebookMembershipComplete?: unknown;
                  }
                | undefined;
              if (record === undefined) return undefined;
              if (record.notebookMembershipComplete === false) return undefined;
              const notebookIds: string[] = [];
              if (typeof record.notebookId === "string" && record.notebookId.length > 0) {
                notebookIds.push(record.notebookId);
              }
              if (Array.isArray(record.notebookIds)) {
                for (const value of record.notebookIds) {
                  if (
                    typeof value === "string" &&
                    value.length > 0 &&
                    !notebookIds.includes(value)
                  ) {
                    notebookIds.push(value);
                  }
                }
              }
              if (notebookIds.length === 0) return undefined;
              const paths: string[] = [];
              for (const id of notebookIds) {
                const path = await resolveNotebookPath?.(id);
                // One unresolvable notebook makes the whole decision unknown.
                if (typeof path !== "string" || path.length === 0) return undefined;
                if (!paths.includes(path)) paths.push(path);
              }
              return paths;
            },
            resolveNotebookPath,
            evaluateNotebookPolicy:
              settingsEvaluator === undefined
                ? undefined
                : (operation, notebookPath) =>
                    settingsEvaluator(operation, notebookPath === undefined ? {} : { notebookPath })
                      .allowed,
          }),
          handle: (() => {
            const discoveryRuntime = createOperatorDiscoveryRuntime(
              { readOnly } as ServiceRuntime,
              operatorHandles,
              discoveryVisibility,
              storedProjectionRoute,
            );
            const { create: _untrackedCreate, ...discoveryMethods } = discoveryRuntime;
            return createOperatorDiscoveryHandler(
              {
                ...discoveryMethods,
                ...(operatorConflictResolve === undefined
                  ? {}
                  : {
                      resolveConflict: operatorConflictResolve.resolveConflict,
                      abandonConflict: operatorConflictResolve.abandonConflict,
                    }),
                ...(operatorConflictInspect === undefined
                  ? {}
                  : { inspectConflict: operatorConflictInspect.inspectConflict }),
                ...(operatorWrite?.create === undefined ? {} : { create: operatorWrite.create }),
                ...(operatorWrite === undefined
                  ? {}
                  : {
                      editPreimage: operatorWrite.editPreimage,
                      applyEdit: operatorWrite.applyEdit,
                      applyUndo: operatorWrite.applyUndo,
                      operationStatus: operatorWrite.operationStatus,
                      operationList: operatorWrite.operationList,
                    }),
                ...(pathDiagnostic === undefined
                  ? {}
                  : {
                      pathDiagnostic: (request) =>
                        runOperatorPathDiagnostic(request as never, serverRuntime),
                    }),
                ...(operatorUploadApproval === undefined
                  ? {}
                  : {
                      approveUpload:
                        createOperatorUploadApprovalRuntime(operatorUploadApproval).approveUpload,
                    }),
              },
              { onRefusal: operatorRefusalLog },
            );
          })(),
        };

  let serverShutdown: () => Promise<void>;
  try {
    const server = await factories.startServer({
      socketPath: config.socketPath,
      runtime: serverRuntime,
      ...(operator === undefined ? {} : { operator }),
      policy,
      socketGroup: config.socketGroup,
      resolveGroupId,
      abuseBounds: DEFAULT_SERVICE_ABUSE_BOUNDS,
      auditLogger: createLogger({ bindings: { component: "nookd" } }),
    });
    if (typeof server !== "object" || server === null || isArray(server)) {
      throw new Error("invalid nookd server handle");
    }
    const serverSocketPath = server.socketPath;
    const capturedShutdown = server.shutdown;
    const capturedClose = server.close;
    if (
      typeof serverSocketPath !== "string" ||
      !isAbsolute(serverSocketPath) ||
      serverSocketPath !== config.socketPath ||
      typeof capturedShutdown !== "function" ||
      typeof capturedClose !== "function"
    ) {
      throw new Error("invalid nookd server handle");
    }
    serverShutdown = () => reflectApply(capturedShutdown, server, []);
  } catch {
    await swallowCleanup(cleanup);
    throw startupError("server", "nookd server startup failed");
  }

  const shutdown = onceAsync(async () => {
    let failed = false;
    try {
      await serverShutdown();
    } catch {
      failed = true;
    }
    // Close the operation store so its derived key is zeroed with the rest
    // of the daemon's secrets.  A close failure must not mask shutdown.
    if (operatorStore !== undefined) {
      try {
        await operatorStore.close();
      } catch {
        failed = true;
      }
    }
    // A window that dropped records has not flushed yet; without this the
    // count of what was suppressed is lost when traffic stops.
    operatorRefusalLog.flush();
    try {
      await cleanup();
    } catch {
      failed = true;
    }
    if (failed) throw startupError("server", "nookd server shutdown failed");
  });

  return freeze({
    socketPath: config.socketPath,
    shutdown,
    close: shutdown,
  });
}

function isSystemdCredentialsDirectory(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !hasControlCharacter(value) &&
    isAbsolute(value) &&
    !value.split("/").some((segment) => segment === "..")
  );
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Re-validate an already-loaded {@link LoadServiceConfigResult} before the
 * startup path trusts it.  The dedicated loader has already validated the
 * config before returning, but the `factories.loadConfig` seam is callable
 * by hostile tests/scripts; this validator is the only thing standing
 * between an injected `{ ok: true, config }` and the runtime / server.
 *
 * The validator:
 *
 *   - reads every field via {@link Reflect.get} inside a try/catch so a
 *     Proxy with a throwing getter cannot turn the validator into a raw
 *     exception;
 *   - captures each field EXACTLY ONCE so a side-effecting getter cannot
 *     reach a different value on the second access;
 *   - rejects any non-`ok` result, any non-object result, any config that
 *     is missing a required slot, any config that has additional slots,
 *     any non-string field, any field that is not frozen-string equal to
 *     the canonical deployment value, and any stateDir / socketPath that
 *     is not an absolute canonical-text path under its allowed root.
 *
 * It MUST NOT echo the offending value, the config path, or the injected
 * keys.  On any failure it throws an opaque `Error` so the surrounding
 * try/catch in `startNookdInternal` maps it to the closed `configuration`
 * startup category.
 */
function narrowLoadedServiceConfig(loaded: unknown): ServiceConfig {
  // Reject the result object itself before touching any field.  A hostile
  // result object may have a throwing `ok` getter or a getter that
  // returns different values on each access; both are caught here.
  const safeLoaded = safeGet(loaded, "ok");
  if (safeLoaded !== true) throw new Error("invalid service config");
  const configSource = safeGet(loaded, "config");
  const configRecord = safeAsObject(configSource);

  // Capture each required field EXACTLY ONCE through Reflect.get so a
  // hostile getter that mutates state cannot reach a different value on
  // the second read.  Validate field-by-field before reading the next so
  // the error surface is closed.
  const stateDir = captureStringField(configRecord, "stateDir");
  const socketPath = captureStringField(configRecord, "socketPath");
  const socketGroup = captureStringField(configRecord, "socketGroup");
  const backend = captureStringField(configRecord, "backend");
  const credentialName = captureStringField(configRecord, "credentialName");
  const readPolicy = captureReadPolicyField(configRecord, "readPolicy");

  // Reject any extra slot the hostile config might have tacked on.
  // `Object.keys` is itself hostile-getter-safe via Reflect.ownKeys below
  // (covers symbol keys too).
  const ownKeys = reflectOwnKeys(configRecord);
  if (ownKeys.length < 6 || ownKeys.length > 8) throw new Error("invalid service config");
  // Re-validated, not trusted: the loader seam is callable by hostile tests/scripts.
  // The parse returns a fresh frozen copy, so a later getter cannot answer differently.
  let operatorAccess: OperatorAccessConfig | undefined;
  if (ownKeys.some((key) => key === "operatorAccess")) {
    try {
      operatorAccess = parseOperatorAccessConfig(safeGet(configRecord, "operatorAccess"));
    } catch {
      throw new Error("invalid service config");
    }
  }
  const hasSettingsBackend = ownKeys.some((key) => key === "settingsBackend");
  let settingsBackend: ServiceConfigSettingsBackend | undefined;
  if (hasSettingsBackend) {
    const candidate = safeGet(configRecord, "settingsBackend");
    if (
      typeof candidate !== "string" ||
      !SERVICE_CONFIG_SETTINGS_BACKENDS.includes(candidate as ServiceConfigSettingsBackend)
    ) {
      throw new Error("invalid service config");
    }
    settingsBackend = candidate as ServiceConfigSettingsBackend;
  }
  for (const key of ownKeys) {
    if (
      key !== "stateDir" &&
      key !== "socketPath" &&
      key !== "socketGroup" &&
      key !== "backend" &&
      key !== "credentialName" &&
      key !== "readPolicy" &&
      key !== "settingsBackend" &&
      key !== "operatorAccess"
    ) {
      throw new Error("invalid service config");
    }
  }

  if (
    !isCanonicalAbsolutePath(stateDir, "/var/lib/nookbridge") ||
    !isCanonicalAbsolutePath(socketPath, "/run/nookbridge")
  ) {
    throw new Error("invalid service config");
  }
  if (backend !== SERVICE_CONFIG_BACKEND) {
    throw new Error("invalid service config");
  }
  if (credentialName !== SERVICE_CONFIG_CREDENTIAL_NAME) {
    throw new Error("invalid service config");
  }
  if (!isSafeSocketGroupToken(socketGroup)) {
    throw new Error("invalid service config");
  }
  if (readPolicy.length === 0 || readPolicy.length > SERVICE_CONFIG_ALLOWED_METHODS.length) {
    throw new Error("invalid service config");
  }
  for (let index = 0; index < readPolicy.length; index += 1) {
    const method = readPolicy[index];
    if (typeof method !== "string" || !isAllowedServiceMethod(method)) {
      throw new Error("invalid service config");
    }
    for (let previous = 0; previous < index; previous += 1) {
      if (readPolicy[previous] === method) throw new Error("invalid service config");
    }
  }

  return freeze({
    stateDir,
    socketPath,
    socketGroup,
    backend: SERVICE_CONFIG_BACKEND,
    credentialName: SERVICE_CONFIG_CREDENTIAL_NAME,
    ...(settingsBackend === undefined ? {} : { settingsBackend }),
    readPolicy,
    ...(operatorAccess === undefined ? {} : { operatorAccess }),
  });
}

function safeGet(record: unknown, key: string): unknown {
  try {
    return reflectGet(record as object, key);
  } catch {
    throw new Error("invalid service config");
  }
}

function safeAsObject(value: unknown): Record<PropertyKey, unknown> {
  try {
    if (typeof value !== "object" || value === null || isArray(value)) {
      throw new Error("invalid service config");
    }
    return value as Record<PropertyKey, unknown>;
  } catch {
    throw new Error("invalid service config");
  }
}

function captureStringField(record: Record<PropertyKey, unknown>, key: string): string {
  const value = safeGet(record, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("invalid service config");
  }
  return value;
}

function captureReadPolicyField(
  record: Record<PropertyKey, unknown>,
  key: string,
): readonly RpcMethod[] {
  const value = safeGet(record, key);
  if (!isArray(value)) throw new Error("invalid service config");
  const length = value.length;
  if (length === 0 || length > SERVICE_CONFIG_ALLOWED_METHODS.length) {
    throw new Error("invalid service config");
  }

  const captured: RpcMethod[] = [];
  for (let index = 0; index < length; index += 1) {
    let candidate: unknown;
    try {
      candidate = value[index];
    } catch {
      throw new Error("invalid service config");
    }
    if (typeof candidate !== "string" || !isAllowedServiceMethod(candidate)) {
      throw new Error("invalid service config");
    }
    for (let previous = 0; previous < index; previous += 1) {
      if (captured[previous] === candidate) throw new Error("invalid service config");
    }
    captured[index] = candidate;
  }
  return freeze(captured);
}

function isAllowedServiceMethod(value: string): value is RpcMethod {
  for (let index = 0; index < SERVICE_CONFIG_ALLOWED_METHODS.length; index += 1) {
    if (SERVICE_CONFIG_ALLOWED_METHODS[index] === value) return true;
  }
  return false;
}

function isCanonicalAbsolutePath(value: string, allowedRoot: string): boolean {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!isAbsolute(value)) return false;
  if (hasControlCharacter(value)) return false;
  // Canonical-text check: the literal path must already be in resolved form.
  if (resolve(value) !== value) return false;
  if (value === `${allowedRoot}/`) return false;
  return value === allowedRoot || value.startsWith(`${allowedRoot}/`);
}

function isSafeSocketGroupToken(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 64) return false;
  if (value === "." || value === "..") return false;
  return /^[A-Za-z0-9_.+-]+$/.test(value);
}

function onceAsync(task: () => void | Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  return (): Promise<void> => {
    if (inFlight !== undefined) return inFlight;
    inFlight = Promise.resolve().then(task);
    return inFlight;
  };
}

async function swallowCleanup(cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup();
  } catch {
    // Preserve the startup category; never expose a cleanup cause.
  }
}

function startupError(category: NookdStartupErrorCategory, _message?: string): NookdStartupError {
  return new NookdStartupError(category, NOOKD_STARTUP_ERROR_MESSAGES[category]);
}

function formatStartupError(error: unknown): string {
  const category = getSafeStartupCategory(error);
  if (category !== undefined) return `nookd: ${NOOKD_STARTUP_ERROR_MESSAGES[category]}\n`;
  return "nookd: startup failed\n";
}

function startupExitCode(error: unknown): number {
  return getSafeStartupCategory(error) === "invalid_arguments" ? 64 : 78;
}

function isStartupCategory(value: unknown): value is NookdStartupErrorCategory {
  return (
    typeof value === "string" &&
    (NOOKD_STARTUP_ERROR_CATEGORIES as readonly string[]).includes(value)
  );
}

function getSafeStartupCategory(error: unknown): NookdStartupErrorCategory | undefined {
  if (typeof error !== "object" || error === null || !NOOKD_STARTUP_ERROR_MARKERS.has(error)) {
    return undefined;
  }
  try {
    const category = (error as { readonly category?: unknown }).category;
    return isStartupCategory(category) ? category : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run the CLI surface. Synchronous commands retain their existing numeric
 * return values; the explicit production startup returns a promise because
 * server construction and Unix binding are asynchronous.
 */
export function runNookdCli(
  argv: readonly string[] = process.argv.slice(2),
  output: NookdCliOutput | NookdOutputStream = process,
  stderrOrOptions?: NookdOutputStream | LoadServiceConfigOptions,
  options: LoadServiceConfigOptions = {},
  startupFactories?: NookdStartupFactories,
): number | Promise<number> {
  try {
    const result = runNookdCliInternal(argv, output, stderrOrOptions, options, startupFactories);
    if (typeof result === "number") return result;
    return result.catch(() => {
      safeWriteCliOutput(output, "nookd: startup failed\n");
      return 78;
    });
  } catch {
    safeWriteCliOutput(output, "nookd: startup failed\n");
    return 78;
  }
}

function runNookdCliInternal(
  argv: readonly string[] = process.argv.slice(2),
  output: NookdCliOutput | NookdOutputStream = process,
  stderrOrOptions?: NookdOutputStream | LoadServiceConfigOptions,
  options: LoadServiceConfigOptions = {},
  startupFactories?: NookdStartupFactories,
): number | Promise<number> {
  const stdout = "stdout" in output ? output.stdout : output;
  let stderr = "stderr" in output ? output.stderr : process.stderr;
  let checkOptions = options;

  if (stderrOrOptions !== undefined) {
    if ("write" in stderrOrOptions) {
      stderr = stderrOrOptions;
    } else {
      checkOptions = stderrOrOptions;
    }
  }

  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(HELP);
    return 0;
  }

  if (argv.length === 2 && argv[0] === "--check-config") {
    const configPath = argv[1];
    if (
      typeof configPath !== "string" ||
      hasControlCharacter(configPath) ||
      !isAbsolute(configPath) ||
      resolve(configPath) !== configPath
    ) {
      stderr.write(INVALID_CONFIG_ARGUMENT);
      return 64;
    }
    const report = checkServiceConfig(configPath, checkOptions);
    const text = `${formatCheckReport(report)}\n`;
    if (report.status === "pass") {
      stdout.write(text);
      return 0;
    }
    stderr.write(text);
    return 78;
  }

  if (argv.length === 2 && argv[0] === "--config") {
    const configPath = argv[1];
    if (
      typeof configPath !== "string" ||
      hasControlCharacter(configPath) ||
      !isAbsolute(configPath) ||
      resolve(configPath) !== configPath
    ) {
      stderr.write(INVALID_CONFIG_ARGUMENT);
      return 64;
    }
    return runNookdStartup(configPath, stdout, stderr, checkOptions, startupFactories);
  }

  stderr.write(CONFIGURATION_UNAVAILABLE);
  return 64;
}

function safeWriteCliOutput(output: NookdCliOutput | NookdOutputStream, message: string): void {
  try {
    if (typeof output !== "object" || output === null) return;
    const candidate = reflectGet(output, "stderr");
    const stream = candidate === undefined ? output : candidate;
    const write = reflectGet(stream, "write");
    if (typeof write === "function") reflectApply(write, stream, [message]);
  } catch {
    // A hostile output object cannot turn a categorical failure into a raw
    // exception or influence the fallback message.
  }
}

/** Promise-normalized CLI entry point for callers that always await startup. */
export async function runNookdCliAsync(
  argv: readonly string[] = process.argv.slice(2),
  output: NookdCliOutput | NookdOutputStream = process,
  stderrOrOptions?: NookdOutputStream | LoadServiceConfigOptions,
  options: LoadServiceConfigOptions = {},
  startupFactories?: NookdStartupFactories,
): Promise<number> {
  return await runNookdCli(argv, output, stderrOrOptions, options, startupFactories);
}

/**
 * The options the real entry point starts the daemon with. Live conflict resolve is
 * enabled here on purpose, and the startup test pins that it stays enabled: removing the
 * option turns both operator methods off for every deployed daemon.
 */
export function productionStartupOptions(
  configPath: string,
  configOptions: LoadServiceConfigOptions,
  startupFactories: NookdStartupFactories | undefined,
): NookdStartupOptions {
  return {
    configPath,
    configOptions,
    // Live keep-both resolve is authorized. The gate stays in the daemon so the
    // option can be withdrawn here without removing the code or the tests.
    liveConflictResolve: true,
    ...(startupFactories === undefined ? {} : { factories: startupFactories }),
  };
}

async function runNookdStartup(
  configPath: string,
  stdout: NookdOutputStream,
  stderr: NookdOutputStream,
  configOptions: LoadServiceConfigOptions,
  startupFactories: NookdStartupFactories | undefined,
): Promise<number> {
  void stdout;
  try {
    await startNookd(productionStartupOptions(configPath, configOptions, startupFactories));
    return 0;
  } catch (error) {
    stderr.write(formatStartupError(error));
    return startupExitCode(error);
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = runNookdCli();
  if (typeof result === "number") {
    process.exitCode = result;
  } else {
    void result.then((code) => {
      process.exitCode = code;
    });
  }
}
