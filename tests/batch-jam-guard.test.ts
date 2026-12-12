/**
 * S1j — batch-jam guard: P admission (layer 1) + pending-byte budget (layer 2).
 *
 * Layer 1: every bridge write that produces a content row is admitted only
 * when `syncRowBytes` of the row as it will be stored and pushed is at
 * most `NOTESNOOK_ROW_ADMISSION_BYTES` (ceiling − 4 KiB guard). At today's
 * 262,144-byte data bound this cannot bind first (P ≤ ~6 × data bytes), so
 * no write outcome changes here — proven by the parity test at the end and
 * by the unchanged existing write suites.
 *
 * Layer 2: the coordinator records each produced row's P on its pending
 * marker and refuses (`sync_required`, before any mutator) a write whose
 * candidate P would push the deduped per-note latest-P total over
 * `SYNC_ROW_PENDING_BUDGET_BYTES`. Legacy markers without a recorded P
 * charge at the current admission bound, never zero; a confirmed drain
 * frees the executed batch's charges.
 *
 * The two S0 review nits are resolved by measuring the stored form in the
 * adapter's admission replica: it never emits `undefined` booleans, and it
 * substitutes core/SQLite's stored U+FFFD sequence for lone surrogates.
 * Both are pinned below, along with the helper's documented behaviour for
 * out-of-contract inputs.
 *
 * Fixtures are invented; no live daemon, account, or `var/` state beyond
 * fake in-memory seams and one raw store map.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  SyncCoordinator,
  type SyncCoordinatorState,
  type SyncLocalCommit,
  type SyncMetadataStateStore,
} from "../src/core/notesnook-sync-coordinator.js";
import {
  PersistentSyncMetadataStateStore,
  SYNC_COORDINATOR_STATE_KEY,
  SYNC_COORDINATOR_STATE_ROW_BYTES_KEY,
} from "../src/core/notesnook-sync-state-store.js";
import {
  buildAdmissionSyncRow,
  createNotesnookWriteAdapter,
  isNotesnookWriteAdapterError,
  measureAdmissionSyncRow,
  type NotesnookStoredContent,
  type NotesnookWriteDatabase,
} from "../src/core/notesnook-write-adapter.js";
import { DETERMINISTIC_MARKDOWN_CODEC } from "../src/core/notesnook-write-codec.js";
import { createNotesnookLocalWriteComposition } from "../src/core/notesnook-write-composition.js";
import { syncRowBytes } from "../src/core/sync-row-bytes.js";
import {
  createRevisionToken,
  isNotesnookWriteContractError,
  type NotesnookRevisionToken,
} from "../src/core/notesnook-write-contract.js";
import {
  LEGACY_SYNC_ROW_CHARGE_BYTES,
  NOTESNOOK_ROW_ADMISSION_BYTES,
  SYNC_ROW_PENDING_BUDGET_BYTES,
} from "../src/core/size-limits.js";

const DATE = 1_700_000_000_000;
const BUDGET = SYNC_ROW_PENDING_BUDGET_BYTES;

function commit(
  operation: SyncLocalCommit["operation"],
  id: string,
  syncRowBytesValue?: number,
): SyncLocalCommit {
  return Object.freeze({
    operation,
    id,
    localCommitted: true,
    remoteSynced: false,
    pendingSync: true,
    ...(syncRowBytesValue === undefined ? {} : { syncRowBytes: syncRowBytesValue }),
  });
}

function memoryStore(initial?: SyncCoordinatorState): {
  readonly store: SyncMetadataStateStore;
  readonly load: () => SyncCoordinatorState | undefined;
} {
  let state: SyncCoordinatorState | undefined = initial;
  return {
    store: {
      load: () => state,
      save: (next: SyncCoordinatorState) => {
        state = next;
      },
    },
    load: () => state,
  };
}

function coordinatorWith(
  executorStatus: "confirmed" | "failed" = "confirmed",
  store?: SyncMetadataStateStore,
): SyncCoordinator {
  return new SyncCoordinator({
    executor: () => ({ status: executorStatus }),
    ...(store === undefined ? {} : { stateStore: store }),
    now: () => 1000,
  });
}

async function codeOfAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (!isNotesnookWriteAdapterError(error) && !isNotesnookWriteContractError(error)) {
      throw new Error(`expected categorical error, got ${String(error)}`);
    }
    return (error as unknown as { code: string }).code;
  }
  throw new Error("expected the write to fail closed");
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (!isNotesnookWriteContractError(error) && !isNotesnookWriteAdapterError(error)) {
      throw new Error(`expected categorical error, got ${String(error)}`);
    }
    return (error as unknown as { code: string }).code;
  }
  throw new Error("expected the call to fail closed");
}

// ---------------------------------------------------------------------------
// Coordinator accounting.
// ---------------------------------------------------------------------------

describe("batch-jam guard — coordinator pending-byte accounting", () => {
  it("sums recorded P per distinct note", () => {
    const coordinator = coordinatorWith();
    expect(coordinator.pendingSyncRowBytes()).toBe(0);
    coordinator.recordLocalCommit(commit("create", "note-a", 1_000));
    coordinator.recordLocalCommit(commit("create", "note-b", 2_500));
    expect(coordinator.pendingSyncRowBytes()).toBe(3_500);
    const markers = coordinator.snapshot().pending;
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({ noteId: "note-a", syncRowBytes: 1_000 });
    expect(markers[1]).toMatchObject({ noteId: "note-b", syncRowBytes: 2_500 });
  });

  it("dedupes repeated writes to one note: rewriting N times counts once, at the latest P", () => {
    const coordinator = coordinatorWith();
    for (let i = 1; i <= 20; i++) {
      coordinator.recordLocalCommit(commit("append", "note-a", i * 100_000));
    }
    // One marker remains (same operation+note dedupe), charged at the latest P.
    expect(coordinator.snapshot().pending).toHaveLength(1);
    expect(coordinator.pendingSyncRowBytes()).toBe(2_000_000);
    // A shrinking rewrite lowers the charge (latest wins, not max).
    coordinator.recordLocalCommit(commit("append", "note-a", 50_000));
    expect(coordinator.pendingSyncRowBytes()).toBe(50_000);
  });

  it("append growth never double-charges across operations (latest content marker wins)", () => {
    const coordinator = coordinatorWith();
    coordinator.recordLocalCommit(commit("update", "note-a", 5_000_000));
    coordinator.recordLocalCommit(commit("append", "note-a", 6_000_000));
    // Two markers (different operations) coexist, but the note charges once.
    expect(coordinator.snapshot().pending).toHaveLength(2);
    expect(coordinator.pendingSyncRowBytes()).toBe(6_000_000);
  });

  it("a commit without P preserves a replaced marker's recorded P (metadata-only write)", () => {
    const coordinator = coordinatorWith();
    coordinator.recordLocalCommit(commit("update", "note-a", 7_000_000));
    coordinator.recordLocalCommit(commit("update", "note-a"));
    expect(coordinator.pendingSyncRowBytes()).toBe(7_000_000);
    expect(coordinator.snapshot().pending[0]).toMatchObject({ syncRowBytes: 7_000_000 });
  });

  it("a delete with no recorded P charges the admission bound only when it is the note's sole charge", () => {
    const coordinator = coordinatorWith();
    coordinator.recordLocalCommit(commit("delete", "note-a"));
    expect(coordinator.pendingSyncRowBytes()).toBe(LEGACY_SYNC_ROW_CHARGE_BYTES);
    // A delete after a pending content write does not erase the content charge.
    const second = coordinatorWith();
    second.recordLocalCommit(commit("update", "note-b", 9_000_000));
    second.recordLocalCommit(commit("delete", "note-b"));
    expect(second.pendingSyncRowBytes()).toBe(9_000_000);
  });

  it("refuses invalid recorded P values", () => {
    const coordinator = coordinatorWith();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(codeOf(() => coordinator.recordLocalCommit(commit("create", "note-a", bad)))).toBe(
        "invalid_input",
      );
    }
    expect(coordinator.pendingSyncRowBytes()).toBe(0);
  });

  it("preserves recorded P through approvePending", () => {
    const mem = memoryStore();
    const coordinator = coordinatorWith("confirmed", mem.store);
    coordinator.recordLocalCommit({
      ...commit("update", "note-a", 123_456),
      origin: "operator",
    });
    coordinator.approvePending({ throughSequence: 1 });
    expect(coordinator.snapshot().pending[0]).toMatchObject({
      approved: true,
      syncRowBytes: 123_456,
    });
    expect(coordinator.pendingSyncRowBytes()).toBe(123_456);
  });
});

// ---------------------------------------------------------------------------
// Coordinator budget check boundaries.
// ---------------------------------------------------------------------------

describe("batch-jam guard — budget check boundaries", () => {
  it("accepts exactly at the budget and refuses one byte over for a new note", () => {
    const coordinator = coordinatorWith();
    coordinator.recordLocalCommit(commit("create", "note-a", BUDGET - 1_000));
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: 1_000 })).toEqual({
      kind: "accept",
    });
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: 1_001 })).toEqual({
      kind: "full",
      capacity: BUDGET,
    });
  });

  it("a candidate replacing its own note's charge is judged on the replacement, not the sum", () => {
    const coordinator = coordinatorWith();
    coordinator.recordLocalCommit(commit("update", "note-a", BUDGET));
    // At the budget already from this note alone: a same-size rewrite
    // replaces its charge and is accepted; a larger one is refused.
    expect(coordinator.pendingSyncRowBytes()).toBe(BUDGET);
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: BUDGET, noteId: "note-a" })).toEqual({
      kind: "accept",
    });
    expect(
      coordinator.checkSyncRowCapacity({ syncRowBytes: BUDGET + 1, noteId: "note-a" }),
    ).toEqual({ kind: "full", capacity: BUDGET });
    // A different new note has no charge to replace.
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: 1, noteId: "note-b" })).toEqual({
      kind: "full",
      capacity: BUDGET,
    });
  });

  it("19 x 4 MiB rows cannot all pend: sixteen fit exactly, the seventeenth is refused", () => {
    const coordinator = coordinatorWith();
    const fourMiB = 4_194_304;
    for (let i = 0; i < 16; i++) {
      expect(coordinator.checkSyncRowCapacity({ syncRowBytes: fourMiB })).toEqual({
        kind: "accept",
      });
      coordinator.recordLocalCommit(commit("create", `note-${i}`, fourMiB));
    }
    expect(coordinator.pendingSyncRowBytes()).toBe(BUDGET);
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: fourMiB })).toEqual({
      kind: "full",
      capacity: BUDGET,
    });
  });

  it("five maximum-P rows fit the budget and a sixth is refused", () => {
    const coordinator = coordinatorWith();
    for (let i = 0; i < 5; i++) {
      coordinator.recordLocalCommit(
        commit("create", `max-note-${i}`, NOTESNOOK_ROW_ADMISSION_BYTES),
      );
    }
    expect(
      coordinator.checkSyncRowCapacity({ syncRowBytes: NOTESNOOK_ROW_ADMISSION_BYTES }),
    ).toEqual({
      kind: "full",
      capacity: BUDGET,
    });
    const remaining = BUDGET - 5 * NOTESNOOK_ROW_ADMISSION_BYTES;
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: remaining })).toEqual({
      kind: "accept",
    });
    expect(coordinator.checkSyncRowCapacity({ syncRowBytes: remaining + 1 })).toEqual({
      kind: "full",
      capacity: BUDGET,
    });
  });

  it("rejects malformed candidates", () => {
    const coordinator = coordinatorWith();
    expect(codeOf(() => coordinator.checkSyncRowCapacity({ syncRowBytes: 0 }))).toBe(
      "invalid_input",
    );
    expect(codeOf(() => coordinator.checkSyncRowCapacity({ syncRowBytes: 10, noteId: "" }))).toBe(
      "invalid_input",
    );
  });
});

// ---------------------------------------------------------------------------
// Legacy migration, restart, post-push reset.
// ---------------------------------------------------------------------------

describe("batch-jam guard — legacy markers, restart, reset", () => {
  it("charges legacy markers (no recorded P) at the admission bound per note, never zero", () => {
    const legacy: SyncCoordinatorState = {
      pending: [
        // Pre-origin shape.
        { operation: "create", noteId: "legacy-a", sequence: 1 } as never,
        { operation: "update", noteId: "legacy-b", sequence: 2, origin: "operator" },
        { operation: "append", noteId: "legacy-b", sequence: 3, origin: "operator" },
      ],
    };
    const mem = memoryStore(legacy);
    const coordinator = coordinatorWith("confirmed", mem.store);
    // Per-note dedupe: legacy-b's two markers charge once.
    expect(coordinator.pendingSyncRowBytes()).toBe(2 * LEGACY_SYNC_ROW_CHARGE_BYTES);
    expect(coordinator.pendingSyncRowBytes()).toBeGreaterThan(0);
  });

  it("replaces a legacy charge with the true P on the note's next write, and releases it on sync confirm", async () => {
    const legacy: SyncCoordinatorState = {
      pending: [{ operation: "create", noteId: "legacy-a", sequence: 1, origin: "unknown" }],
    };
    const mem = memoryStore(legacy);
    const coordinator = coordinatorWith("confirmed", mem.store);
    expect(coordinator.pendingSyncRowBytes()).toBe(LEGACY_SYNC_ROW_CHARGE_BYTES);
    coordinator.recordLocalCommit(commit("create", "legacy-a", 1_000));
    expect(coordinator.pendingSyncRowBytes()).toBe(1_000);
    const synced = await coordinator.requestSync();
    expect(synced.status).toBe("synced");
    expect(coordinator.snapshot().pending).toEqual([]);
    expect(coordinator.pendingSyncRowBytes()).toBe(0);
  });

  it("a failed push leaves charges in place; a confirmed push frees exactly the executed batch", async () => {
    const failing = coordinatorWith("failed");
    failing.recordLocalCommit(commit("create", "note-a", 5_000));
    await failing.requestSync();
    expect(failing.pendingSyncRowBytes()).toBe(5_000);

    let gate: (value: { status: "confirmed" }) => void = () => undefined;
    const executorPromise = new Promise<{ status: "confirmed" }>((resolve) => {
      gate = resolve;
    });
    const coordinator = new SyncCoordinator({
      executor: () => executorPromise,
      now: () => 1000,
    });
    coordinator.recordLocalCommit(commit("create", "note-a", 5_000));
    const syncing = coordinator.requestSync();
    // Arrives during the flight: not part of the executed batch.
    coordinator.recordLocalCommit(commit("create", "note-b", 7_000));
    gate({ status: "confirmed" });
    await syncing;
    expect(coordinator.pendingSyncRowBytes()).toBe(7_000);
    expect(coordinator.snapshot().pending.map((m) => m.noteId)).toEqual(["note-b"]);
  });

  it("restart reloads recorded totals through the shared store", () => {
    const mem = memoryStore();
    const first = coordinatorWith("confirmed", mem.store);
    first.recordLocalCommit(commit("create", "note-a", 111_000));
    first.recordLocalCommit(commit("append", "note-b", 222_000));
    const restarted = coordinatorWith("confirmed", mem.store);
    expect(restarted.pendingSyncRowBytes()).toBe(333_000);
    expect(restarted.snapshot().pending).toEqual([
      expect.objectContaining({ noteId: "note-a", syncRowBytes: 111_000 }),
      expect.objectContaining({ noteId: "note-b", syncRowBytes: 222_000 }),
    ]);
  });

  it("rejects loaded markers with an invalid recorded P", () => {
    const badState = {
      pending: [
        { operation: "create", noteId: "note-a", sequence: 1, origin: "unknown", syncRowBytes: 0 },
      ],
    } as never;
    const mem = memoryStore(badState);
    expect(codeOf(() => coordinatorWith("confirmed", mem.store))).toBe("invalid_input");
  });
});

// ---------------------------------------------------------------------------
// Persistent store round-trip and legacy payloads.
// ---------------------------------------------------------------------------

function rawPersistentStore(initialJson?: string): {
  readonly store: PersistentSyncMetadataStateStore;
  readonly values: Map<string, unknown>;
} {
  const values = new Map<string, unknown>();
  if (initialJson !== undefined) values.set(SYNC_COORDINATOR_STATE_KEY, initialJson);
  const store = new PersistentSyncMetadataStateStore({
    readSync: <T>(key: string) => values.get(key) as T | undefined,
    writeSync: <T>(key: string, value: T) => {
      values.set(key, value);
    },
  });
  return { store, values };
}

describe("batch-jam guard — persistent marker store", () => {
  it("round-trips markers carrying syncRowBytes", () => {
    const { store } = rawPersistentStore();
    const state: SyncCoordinatorState = {
      pending: [
        { operation: "create", noteId: "note-a", sequence: 1, origin: "mcp", syncRowBytes: 42_000 },
        { operation: "delete", noteId: "note-b", sequence: 2, origin: "unknown" },
      ],
    };
    store.save(state);
    expect(store.load()).toEqual(state);
  });

  it("loads pre-budget payloads (no origin, no syncRowBytes) and charges them at admission", () => {
    const legacyJson = JSON.stringify({
      pending: [
        { operation: "create", noteId: "legacy-a", sequence: 1 },
        { operation: "update", noteId: "legacy-b", sequence: 2, origin: "operator" },
      ],
    });
    const { store } = rawPersistentStore(legacyJson);
    const loaded = store.load() as SyncCoordinatorState;
    expect(loaded.pending).toHaveLength(2);
    expect(loaded.pending[0]).not.toHaveProperty("syncRowBytes");
    const coordinator = new SyncCoordinator({
      executor: () => ({ status: "confirmed" as const }),
      stateStore: store,
      now: () => 1000,
    });
    expect(coordinator.pendingSyncRowBytes()).toBe(2 * LEGACY_SYNC_ROW_CHARGE_BYTES);
  });

  it("rejects main-record payloads carrying syncRowBytes (pre-S1j validator unchanged)", () => {
    for (const bad of [0, -3, 1.5, "42"]) {
      const json = JSON.stringify({
        pending: [
          { operation: "create", noteId: "note-a", sequence: 1, origin: "mcp", syncRowBytes: bad },
        ],
      });
      const { store } = rawPersistentStore(json);
      expect(() => store.load()).toThrow();
    }
  });

  it("shape pin: the persisted main record keeps exactly its pre-S1j key set; P lives only in the sidecar", () => {
    const { store, values } = rawPersistentStore();
    const state: SyncCoordinatorState = {
      pending: [
        { operation: "create", noteId: "note-a", sequence: 1, origin: "mcp", syncRowBytes: 42_000 },
        {
          operation: "delete",
          noteId: "note-b",
          sequence: 2,
          origin: "unknown",
          syncRowBytes: 7_500,
        },
      ],
    };
    store.save(state);
    const mainJson = values.get(SYNC_COORDINATOR_STATE_KEY) as string;
    expect(mainJson).not.toContain("syncRowBytes");
    const main = JSON.parse(mainJson) as { pending: Record<string, unknown>[] };
    expect(Object.keys(main)).toEqual(["pending"]);
    for (const marker of main.pending) {
      expect(Object.keys(marker).sort()).toEqual(["noteId", "operation", "origin", "sequence"]);
    }
    expect(main).toEqual({
      pending: [
        { operation: "create", noteId: "note-a", sequence: 1, origin: "mcp" },
        { operation: "delete", noteId: "note-b", sequence: 2, origin: "unknown" },
      ],
    });
    expect(JSON.parse(values.get(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY) as string)).toEqual({
      mainSha256: createHash("sha256").update(mainJson, "utf8").digest("hex"),
      entries: { "1:note-a": 42_000, "2:note-b": 7_500 },
    });
    // And the merged load still round-trips the full state.
    expect(store.load()).toEqual(state);
  });

  it("validator unchanged: unknown or approved keys in the main record are rejected as before", () => {
    for (const extra of [{ syncRowBytes: 5 }, { approved: true }, { bogus: 1 }]) {
      const json = JSON.stringify({
        pending: [{ operation: "create", noteId: "note-a", sequence: 1, origin: "mcp", ...extra }],
      });
      const { store } = rawPersistentStore(json);
      expect(() => store.load()).toThrow("invalid persisted sync metadata");
    }
    const { store } = rawPersistentStore();
    expect(() =>
      store.save({
        pending: [
          {
            operation: "create",
            noteId: "note-a",
            sequence: 1,
            origin: "operator",
            approved: true,
          },
        ],
      }),
    ).toThrow("failed to persist sync metadata");
  });

  it("missing/corrupt/orphaned sidecar data never fails load; charges fall back to the legacy bound", () => {
    const mainJson = JSON.stringify({
      pending: [
        { operation: "create", noteId: "legacy-a", sequence: 1, origin: "mcp" },
        { operation: "update", noteId: "legacy-b", sequence: 2, origin: "operator" },
      ],
    });
    const mainSha256 = createHash("sha256").update(mainJson, "utf8").digest("hex");
    const cases: ReadonlyArray<readonly [string, string | undefined, number]> = [
      ["no sidecar record", undefined, 2 * LEGACY_SYNC_ROW_CHARGE_BYTES],
      ["unparseable sidecar", "{{{not json", 2 * LEGACY_SYNC_ROW_CHARGE_BYTES],
      [
        "sidecar wrong shape",
        JSON.stringify({ entries: [1, 2, 3] }),
        2 * LEGACY_SYNC_ROW_CHARGE_BYTES,
      ],
      [
        "orphaned entries only",
        JSON.stringify({ mainSha256, entries: { "9:note-x": 123_456 } }),
        2 * LEGACY_SYNC_ROW_CHARGE_BYTES,
      ],
      [
        "sidecar bound to a different main record (hash mismatch) is ignored wholesale",
        JSON.stringify({ mainSha256: "0".repeat(64), entries: { "2:legacy-b": 5_000 } }),
        2 * LEGACY_SYNC_ROW_CHARGE_BYTES,
      ],
      [
        "unknown root fields tolerated, invalid entries skipped, valid entries applied",
        JSON.stringify({
          futureField: { anything: true },
          mainSha256,
          entries: { "1:legacy-a": "bad", "2:legacy-b": 5_000, "9:orphan": 1 },
        }),
        LEGACY_SYNC_ROW_CHARGE_BYTES + 5_000,
      ],
    ];
    for (const [label, sidecar, expectedTotal] of cases) {
      const { store, values } = rawPersistentStore(mainJson);
      if (sidecar !== undefined) values.set(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY, sidecar);
      const coordinator = new SyncCoordinator({
        executor: () => ({ status: "confirmed" as const }),
        stateStore: store,
        now: () => 1000,
      });
      expect(coordinator.snapshot().pending).toHaveLength(2);
      expect(coordinator.pendingSyncRowBytes(), label).toBe(expectedTotal);
    }
  });

  it("prunes sidecar entries together with their markers on a confirmed push", async () => {
    const { store, values } = rawPersistentStore();
    const coordinator = new SyncCoordinator({
      executor: () => ({ status: "confirmed" as const }),
      stateStore: store,
      now: () => 1000,
    });
    coordinator.recordLocalCommit(commit("create", "note-a", 42_000));
    const mainAfterRecord = values.get(SYNC_COORDINATOR_STATE_KEY) as string;
    expect(JSON.parse(values.get(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY) as string)).toEqual({
      mainSha256: createHash("sha256").update(mainAfterRecord, "utf8").digest("hex"),
      entries: { "1:note-a": 42_000 },
    });
    await coordinator.requestSync();
    expect(coordinator.snapshot().pending).toEqual([]);
    const sidecarAfterDrain = JSON.parse(
      values.get(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY) as string,
    ) as { entries: Record<string, number> };
    expect(sidecarAfterDrain.entries).toEqual({});
    expect(JSON.parse(values.get(SYNC_COORDINATOR_STATE_KEY) as string)).toEqual({ pending: [] });
  });
});

// ---------------------------------------------------------------------------
// Crash windows: sidecar-first writes + hash-bound generation identity.
// ---------------------------------------------------------------------------

/** KV storage whose writes can be made to fail at a chosen key (a crash). */
function crashableStorage() {
  const values = new Map<string, unknown>();
  let failKey: string | undefined;
  const storage = {
    readSync: <T>(key: string) => values.get(key) as T | undefined,
    writeSync: <T>(key: string, value: T) => {
      if (key === failKey) throw new Error("simulated crash");
      values.set(key, value);
    },
  };
  const newCoordinator = (): SyncCoordinator =>
    new SyncCoordinator({
      executor: () => ({ status: "confirmed" as const }),
      stateStore: new PersistentSyncMetadataStateStore(storage),
      now: () => 1000,
    });
  return {
    values,
    newCoordinator,
    failOn: (key?: string) => {
      failKey = key;
    },
  };
}

describe("batch-jam guard — crash windows between sidecar and main writes", () => {
  it("drain -> sequence reset -> recreate: no crash point charges a stale P", async () => {
    for (const crashPoint of ["before-sidecar", "between-writes", "after-both"] as const) {
      const harness = crashableStorage();
      // Generation 1: pend note-a at 42,000, then drain completely. The
      // drain save persists the empty queue; a restart resets sequences.
      const gen1 = harness.newCoordinator();
      gen1.recordLocalCommit(commit("create", "note-a", 42_000));
      await gen1.requestSync();
      // Generation 2: recreate the same noteId (sequence resets to 1)
      // with a true P of 5,000,000, crashing at the chosen write point.
      harness.failOn(
        crashPoint === "before-sidecar"
          ? SYNC_COORDINATOR_STATE_ROW_BYTES_KEY
          : crashPoint === "between-writes"
            ? SYNC_COORDINATOR_STATE_KEY
            : undefined,
      );
      const gen2 = harness.newCoordinator();
      let threw = false;
      try {
        gen2.recordLocalCommit(commit("create", "note-a", 5_000_000));
      } catch {
        threw = true;
      }
      harness.failOn(undefined);
      // Restart: whatever pair of records survived is what loads.
      const restarted = harness.newCoordinator();
      const pending = restarted.snapshot().pending;
      if (crashPoint === "after-both") {
        expect(threw, crashPoint).toBe(false);
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          noteId: "note-a",
          sequence: 1,
          syncRowBytes: 5_000_000,
        });
        expect(restarted.pendingSyncRowBytes(), crashPoint).toBe(5_000_000);
      } else {
        expect(threw, crashPoint).toBe(true);
        // The recreated marker never reached the main record, so the
        // loaded queue is the drained one: empty, charged 0 — never the
        // stale 42,000 entry matched against a 5,000,000 row.
        expect(pending, crashPoint).toEqual([]);
        expect(restarted.pendingSyncRowBytes(), crashPoint).toBe(0);
        if (crashPoint === "between-writes") {
          // The new sidecar WAS written first (its entry is present in
          // storage) but is orphaned by the hash binding to the new main
          // payload, which the stored old main record does not match.
          const sidecar = JSON.parse(
            harness.values.get(SYNC_COORDINATOR_STATE_ROW_BYTES_KEY) as string,
          ) as { entries: Record<string, number> };
          expect(sidecar.entries).toEqual({ "1:note-a": 5_000_000 });
        }
      }
    }
  });

  it("crash between writes with monotonic sequences charges legacy for the loaded marker, never a stale value", async () => {
    const harness = crashableStorage();
    harness.newCoordinator().recordLocalCommit(commit("create", "note-a", 42_000));
    // Restart (sequence continues at 2), then crash at the main write of
    // the append's save: sidecar (new) is written, main (old) survives.
    const crashed = harness.newCoordinator();
    harness.failOn(SYNC_COORDINATOR_STATE_KEY);
    expect(codeOf(() => crashed.recordLocalCommit(commit("append", "note-a", 5_000_000)))).toBe(
      "sync_failed",
    );
    harness.failOn(undefined);
    const restarted = harness.newCoordinator();
    const pending = restarted.snapshot().pending;
    // Loaded queue is the pre-append one; its entry in the new sidecar is
    // hash-mismatched and ignored, so it charges the legacy bound —
    // above its recorded 42,000, never a stale/wrong recorded value.
    expect(pending).toHaveLength(1);
    expect(pending[0]).not.toHaveProperty("syncRowBytes");
    expect(restarted.pendingSyncRowBytes()).toBe(LEGACY_SYNC_ROW_CHARGE_BYTES);
    // Completing the append after restart records the exact P.
    restarted.recordLocalCommit(commit("append", "note-a", 5_000_000));
    expect(restarted.pendingSyncRowBytes()).toBe(5_000_000);
  });
});

// ---------------------------------------------------------------------------
// Admission replica (S0 nits resolved by construction).
// ---------------------------------------------------------------------------

describe("batch-jam guard — admission replica", () => {
  const context = {
    id: "0".repeat(24),
    noteId: "1".repeat(24),
    dateEdited: DATE,
  };

  it("builds the full plugin-shaped field set in column order, with no undefined values", () => {
    const replica = buildAdmissionSyncRow({ type: "tiptap", data: "<p>x</p>" }, context);
    expect(Object.keys(replica)).toEqual([
      "id",
      "type",
      "dateModified",
      "dateCreated",
      "synced",
      "deleted",
      "noteId",
      "data",
      "locked",
      "localOnly",
      "conflicted",
      "sessionId",
      "dateEdited",
      "dateResolved",
    ]);
    expect(Object.values(replica).every((value) => value !== undefined)).toBe(true);
    expect(replica).toEqual({
      id: context.id,
      type: "tiptap",
      dateModified: DATE,
      dateCreated: DATE,
      synced: false,
      deleted: false,
      noteId: context.noteId,
      data: "<p>x</p>",
      locked: false,
      localOnly: false,
      conflicted: null,
      sessionId: null,
      dateEdited: DATE,
      dateResolved: null,
    });
  });

  it("measures the stored form: block-id-carrying data can cross the admission bound where stripped data cannot", () => {
    // Find a block count where the id-carrying form exceeds the admission
    // bound but the same HTML without block ids does not — admission on a
    // pre-id form would wrongly accept this row.
    const block = '<p data-block-id="p99999">x</p>';
    const strippedBlock = "<p>x</p>";
    let count = 1;
    while (
      measureAdmissionSyncRow({ type: "tiptap", data: block.repeat(count) }, context) <=
      NOTESNOOK_ROW_ADMISSION_BYTES
    ) {
      count += 50_000;
    }
    const storedP = measureAdmissionSyncRow({ type: "tiptap", data: block.repeat(count) }, context);
    const strippedP = measureAdmissionSyncRow(
      { type: "tiptap", data: strippedBlock.repeat(count) },
      context,
    );
    expect(storedP).toBeGreaterThan(NOTESNOOK_ROW_ADMISSION_BYTES);
    expect(strippedP).toBeLessThanOrEqual(NOTESNOOK_ROW_ADMISSION_BYTES);
  });

  it("measures lone surrogates in stored form (three U+FFFD each), valid pairs untouched", () => {
    const replicaWith = (data: string) => ({
      id: context.id,
      type: "tiptap",
      dateModified: DATE,
      dateCreated: DATE,
      synced: false,
      deleted: false,
      noteId: context.noteId,
      data,
      locked: false,
      localOnly: false,
      conflicted: null,
      sessionId: null,
      dateEdited: DATE,
      dateResolved: null,
    });
    const rawData = "a\ud800b\udc00c";
    const measured = measureAdmissionSyncRow({ type: "tiptap", data: rawData }, context);
    const rawP = syncRowBytes(replicaWith(rawData));
    const storedP = syncRowBytes(replicaWith("a\ufffd\ufffd\ufffdb\ufffd\ufffd\ufffdc"));
    expect(measured).toBe(storedP);
    expect(measured).toBe(rawP + 6);
    // A valid pair stores faithfully and measures as the raw string.
    const pairData = "a\ud800\udc00b";
    expect(measureAdmissionSyncRow({ type: "tiptap", data: pairData }, context)).toBe(
      syncRowBytes(replicaWith(pairData)),
    );
  });

  it("pins the helper contract for present-undefined booleans (counted false, never emitted by the replica)", () => {
    const withUndefined: Record<string, unknown> = {
      id: "x",
      type: "tiptap",
      locked: undefined,
      data: "y",
    };
    const withFalse = { ...withUndefined, locked: false };
    const absent: Record<string, unknown> = { id: "x", type: "tiptap", data: "y" };
    expect(syncRowBytes(withUndefined)).toBe(syncRowBytes(withFalse));
    expect(syncRowBytes(withUndefined)).not.toBe(syncRowBytes(absent));
  });

  it("counts multibyte stored data in UTF-8 bytes through the replica", () => {
    const data = "<p>é€😀</p>".repeat(1_000);
    const p = measureAdmissionSyncRow({ type: "tiptap", data }, context);
    const expected = syncRowBytes({
      ...buildAdmissionSyncRow({ type: "tiptap", data }, context),
    });
    expect(p).toBe(expected);
    expect(Buffer.byteLength(data, "utf8")).toBeGreaterThan(data.length);
  });
});

// ---------------------------------------------------------------------------
// Fake write database + adapter/composition integration.
// ---------------------------------------------------------------------------

interface FakeNoteRow {
  id: string;
  title: string;
  contentId: string;
  dateEdited: number;
}

interface FakeContentRow {
  id: string;
  noteId: string;
  type: "tiptap" | "html";
  data: string;
}

function makeFakeDatabase() {
  const notes = new Map<string, FakeNoteRow>();
  const contentByNote = new Map<string, FakeContentRow>();
  const calls = {
    add: [] as { title: string; content: NotesnookStoredContent }[],
    contentUpdate: [] as { partial: Record<string, unknown>; ids: string[] }[],
    touch: [] as { ids: string[]; dateEdited: number }[],
    update: [] as { ids: string[]; partial: Record<string, unknown> }[],
    del: [] as string[],
  };
  let counter = 0;
  const nextId = (prefix: string): string => {
    counter += 1;
    return prefix + String(counter).padStart(24 - prefix.length, "0");
  };
  const database = {
    note: async (id: string) => {
      const found = notes.get(id);
      if (found === undefined) return undefined;
      return {
        id: found.id,
        title: found.title,
        contentId: found.contentId,
        dateEdited: found.dateEdited,
        pinned: false,
        favorite: false,
        conflicted: false,
        locked: false,
        tags: [],
      };
    },
    contentFindByNoteId: async (noteId: string) => {
      const found = contentByNote.get(noteId);
      if (found === undefined) return undefined;
      return {
        id: found.id,
        noteId: found.noteId,
        type: found.type,
        data: found.data,
        locked: false,
      };
    },
    notesAdd: async (input: { title: string; content: NotesnookStoredContent }) => {
      calls.add.push(input);
      const id = nextId("note");
      const contentId = nextId("cont");
      notes.set(id, { id, title: input.title, contentId, dateEdited: DATE });
      contentByNote.set(id, {
        id: contentId,
        noteId: id,
        type: input.content.type,
        data: input.content.data,
      });
      return id;
    },
    notesUpdate: async (ids: string[], partial: Record<string, unknown>) => {
      calls.update.push({ ids: [...ids], partial });
      for (const id of ids) {
        const found = notes.get(id);
        if (found !== undefined && typeof partial["title"] === "string") {
          found.title = partial["title"];
        }
      }
    },
    notesDelete: async (id: string) => {
      calls.del.push(id);
      notes.delete(id);
      contentByNote.delete(id);
    },
    notesTouch: async (ids: string[], dateEdited: number) => {
      calls.touch.push({ ids: [...ids], dateEdited });
      for (const id of ids) {
        const found = notes.get(id);
        if (found !== undefined) found.dateEdited = dateEdited;
      }
    },
    contentAdd: async () => nextId("cont"),
    contentUpdateByNoteId: async (partial: Record<string, unknown>, ...ids: string[]) => {
      calls.contentUpdate.push({ partial, ids });
      for (const id of ids) {
        const found = contentByNote.get(id);
        if (found === undefined) continue;
        if (typeof partial["data"] === "string") found.data = partial["data"];
        if (partial["type"] === "tiptap" || partial["type"] === "html") {
          found.type = partial["type"];
        }
      }
    },
    notebookExists: async () => true,
    notebookNotes: async () => [],
    notebookAddNote: async () => undefined,
    notebookRemoveNote: async () => undefined,
    tagExists: async () => true,
    tagAdd: async () => "tag-id",
    relationAdd: async () => undefined,
    relationRemove: async () => undefined,
    relationListForNote: async () => [],
  };
  return {
    database: database as unknown as NotesnookWriteDatabase,
    calls,
    notes,
    contentByNote,
    seed(contentData = "<p>seed</p>"): string {
      const id = nextId("existing");
      const contentId = nextId("cont");
      notes.set(id, { id, title: "Seeded", contentId, dateEdited: DATE });
      contentByNote.set(id, { id: contentId, noteId: id, type: "html", data: contentData });
      return id;
    },
    revisionOf(id: string): NotesnookRevisionToken {
      const found = notes.get(id);
      if (found === undefined) throw new Error("unknown fixture note");
      return createRevisionToken({ id, dateEdited: found.dateEdited });
    },
  };
}

function makeHarness(
  options: {
    readonly withBudgetSeam?: boolean;
    readonly executorStatus?: "confirmed" | "failed";
    readonly origin?: "mcp" | "operator";
  } = {},
) {
  const fake = makeFakeDatabase();
  const coordinator = new SyncCoordinator({
    executor: () => ({ status: options.executorStatus ?? "confirmed" }),
    now: () => 1000,
  });
  const adapter = createNotesnookWriteAdapter({
    source: fake.database,
    codec: DETERMINISTIC_MARKDOWN_CODEC,
    ...((options.withBudgetSeam ?? true)
      ? {
          syncRowBudget: {
            checkSyncRowCapacity: (candidate: { syncRowBytes: number; noteId?: string }) =>
              coordinator.checkSyncRowCapacity(candidate),
          },
        }
      : {}),
  });
  const composition = createNotesnookLocalWriteComposition({
    adapter,
    coordinator,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
  });
  return { fake, coordinator, adapter, composition };
}

describe("batch-jam guard — adapter P admission and budget seam", () => {
  it("create returns the produced row's P, computed on the stored form", async () => {
    const { fake, adapter } = makeHarness();
    const result = await adapter.createNote({ title: "Fixture", content: 'Hello "world"\n' });
    expect(result.syncRowBytes).toBeDefined();
    const stored = fake.contentByNote.get(result.id);
    expect(stored).toBeDefined();
    const expected = measureAdmissionSyncRow(
      { type: stored!.type, data: stored!.data },
      { id: stored!.id, noteId: result.id, dateEdited: DATE },
    );
    expect(result.syncRowBytes).toBe(expected);
    expect(result.syncRowBytes).toBeGreaterThan(Buffer.byteLength(stored!.data, "utf8"));
  });

  it("append returns the composed row's P, not the fragment's", async () => {
    const { fake, adapter } = makeHarness();
    const noteId = fake.seed();
    const result = await adapter.appendNote({
      id: noteId,
      markdownFragment: "appended paragraph",
      expectedRevision: fake.revisionOf(noteId),
    });
    const stored = fake.contentByNote.get(noteId)!;
    const expected = measureAdmissionSyncRow(
      { type: stored.type, data: stored.data },
      { id: stored.id, noteId, dateEdited: DATE },
    );
    expect(result.syncRowBytes).toBe(expected);
    expect(result.syncRowBytes).toBeGreaterThan(
      measureAdmissionSyncRow(
        { type: "html", data: "<p>seed</p>" },
        {
          id: stored.id,
          noteId,
          dateEdited: DATE,
        },
      ),
    );
  });

  it("update with content returns P; a metadata-only update carries none", async () => {
    const { fake, adapter } = makeHarness();
    const noteId = fake.seed();
    const withContent = await adapter.updateNote({
      id: noteId,
      expectedRevision: fake.revisionOf(noteId),
      patch: { content: "replacement body\n" },
    });
    expect(withContent.syncRowBytes).toBeDefined();
    const stored = fake.contentByNote.get(noteId)!;
    expect(withContent.syncRowBytes).toBe(
      measureAdmissionSyncRow(
        { type: stored.type, data: stored.data },
        { id: stored.id, noteId, dateEdited: DATE },
      ),
    );
    const titleOnly = await adapter.updateNote({
      id: noteId,
      expectedRevision: fake.revisionOf(noteId),
      patch: { title: "Renamed" },
    });
    expect(titleOnly.syncRowBytes).toBeUndefined();
  });

  it("a full budget seam refuses create/append/update with sync_required and mutates nothing", async () => {
    const fake = makeFakeDatabase();
    const noteId = fake.seed();
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
      syncRowBudget: { checkSyncRowCapacity: () => ({ kind: "full", capacity: BUDGET }) },
    });
    expect(await codeOfAsync(() => adapter.createNote({ title: "Nope", content: "body\n" }))).toBe(
      "sync_required",
    );
    expect(
      await codeOfAsync(() =>
        adapter.appendNote({
          id: noteId,
          markdownFragment: "more",
          expectedRevision: fake.revisionOf(noteId),
        }),
      ),
    ).toBe("sync_required");
    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: noteId,
          expectedRevision: fake.revisionOf(noteId),
          patch: { content: "new body\n" },
        }),
      ),
    ).toBe("sync_required");
    expect(fake.calls.add).toHaveLength(0);
    expect(fake.calls.contentUpdate).toHaveLength(0);
    expect(fake.calls.touch).toHaveLength(0);
    expect(fake.calls.update).toHaveLength(0);
  });

  it("a malformed or throwing budget seam fails closed with sync_failed and mutates nothing", async () => {
    for (const seam of [
      { checkSyncRowCapacity: () => ({ kind: "bogus" }) },
      {
        checkSyncRowCapacity: () => {
          throw new Error("seam-boom");
        },
      },
    ]) {
      const fake = makeFakeDatabase();
      const adapter = createNotesnookWriteAdapter({
        source: fake.database,
        codec: DETERMINISTIC_MARKDOWN_CODEC,
        syncRowBudget: seam,
      });
      expect(
        await codeOfAsync(() => adapter.createNote({ title: "Nope", content: "body\n" })),
      ).toBe("sync_failed");
      expect(fake.calls.add).toHaveLength(0);
    }
  });

  it("without a budget seam the adapter behaves exactly as before (legacy construction)", async () => {
    const { adapter } = makeHarness({ withBudgetSeam: false });
    const created = await adapter.createNote({ title: "Legacy", content: "body\n" });
    expect(created.localCommitted).toBe(true);
    expect(created.syncRowBytes).toBeDefined();
  });

  it("P admission cannot bind at today's data bound: a maximal admitted row still passes", async () => {
    const { adapter } = makeHarness();
    // ~200k of markdown encodes under the 262,144 data bound; its P (with
    // JSON escaping) remains far below the 12.5 MB admission bound.
    const result = await adapter.createNote({
      title: "Large",
      content: "a".repeat(200_000) + "\n",
    });
    expect(result.localCommitted).toBe(true);
    expect(result.syncRowBytes).toBeDefined();
    expect(result.syncRowBytes).toBeLessThan(NOTESNOOK_ROW_ADMISSION_BYTES);
  });

  it("layer-1 P refusal is reachable through the seam replica (stored ids drive P over the bound)", async () => {
    // `data` alone cannot cross the P bound while the 262,144 data bound
    // stands, but the replica's id/noteId fields come from the stored-row
    // seam — a seam row carrying over-long ids makes the measured P cross
    // the admission bound and exercises the throw path today. (Core's
    // real ids are 24 chars; ceiling-scale *data* reachability is S2a's
    // gate.) Disabling the layer-1 comparison lets this write through.
    const fake = makeFakeDatabase();
    const noteId = fake.seed();
    const row = fake.contentByNote.get(noteId);
    if (row === undefined) throw new Error("seeded content missing");
    row.id = "i".repeat(6_500_000);
    row.noteId = "n".repeat(6_500_000);
    const measured = measureAdmissionSyncRow(
      { type: row.type, data: "<p>replacement body</p>" },
      { id: row.id, noteId: row.noteId, dateEdited: DATE },
    );
    expect(measured).toBeGreaterThan(NOTESNOOK_ROW_ADMISSION_BYTES);
    const adapter = createNotesnookWriteAdapter({
      source: fake.database,
      codec: DETERMINISTIC_MARKDOWN_CODEC,
    });
    expect(
      await codeOfAsync(() =>
        adapter.updateNote({
          id: noteId,
          expectedRevision: fake.revisionOf(noteId),
          patch: { content: "replacement body\n" },
        }),
      ),
    ).toBe("too_large");
    expect(fake.calls.contentUpdate).toHaveLength(0);
    expect(fake.calls.touch).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Composition integration.
// ---------------------------------------------------------------------------

describe("batch-jam guard — composition integration", () => {
  it("records the produced row's P on the pending marker and strips it from the relayed result", async () => {
    const { fake, coordinator, composition } = makeHarness();
    const result = await composition.createNote({ title: "Fixture", content: "hello memo\n" });
    expect(Object.hasOwn(result, "syncRowBytes")).toBe(false);
    const stored = fake.contentByNote.get(result.id)!;
    const expected = measureAdmissionSyncRow(
      { type: stored.type, data: stored.data },
      { id: stored.id, noteId: result.id, dateEdited: DATE },
    );
    const markers = coordinator.snapshot().pending;
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      operation: "create",
      noteId: result.id,
      syncRowBytes: expected,
    });
    expect(coordinator.pendingSyncRowBytes()).toBe(expected);
  });

  it("records P on the mcp-origin create path too (no write-ahead placeholder)", async () => {
    const { coordinator, composition } = makeHarness({ origin: "mcp" });
    const result = await composition.createNote({ title: "Fixture", content: "hello memo\n" });
    const markers = coordinator.snapshot().pending;
    expect(markers).toHaveLength(1);
    expect(markers[0]?.syncRowBytes).toBeDefined();
    expect(coordinator.pendingSyncRowBytes()).toBe(markers[0]?.syncRowBytes);
    expect(result.id).toBe(markers[0]?.noteId);
  });

  it("repeated appends through composition charge only the latest composed P", async () => {
    const { fake, coordinator, composition } = makeHarness();
    const noteId = fake.seed();
    // Seed the pending marker the way a prior sync-pending write would.
    coordinator.recordLocalCommit(commit("update", noteId, 111_111));
    for (const fragment of ["one", "two", "three"]) {
      await composition.appendNote({
        id: noteId,
        markdownFragment: fragment,
        expectedRevision: fake.revisionOf(noteId),
      });
    }
    const stored = fake.contentByNote.get(noteId)!;
    const expected = measureAdmissionSyncRow(
      { type: stored.type, data: stored.data },
      { id: stored.id, noteId, dateEdited: DATE },
    );
    expect(coordinator.pendingSyncRowBytes()).toBe(expected);
    expect(coordinator.pendingSyncRowBytes()).toBeLessThan(111_111 + expected);
  });

  it("refuses a create with sync_required when the pending budget is full, mutating nothing", async () => {
    const { fake, coordinator, composition } = makeHarness();
    coordinator.recordLocalCommit(commit("update", "preload-note", BUDGET));
    const before = coordinator.snapshot();
    expect(
      await codeOfAsync(() => composition.createNote({ title: "Nope", content: "body\n" })),
    ).toBe("sync_required");
    expect(fake.calls.add).toHaveLength(0);
    // The write-ahead placeholder was released: only the preload remains.
    expect(coordinator.snapshot()).toEqual(before);
    expect(coordinator.pendingSyncRowBytes()).toBe(BUDGET);
  });

  it("accepts a rewrite of the note holding the whole budget (candidate replaces its charge)", async () => {
    const { fake, coordinator, composition } = makeHarness();
    const noteId = fake.seed();
    coordinator.recordLocalCommit(commit("update", noteId, BUDGET));
    const result = await composition.appendNote({
      id: noteId,
      markdownFragment: "small append",
      expectedRevision: fake.revisionOf(noteId),
    });
    expect(result.localCommitted).toBe(true);
    const stored = fake.contentByNote.get(noteId)!;
    const expected = measureAdmissionSyncRow(
      { type: stored.type, data: stored.data },
      { id: stored.id, noteId, dateEdited: DATE },
    );
    expect(coordinator.pendingSyncRowBytes()).toBe(expected);
  });

  it("a confirmed push frees the budget for the next write", async () => {
    const { coordinator, composition } = makeHarness();
    coordinator.recordLocalCommit(commit("update", "preload-note", BUDGET));
    expect(
      await codeOfAsync(() => composition.createNote({ title: "Nope", content: "body\n" })),
    ).toBe("sync_required");
    const synced = await composition.requestSync();
    expect(synced.status).toBe("synced");
    expect(coordinator.pendingSyncRowBytes()).toBe(0);
    const created = await composition.createNote({ title: "After sync", content: "body\n" });
    expect(created.localCommitted).toBe(true);
    expect(coordinator.pendingSyncRowBytes()).toBeGreaterThan(0);
  });

  it("no write outcome changes at today's bounds: seam-wired and legacy constructions agree", async () => {
    async function runSequence(withBudgetSeam: boolean): Promise<{
      readonly results: unknown[];
      readonly refusedCode: string;
      readonly contents: Record<string, string>;
    }> {
      const { fake, composition } = makeHarness({ withBudgetSeam });
      const results: unknown[] = [];
      const created = await composition.createNote({ title: "Seq", content: "first body\n" });
      results.push(created);
      results.push(
        await composition.appendNote({
          id: created.id,
          markdownFragment: "second",
          expectedRevision: fake.revisionOf(created.id),
        }),
      );
      results.push(
        await composition.updateNote({
          id: created.id,
          expectedRevision: fake.revisionOf(created.id),
          patch: { content: "replacement\n" },
        }),
      );
      results.push(
        await composition.updateNote({
          id: created.id,
          expectedRevision: fake.revisionOf(created.id),
          patch: { title: "Renamed" },
        }),
      );
      results.push(
        await composition.deleteNote({
          id: created.id,
          expectedRevision: fake.revisionOf(created.id),
        }),
      );
      const refusedCode = await codeOfAsync(() =>
        composition.createNote({ title: "Huge", content: "é".repeat(400_000) }),
      );
      const contents: Record<string, string> = {};
      for (const [noteId, row] of fake.contentByNote) contents[noteId] = `${row.type}:${row.data}`;
      return { results, refusedCode, contents };
    }
    const wired = await runSequence(true);
    const legacy = await runSequence(false);
    expect(wired.results).toEqual(legacy.results);
    expect(wired.refusedCode).toBe(legacy.refusedCode);
    expect(wired.contents).toEqual(legacy.contents);
  });
});
