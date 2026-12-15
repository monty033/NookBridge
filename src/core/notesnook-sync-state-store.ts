/**
 * Stage 4 — encrypted restart-safe coordinator metadata.
 *
 * The coordinator only needs synchronous load/save semantics while recording a
 * local commit. This adapter keeps that seam narrow and stores one JSON payload
 * under one fixed namespaced key in PersistentStorage's encrypted SQLite KV
 * table. It never creates a plaintext state file and never accepts an
 * arbitrary storage key from a caller.
 *
 * Pending-row P (`syncRowBytes`, S1j) lives in a second KV record under
 * {@link SYNC_COORDINATOR_STATE_ROW_BYTES_KEY}, keyed by
 * `"<sequence>:<noteId>"` and bound to the exact main-record bytes it was
 * written for by a SHA-256 hash (`mainSha256`). The main record keeps
 * exactly its pre-budget shape and exact-key validation, so a pre-S1j
 * build loads it unchanged on rollback (it never reads the sidecar key;
 * re-upgrading re-derives charges conservatively — see the coordinator).
 *
 * Crash ordering: the sidecar is written BEFORE the main record and
 * rewritten from the current markers on every save. A crash before the
 * sidecar leaves the previous consistent pair; a crash between the
 * writes leaves the old main record with a sidecar whose hash names a
 * different payload, so its entries are ignored as orphans (the loaded
 * queue charges exact-or-legacy, never a stale recorded value — sequence
 * reuse after a drain + restart cannot match); a crash after both
 * leaves the new consistent pair. Any missing or corrupt sidecar data
 * likewise yields no recorded P — the coordinator then charges the
 * fixed legacy bound — and can never fail the load.
 */

import { createHash } from "node:crypto";

import type { PersistentStorage } from "../storage/persistent-storage.js";
import {
  MAX_PENDING_MARKERS,
  type SyncCoordinatorState,
  type SyncMetadataStateStore,
} from "./notesnook-sync-coordinator.js";

/** Fixed, versioned namespace for the metadata-only queue state. */
export const SYNC_COORDINATOR_STATE_KEY = "nookbridge:sync-coordinator-state:v1" as const;

/**
 * Sidecar record for per-marker P (`"<sequence>:<noteId>"` → P). Pre-budget
 * builds never read this key: it is the only place P is persisted.
 */
export const SYNC_COORDINATOR_STATE_ROW_BYTES_KEY =
  "nookbridge:sync-coordinator-state:v1:sync-row-bytes" as const;

const MAX_NOTE_ID_LENGTH = 128;
const NOTE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

type SynchronousStorage = Pick<PersistentStorage, "readSync" | "writeSync">;

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOwnData(record: object, key: string): unknown {
  const descriptor = Reflect.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
    throw new Error("invalid sync metadata");
  }
  return descriptor.value;
}

function hasExactlyKeys(record: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(record);
  return (
    keys.length === expected.length &&
    expected.every((key) => keys.includes(key)) &&
    keys.every((key) => typeof key === "string")
  );
}

function normalizeState(value: unknown): SyncCoordinatorState {
  if (!isRecord(value) || !hasExactlyKeys(value, ["pending"])) {
    throw new Error("invalid sync metadata");
  }
  const rawPending = readOwnData(value, "pending");
  if (!Array.isArray(rawPending) || rawPending.length > MAX_PENDING_MARKERS) {
    throw new Error("invalid sync metadata");
  }

  const pending = rawPending.map((rawMarker, index) => {
    // Markers written before origins existed have no `origin` key.
    const hasOrigin = isRecord(rawMarker) && Reflect.ownKeys(rawMarker).includes("origin");
    if (
      !isRecord(rawMarker) ||
      !hasExactlyKeys(
        rawMarker,
        hasOrigin
          ? ["operation", "noteId", "sequence", "origin"]
          : ["operation", "noteId", "sequence"],
      )
    ) {
      throw new Error(`invalid sync metadata marker ${index}`);
    }
    const operation = readOwnData(rawMarker, "operation");
    const noteId = readOwnData(rawMarker, "noteId");
    const sequence = readOwnData(rawMarker, "sequence");
    const origin = hasOrigin ? readOwnData(rawMarker, "origin") : "unknown";
    if (
      (origin !== "mcp" && origin !== "operator" && origin !== "unknown") ||
      (operation !== "create" &&
        operation !== "append" &&
        operation !== "update" &&
        operation !== "delete") ||
      typeof noteId !== "string" ||
      noteId.length === 0 ||
      noteId.length > MAX_NOTE_ID_LENGTH ||
      !NOTE_ID_PATTERN.test(noteId) ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      throw new Error(`invalid sync metadata marker ${index}`);
    }
    return Object.freeze({ operation, noteId, sequence, origin });
  });

  return Object.freeze({ pending: Object.freeze(pending) });
}

/** Sidecar map key for one marker: sequence pins the marker, noteId its row. */
function syncRowBytesEntryKey(sequence: number, noteId: string): string {
  return `${sequence}:${noteId}`;
}

/** An own data property's value, or `undefined` — the tolerant sidecar read. */
function ownDataOrUndefined(record: object, key: string): unknown {
  try {
    const descriptor = Reflect.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

/**
 * Parse the sidecar record tolerantly: unknown root fields are ignored,
 * entries that are not a positive safe integer are skipped, and any
 * malformed payload yields whatever entries could be read (possibly none).
 * Entries apply only when the sidecar's `mainSha256` names the exact main
 * record bytes being loaded — a sidecar from any other save (including a
 * previous generation whose sequences were reused after a drain) is
 * ignored wholesale. Never throws — missing/corrupt P data must not fail
 * startup.
 */
function parseSyncRowBytesSidecar(
  encoded: unknown,
  mainEncoded: string,
): ReadonlyMap<string, number> {
  const entries = new Map<string, number>();
  try {
    if (typeof encoded !== "string") return entries;
    const parsed: unknown = JSON.parse(encoded);
    if (!isRecord(parsed)) return entries;
    const mainSha256 = ownDataOrUndefined(parsed, "mainSha256");
    if (typeof mainSha256 !== "string" || mainSha256 !== sha256(mainEncoded)) return entries;
    const rawEntries = ownDataOrUndefined(parsed, "entries");
    if (!isRecord(rawEntries)) return entries;
    for (const key of Reflect.ownKeys(rawEntries)) {
      if (typeof key !== "string") continue;
      const value = ownDataOrUndefined(rawEntries, key);
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) continue;
      entries.set(key, value);
    }
  } catch {
    return entries;
  }
  return entries;
}

/** SHA-256 hex of the exact main-record bytes a sidecar was written for. */
function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** PersistentStorage-backed implementation of the coordinator's sync store. */
export class PersistentSyncMetadataStateStore implements SyncMetadataStateStore {
  readonly #readSync: SynchronousStorage["readSync"];
  readonly #writeSync: SynchronousStorage["writeSync"];

  constructor(storage: SynchronousStorage) {
    try {
      if (!isRecord(storage)) throw new Error("invalid sync metadata storage");
      const readSync = Reflect.get(storage, "readSync", storage);
      const writeSync = Reflect.get(storage, "writeSync", storage);
      if (typeof readSync !== "function" || typeof writeSync !== "function") {
        throw new Error("invalid sync metadata storage");
      }
      this.#readSync = readSync.bind(storage);
      this.#writeSync = writeSync.bind(storage);
      Object.freeze(this);
    } catch {
      throw new Error("invalid sync metadata storage");
    }
  }

  load(): unknown {
    try {
      const encoded = this.#readSync(SYNC_COORDINATOR_STATE_KEY);
      if (encoded === undefined) return undefined;
      if (typeof encoded !== "string") throw new Error("invalid persisted sync metadata");
      const mainState = normalizeState(JSON.parse(encoded) as unknown);
      let entries: ReadonlyMap<string, number>;
      try {
        entries = parseSyncRowBytesSidecar(
          this.#readSync(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY),
          encoded,
        );
      } catch {
        entries = new Map<string, number>();
      }
      if (entries.size === 0) return mainState;
      return Object.freeze({
        pending: Object.freeze(
          mainState.pending.map((marker) => {
            const syncRowBytes = entries.get(syncRowBytesEntryKey(marker.sequence, marker.noteId));
            return syncRowBytes === undefined ? marker : Object.freeze({ ...marker, syncRowBytes });
          }),
        ),
      });
    } catch {
      throw new Error("invalid persisted sync metadata");
    }
  }

  save(state: SyncCoordinatorState): void {
    try {
      // The main record keeps exactly its pre-S1j shape: P is stripped
      // before the unchanged exact-key validator sees the markers, and
      // written only to the sidecar record. Write order is sidecar
      // FIRST, main second (see the file header): a crash between the
      // writes leaves the old main record beside a sidecar whose
      // mainSha256 names the new payload, so the load above ignores
      // those entries wholesale instead of ever matching a stale
      // sequence:noteId entry against a recreated marker.
      const mainPending = state.pending.map((marker) => {
        const { syncRowBytes: _syncRowBytes, ...mainMarker } = marker;
        return mainMarker;
      });
      // Validate a root-preserving copy so extra root keys are rejected
      // exactly as before; only the markers' P field is stripped.
      const normalized = normalizeState({ ...state, pending: mainPending });
      const encoded = JSON.stringify(normalized);
      if (typeof encoded !== "string") throw new Error("invalid sync metadata");
      const entries: Record<string, number> = {};
      for (const marker of state.pending) {
        if (marker.syncRowBytes !== undefined) {
          entries[syncRowBytesEntryKey(marker.sequence, marker.noteId)] = marker.syncRowBytes;
        }
      }
      this.#writeSync(
        SYNC_COORDINATOR_STATE_ROW_BYTES_KEY,
        JSON.stringify({ mainSha256: sha256(encoded), entries }),
      );
      this.#writeSync(SYNC_COORDINATOR_STATE_KEY, encoded);
    } catch {
      throw new Error("failed to persist sync metadata");
    }
  }
}

/** PersistentStorage-backed implementation factory for the coordinator's sync store. */
export function createPersistentSyncMetadataStateStore(
  storage: SynchronousStorage,
): PersistentSyncMetadataStateStore {
  return new PersistentSyncMetadataStateStore(storage);
}
