/**
 * Stage 4 — production projection from the pinned `@notesnook/core@8.1.3`
 * `Database` collections to the separately named live write capability.
 *
 * This module is the only place where a live `Database` instance is turned
 * into a write capability, and it is deliberately narrow:
 *
 *   - It reads exactly five collection slots (`notes`, `content`,
 *     `notebooks`, `tags`, `relations`) into a fresh, null-prototype
 *     structural runtime object.  The raw `Database` is never stored on that
 *     object, never returned, and never reachable from the published
 *     capability.  `user`, `tokenManager`, `kv`, `syncer`, `vault`,
 *     `attachments`, `backup`, `trash`, and every other slot stay behind the
 *     boundary.
 *   - The structural runtime is validated and bound by the existing
 *     `bindNotesnookWriteRuntime` → `NotesnookWriteAdapter` →
 *     `NotesnookLocalWriteComposition` chain.  No new mutation path is
 *     introduced by this module; it only supplies the already-reviewed chain
 *     with its production inputs.
 *   - The published capability exposes exactly `createNote`, `appendNote`,
 *     `updateNote`, and `pendingSnapshot`.  `requestSync` is intentionally
 *     NOT exposed: this local capability must not trigger remote execution.
 *     When no shared coordinator is supplied, its fallback executor refuses
 *     remote attempts and pending work stays pending; production supplies the
 *     shared coordinator to the separately named remote capability.
 *   - The capability is frozen and lifecycle-guarded: once the owning runtime
 *     has been closed, every method fails categorically instead of touching a
 *     torn-down database.
 */

import { DETERMINISTIC_MARKDOWN_CODEC } from "./notesnook-write-codec.js";
import { NotesnookWriteContractError } from "./notesnook-write-contract.js";
import {
  createNotesnookWriteAdapter,
  type NotesnookSyncRowBudgetSeam,
} from "./notesnook-write-adapter.js";
import { bindNotesnookWriteRuntime } from "./notesnook-write-wiring.js";
import {
  createNotesnookLocalWriteComposition,
  type NotesnookLocalWriteComposition,
  type NotesnookPendingSyncHandle,
  type NotesnookWriteOrigin,
} from "./notesnook-write-composition.js";
import { SyncCoordinator, type SyncExecutor } from "./notesnook-sync-coordinator.js";
import type { NotesnookRecoveryJournal } from "./notesnook-recovery-journal.js";
import type { NotesnookLiveWriteCapability } from "./notesnook-write-admin.js";

/** The five collection slots the write chain consumes. */
const WRITE_RUNTIME_SLOTS: readonly string[] = [
  "notes",
  "content",
  "notebooks",
  "tags",
  "relations",
];

function capabilityError(): Error {
  const error = new NotesnookWriteContractError("sync_failed");
  Object.defineProperty(error, "name", {
    configurable: true,
    value: "NotesnookLiveWriteCapabilityError",
  });
  return error;
}

/**
 * True when `database` exposes every collection slot the write chain needs.
 *
 * Used by the live factory so a legacy auth-only injected fake simply remains
 * without the optional write capability instead of failing construction.
 */
export function hasLiveWriteSurface(database: unknown): boolean {
  if (typeof database !== "object" || database === null) return false;
  try {
    return WRITE_RUNTIME_SLOTS.every((slot) => slot in (database as object));
  } catch {
    return false;
  }
}

/**
 * Read one collection slot through a hostile-getter-safe accessor.
 *
 * A throwing accessor, a missing slot, or a primitive slot is a categorical
 * failure; the observed value is never echoed.
 */
function readCollection(database: object, slot: string): object {
  let value: unknown;
  try {
    value = Reflect.get(database, slot, database);
  } catch {
    throw capabilityError();
  }
  if (typeof value !== "object" || value === null) throw capabilityError();
  return value;
}

/**
 * Project the live `Database` collections into the structural write runtime.
 *
 * The returned object is a FRESH null-prototype record holding only the five
 * collection references.  It is consumed immediately by
 * `bindNotesnookWriteRuntime` and is never published.
 */
function projectWriteRuntime(database: object): object {
  const runtime = Object.create(null) as Record<string, unknown>;
  for (const slot of WRITE_RUNTIME_SLOTS) {
    Object.defineProperty(runtime, slot, {
      configurable: false,
      enumerable: true,
      writable: false,
      value: readCollection(database, slot),
    });
  }
  return Object.freeze(runtime);
}

/**
 * Build the local-write composition for a live database.
 *
 * The standalone local composition's fallback executor refuses remote
 * attempts, so a pending marker remains pending.  Production supplies the
 * shared coordinator to the separately named remote capability.
 */
export function createLiveLocalWriteComposition(
  database: object,
  options: LiveWriteCompositionOptions = {},
): NotesnookLocalWriteComposition {
  const seam = bindNotesnookWriteRuntime(
    projectWriteRuntime(database) as Parameters<typeof bindNotesnookWriteRuntime>[0],
  );
  const coordinator =
    options.coordinator ??
    new SyncCoordinator({
      // The standalone local composition remains safe by default.  A live
      // caller supplies the shared coordinator below; this fallback never
      // fabricates a remote receipt.
      executor: (() => ({ status: "failed" as const })) satisfies SyncExecutor,
    });
  // Layer 2 of the batch-jam guard: the adapter refuses a produced row
  // (`sync_required`, before any mutator) when its P would push the
  // coordinator's deduped pending total over budget. The seam is bound
  // only when the supplied handle provides the check — production and
  // the fallback above are real coordinators and always do; legacy test
  // handles without it keep the pre-budget behaviour.
  let syncRowBudget: NotesnookSyncRowBudgetSeam | undefined;
  try {
    const check = (coordinator as unknown as Record<string, unknown>)["checkSyncRowCapacity"];
    if (typeof check === "function") {
      syncRowBudget = {
        checkSyncRowCapacity: (candidate) =>
          Reflect.apply(check as (...args: unknown[]) => unknown, coordinator, [candidate]),
      };
    }
  } catch {
    syncRowBudget = undefined;
  }
  const adapter = createNotesnookWriteAdapter({
    source: seam,
    codec: DETERMINISTIC_MARKDOWN_CODEC,
    ...(options.recoveryJournal === undefined ? {} : { recoveryJournal: options.recoveryJournal }),
    ...(syncRowBudget === undefined ? {} : { syncRowBudget }),
  });
  return createNotesnookLocalWriteComposition({
    adapter,
    coordinator,
    ...(options.database === undefined ? {} : { database: options.database }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.readBeforeWrite === undefined ? {} : { readBeforeWrite: options.readBeforeWrite }),
  });
}

/** Options for sharing one coordinator between local writes and explicit sync. */
export type LiveWriteCompositionOptions = Readonly<{
  readonly coordinator?: NotesnookPendingSyncHandle;
  /**
   * Optional database identity for per-Database serialization.  When
   * provided, the resulting composition routes every public method
   * through the per-Database mutex (see {@link withMutex}).  When
   * omitted, the legacy per-instance reentrancy guard is the only
   * serialization — preserved for tests and injected fakes.
   */
  readonly database?: object;
  readonly recoveryJournal?: NotesnookRecoveryJournal;
  /**
   * Fixed origin of the resulting composition (see
   * {@link NotesnookWriteOrigin}).  Omitted means no origin is sent and the
   * coordinator's `"unknown"` default applies.
   */
  readonly origin?: NotesnookWriteOrigin;
  /**
   * Pull remote changes before every local mutation (Stage 2 prevention).
   * The live factory supplies this from the database; it is absent only on
   * legacy seams.
   */
  readonly readBeforeWrite?: () => Promise<unknown>;
}>;

/**
 * Project a live `Database` into the separately named write capability.
 *
 * `ensureOpen` is the owning runtime's lifecycle check; it runs before every
 * published method so a closed runtime cannot be driven through a captured
 * capability reference.
 */
export function projectLiveDatabaseToWriteCapability(
  database: object,
  ensureOpen: () => void,
  options: LiveWriteCompositionOptions = {},
): NotesnookLiveWriteCapability {
  const composition = createLiveLocalWriteComposition(database, options);
  return Object.freeze({
    createNote: async (command: Parameters<NotesnookLiveWriteCapability["createNote"]>[0]) => {
      ensureOpen();
      return composition.createNote(command as Parameters<typeof composition.createNote>[0]);
    },
    appendNote: async (command: Parameters<NotesnookLiveWriteCapability["appendNote"]>[0]) => {
      ensureOpen();
      return composition.appendNote(command as Parameters<typeof composition.appendNote>[0]);
    },
    updateNote: async (command: Parameters<NotesnookLiveWriteCapability["updateNote"]>[0]) => {
      ensureOpen();
      return composition.updateNote(command as Parameters<typeof composition.updateNote>[0]);
    },
    deleteNote: async (
      command: Parameters<NonNullable<NotesnookLiveWriteCapability["deleteNote"]>>[0],
    ) => {
      ensureOpen();
      return composition.deleteNote(command as Parameters<typeof composition.deleteNote>[0]);
    },
    pendingSnapshot: () => {
      ensureOpen();
      return composition.pendingSnapshot();
    },
  });
}
