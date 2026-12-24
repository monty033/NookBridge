import { describe, expect, it } from "vitest";

import { buildServiceAuditRecord } from "../src/service/service-audit.js";
import { STAGE5_RPC_LIMITS, serializeRpcResponse } from "../src/service/rpc-protocol.js";

const baseRecord = {
  event: "rpc.request.dispatched" as const,
  requestIdEcho: false,
  latencyMs: 1,
  peerCredentials: "self" as const,
};

describe("Stage 7 Slice 3 review regressions", () => {
  it("accepts write methods and stale/conflict audit outcomes", () => {
    for (const method of ["notes.create", "notes.append", "notes.update"] as const) {
      for (const outcome of ["stale_revision", "conflict"] as const) {
        expect(buildServiceAuditRecord({ ...baseRecord, method, outcome })).toMatchObject({
          method,
          outcome,
        });
      }
    }
  });

  // Owner ruling (unbounded writes): these are accounting counts, so a value
  // above the old inline cap is accepted. The old test pinned the refusal.
  // A title is bounded only by the frame that carries it, so its byte count is
  // accepted at that bound and refused one byte above it.
  it.each([
    [
      "create",
      {
        kind: "create",
        id: "note-1",
        titleBytes: STAGE5_RPC_LIMITS.maxTitleBytes,
        contentBytes: 1,
      },
    ],
    [
      "append",
      { kind: "append", id: "note-1", fragmentBytes: STAGE5_RPC_LIMITS.maxContentBytes + 1 },
    ],
    [
      "update",
      {
        kind: "update",
        id: "note-1",
        appliedFields: ["content"],
        contentBytes: STAGE5_RPC_LIMITS.maxContentBytes + 1,
      },
    ],
  ])("accepts %s result byte counts above the retired caps", (_kind, result) => {
    expect(() => serializeRpcResponse({ id: "rpc-1", ok: true, result })).not.toThrow();
    expect(STAGE5_RPC_LIMITS.maxContentBytes).toBe(27_000);
    expect(STAGE5_RPC_LIMITS.maxQueryBytes).toBe(512);
  });

  it("still rejects a malformed result byte count", () => {
    expect(() =>
      serializeRpcResponse({
        id: "rpc-1",
        ok: true,
        result: { kind: "create", id: "note-1", titleBytes: -1, contentBytes: 1 },
      }),
    ).toThrow();
  });

  it("still rejects a title byte count the frame cannot carry", () => {
    // The bound is framing, not a title rule: one byte over the frame is the
    // most a title could ever be refused for.
    expect(() =>
      serializeRpcResponse({
        id: "rpc-1",
        ok: true,
        result: {
          kind: "create",
          id: "note-1",
          titleBytes: STAGE5_RPC_LIMITS.maxTitleBytes + 1,
          contentBytes: 1,
        },
      }),
    ).toThrow();
  });
});
